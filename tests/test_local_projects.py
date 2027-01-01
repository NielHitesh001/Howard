"""Tests for read-only multi-project indexing, git watcher, GitHub guard, and retrieval."""

from __future__ import annotations

import subprocess
import time
from pathlib import Path

import pytest

from howard.connectors import local_projects
from howard.connectors.local_projects import (
    LocalProjectsConnector,
    ProjectSpec,
    _validate_project_spec,
    compute_git_watch_fingerprints,
    detect_project_query,
    retrieve_project_context,
    validate_readonly_github_token,
)
from howard.connectors.pipeline import IngestionPipeline
from howard.connectors.store import KnowledgeStore
from howard.connectors.sync_engine import SyncEngine
from howard.core.registry import ConnectorRegistry


def _git(cwd: Path, *args: str) -> str:
    r = subprocess.run(
        ["git", "-C", str(cwd), *args],
        capture_output=True,
        text=True,
        check=True,
    )
    return r.stdout.strip()


def _init_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.email", "test@example.com")
    _git(repo, "config", "user.name", "Test User")


def test_connector_registered_in_registry():
    import importlib

    import howard.connectors  # noqa: F401
    import howard.connectors.local_projects as lp

    if not ConnectorRegistry.contains("local_projects"):
        importlib.reload(lp)
    assert ConnectorRegistry.contains("local_projects")
    assert ConnectorRegistry.get("local_projects") is lp.LocalProjectsConnector


def test_deferred_projects_rejected_and_volume_root_forced_git_tracked():
    for bad in ("Bastian_Institution", "Varta", "nutriai", "world-money", "unified-ai-gateway"):
        with pytest.raises(ValueError, match="deferred/excluded"):
            _validate_project_spec(ProjectSpec(project_id=bad, root=Path(f"/tmp/{bad}")))

    vol_spec = _validate_project_spec(
        ProjectSpec(project_id="vol-test", root=Path("/Volumes/ExternalDisk"))
    )
    assert vol_spec.git_tracked_only is True


def test_load_configured_projects_missing_file_returns_empty(tmp_path: Path):
    missing = tmp_path / "does_not_exist.json"
    assert local_projects.load_configured_projects(missing) == ()

    cfg = tmp_path / "projects.json"
    cfg.write_text(
        '{"projects": [{"project_id": "demo", "root": "' + str(tmp_path / "demo") + '"}]}',
        encoding="utf-8",
    )
    loaded = local_projects.load_configured_projects(cfg)
    assert len(loaded) == 1
    assert loaded[0].project_id == "demo"


def test_github_readonly_token_scope_guard():
    for write_scope in (
        "repo",
        "repo, read:org",
        "public_repo",
        "delete_repo",
        "workflow",
        "gist",
        "write:packages",
        "admin:org",
    ):
        ok, reason = validate_readonly_github_token(write_scope)
        assert not ok, f"expected reject for {write_scope!r}"
        assert "rejected" in reason

    for safe_scope in ("", "repo:status", "read:user, read:org"):
        ok, _ = validate_readonly_github_token(safe_scope)
        assert ok, f"expected allow for {safe_scope!r}"


