"""Structural protocols for substituting fakes in place of HowardSystem."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, List, Optional, Protocol

if TYPE_CHECKING:
    from howard.core.config import HowardConfig
    from howard.core.events import EventBus
    from howard.engine._stubs import InferenceEngine
    from howard.security.capabilities import CapabilityPolicy
    from howard.sessions.session import SessionStore
    from howard.tools._stubs import BaseTool
    from howard.tools.storage._stubs import MemoryBackend
    from howard.traces.collector import TraceCollector
    from howard.traces.store import TraceStore


class OrchestratorDeps(Protocol):
    """Minimum surface of HowardSystem that QueryOrchestrator depends on.

    Tests can satisfy this with a lightweight class — no need to construct
    the full HowardSystem dataclass or materialize every subsystem.
    """

    config: HowardConfig
    bus: EventBus
    engine: InferenceEngine
    engine_key: str
    model: str
    agent_name: str
    tools: List[BaseTool]
    memory_backend: Optional[MemoryBackend]
    capability_policy: Optional[CapabilityPolicy]
    rate_limiter: Optional[Any]
    session_store: Optional[SessionStore]
    trace_store: Optional[TraceStore]
    trace_collector: Optional[TraceCollector]  # written by _run_agent

    # Optional attribute (getattr with default) — declared for type clarity.
    _skill_few_shot_examples: Any
