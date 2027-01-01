"""Data source connectors for Deep Research."""

from howard.connectors._stubs import (
    Attachment,
    BaseConnector,
    Document,
    SyncStatus,
)
from howard.connectors.store import KnowledgeStore

__all__ = ["Attachment", "BaseConnector", "Document", "KnowledgeStore", "SyncStatus"]

# Auto-register built-in connectors
import howard.connectors.obsidian  # noqa: F401

try:
    import howard.connectors.gmail  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.gmail_imap  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.gdrive  # noqa: F401
except ImportError:
    pass  # httpx may not be installed

try:
    import howard.connectors.notion  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.granola  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.gcontacts  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.imessage  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.apple_notes  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.apple_music  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.apple_contacts  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.apple_calendar  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.slack_connector  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.outlook  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.imap  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.gcalendar  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.dropbox  # noqa: F401
except ImportError:
    pass  # httpx may not be installed

try:
    import howard.connectors.whatsapp  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.oura  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.apple_health  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.strava  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.spotify  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.google_tasks  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.weather  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.github_notifications  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.hackernews  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.news_rss  # noqa: F401
except ImportError:
    pass

try:
    import howard.connectors.local_projects  # noqa: F401
except ImportError:
    pass
