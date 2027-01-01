"""External-framework subprocess backends (Hermes Agent, OpenClaw)."""

from howard.evals.backends.external.hermes_agent import HermesBackend
from howard.evals.backends.external.openclaw import OpenClawBackend

__all__ = ["HermesBackend", "OpenClawBackend"]
