"""Read-only local project awareness connector & background indexing daemon.

Reuses Howard (Open Ultron)'s existing Data Sources infrastructure:
- ``KnowledgeStore`` (~/.openjarvis/knowledge.db)
- ``IngestionPipeline`` + ``SemanticChunker``
- ``HybridSearch`` (BM25 + optional dense vectors)
- ``SyncEngine`` (~/.openjarvis/sync_state.db)
- ``SyncScheduler`` (120s background refresh)

Indexed project roots are loaded from the user's local (git-ignored) config
file ``~/.openjarvis/projects.json`` (or ``ULTRON_PROJECTS_CONFIG``). When
absent, the connector safely indexes zero projects.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import subprocess
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Tuple

import httpx

from ultron.connectors._stubs import BaseConnector, Document, SyncStatus
from ultron.connectors.store import KnowledgeStore
from ultron.core.config import DEFAULT_CONFIG_DIR
from ultron.core.registry import ConnectorRegistry
from ultron.security.file_policy import is_sensitive_file

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Configuration & Constants
# ---------------------------------------------------------------------------

SOURCE_NAME = "local_project"
CONNECTOR_ID = "local_projects"

DEFAULT_PROJECTS_CONFIG_PATH = DEFAULT_CONFIG_DIR / "projects.json"
DEFAULT_STATE_PATH = DEFAULT_CONFIG_DIR / "connectors" / "local_projects_state.json"
DEFAULT_RO_GITHUB_TOKEN_PATH = (
    DEFAULT_CONFIG_DIR / "connectors" / "github_readonly.json"
)
DEFAULT_GITHUB_TOKEN_PATH = DEFAULT_CONFIG_DIR / "connectors" / "github.json"

_HOME = Path.home()
_CODEX_WORKTREES_ROOT = _HOME / ".codex" / "worktrees"
_ALLOWED_WORKTREE_PARENTS: tuple[Path, ...] = (_CODEX_WORKTREES_ROOT,)

# Strictly excluded / deferred project names (never index or touch in this phase).
_DEFERRED_PROJECT_NAMES: frozenset[str] = frozenset(
    {
        "bastian_institution",
        "bastian",
        "bastian sink",
        "bastion",
        "truenews",
        "varta",
        "true_news-",
        "nutriai",
        "world-money",
        "string-1-money-",
        "production_bank-",
        "bank_money-",
        "unified-ai-gateway",
    }
)

_SKIP_DIRS: frozenset[str] = frozenset(
    {
        ".git",
        ".hg",
        ".svn",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".venv",
        "venv",
        "env",
        "node_modules",
        "target",
        "dist",
        "out",
        ".next",
        ".nuxt",
        ".tox",
        "coverage",
        "htmlcov",
        ".idea",
        ".vscode",
        "vendor",
        "third_party",
    }
)

_ALLOWED_EXTS: frozenset[str] = frozenset(
    {
        ".py",
        ".rs",
        ".cpp",
        ".cc",
        ".cxx",
        ".c",
        ".h",
        ".hpp",
        ".ts",
        ".tsx",
        ".js",
        ".jsx",
        ".go",
        ".java",
        ".toml",
        ".yaml",
        ".yml",
        ".json",
        ".md",
        ".rst",
        ".txt",
        ".sh",
        ".sql",
    }
)

_ALLOWED_FILENAMES: frozenset[str] = frozenset(
    {"CMakeLists.txt", "Makefile", "Dockerfile"}
)

_EXCLUDED_FILENAMES: frozenset[str] = frozenset(
    {"package-lock.json", "Cargo.lock", "uv.lock", "yarn.lock", "pnpm-lock.yaml"}
)

_MAX_FILE_BYTES = 131_072
_MAX_JSON_BYTES = 32_768
_GITHUB_CACHE_TTL_S = 120.0
_WATCH_INTERVAL_S = 15.0
_SCHEDULER_INTERVAL_S = 120

_TODO_RE = re.compile(r"\b(TODO|FIXME|HACK|XXX|BUG)\b[:\s-]*(.{0,120})")
_SIGNAL_LINE_RE = re.compile(
    r"\b(ERROR|FAIL(?:ED|URE|ING)?|CRITICAL|Exception|Traceback|Caveat|Limitation|UNRESOLVED|BLOCKED)\b",
    re.I,
)
_SIGNAL_DOC_NAMES = frozenset(
    {"audit.md", "implementation_report.md", "notes.md", "todo.md", "var_report.json"}
)

_STOPWORDS: frozenset[str] = frozenset(
    {
        "a",
        "an",
        "and",
        "are",
        "at",
        "be",
        "between",
        "by",
        "can",
        "current",
        "currently",
        "do",
        "does",
        "for",
        "from",
        "give",
        "has",
        "have",
        "how",
        "i",
        "in",
        "is",
        "it",
        "its",
        "me",
        "my",
        "now",
        "of",
        "on",
        "or",
        "please",
        "right",
        "show",
        "state",
        "tell",
        "that",
        "the",
        "their",
        "there",
        "this",
        "to",
        "ultron",
        "up",
        "was",
        "what",
        "whats",
        "where",
        "which",
        "with",
        "wrong",
    }
)

_GENERAL_PROJECT_QUERY_RE = re.compile(
    r"\b(?:my\s+(?:projects?|repos?|repositories)|all\s+projects?|across\s+projects?|"
    r"active\s+repos?|project\s+status|ci\s+status|open\s+issues?)\b",
    re.I,
)

# Write-capable classic GitHub OAuth scopes rejected as defense in depth.
_REJECTED_GITHUB_SCOPES: frozenset[str] = frozenset(
    {"repo", "public_repo", "delete_repo", "workflow", "gist"}
)


@dataclass(frozen=True)
class ProjectSpec:
    """Static definition of a confirmed local repository to index read-only."""

    project_id: str
    root: Path
    github_repo: str = ""
    aliases: tuple[str, ...] = ()
    include_worktrees: bool = True
    git_subpath_hint: tuple[str, ...] = ()
    git_tracked_only: bool = False


def _load_projects_config(
    config_path: Optional[Path] = None,
) -> tuple[tuple[ProjectSpec, ...], tuple[Path, ...]]:
    """Load local project specs from ``~/.openjarvis/projects.json`` (safe empty fallback)."""
    raw_env = os.environ.get("ULTRON_PROJECTS_CONFIG", "").strip()
    path = config_path or (
        Path(raw_env).expanduser() if raw_env else DEFAULT_PROJECTS_CONFIG_PATH
    )
    if not path.is_file():
        return (), (_CODEX_WORKTREES_ROOT,)
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        logger.warning("Could not read local projects config %s: %s", path, exc)
        return (), (_CODEX_WORKTREES_ROOT,)

    raw_items = payload.get("projects", []) if isinstance(payload, dict) else payload
    if not isinstance(raw_items, list):
        return (), (_CODEX_WORKTREES_ROOT,)

    specs: list[ProjectSpec] = []
    parents: list[Path] = [_CODEX_WORKTREES_ROOT]
    if isinstance(payload, dict):
        for p in payload.get("allowed_worktree_parents", []) or []:
            if isinstance(p, str) and p.strip():
                parents.append(Path(p).expanduser())

    for item in raw_items:
        if not isinstance(item, dict):
            continue
        pid = str(item.get("project_id") or "").strip()
        root_str = str(item.get("root") or "").strip()
        if not pid or not root_str:
            continue
        root_path = Path(root_str).expanduser()
        aliases = tuple(
            str(a).strip() for a in (item.get("aliases") or ()) if str(a).strip()
        )
        subpath_hint = tuple(
            str(h).strip() for h in (item.get("git_subpath_hint") or ()) if str(h).strip()
        )
        specs.append(
            ProjectSpec(
                project_id=pid,
                root=root_path,
                github_repo=str(item.get("github_repo") or "").strip(),
                aliases=aliases,
                include_worktrees=bool(item.get("include_worktrees", True)),
                git_subpath_hint=subpath_hint,
                git_tracked_only=bool(item.get("git_tracked_only", False)),
            )
        )
        if root_path.parent not in parents:
            parents.append(root_path.parent)

    return tuple(specs), tuple(parents)


def load_configured_projects(
    config_path: Optional[Path] = None,
) -> tuple[ProjectSpec, ...]:
    """Return configured local projects from ``~/.openjarvis/projects.json`` (or empty tuple)."""
    specs, _ = _load_projects_config(config_path)
    return specs


CONFIRMED_PROJECTS, _ALLOWED_WORKTREE_PARENTS = _load_projects_config()

# Survive importlib.reload() triggered by connectors_router._ensure_connectors_registered().
_RUNTIME_STATE: dict[str, Any] = globals().get("_RUNTIME_STATE") or {
    "github_cache": {},  # repo -> (fetched_at_monotonic, dict)
    "token_scope_cache": {},  # sha256(token) -> (allowed, reason)
    "worktree_cache": {},  # project_id -> list[Path]
    "daemon": None,
    "status": {
        "syncing": False,
        "last_sync": None,
        "last_sync_ms": 0.0,
        "last_error": None,
        "last_chunks_written": 0,
        "sync_count": 0,
        "last_trigger": "",
    },
    "status_lock": threading.Lock(),
    "sync_lock": threading.Lock(),
}


# ---------------------------------------------------------------------------
# Guardrails & Path Discovery
# ---------------------------------------------------------------------------


def _validate_project_spec(spec: ProjectSpec) -> ProjectSpec:
    """Reject deferred repositories and force git_tracked_only on volume roots."""
    pid_low = spec.project_id.strip().lower()
    name_low = spec.root.name.strip().lower()
    if pid_low in _DEFERRED_PROJECT_NAMES or name_low in _DEFERRED_PROJECT_NAMES:
        raise ValueError(
            f"Project '{spec.project_id}' ({spec.root}) is deferred/excluded and cannot be indexed."
        )
    try:
        resolved = spec.root.resolve(strict=False)
    except OSError:
        resolved = spec.root
    if resolved.parent == Path("/Volumes") and not spec.git_tracked_only:
        logger.warning(
            "Forcing git_tracked_only=True on volume root %s (never os.walk wholesale)",
            resolved,
        )
        return ProjectSpec(
            project_id=spec.project_id,
            root=spec.root,
            github_repo=spec.github_repo,
            aliases=spec.aliases,
            include_worktrees=spec.include_worktrees,
            git_subpath_hint=spec.git_subpath_hint,
            git_tracked_only=True,
        )
    return spec


def _is_under_allowed_worktree_parent(path: Path) -> bool:
    try:
        resolved = path.resolve(strict=False)
    except OSError:
        return False
    for parent in _ALLOWED_WORKTREE_PARENTS:
        canon_parent = parent.resolve(strict=False)
        if resolved == canon_parent or canon_parent in resolved.parents:
            return True
    return False


def _is_pruned_dir(name: str) -> bool:
    if name == ".github":
        return False
    if name.startswith("."):
        return True
    if name in _SKIP_DIRS:
        return True
    if name == "build" or name.startswith(("build-", "cmake-build-")):
        return True
    return False


def _is_allowed_file(path: Path) -> bool:
    name = path.name
    if name in _EXCLUDED_FILENAMES:
        return False
    if name not in _ALLOWED_FILENAMES and path.suffix.lower() not in _ALLOWED_EXTS:
        return False
    if is_sensitive_file(path):
        return False
    try:
        size = path.stat().st_size
    except OSError:
        return False
    limit = _MAX_JSON_BYTES if path.suffix.lower() == ".json" else _MAX_FILE_BYTES
    return 0 < size <= limit


def _git_run(
    cwd: Path, args: Sequence[str], *, timeout: float = 5.0
) -> tuple[bool, str]:
    try:
        r = subprocess.run(
            ["git", "-C", str(cwd), *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        if r.returncode == 0:
            return True, r.stdout
        return False, (r.stderr or r.stdout).strip()
    except (OSError, subprocess.TimeoutExpired) as exc:
        return False, str(exc)


def _discover_worktrees(spec: ProjectSpec) -> list[tuple[str, Path, str, str]]:
    """Return active on-disk secondary worktrees as ``(label, path, branch, head)``."""
    if not spec.include_worktrees or not spec.root.is_dir():
        return []
    ok, out = _git_run(spec.root, ["worktree", "list", "--porcelain"])
    if not ok:
        return []
    try:
        main_canon = spec.root.resolve(strict=False)
    except OSError:
        main_canon = spec.root

    entries: list[tuple[str, Path, str, str]] = []
    cur_path: Optional[Path] = None
    cur_head = ""
    cur_branch = "detached"

    def _flush() -> None:
        nonlocal cur_path, cur_head, cur_branch
        if cur_path is None:
            return
        try:
            canon = cur_path.resolve(strict=False)
        except OSError:
            canon = cur_path
        if (
            canon != main_canon
            and cur_path.is_dir()
            and _is_under_allowed_worktree_parent(cur_path)
        ):
            if cur_path.name in (spec.project_id, spec.root.name):
                label = cur_path.parent.name or cur_path.name
            else:
                label = cur_path.name
            safe_label = re.sub(r"[^A-Za-z0-9._-]+", "-", label).strip("-") or "wt"
            entries.append((safe_label, cur_path, cur_branch, cur_head[:7]))
        cur_path = None
        cur_head = ""
        cur_branch = "detached"

    for line in out.splitlines():
        if not line.strip():
            _flush()
            continue
        if line.startswith("worktree "):
            cur_path = Path(line[9:].strip())
        elif line.startswith("HEAD "):
            cur_head = line[5:].strip()
        elif line.startswith("branch "):
            raw_ref = line[7:].strip()
            cur_branch = raw_ref.removeprefix("refs/heads/")
    _flush()

    _RUNTIME_STATE["worktree_cache"][spec.project_id] = [p for _, p, _, _ in entries]
    return entries


def confirmed_read_only_roots(
    projects: Sequence[ProjectSpec] = CONFIRMED_PROJECTS,
) -> list[Path]:
    """Return existing canonical read-only roots for confirmed projects & active worktrees."""
    seen: set[Path] = set()
    roots: list[Path] = []

    def _add(p: Path) -> None:
        try:
            canon = p.resolve(strict=False)
        except OSError:
            canon = p
        if canon not in seen and canon.exists():
            seen.add(canon)
            roots.append(canon)

    for raw_spec in projects:
        try:
            spec = _validate_project_spec(raw_spec)
        except ValueError:
            continue
        if spec.root.is_dir():
            _add(spec.root)
            if spec.include_worktrees:
                cached = _RUNTIME_STATE["worktree_cache"].get(spec.project_id)
                if cached is not None:
                    for wt in cached:
                        if wt.is_dir() and _is_under_allowed_worktree_parent(wt):
                            _add(wt)
                elif _CODEX_WORKTREES_ROOT.is_dir() and spec.project_id == "md_platform":
                    # Avoid spawning git subprocesses on every path check; pick up
                    # known codex worktrees until the first sync populates the cache.
                    for child in _CODEX_WORKTREES_ROOT.glob(f"*/{spec.project_id}"):
                        if child.is_dir():
                            _add(child)
                    for child in _CODEX_WORKTREES_ROOT.glob(f"*/{spec.root.name}"):
                        if child.is_dir():
                            _add(child)

    extra = os.environ.get("ULTRON_READONLY_DIRS", "").strip()
    if extra:
        for item in extra.split(":"):
            if item.strip():
                _add(Path(item.strip()).expanduser())
    return roots


# ---------------------------------------------------------------------------
# Zero-Subprocess .git/HEAD & Refs Watcher Fingerprints
# ---------------------------------------------------------------------------


def _resolve_git_dir(repo_root: Path) -> Optional[Path]:
    dot_git = repo_root / ".git"
    if dot_git.is_dir():
        return dot_git
    if dot_git.is_file():
        try:
            text = dot_git.read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            return None
        if text.startswith("gitdir:"):
            raw = text[7:].strip()
            p = Path(raw)
            return p if p.is_absolute() else (repo_root / p).resolve(strict=False)
    return None


def _find_enclosing_git_dir(path: Path) -> Optional[Path]:
    cur = path
    for _ in range(5):
        gd = _resolve_git_dir(cur)
        if gd is not None:
            return gd
        if cur.parent == cur:
            break
        cur = cur.parent
    return None


def _stat_sig(path: Path) -> str:
    try:
        st = path.stat()
        return f"{st.st_mtime_ns}:{st.st_size}"
    except OSError:
        return "missing"


def _gitdir_head_sig(git_dir: Path) -> str:
    head_file = git_dir / "HEAD"
    try:
        head_text = head_file.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return "nohead"

    common_dir = git_dir
    commondir_file = git_dir / "commondir"
    if commondir_file.is_file():
        try:
            rel = commondir_file.read_text(encoding="utf-8", errors="replace").strip()
            if rel:
                cand = Path(rel)
                common_dir = (
                    cand if cand.is_absolute() else (git_dir / cand).resolve(strict=False)
                )
        except OSError:
            pass

    ref_sig = ""
    if head_text.startswith("ref:"):
        ref_rel = head_text[4:].strip()
        ref_sig = _stat_sig(common_dir / ref_rel)
        if ref_sig == "missing":
            ref_sig = _stat_sig(git_dir / ref_rel)
    packed_sig = _stat_sig(common_dir / "packed-refs")
    return f"{head_text}|{ref_sig}|{packed_sig}"


def compute_git_watch_fingerprints(
    projects: Sequence[ProjectSpec] = CONFIRMED_PROJECTS,
) -> dict[str, str]:
    """Compute lightweight ``.git/HEAD`` + ref fingerprints with zero subprocesses."""
    out: dict[str, str] = {}
    for raw_spec in projects:
        try:
            spec = _validate_project_spec(raw_spec)
        except ValueError:
            continue
        if not spec.root.is_dir():
            out[spec.project_id] = "missing"
            continue
        parts: list[str] = []
        gd = _resolve_git_dir(spec.root)
        if gd is None and not spec.include_worktrees:
            gd = _find_enclosing_git_dir(spec.root)
        parts.append(f"main={_gitdir_head_sig(gd) if gd else 'nogit'}")
        if spec.include_worktrees:
            for wt in sorted(
                _RUNTIME_STATE["worktree_cache"].get(spec.project_id, ()),
                key=lambda p: str(p),
            ):
                wt_gd = _resolve_git_dir(wt)
                parts.append(f"wt:{wt.name}={_gitdir_head_sig(wt_gd) if wt_gd else 'nogit'}")
        out[spec.project_id] = ";".join(parts)
    return out


# ---------------------------------------------------------------------------
# Read-Only GitHub REST API Client (with Scope Guard)
# ---------------------------------------------------------------------------


def validate_readonly_github_token(scopes_header: str) -> tuple[bool, str]:
    """Verify a classic GitHub token exposes no write-capable scopes.

    Returns ``(is_safe_readonly, reason)``. An empty header (fine-grained
    read-only or unauthenticated public access) is treated as allowed only
    when callers explicitly know it is read-only; classic write scopes
    (``repo``, ``public_repo``, ``delete_repo``, ``workflow``, ``gist``,
    ``write:*``, ``admin:*``) are strictly rejected.
    """
    raw = (scopes_header or "").strip()
    if not raw:
        return True, "no classic OAuth scopes reported"
    scopes = [s.strip().lower() for s in raw.split(",") if s.strip()]
    bad = [
        s
        for s in scopes
        if s in _REJECTED_GITHUB_SCOPES
        or s.startswith("write:")
        or s.startswith("admin:")
    ]
    if bad:
        return False, f"rejected write-capable GitHub scopes: {', '.join(bad)}"
    return True, f"read-only scopes ok: {', '.join(scopes)}"


def _load_candidate_github_token() -> str:
    env_tok = os.environ.get("ULTRON_GITHUB_READ_TOKEN", "").strip()
    if env_tok:
        return env_tok
    for path in (DEFAULT_RO_GITHUB_TOKEN_PATH, DEFAULT_GITHUB_TOKEN_PATH):
        if path.is_file():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                tok = str(data.get("token") or "").strip()
                if tok:
                    return tok
            except (OSError, ValueError, TypeError):
                continue
    return ""


def _resolve_readonly_headers(client: httpx.Client) -> dict[str, str]:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "Ultron-LocalProjects/1.0",
    }
    token = _load_candidate_github_token()
    if not token:
        return headers
    tok_key = hashlib.sha256(token.encode("utf-8")).hexdigest()[:16]
    cached = _RUNTIME_STATE["token_scope_cache"].get(tok_key)
    if cached is None:
        try:
            resp = client.get(
                "https://api.github.com/rate_limit",
                headers={**headers, "Authorization": f"Bearer {token}"},
            )
            scopes = resp.headers.get("X-OAuth-Scopes", "")
            ok, reason = validate_readonly_github_token(scopes)
            if not ok:
                logger.warning(
                    "GitHub token declined for project awareness (%s); falling back to unauthenticated read-only API.",
                    reason,
                )
            cached = (ok, reason)
        except httpx.HTTPError as exc:
            cached = (False, f"scope check failed: {exc}")
        _RUNTIME_STATE["token_scope_cache"][tok_key] = cached
    if cached[0]:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def fetch_github_repo_signals(
    github_repo: str, *, force: bool = False
) -> dict[str, Any]:
    """Fetch read-only repo metadata, open issues, and latest Actions runs (120s cache)."""
    repo = (github_repo or "").strip().strip("/")
    if not repo:
        return {}
    now = time.monotonic()
    cache = _RUNTIME_STATE["github_cache"]
    hit = cache.get(repo)
    if not force and hit and (now - hit[0]) < _GITHUB_CACHE_TTL_S:
        return hit[1]

    result: dict[str, Any] = {"requested_repo": repo, "full_name": repo}
    try:
        with httpx.Client(follow_redirects=True, timeout=6.0) as client:
            headers = _resolve_readonly_headers(client)
            r_meta = client.get(
                f"https://api.github.com/repos/{repo}", headers=headers
            )
            if r_meta.status_code == 200:
                meta = r_meta.json()
                result["full_name"] = meta.get("full_name") or repo
                result["default_branch"] = meta.get("default_branch") or ""
                result["open_issues_count"] = meta.get("open_issues_count", 0)
                result["private"] = bool(meta.get("private", False))
            else:
                result["error"] = f"repo HTTP {r_meta.status_code}"

            target_repo = result["full_name"]
            r_issues = client.get(
                f"https://api.github.com/repos/{target_repo}/issues",
                headers=headers,
                params={"state": "open", "per_page": "5"},
            )
            if r_issues.status_code == 200 and isinstance(r_issues.json(), list):
                issues = []
                for it in r_issues.json():
                    issues.append(
                        {
                            "number": it.get("number"),
                            "title": str(it.get("title") or "")[:100],
                            "is_pr": "pull_request" in it,
                            "updated_at": str(it.get("updated_at") or "")[:10],
                        }
                    )
                result["open_issues"] = issues

            r_runs = client.get(
                f"https://api.github.com/repos/{target_repo}/actions/runs",
                headers=headers,
                params={"per_page": "3"},
            )
            if r_runs.status_code == 200:
                runs = []
                for run in (r_runs.json().get("workflow_runs") or [])[:3]:
                    runs.append(
                        {
                            "name": str(run.get("name") or "")[:60],
                            "branch": str(run.get("head_branch") or "")[:50],
                            "status": str(run.get("status") or ""),
                            "conclusion": str(run.get("conclusion") or "pending"),
                            "updated_at": str(run.get("updated_at") or "")[:10],
                        }
                    )
                result["ci_runs"] = runs
    except Exception as exc:  # noqa: BLE001
        result["error"] = str(exc)

    cache[repo] = (now, result)
    return result


# ---------------------------------------------------------------------------
# File Walking & Hashing
# ---------------------------------------------------------------------------


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _iter_project_files(spec: ProjectSpec, root: Path) -> list[tuple[str, Path]]:
    """List filtered ``(rel_path_posix, abs_path)`` files in *root*."""
    results: list[tuple[str, Path]] = []
    if spec.git_tracked_only:
        ok, out = _git_run(root, ["ls-files"])
        if not ok:
            return []
        for raw_rel in out.splitlines():
            rel_str = raw_rel.strip()
            if not rel_str:
                continue
            rel = Path(rel_str)
            if any(_is_pruned_dir(part) for part in rel.parts[:-1]):
                continue
            fpath = root / rel
            if fpath.is_file() and _is_allowed_file(fpath):
                results.append((rel.as_posix(), fpath))
        return results

    for cur_root, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if not _is_pruned_dir(d))
        base = Path(cur_root)
        for filename in sorted(files):
            fpath = base / filename
            if not fpath.is_file() or not _is_allowed_file(fpath):
                continue
            rel_posix = fpath.relative_to(root).as_posix()
            results.append((rel_posix, fpath))
    return results


# ---------------------------------------------------------------------------
# Signal Extraction & Digest Building
# ---------------------------------------------------------------------------


def _extract_todos(files: Sequence[tuple[str, Path]], cap: int = 15) -> list[str]:
    hits: list[str] = []
    for rel, path in files:
        if path.suffix.lower() not in {
            ".py",
            ".rs",
            ".cpp",
            ".cc",
            ".h",
            ".hpp",
            ".ts",
            ".tsx",
            ".js",
            ".jsx",
            ".md",
        }:
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for lineno, line in enumerate(text.splitlines(), start=1):
            m = _TODO_RE.search(line)
            if m:
                snippet = re.sub(r"\s+", " ", line.strip())[:140]
                hits.append(f"{rel}:{lineno}: {snippet}")
                if len(hits) >= cap:
                    return hits
    return hits


def _extract_error_signals(
    root: Path, files: Sequence[tuple[str, Path]], cap: int = 10
) -> list[str]:
    signals: list[str] = []
    for rel, path in files:
        low = path.name.lower()
        is_log = path.suffix.lower() == ".log"
        if not (low in _SIGNAL_DOC_NAMES or is_log):
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if low == "var_report.json":
            try:
                data = json.loads(text)
                parts = []
                for k in (
                    "portfolio_value",
                    "var_95",
                    "var_99",
                    "method",
                    "observations",
                    "as_of",
                ):
                    if k in data:
                        parts.append(f"{k}={data[k]}")
                if parts:
                    signals.append(f"{rel}: {', '.join(parts)}")
            except ValueError:
                pass
            continue
        for lineno, line in enumerate(text.splitlines(), start=1):
            s = line.strip()
            if not s or len(s) < 8:
                continue
            if _SIGNAL_LINE_RE.search(s):
                signals.append(f"{rel}:{lineno}: {s[:140]}")
                if len(signals) >= cap:
                    return signals
    # Also scan top-level small .log files not already included
    if len(signals) < cap and root.is_dir():
        for log_path in sorted(root.glob("*.log")):
            try:
                if log_path.stat().st_size > _MAX_FILE_BYTES:
                    continue
                text = log_path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            for lineno, line in enumerate(text.splitlines(), start=1):
                if _SIGNAL_LINE_RE.search(line):
                    signals.append(f"{log_path.name}:{lineno}: {line.strip()[:140]}")
                    if len(signals) >= cap:
                        return signals
    return signals


def _git_context_summary(spec: ProjectSpec) -> dict[str, Any]:
    """Gather concise branch, recent commit, and diff-stat summary for *spec*."""
    info: dict[str, Any] = {
        "branch": "unknown",
        "head": "",
        "head_date": "",
        "recent_commits": [],
        "status_summary": "clean",
        "diff_stat": "",
    }
    git_cwd = spec.root
    if spec.git_subpath_hint:
        ok_top, top_out = _git_run(spec.root, ["rev-parse", "--show-toplevel"])
        if ok_top and top_out.strip():
            git_cwd = Path(top_out.strip())
    pathspec = ["--", *spec.git_subpath_hint] if spec.git_subpath_hint else []

    ok_b, b_out = _git_run(git_cwd, ["rev-parse", "--abbrev-ref", "HEAD"])
    if ok_b:
        info["branch"] = b_out.strip()
    ok_h, h_out = _git_run(
        git_cwd, ["log", "-n", "1", "--format=%h %ci", *pathspec]
    )
    if ok_h and h_out.strip():
        toks = h_out.strip().split(" ", 1)
        info["head"] = toks[0]
        info["head_date"] = toks[1] if len(toks) > 1 else ""
    ok_log, log_out = _git_run(
        git_cwd, ["log", "-n", "5", "--format=%h %ci %s", *pathspec]
    )
    if ok_log:
        info["recent_commits"] = [ln.strip() for ln in log_out.splitlines() if ln.strip()]

    ok_st, st_out = _git_run(git_cwd, ["status", "--porcelain", *pathspec])
    if ok_st:
        lines = [ln for ln in st_out.splitlines() if ln.strip()]
        if lines:
            modified = sum(1 for ln in lines if "M" in ln[:2])
            deleted = sum(1 for ln in lines if "D" in ln[:2])
            added = sum(1 for ln in lines if "A" in ln[:2])
            untracked = sum(1 for ln in lines if ln.startswith("??"))
            top_paths = [ln[3:].strip() for ln in lines[:3]]
            info["status_summary"] = (
                f"{len(lines)} changed (M={modified}, A={added}, D={deleted}, ??={untracked}); "
                f"sample: {', '.join(top_paths)}"
            )
    ok_diff, diff_out = _git_run(git_cwd, ["diff", "--shortstat", *pathspec])
    if ok_diff and diff_out.strip():
        info["diff_stat"] = diff_out.strip()
    return info


def _extract_dependencies_and_modules(
    root: Path, files: Sequence[tuple[str, Path]]
) -> str:
    """Return a compact 1-line summary of repo dependencies and key source modules."""
    deps: list[str] = []
    by_name = {Path(rel).name.lower(): path for rel, path in files}

    if (req := by_name.get("requirements.txt")) is not None:
        try:
            for line in req.read_text(encoding="utf-8", errors="replace").splitlines():
                s = line.strip()
                if not s or s.startswith("#") or s.startswith("-"):
                    continue
                pkg = re.split(r"[<>=!~;\[\s]", s, maxsplit=1)[0].strip()
                if pkg and pkg not in deps:
                    deps.append(pkg)
        except OSError:
            pass
    if (pyp := by_name.get("pyproject.toml")) is not None and len(deps) < 10:
        try:
            text = pyp.read_text(encoding="utf-8", errors="replace")
            for m in re.finditer(r'"([A-Za-z0-9_.-]+)(?:[><=!~\[][^"]*)?"', text):
                pkg = m.group(1)
                if pkg not in deps and "." not in pkg and len(pkg) >= 2:
                    deps.append(pkg)
                if len(deps) >= 10:
                    break
        except OSError:
            pass
    if (pkg_json := by_name.get("package.json")) is not None and len(deps) < 10:
        try:
            data = json.loads(pkg_json.read_text(encoding="utf-8", errors="replace"))
            for k in list((data.get("dependencies") or {}).keys())[:10]:
                if k not in deps:
                    deps.append(k)
        except (OSError, ValueError):
            pass
    if (cargo := by_name.get("cargo.toml")) is not None and len(deps) < 10:
        try:
            in_deps = False
            for line in cargo.read_text(encoding="utf-8", errors="replace").splitlines():
                s = line.strip()
                if s.startswith("["):
                    in_deps = s == "[dependencies]"
                    continue
                if in_deps and "=" in s and not s.startswith("#"):
                    name = s.split("=", 1)[0].strip()
                    if name and name not in deps:
                        deps.append(name)
        except OSError:
            pass
    if (cmake := by_name.get("cmakelists.txt")) is not None and len(deps) < 10:
        try:
            text = cmake.read_text(encoding="utf-8", errors="replace")
            for m in re.finditer(r"find_package\s*\(\s*([A-Za-z0-9_]+)", text, re.I):
                pkg = m.group(1)
                if pkg not in deps:
                    deps.append(pkg)
        except OSError:
            pass

    key_mods: list[str] = []
    for rel, path in files:
        if path.suffix.lower() not in {".py", ".hpp", ".cpp", ".rs", ".h"}:
            continue
        low_rel = rel.lower()
        name = path.name
        if (
            name == "__init__.py"
            or name.startswith("test_")
            or low_rel.startswith("tests/")
            or "/tests/" in low_rel
        ):
            continue
        key_mods.append(rel)
    key_mods.sort(key=lambda r: (r.count("/"), r))

    parts: list[str] = []
    if deps:
        parts.append(f"Dependencies: {', '.join(deps[:10])}")
    if key_mods:
        parts.append(f"Key modules: {', '.join(key_mods[:8])}")
    return " | ".join(parts)


def _is_non_test_source(rel: str) -> bool:
    p = Path(rel)
    low = rel.lower()
    if low.startswith("tests/") or "/tests/" in low or p.name.startswith("test_"):
        return False
    return p.suffix.lower() in {".py", ".hpp", ".cpp", ".cc", ".c", ".h", ".rs", ".ts", ".tsx"}


def _build_project_digest_doc(
    spec: ProjectSpec,
    files: Sequence[tuple[str, Path]],
    worktree_info: Sequence[dict[str, Any]],
    *,
    fetch_github: bool,
) -> Document:
    git_info = _git_context_summary(spec)
    gh = fetch_github_repo_signals(spec.github_repo) if fetch_github and spec.github_repo else {}
    deps_and_mods = _extract_dependencies_and_modules(spec.root, files)

    dated: list[tuple[float, str]] = []
    for rel, path in files:
        try:
            dated.append((path.stat().st_mtime, rel))
        except OSError:
            continue
    dated.sort(reverse=True)
    recent_files = [
        f"{datetime.fromtimestamp(ts, tz=timezone.utc).strftime('%Y-%m-%d')} {rel}"
        for ts, rel in dated[:6]
    ]

    todos = _extract_todos(files, cap=5)
    signals = _extract_error_signals(spec.root, files, cap=5)

    lines: list[str] = [
        f"# Project Digest: {spec.project_id}",
        f"Root: {spec.root} ({len(files)} files)",
    ]
    if gh.get("full_name"):
        redir = (
            f" (redirected from {spec.github_repo})"
            if gh.get("requested_repo") and gh["full_name"].lower() != gh["requested_repo"].lower()
            else ""
        )
        lines.append(f"GitHub: {gh['full_name']}{redir}")
    if deps_and_mods:
        lines.append(deps_and_mods)

    lines.append(
        f"Git: branch={git_info['branch']} | HEAD={git_info['head'] or 'n/a'} ({git_info['head_date'] or 'n/a'})"
    )
    for c in git_info["recent_commits"][:2]:
        lines.append(f"  commit: {c}")
    lines.append(f"Working tree: {git_info['status_summary']}")

    if gh:
        open_issues = gh.get("open_issues") or []
        ci_runs = gh.get("ci_runs") or []
        gh_line = f"GitHub CI & Issues: open_issues={gh.get('open_issues_count', len(open_issues))}"
        if gh.get("error"):
            gh_line += f" (note: {gh['error']})"
        lines.append(gh_line)
        for it in open_issues[:3]:
            kind = "PR" if it.get("is_pr") else "Issue"
            lines.append(f"  {kind} #{it['number']}: {it['title']} ({it['updated_at']})")
        if ci_runs:
            for r in ci_runs[:2]:
                lines.append(
                    f"  CI {r['name']} [{r['branch']}]: {r['status']} / {r['conclusion']} ({r['updated_at']})"
                )
        else:
            lines.append("  CI: none reported")

    active_wts = [wt for wt in worktree_info if wt.get("delta_files")]
    if active_wts:
        lines.append("Active Worktrees:")
        for wt in active_wts:
            sorted_deltas = sorted(
                wt["delta_files"],
                key=lambda r: (0 if _is_non_test_source(r) else 1, r),
            )
            delta_preview = ", ".join(sorted_deltas[:3])
            lines.append(
                f"  - {wt['label']} ({wt['branch']} @ {wt['head']}): "
                f"{len(wt['delta_files'])} delta(s) [{delta_preview}]"
            )

    sig_items = [*todos[:5], *signals[:5]]
    if sig_items:
        lines.append("Signals (TODO / Audit / Errors):")
        for sg in sig_items:
            lines.append(f"  - {sg}")

    if recent_files:
        lines.append("Recent files: " + ", ".join(recent_files))

    return Document(
        doc_id=f"{SOURCE_NAME}:{spec.project_id}:__digest__",
        source=SOURCE_NAME,
        doc_type="project_digest",
        content="\n".join(lines),
        title=f"{spec.project_id} — Live Project Status & Signals",
        timestamp=datetime.now(timezone.utc),
        url=f"file://{spec.root}",
        metadata={
            "project_id": spec.project_id,
            "kind": "digest",
            "root": str(spec.root),
            "branch": git_info["branch"],
            "head": git_info["head"],
            "github_repo": gh.get("full_name", spec.github_repo),
        },
    )


# ---------------------------------------------------------------------------
# Connector Implementation
# ---------------------------------------------------------------------------


@ConnectorRegistry.register(CONNECTOR_ID)
class LocalProjectsConnector(BaseConnector):
    """Read-only connector indexing the 4 confirmed local project repos."""

    connector_id = CONNECTOR_ID
    display_name = "Local Projects (Read-Only)"
    auth_type = "filesystem"
    indexed_sources = (SOURCE_NAME,)

    def __init__(
        self,
        *,
        projects: Optional[Sequence[ProjectSpec]] = None,
        state_path: Optional[Path] = DEFAULT_STATE_PATH,
        fetch_github: bool = True,
        store_for_prune: Optional[KnowledgeStore] = None,
    ) -> None:
        raw_list = projects if projects is not None else CONFIRMED_PROJECTS
        self._projects: tuple[ProjectSpec, ...] = tuple(
            _validate_project_spec(p) for p in raw_list
        )
        self._state_path = state_path
        self._fetch_github = fetch_github
        self._store_for_prune = store_for_prune
        self._connected = any(p.root.is_dir() for p in self._projects)
        self._items_synced = 0
        self._items_total = 0
        self._last_sync: Optional[datetime] = None
        self._memory_state: dict[str, Any] = {}

    def _load_state(self) -> dict[str, Any]:
        if self._state_path is None:
            return dict(self._memory_state)
        try:
            return json.loads(self._state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError, TypeError):
            return {}

    def _save_state(self, state: dict[str, Any]) -> None:
        if self._state_path is None:
            self._memory_state = dict(state)
            return
        try:
            self._state_path.parent.mkdir(parents=True, exist_ok=True)
            self._state_path.write_text(json.dumps(state, indent=2), encoding="utf-8")
        except OSError as exc:
            logger.debug("Could not persist local_projects state: %s", exc)

    def _prune_deleted(self, deleted_doc_ids: Sequence[str]) -> None:
        if not deleted_doc_ids:
            return
        if self._store_for_prune is not None:
            for doc_id in deleted_doc_ids:
                self._store_for_prune.delete(doc_id)
            return
        if self._state_path is None:
            return
        try:
            with KnowledgeStore() as store:
                for doc_id in deleted_doc_ids:
                    store.delete(doc_id)
        except Exception as exc:  # noqa: BLE001
            logger.debug("Could not prune stale project docs: %s", exc)

    def is_connected(self) -> bool:
        return any(p.root.is_dir() for p in self._projects)

    def disconnect(self) -> None:
        self._connected = False
        self._items_synced = 0
        self._items_total = 0

    def sync(
        self,
        *,
        since: Optional[datetime] = None,
        cursor: Optional[str] = None,  # noqa: ARG002
    ) -> Iterator[Document]:
        prev_state = self._load_state()
        prev_heads: dict[str, str] = prev_state.get("heads", {})
        prev_docs_by_proj: dict[str, list[str]] = prev_state.get("doc_ids", {})

        new_heads: dict[str, str] = {}
        new_docs_by_proj: dict[str, list[str]] = {}
        synced = 0
        total_est = 0
        all_deleted: list[str] = []

        # Refresh active worktree cache before computing HEAD fingerprints.
        wt_map: dict[str, list[tuple[str, Path, str, str]]] = {}
        for spec in self._projects:
            wt_map[spec.project_id] = _discover_worktrees(spec)
        cur_fps = compute_git_watch_fingerprints(self._projects)

        for spec in self._projects:
            if not spec.root.is_dir():
                logger.debug("Skipping unmounted/missing project %s (%s)", spec.project_id, spec.root)
                if spec.project_id in prev_docs_by_proj:
                    new_docs_by_proj[spec.project_id] = prev_docs_by_proj[spec.project_id]
                continue

            head_fp = cur_fps.get(spec.project_id, "")
            new_heads[spec.project_id] = head_fp
            head_changed = prev_heads.get(spec.project_id) != head_fp

            files = _iter_project_files(spec, spec.root)
            seen_hashes_by_rel: dict[str, set[str]] = {}
            current_doc_ids: list[str] = [f"{SOURCE_NAME}:{spec.project_id}:__digest__"]

            for rel, fpath in files:
                doc_id = f"{SOURCE_NAME}:{spec.project_id}:{rel}"
                current_doc_ids.append(doc_id)
                total_est += 1
                try:
                    st = fpath.stat()
                    mtime = datetime.fromtimestamp(st.st_mtime, tz=timezone.utc)
                    # Hash main files only when we need to diff against worktrees.
                    if wt_map[spec.project_id]:
                        seen_hashes_by_rel.setdefault(rel, set()).add(
                            _sha256_file(fpath)
                        )
                    if since is not None and not head_changed and mtime < since:
                        continue
                    raw_text = fpath.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    continue
                header = f"# Project: {spec.project_id} | File: {rel}\n"
                yield Document(
                    doc_id=doc_id,
                    source=SOURCE_NAME,
                    doc_type="project_file",
                    content=header + raw_text,
                    title=f"{spec.project_id}:{rel}",
                    timestamp=mtime,
                    url=f"file://{fpath}",
                    metadata={
                        "project_id": spec.project_id,
                        "rel_path": rel,
                        "kind": "file",
                    },
                )
                synced += 1

            # Delta-only worktree indexing with three-dot merge-base filter and
            # cross-worktree hash deduplication (prevents duplicate origin/main copies).
            main_head = ""
            if wt_map[spec.project_id]:
                ok_mh, mh_out = _git_run(spec.root, ["rev-parse", "HEAD"])
                if ok_mh:
                    main_head = mh_out.strip()

            worktree_info: list[dict[str, Any]] = []
            for wt_label, wt_path, wt_branch, wt_head in wt_map[spec.project_id]:
                wt_files: list[tuple[str, Path]]
                used_diff = False
                if main_head:
                    ok_diff, diff_out = _git_run(
                        wt_path, ["diff", "--name-only", f"{main_head}...HEAD"]
                    )
                    if ok_diff:
                        used_diff = True
                        candidates: list[str] = [
                            ln.strip() for ln in diff_out.splitlines() if ln.strip()
                        ]
                        ok_st, st_out = _git_run(wt_path, ["status", "--porcelain"])
                        if ok_st:
                            for ln in st_out.splitlines():
                                if len(ln) >= 4:
                                    path_part = ln[3:].strip()
                                    if " -> " in path_part:
                                        path_part = path_part.split(" -> ", 1)[1].strip()
                                    if path_part:
                                        candidates.append(path_part)
                        wt_files = []
                        seen_rel: set[str] = set()
                        for raw_rel in candidates:
                            rel_obj = Path(raw_rel)
                            rel_posix = rel_obj.as_posix()
                            if rel_posix in seen_rel:
                                continue
                            seen_rel.add(rel_posix)
                            if any(_is_pruned_dir(part) for part in rel_obj.parts[:-1]):
                                continue
                            fpath = wt_path / rel_obj
                            if fpath.is_file() and _is_allowed_file(fpath):
                                wt_files.append((rel_posix, fpath))
                if not used_diff:
                    wt_files = _iter_project_files(spec, wt_path)

                delta_files: list[str] = []
                for rel, fpath in wt_files:
                    try:
                        wt_hash = _sha256_file(fpath)
                    except OSError:
                        continue
                    known = seen_hashes_by_rel.setdefault(rel, set())
                    if wt_hash in known:
                        continue
                    known.add(wt_hash)
                    delta_files.append(rel)
                    doc_id = f"{SOURCE_NAME}:{spec.project_id}@{wt_label}:{rel}"
                    current_doc_ids.append(doc_id)
                    total_est += 1
                    try:
                        mtime = datetime.fromtimestamp(
                            fpath.stat().st_mtime, tz=timezone.utc
                        )
                        if since is not None and not head_changed and mtime < since:
                            continue
                        raw_text = fpath.read_text(encoding="utf-8", errors="replace")
                    except OSError:
                        continue
                    header = (
                        f"# Project: {spec.project_id} (worktree {wt_label}, "
                        f"branch {wt_branch}) | File: {rel}\n"
                    )
                    yield Document(
                        doc_id=doc_id,
                        source=SOURCE_NAME,
                        doc_type="project_file",
                        content=header + raw_text,
                        title=f"{spec.project_id}@{wt_label}:{rel}",
                        timestamp=mtime,
                        url=f"file://{fpath}",
                        metadata={
                            "project_id": spec.project_id,
                            "worktree": wt_label,
                            "branch": wt_branch,
                            "rel_path": rel,
                            "kind": "worktree_delta",
                        },
                    )
                    synced += 1
                worktree_info.append(
                    {
                        "label": wt_label,
                        "path": str(wt_path),
                        "branch": wt_branch,
                        "head": wt_head,
                        "delta_files": delta_files,
                    }
                )

            # Always emit the live digest document (content_hash dedup skips unchanged).
            yield _build_project_digest_doc(
                spec, files, worktree_info, fetch_github=self._fetch_github
            )
            synced += 1
            total_est += 1

            old_ids = set(prev_docs_by_proj.get(spec.project_id, ()))
            removed = sorted(old_ids - set(current_doc_ids))
            all_deleted.extend(removed)
            new_docs_by_proj[spec.project_id] = current_doc_ids

        self._prune_deleted(all_deleted)
        self._save_state(
            {
                "heads": new_heads,
                "doc_ids": new_docs_by_proj,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }
        )
        self._items_total = total_est
        self._items_synced = synced
        self._last_sync = datetime.now(timezone.utc)

    def sync_status(self) -> SyncStatus:
        return SyncStatus(
            state="idle",
            items_synced=self._items_synced,
            items_total=self._items_total,
            last_sync=self._last_sync,
        )


# ---------------------------------------------------------------------------
# Background Daemon (.git/HEAD watcher + SyncScheduler)
# ---------------------------------------------------------------------------


class ProjectIndexDaemon:
    """Runs LocalProjectsConnector syncing strictly in background threads."""

    def __init__(
        self,
        *,
        projects: Sequence[ProjectSpec] = CONFIRMED_PROJECTS,
        scheduler_interval_s: int = _SCHEDULER_INTERVAL_S,
        watch_interval_s: float = _WATCH_INTERVAL_S,
        fetch_github: bool = True,
        db_path: str = "",
        state_db: str = "",
        state_path: Optional[Path] = DEFAULT_STATE_PATH,
    ) -> None:
        self._projects = tuple(projects)
        self._scheduler_interval_s = scheduler_interval_s
        self._watch_interval_s = watch_interval_s
        self._fetch_github = fetch_github
        self._db_path = db_path
        self._state_db = state_db
        self._state_path = state_path
        self._stop_event = threading.Event()
        self._watch_thread: Optional[threading.Thread] = None
        self._initial_thread: Optional[threading.Thread] = None
        self._scheduler = None
        self._last_fps: dict[str, str] = {}

    def sync_once(self, trigger: str = "manual") -> int:
        lock: threading.Lock = _RUNTIME_STATE["sync_lock"]
        if not lock.acquire(blocking=False):
            return 0
        t0 = time.perf_counter()
        with _RUNTIME_STATE["status_lock"]:
            _RUNTIME_STATE["status"]["syncing"] = True
            _RUNTIME_STATE["status"]["last_trigger"] = trigger
        try:
            from ultron.connectors.embeddings import default_embedder
            from ultron.connectors.pipeline import IngestionPipeline
            from ultron.connectors.sync_engine import SyncEngine

            with KnowledgeStore(db_path=self._db_path) as store:
                connector = LocalProjectsConnector(
                    projects=self._projects,
                    state_path=self._state_path,
                    fetch_github=self._fetch_github,
                    store_for_prune=store,
                )
                pipeline = IngestionPipeline(store=store, embedder=default_embedder())
                with SyncEngine(pipeline=pipeline, state_db=self._state_db) as engine:
                    written = engine.sync(connector, cancel_event=self._stop_event)
            elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)
            self._last_fps = compute_git_watch_fingerprints(self._projects)
            with _RUNTIME_STATE["status_lock"]:
                st = _RUNTIME_STATE["status"]
                st["syncing"] = False
                st["last_sync"] = datetime.now(timezone.utc).isoformat()
                st["last_sync_ms"] = elapsed_ms
                st["last_error"] = None
                st["last_chunks_written"] = written
                st["sync_count"] = int(st["sync_count"]) + 1
            logger.info(
                "local_projects sync (%s): %d chunks written in %.1f ms",
                trigger,
                written,
                elapsed_ms,
            )
            return written
        except Exception as exc:  # noqa: BLE001
            elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)
            with _RUNTIME_STATE["status_lock"]:
                st = _RUNTIME_STATE["status"]
                st["syncing"] = False
                st["last_sync_ms"] = elapsed_ms
                st["last_error"] = str(exc)
            logger.warning("local_projects sync (%s) failed: %s", trigger, exc)
            return 0
        finally:
            lock.release()

    def _scheduler_loop(self) -> None:
        """Use SyncScheduler pattern on the configured interval without holding open SQLite handles across threads."""
        while not self._stop_event.wait(timeout=self._scheduler_interval_s):
            self.sync_once(trigger="scheduler")

    def _watch_loop(self) -> None:
        next_sched = time.monotonic() + self._scheduler_interval_s
        while not self._stop_event.wait(timeout=self._watch_interval_s):
            now = time.monotonic()
            fps = compute_git_watch_fingerprints(self._projects)
            if self._last_fps and fps != self._last_fps:
                changed = [k for k, v in fps.items() if self._last_fps.get(k) != v]
                logger.info("Detected .git/HEAD change in %s; triggering sync", changed)
                self.sync_once(trigger=f"git_watch:{','.join(changed)}")
                next_sched = time.monotonic() + self._scheduler_interval_s
            elif now >= next_sched:
                self.sync_once(trigger="scheduler")
                next_sched = time.monotonic() + self._scheduler_interval_s

    def start(self) -> None:
        from ultron.connectors.pipeline import IngestionPipeline
        from ultron.connectors.scheduler import SyncScheduler
        from ultron.connectors.sync_engine import SyncEngine

        self._stop_event.clear()
        self._last_fps = compute_git_watch_fingerprints(self._projects)

        # Initial async sync immediately on startup (never blocks FastAPI boot).
        self._initial_thread = threading.Thread(
            target=self.sync_once,
            kwargs={"trigger": "startup"},
            daemon=True,
            name="local_projects_startup_sync",
        )
        self._initial_thread.start()

        # Also wire SyncScheduler cleanly via a lightweight proxy connector.
        daemon = self

        class _ScheduledConnector(LocalProjectsConnector):
            def sync(self, *, since=None, cursor=None):  # noqa: ARG002
                daemon.sync_once(trigger="scheduler")
                return iter(())

        with KnowledgeStore(db_path=self._db_path) as store:
            dummy_engine = SyncEngine(
                IngestionPipeline(store=store), state_db=self._state_db
            )
            sched = SyncScheduler(
                dummy_engine, interval_seconds=self._scheduler_interval_s
            )
            sched.add(
                _ScheduledConnector(
                    projects=self._projects,
                    state_path=None,
                    fetch_github=False,
                )
            )
            self._scheduler = (sched, dummy_engine)
            # We drive both scheduler interval and .git/HEAD watch from _watch_loop
            # so SQLite connections are never held open across threads.

        self._watch_thread = threading.Thread(
            target=self._watch_loop,
            daemon=True,
            name="local_projects_git_watch",
        )
        self._watch_thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._watch_thread is not None and self._watch_thread.is_alive():
            self._watch_thread.join(timeout=3.0)
        if self._initial_thread is not None and self._initial_thread.is_alive():
            self._initial_thread.join(timeout=3.0)
        if self._scheduler is not None:
            sched, engine = self._scheduler
            try:
                sched.stop()
            except Exception:
                pass
            try:
                engine.close()
            except Exception:
                pass
            self._scheduler = None


def start_project_indexing(app: Any = None, *, force: bool = False) -> Optional[ProjectIndexDaemon]:
    """Start the background LocalProjects indexing daemon (skipped under pytest)."""
    if os.environ.get("PYTEST_CURRENT_TEST") and not force:
        return None
    existing: Optional[ProjectIndexDaemon] = _RUNTIME_STATE.get("daemon")
    if existing is not None:
        if app is not None:
            app.state.project_index_daemon = existing
        return existing
    daemon = ProjectIndexDaemon()
    daemon.start()
    _RUNTIME_STATE["daemon"] = daemon
    if app is not None:
        app.state.project_index_daemon = daemon
    return daemon


def stop_project_indexing(app: Any = None) -> None:
    daemon: Optional[ProjectIndexDaemon] = _RUNTIME_STATE.pop("daemon", None)
    if daemon is None and app is not None:
        daemon = getattr(app.state, "project_index_daemon", None)
    if daemon is not None:
        daemon.stop()


def get_project_index_status(*, db_path: str = "") -> dict[str, Any]:
    """Return live status, per-project chunk counts, HEADs, and read-only roots."""
    with _RUNTIME_STATE["status_lock"]:
        status_snap = dict(_RUNTIME_STATE["status"])

    per_project: dict[str, dict[str, Any]] = {
        p.project_id: {
            "root": str(p.root),
            "exists": p.root.is_dir(),
            "chunks": 0,
            "file_chunks": 0,
            "digest_chunks": 0,
            "github_repo": p.github_repo,
        }
        for p in CONFIRMED_PROJECTS
    }
    total_chunks = 0
    try:
        with KnowledgeStore(db_path=db_path) as store:
            rows = store._conn.execute(
                "SELECT doc_id, doc_type, COUNT(*) AS cnt "
                "FROM knowledge_chunks "
                "WHERE source = ? AND deleted_at IS NULL "
                "GROUP BY doc_id, doc_type",
                (SOURCE_NAME,),
            ).fetchall()
            for r in rows:
                cnt = int(r["cnt"])
                total_chunks += cnt
                doc_id = str(r["doc_id"] or "")
                prefix = f"{SOURCE_NAME}:"
                rest = doc_id[len(prefix) :] if doc_id.startswith(prefix) else doc_id
                proj_part = rest.split(":", 1)[0].split("@", 1)[0]
                if proj_part not in per_project:
                    per_project[proj_part] = {
                        "root": "",
                        "exists": False,
                        "chunks": 0,
                        "file_chunks": 0,
                        "digest_chunks": 0,
                        "github_repo": "",
                    }
                per_project[proj_part]["chunks"] += cnt
                if r["doc_type"] == "project_digest":
                    per_project[proj_part]["digest_chunks"] += cnt
                else:
                    per_project[proj_part]["file_chunks"] += cnt
    except Exception as exc:  # noqa: BLE001
        status_snap["db_error"] = str(exc)

    return {
        **status_snap,
        "total_chunks": total_chunks,
        "projects": per_project,
        "git_heads": compute_git_watch_fingerprints(),
        "read_only_roots": [str(p) for p in confirmed_read_only_roots()],
        "excluded_projects": sorted(_DEFERRED_PROJECT_NAMES),
    }


# ---------------------------------------------------------------------------
# Fresh Per-Query Retrieval (Zero Sync / Zero Subprocess / Zero Network)
# ---------------------------------------------------------------------------


def detect_project_query(
    query: str, recent: str = ""
) -> tuple[bool, list[str]]:
    """Return ``(is_project_query, matched_project_ids)`` for *query*."""
    text = (query or "").strip()
    if not text:
        return False, []
    low = text.lower()
    matched: list[str] = []
    for spec in CONFIRMED_PROJECTS:
        for alias in spec.aliases:
            if re.search(rf"\b{re.escape(alias.lower())}\b", low):
                matched.append(spec.project_id)
                break
    if matched:
        return True, matched
    if _GENERAL_PROJECT_QUERY_RE.search(text):
        return True, []
    # Follow-up mentioning code/CI/wiring when the previous turn named a project
    if recent and re.search(
        r"\b(it|that|this|its|repo|branch|ci|tests?|wiring|bugs?|issues?|todo|fixme|worktree|failing)\b",
        low,
    ):
        r_low = recent.lower()
        r_matched = [
            spec.project_id
            for spec in CONFIRMED_PROJECTS
            if any(re.search(rf"\b{re.escape(a.lower())}\b", r_low) for a in spec.aliases)
        ]
        if r_matched:
            return True, r_matched
    return False, []


def _focused_fts_query(query: str) -> str:
    tokens = re.findall(r"[A-Za-z0-9_]+", query.lower())
    filtered = [t for t in tokens if len(t) >= 2 and t not in _STOPWORDS]
    # Keep distinct terms in order (max 16) so FTS5 stays laser-focused.
    deduped = list(dict.fromkeys(filtered))[:16]
    return " ".join(deduped) if deduped else query


def _project_from_doc_id(doc_id: str) -> str:
    rest = doc_id.removeprefix(f"{SOURCE_NAME}:")
    return rest.split(":", 1)[0].split("@", 1)[0]


def retrieve_project_context(
    query: str,
    *,
    recent: str = "",
    project: str = "",
    db_path: str = "",
    force: bool = False,
    max_chars: int = 4800,
) -> Optional[str]:
    """Pull fresh indexed project digests and balanced HybridSearch file chunks."""
    if project.strip():
        matched_ids = [project.strip()]
    else:
        is_proj, matched_ids = detect_project_query(query, recent)
        if not is_proj and not force:
            return None

    from ultron.connectors.hybrid_search import HybridSearch

    with KnowledgeStore(db_path=db_path) as store:
        # 1. Fetch live stored digest chunks for matched (or all) projects.
        digest_rows = store._conn.execute(
            "SELECT doc_id, title, content FROM knowledge_chunks "
            "WHERE source = ? AND doc_type = 'project_digest' AND deleted_at IS NULL "
            "ORDER BY doc_id ASC, chunk_index ASC",
            (SOURCE_NAME,),
        ).fetchall()
        digests_by_proj: dict[str, list[str]] = {}
        for r in digest_rows:
            pid = _project_from_doc_id(str(r["doc_id"]))
            if matched_ids and pid not in matched_ids:
                continue
            digests_by_proj.setdefault(pid, []).append(str(r["content"]))

        # 2. Recall file chunks: per-project scoped FTS5 when projects are matched
        #    so large repos never crowd smaller repos out of the recall pool.
        focused = _focused_fts_query(query)
        focused_terms = focused.split()
        spec_by_id = {s.project_id: s for s in CONFIRMED_PROJECTS}
        per_proj_limit = 3 if matched_ids else 2
        per_proj_hits: dict[str, list[Any]] = {}

        def _rank_key(
            title: str, doc_id: str, snippet: str, score: float, terms: list[str]
        ) -> tuple[int, int, float]:
            hay = f"{title} {snippet}".lower()
            distinct = sum(1 for t in terms if t in hay)
            is_trivial_init = (
                1 if doc_id.endswith("__init__.py") and len(snippet) < 220 else 0
            )
            return (distinct, -is_trivial_init, float(score))

        if matched_ids and focused.strip():
            for pid in matched_ids:
                spec = spec_by_id.get(pid)
                # Strip exact identifier/alias tokens (keep general domain words like "risk"/"engine").
                strip_tokens: set[str] = {
                    t for t in re.findall(r"[a-z0-9_]+", pid.lower()) if t not in {"market", "risk", "engine", "data", "collection", "protocol"}
                }
                strip_tokens.add(pid.lower())
                if spec is not None:
                    for al in spec.aliases:
                        al_low = al.lower()
                        if " " not in al_low and al_low not in {"market", "risk", "engine"}:
                            strip_tokens.add(al_low)
                            strip_tokens.update(
                                t
                                for t in re.findall(r"[a-z0-9_]+", al_low)
                                if t not in {"market", "risk", "engine", "data", "collection", "protocol"}
                            )
                proj_terms = [t for t in focused_terms if t not in strip_tokens]
                if not proj_terms:
                    proj_terms = focused_terms
                fts_q = " OR ".join(f'"{t}"' for t in proj_terms)
                try:
                    rows = store._conn.execute(
                        "SELECT kc.id, kc.doc_id, kc.title, kc.content, abs(bm25(knowledge_fts)) AS score "
                        "FROM knowledge_fts "
                        "JOIN knowledge_chunks kc ON knowledge_fts.rowid = kc.rowid "
                        "WHERE knowledge_fts MATCH ? "
                        "  AND kc.source = ? "
                        "  AND kc.doc_type != 'project_digest' "
                        "  AND kc.deleted_at IS NULL "
                        "  AND (kc.doc_id LIKE ? OR kc.doc_id LIKE ?) "
                        "ORDER BY score DESC "
                        "LIMIT 16",
                        (
                            fts_q,
                            SOURCE_NAME,
                            f"{SOURCE_NAME}:{pid}:%",
                            f"{SOURCE_NAME}:{pid}@%",
                        ),
                    ).fetchall()
                except Exception as exc:  # noqa: BLE001
                    logger.debug("scoped project FTS failed for %s: %s", pid, exc)
                    rows = []
                ranked = sorted(
                    rows,
                    key=lambda r: _rank_key(
                        str(r["title"] or ""),
                        str(r["doc_id"] or ""),
                        str(r["content"] or "")[:500],
                        float(r["score"] or 0.0),
                        proj_terms,
                    ),
                    reverse=True,
                )
                chosen: list[tuple[str, str, str]] = []
                seen_ids: set[str] = set()
                for r in ranked:
                    cid = str(r["id"])
                    if cid in seen_ids:
                        continue
                    seen_ids.add(cid)
                    chosen.append(
                        (
                            str(r["doc_id"] or ""),
                            str(r["title"] or ""),
                            str(r["content"] or "").strip(),
                        )
                    )
                    if len(chosen) >= per_proj_limit:
                        break
                if chosen:
                    per_proj_hits[pid] = chosen
        elif focused.strip():
            hs = HybridSearch(store, embedder=None)
            raw_hits = hs.search(focused, sources=[SOURCE_NAME], limit=48)
            ranked_hits = sorted(
                raw_hits,
                key=lambda h: _rank_key(
                    h.title, h.document_id, h.content_snippet, h.score, focused_terms
                ),
                reverse=True,
            )
            seen_chunks: set[str] = set()
            for h in ranked_hits:
                if h.chunk_id in seen_chunks or h.document_id.endswith(":__digest__"):
                    continue
                pid = _project_from_doc_id(h.document_id)
                bucket = per_proj_hits.setdefault(pid, [])
                if len(bucket) >= per_proj_limit:
                    continue
                bucket.append((h.document_id, h.title, h.content_snippet.strip()))
                seen_chunks.add(h.chunk_id)

        if not digests_by_proj and not per_proj_hits:
            return None

        sections: list[str] = []
        # Reserve budget across digests + top file chunks so every matched project appears.
        ordered_pids = list(dict.fromkeys([*matched_ids, *digests_by_proj.keys(), *per_proj_hits.keys()]))
        n_projs = max(1, len(ordered_pids))
        digest_cap = max(600, min(1500, int((max_chars * 0.58) // n_projs)))
        chunk_cap = max(300, min(560, int((max_chars * 0.42) // max(1, n_projs * 2))))

        for pid in ordered_pids:
            parts = digests_by_proj.get(pid)
            if parts:
                joined = "\n".join(parts).strip()
                if len(joined) > digest_cap:
                    joined = joined[:digest_cap].rstrip() + "…"
                sections.append(f"[Project Digest: {pid}]\n{joined}")

        # Interleave file chunks round-robin across matched projects so truncation never starves one.
        for idx in range(per_proj_limit):
            for pid in ordered_pids:
                bucket = per_proj_hits.get(pid) or []
                if idx >= len(bucket):
                    continue
                doc_id, title, snip = bucket[idx]
                if len(snip) > chunk_cap:
                    snip = snip[:chunk_cap].rstrip() + "…"
                sections.append(f"[Code/Doc Chunk: {title or doc_id}]\n{snip}")

        out = "\n\n".join(sections)
        if len(out) > max_chars:
            out = out[:max_chars].rstrip() + "…"
        return out


__all__ = [
    "CONFIRMED_PROJECTS",
    "CONNECTOR_ID",
    "LocalProjectsConnector",
    "ProjectIndexDaemon",
    "ProjectSpec",
    "SOURCE_NAME",
    "compute_git_watch_fingerprints",
    "confirmed_read_only_roots",
    "detect_project_query",
    "fetch_github_repo_signals",
    "get_project_index_status",
    "retrieve_project_context",
    "start_project_indexing",
    "stop_project_indexing",
    "validate_readonly_github_token",
]
