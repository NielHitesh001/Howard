"""Operators — persistent, scheduled autonomous agents."""

from howard.operators.loader import load_operator
from howard.operators.manager import OperatorManager
from howard.operators.types import OperatorManifest

__all__ = ["OperatorManifest", "OperatorManager", "load_operator"]
