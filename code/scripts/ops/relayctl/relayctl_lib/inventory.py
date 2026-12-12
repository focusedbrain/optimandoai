"""The inventory: which host relayctl installs on and how. One YAML file, root-only.

Unknown keys are refused, so a misspelt setting never falls back to a default.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

DEFAULT_PATH = "/etc/wrdesk-relay/inventory.yaml"


class InventoryError(Exception):
    pass


@dataclass(frozen=True)
class DataVolume:
    file: str
    size_gib: int


@dataclass(frozen=True)
class Inventory:
    relay_host: str
    key_release_host: str
    db_port: int
    data_volume: DataVolume
    relay_commit: str
    code_dir: str
    relay_port: int
    etcd_client_port: int
    etcd_peer_port: int
    patroni_rest_port: int
    replicas: tuple = field(default_factory=tuple)
    backup_repository: object = None

    def local_ports(self) -> dict[str, int]:
        return {
            "PostgreSQL": self.db_port,
            "etcd client": self.etcd_client_port,
            "etcd peer": self.etcd_peer_port,
            "Patroni REST": self.patroni_rest_port,
            "relay": self.relay_port,
        }


_HOST = re.compile(r"^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$")
_COMMIT = re.compile(r"^[0-9a-f]{40}$")


def _section(d: object, name: str, keys: set[str], required: set[str]) -> dict:
    if not isinstance(d, dict):
        raise InventoryError(f"{name}: must be a mapping")
    unknown = set(d) - keys
    if unknown:
        raise InventoryError(f"{name}: unknown setting(s): {', '.join(sorted(map(str, unknown)))}")
    missing = required - set(d)
    if missing:
        raise InventoryError(f"{name}: missing setting(s): {', '.join(sorted(missing))}")
    return d


def _host(v: object, name: str) -> str:
    if not isinstance(v, str) or not _HOST.match(v):
        raise InventoryError(f"{name}: must be a host name")
    return v.lower()


def _port(v: object, name: str) -> int:
    if not isinstance(v, int) or isinstance(v, bool) or not 1 <= v <= 65535:
        raise InventoryError(f"{name}: must be a port number (1-65535)")
    return v


def _abs_path(v: object, name: str) -> str:
    if not isinstance(v, str) or not v.startswith("/") or "\x00" in v or "/../" in v + "/":
        raise InventoryError(f"{name}: must be an absolute path")
    return v.rstrip("/") or "/"


def validate(doc: object) -> Inventory:
    top = _section(
        doc,
        "inventory",
        {"version", "relay_host", "key_release_host", "database", "relay", "etcd", "patroni", "replicas", "backup_repository"},
        {"version", "relay_host", "key_release_host", "database", "relay", "replicas", "backup_repository"},
    )
    if top["version"] != 1:
        raise InventoryError("version: must be 1")
    relay_host = _host(top["relay_host"], "relay_host")
    key_host = _host(top["key_release_host"], "key_release_host")
    if relay_host == key_host:
        raise InventoryError("relay_host and key_release_host must be different hosts")

    db = _section(top["database"], "database", {"port", "data_volume"}, {"data_volume"})
    vol = _section(db["data_volume"], "database.data_volume", {"file", "size_gib"}, {"file", "size_gib"})
    size = vol["size_gib"]
    if not isinstance(size, int) or isinstance(size, bool) or not 1 <= size <= 16384:
        raise InventoryError("database.data_volume.size_gib: must be a whole number of GiB (1-16384)")

    relay = _section(top["relay"], "relay", {"commit", "code_dir", "port"}, {"commit", "code_dir"})
    commit = relay["commit"]
    if not isinstance(commit, str):
        raise InventoryError('relay.commit: must be a string: write the hash in quotes ("...")')
    if not _COMMIT.match(commit):
        raise InventoryError("relay.commit: must be a full 40-character commit hash")

    etcd = _section(top.get("etcd", {}), "etcd", {"client_port", "peer_port"}, set())
    patroni = _section(top.get("patroni", {}), "patroni", {"rest_port"}, set())

    replicas = top["replicas"]
    if not isinstance(replicas, list):
        raise InventoryError("replicas: must be a list (empty for one node)")
    if replicas:
        raise InventoryError("replicas: this version of relayctl installs one node; replicas are not built yet")
    if top["backup_repository"] is not None:
        raise InventoryError("backup_repository: not built yet in this version of relayctl; leave it empty (null)")

    inv = Inventory(
        relay_host=relay_host,
        key_release_host=key_host,
        db_port=_port(db.get("port", 5432), "database.port"),
        data_volume=DataVolume(file=_abs_path(vol["file"], "database.data_volume.file"), size_gib=size),
        relay_commit=commit,
        code_dir=_abs_path(relay["code_dir"], "relay.code_dir"),
        relay_port=_port(relay.get("port", 51249), "relay.port"),
        etcd_client_port=_port(etcd.get("client_port", 2379), "etcd.client_port"),
        etcd_peer_port=_port(etcd.get("peer_port", 2380), "etcd.peer_port"),
        patroni_rest_port=_port(patroni.get("rest_port", 8008), "patroni.rest_port"),
        replicas=(),
        backup_repository=None,
    )
    ports = list(inv.local_ports().values())
    if len(set(ports)) != len(ports):
        raise InventoryError("ports: every service needs its own port")
    return inv


def load(path: str, read_text) -> Inventory:
    """Load and validate. read_text(path) -> str is the host's file reader."""
    try:
        import yaml  # python3-yaml
    except ImportError as e:  # pragma: no cover - depends on the host
        raise InventoryError("PyYAML is not installed (apt install python3-yaml)") from e
    try:
        text = read_text(path)
    except OSError as e:
        raise InventoryError(f"inventory {path} cannot be read ({e.strerror or e})") from e
    try:
        doc = yaml.safe_load(text)
    except yaml.YAMLError as e:
        raise InventoryError(f"inventory {path} is not valid YAML: {e}") from e
    return validate(doc)