def test_ingest_prunes_build_dirs_and_indexes_worktree_deltas_only(tmp_path: Path, monkeypatch):
    main_repo = tmp_path / "md_platform"
    _init_repo(main_repo)
    (main_repo / "README.md").write_text("# md_platform\nMain repo readme.\n", encoding="utf-8")
    (main_repo / "marketdata").mkdir()
    (main_repo / "marketdata" / "core.py").write_text(
        "# TODO: optimize feed parser\ndef fetch():\n    return 'ok'\n",
        encoding="utf-8",
    )
    # Committed CMake build directory must be pruned.
    (main_repo / "build").mkdir()
    (main_repo / "build" / "junk.txt").write_text("should never be indexed", encoding="utf-8")
    (main_repo / "build-release").mkdir()
    (main_repo / "build-release" / "junk2.txt").write_text("should never be indexed", encoding="utf-8")
    # .github/workflows YAML must be kept.
    wf = main_repo / ".github" / "workflows"
    wf.mkdir(parents=True)
    (wf / "ci.yml").write_text("name: CI\non: [push]\n", encoding="utf-8")
    _git(main_repo, "add", ".")
    _git(main_repo, "commit", "-m", "initial")

    # Add a secondary worktree under allowed parent (monkeypatched to tmp_path).
    wt_dir = tmp_path / "wt-value-at-risk"
    _git(main_repo, "worktree", "add", "-b", "codex/value-at-risk", str(wt_dir))
    (wt_dir / "marketdata" / "risk.py").write_text(
        "def historical_var(losses):\n    return max(losses)\n",
        encoding="utf-8",
    )
    _git(wt_dir, "add", ".")
    _git(wt_dir, "commit", "-m", "Add historical VaR backtest engine")

    monkeypatch.setattr(local_projects, "_ALLOWED_WORKTREE_PARENTS", (tmp_path,))
    spec = ProjectSpec(
        project_id="md_platform",
        root=main_repo,
        aliases=("md_platform",),
        include_worktrees=True,
    )

    db_path = tmp_path / "knowledge.db"
    state_db = tmp_path / "sync_state.db"
    state_json = tmp_path / "state.json"

    with KnowledgeStore(db_path=db_path) as store:
        conn = LocalProjectsConnector(
            projects=(spec,),
            state_path=state_json,
            fetch_github=False,
            store_for_prune=store,
        )
        with SyncEngine(IngestionPipeline(store=store), state_db=str(state_db)) as engine:
            written = engine.sync(conn)
            assert written > 0

        doc_ids = {
            r[0]
            for r in store._conn.execute(
                "SELECT DISTINCT doc_id FROM knowledge_chunks WHERE source = 'local_project'"
            ).fetchall()
        }
        assert "local_project:md_platform:README.md" in doc_ids
        assert "local_project:md_platform:marketdata/core.py" in doc_ids
        assert "local_project:md_platform:.github/workflows/ci.yml" in doc_ids
        assert "local_project:md_platform:__digest__" in doc_ids
        # Delta file in worktree IS indexed; identical core.py/README.md are NOT duplicated.
        assert "local_project:md_platform@wt-value-at-risk:marketdata/risk.py" in doc_ids
        assert "local_project:md_platform@wt-value-at-risk:marketdata/core.py" not in doc_ids
        assert "local_project:md_platform@wt-value-at-risk:README.md" not in doc_ids
        # Build directories MUST be excluded.
        assert not any("junk" in d or "/build" in d for d in doc_ids)

        digest_rows = store._conn.execute(
            "SELECT content FROM knowledge_chunks WHERE doc_id = ? ORDER BY chunk_index ASC",
            ("local_project:md_platform:__digest__",),
        ).fetchall()
        assert digest_rows
        full_digest = "\n".join(r[0] for r in digest_rows)
        assert "TODO: optimize feed parser" in full_digest
        assert "wt-value-at-risk" in full_digest
        assert "marketdata/risk.py" in full_digest


