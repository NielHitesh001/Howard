"""Tests for speech configuration."""

from howard.core.config import SpeechConfig, HowardConfig


def test_speech_config_defaults():
    cfg = SpeechConfig()
    assert cfg.backend == "auto"
    assert cfg.model == "base"
    assert cfg.language == ""
    assert cfg.device == "auto"
    assert cfg.compute_type == "float16"


def test_howard_config_has_speech():
    cfg = HowardConfig()
    assert hasattr(cfg, "speech")
    assert isinstance(cfg.speech, SpeechConfig)
    assert cfg.speech.backend == "auto"


def test_howard_system_has_speech_backend():
    """HowardSystem has a speech_backend attribute."""
    from howard.system import HowardSystem

    assert "speech_backend" in HowardSystem.__dataclass_fields__
