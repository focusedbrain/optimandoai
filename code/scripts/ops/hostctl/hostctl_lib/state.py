"""What hostctl remembers on a host (/var/lib/hostctl/state.json). No secret is ever kept here."""

from __future__ import annotations

import json

from . import paths
from .system import Host


def read(host: Host, path: str = paths.STATE_FILE) -> dict:
    if not host.exists(path):
        return {}
    try:
        data = json.loads(host.read_text(path))
    except (OSError, ValueError):
        return {"unreadable": True}
    return data if isinstance(data, dict) else {"unreadable": True}


def encode(data: dict) -> bytes:
    return (json.dumps(data, indent=2, sort_keys=True) + "\n").encode()


def write(host: Host, data: dict, path: str = paths.STATE_FILE, what: str = "hostctl state") -> None:
    """Writes only when the content changed, so the timers do not log a write every minute."""
    new = encode(data)
    try:
        if host.exists(path) and host.read_bytes(path) == new:
            return
    except OSError:
        pass
    host.make_dir(paths.STATE_DIR, 0o700, "hostctl state")
    host.write_file(path, new, 0o600, what)