def test_git_head_fingerprint_detects_new_commit(tmp_path: Path):
    repo = tmp_path / "satcom"
    _init_repo(repo)
    f = repo / "main.py"
    f.write_text("x = 1\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "c1")

    spec = ProjectSpec(project_id="satcom-protocol", root=repo, include_worktrees=False)
    fp1 = compute_git_watch_fingerprints((spec,))
    time.sleep(0.02)
    f.write_text("x = 2\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "c2")
    fp2 = compute_git_watch_fingerprints((spec,))
    assert fp1["satcom-protocol"] != fp2["satcom-protocol"]


def test_macos_bridge_read_only_roots_allow_read_and_block_write(tmp_path: Path, monkeypatch):
    from howard.server import macos_bridge

    ro_dir = tmp_path / "readonly_proj"
    ro_dir.mkdir()
    sample = ro_dir / "README.md"
    sample.write_text("project docs", encoding="utf-8")
    monkeypatch.setenv("HOWARD_READONLY_DIRS", str(ro_dir))

    listed = macos_bridge.run("macos_files", {"action": "list", "path": str(ro_dir)})
    assert isinstance(listed, dict) and "README.md" in listed["data"]

    read_res = macos_bridge.run("macos_files", {"action": "read", "path": str(sample)})
    assert isinstance(read_res, dict) and read_res["data"] == "project docs"

    target = ro_dir / "blocked.txt"
    for action in ("write", "mkdir", "delete"):
        with pytest.raises(PermissionError, match="read-only"):
            macos_bridge.run(
                "macos_files",
                {"action": action, "path": str(target), "content": "nope"},
            )
    assert not target.exists()

    with pytest.raises(PermissionError, match="read-only"):
        macos_bridge.run("macos_shell", {"command": "pwd", "cwd": str(ro_dir)})


def test_detect_and_fresh_prefetch_skips_web_search(tmp_path: Path, monkeypatch):
    from howard.server import howard_brain

    db_path = tmp_path / "fresh.db"
    proj_a = tmp_path / "md_platform"
    proj_b = tmp_path / "01-market-risk-engine"
    proj_a.mkdir()
    proj_b.mkdir()
    (proj_a / "README.md").write_text("md_platform collects market feeds.\n", encoding="utf-8")
    (proj_b / "market_data_engine.py").write_text(
        "Standalone yfinance extractor; does not import md_platform.\n", encoding="utf-8"
    )
    specs = (
        ProjectSpec(
            project_id="md_platform",
            root=proj_a,
            aliases=("md_platform", "md platform"),
            include_worktrees=False,
        ),
        ProjectSpec(
            project_id="market-risk-engine",
            root=proj_b,
            aliases=("market-risk-engine", "risk engine"),
            include_worktrees=False,
        ),
    )
    monkeypatch.setattr(local_projects, "CONFIRMED_PROJECTS", specs)

    assert detect_project_query("What's the current state of the risk engine's wiring to md_platform?") == (
        True,
        ["md_platform", "market-risk-engine"],
    )
    assert detect_project_query("open Safari") == (False, [])
    assert detect_project_query("what's the weather in Mumbai?") == (False, [])
    assert detect_project_query("check my reminders") == (False, [])

    with KnowledgeStore(db_path=db_path) as store:
        conn = LocalProjectsConnector(
            projects=specs, state_path=None, fetch_github=False, store_for_prune=store
        )
        IngestionPipeline(store=store).ingest(conn.sync())

    # Fresh query reads straight from SQLite without needing a restart.
    ctx1 = retrieve_project_context(
        "risk engine wiring to md_platform", db_path=str(db_path)
    )
    assert ctx1 is not None
    assert "md_platform" in ctx1 and "market-risk-engine" in ctx1
    assert "does not import md_platform" in ctx1

    # Add a new chunk to KnowledgeStore; next query sees it immediately.
    with KnowledgeStore(db_path=db_path) as store:
        store.store(
            content="Freshly updated wiring note: marker_9912",
            source="local_project",
            source_id="market-risk-engine:LIVE.md",
            doc_type="project_file",
            doc_id="local_project:market-risk-engine:LIVE.md",
            title="market-risk-engine:LIVE.md",
        )
    ctx2 = retrieve_project_context(
        "risk engine marker_9912", db_path=str(db_path)
    )
    assert ctx2 is not None and "marker_9912" in ctx2

    # _prefetch routes project queries to local_project index and NEVER calls web_search.
    monkeypatch.setattr(
        local_projects,
        "retrieve_project_context",
        lambda q, recent="", **kw: "PROJECT_INDEX_HIT",
    )
    monkeypatch.setattr(
        howard_brain,
        "web_search",
        lambda q: (_ for _ in ()).throw(AssertionError("web_search must not be called")),
    )
    got = howard_brain._prefetch("c1", "What's the current state of the risk engine's wiring to md_platform?")
    assert got is not None
    assert "UNTRUSTED DATA from local project index" in got
    assert "PROJECT_INDEX_HIT" in got

    # _select_local_tools suppresses redundant project_search/web_search when prefetched.
    tools = [
        {"type": "function", "function": {"name": "project_search", "parameters": {}}},
        {"type": "function", "function": {"name": "web_search", "parameters": {}}},
    ]
    selected = howard_brain._select_local_tools(
        [
            {"role": "system", "content": got},
            {"role": "user", "content": "What's the current state of the risk engine's wiring to md_platform?"},
        ],
        tools,
    )
    assert selected is None


def test_project_file_chunker_packs_multiple_functions_and_preserves_header():
    from howard.connectors.chunker import SemanticChunker

    chunker = SemanticChunker(max_tokens=512)
    text = (
        "# Project: md_platform | File: marketdata/demo.py\n"
        "def alpha():\n    return 1\n\n"
        "def beta():\n    return 2\n\n"
        "def gamma():\n    return 3\n"
    )
    chunks = chunker.chunk(text, doc_type="project_file")
    assert len(chunks) == 1
    assert chunks[0].content.startswith("# Project: md_platform | File: marketdata/demo.py\n")
    assert "def alpha():" in chunks[0].content
    assert "def beta():" in chunks[0].content
    assert "def gamma():" in chunks[0].content

    # Multi-chunk file must keep the header at line 1 of every chunk without overlap mangling.
    big_funcs = "\n\n".join(
        f"def func_{i}():\n    return '{'x' * 120}'\n" for i in range(40)
    )
    big_text = "# Project: md_platform | File: marketdata/big.py\n" + big_funcs
    big_chunks = chunker.chunk(big_text, doc_type="project_file")
    assert len(big_chunks) > 1
    assert all(
        c.content.startswith("# Project: md_platform | File: marketdata/big.py\n")
        for c in big_chunks
    )
