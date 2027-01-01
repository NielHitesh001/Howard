"""Skill system — reusable multi-tool compositions."""

from howard.skills.dependency import (
    DependencyCycleError,
    DepthExceededError,
    build_dependency_graph,
    compute_capability_union,
    validate_dependencies,
)
from howard.skills.executor import SkillExecutor, SkillResult
from howard.skills.importer import ImportResult, SkillImporter
from howard.skills.loader import (
    discover_skills,
    load_skill,
    load_skill_directory,
    load_skill_markdown,
)
from howard.skills.manager import SkillManager
from howard.skills.parser import SkillParseError, SkillParser
from howard.skills.tool_adapter import SkillTool
from howard.skills.tool_translator import TOOL_TRANSLATION, ToolTranslator
from howard.skills.types import SkillManifest, SkillStep

__all__ = [
    "DependencyCycleError",
    "DepthExceededError",
    "ImportResult",
    "SkillExecutor",
    "SkillImporter",
    "SkillManager",
    "SkillManifest",
    "SkillParseError",
    "SkillParser",
    "SkillResult",
    "SkillStep",
    "SkillTool",
    "TOOL_TRANSLATION",
    "ToolTranslator",
    "build_dependency_graph",
    "compute_capability_union",
    "discover_skills",
    "load_skill",
    "load_skill_directory",
    "load_skill_markdown",
    "validate_dependencies",
]
