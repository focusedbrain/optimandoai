"""The inventory (version 2): every host hostctl sets up, its roles, and the shared settings.

It lives in the repository next to the tool (inventory.yaml) and is read from the host's own
checkout, so a host is set up from the pinned commit alone. It holds no secret and no personal
address: alert mailbox, receiving address and password are asked on each host (alerts.py).
Unknown settings are refused, so a misspelt one never falls back to a default.
"""

from __future__ import annotations

import ipaddress
import os
import posixpath
import re
from dataclasses import dataclass, field

from .relay_settings import DataVolume, RelaySettings

INVENTORY_NAME = "inventory.yaml"
ROLES = ("base", "relay", "main-link", "mail-in", "mail-out")
MAIL_ROLES = ("mail-in", "mail-out")   # not built yet; preflight shows what they need from now on


class InventoryError(Exception):
    pass


@dataclass(frozen=True)
class HostEntry:
    name: str
    roles: tuple[str, ...]
    ipv4: str | None = None
    ipv6: str | None = None
    reboot_window: str | None = None  # "HH:MM" UTC; every host with the base role has one
    ipv4_asked: bool = False          # ipv4: asked -- the address stays on the hosts, never in the repository

    @property
    def short(self) -> str:
        return self.name.split(".", 1)[0]

    @property
    def placeholder(self) -> bool:
        """A name under .invalid: the real name is not published (main, behind Cloudflare)."""
        return self.name.endswith(".invalid")


@dataclass(frozen=True)
class KnownDrop:
    """Refused outbound traffic marked known and harmless: still refused, not alerted."""
    user: str                      # a user name, or a uid as digits
    proto: str                     # tcp | udp | icmp | icmpv6
    why: str
    port: int | None = None        # any port when None (never for icmp, icmpv6)
    to: str | None = None          # an address or network; any when None
    hosts: tuple = ()              # host names; every host when empty

    def says(self) -> str:
        where = f" to {self.to}" if self.to else " to any address"
        port = f" port {self.port}" if self.port else ""
        return f"user {self.user}, {self.proto.upper()}{port}{where}: {self.why}"

    def matches(self, user: str, uid: str, proto: str, dst: str, port: int | None) -> bool:
        if self.user not in (user, uid) or self.proto != proto.lower():
            return False
        if self.port is not None and self.port != port:
            return False
        if self.to is not None:
            try:
                return ipaddress.ip_address(dst) in ipaddress.ip_network(self.to, strict=False)
            except ValueError:
                return False
        return True


@dataclass(frozen=True)
class Alerts:
    smtp_host: str
    smtp_port: int
    tls: str  # implicit | starttls


@dataclass(frozen=True)
class Tunnel:
    server: str
    client: str
    udp_port: int
    net: ipaddress.IPv4Network

    @property
    def server_address(self) -> str:
        return str(self.net.network_address + 1)

    @property
    def client_address(self) -> str:
        return str(self.net.network_address + 2)


@dataclass(frozen=True)
class Database:
    port: int
    shared_buffers_mb: int
    max_connections: int
    work_mem_mb: int


@dataclass(frozen=True)
class BackupRepository:
    """An S3 bucket for pgBackRest. Its access key and the encryption key are asked on the relay
    host and kept there; the bucket's Object Lock is set at the provider."""
    endpoint: str
    region: str
    bucket: str
    path: str = "/relay"
    uri_style: str = "host"           # host | path
    full_day: str = "Sun"             # the weekly full backup; a differential on the other days
    time: str = "02:30"               # UTC
    retention_full: int = 2           # full backups kept (each with its differentials and WAL)

    def signature(self) -> str:
        """What a stanza belongs to: another bucket or path is another repository."""
        return f"s3://{self.endpoint}/{self.bucket}{self.path}"


@dataclass(frozen=True)
class Oidc:
    issuer: str = "https://auth.optirando.com/realms/wrdesk"
    audience: str = "wrdesk-orchestrator"

    @property
    def jwks_url(self) -> str:
        return f"{self.issuer}/protocol/openid-connect/certs"


@dataclass(frozen=True)
class Relay:
    host: str
    name: str
    port: int
    data_volume: DataVolume
    database: Database
    etcd_client_port: int
    etcd_peer_port: int
    patroni_rest_port: int
    replicas: tuple = field(default_factory=tuple)
    backup_repository: BackupRepository | None = None
    oidc: Oidc = field(default_factory=Oidc)


@dataclass(frozen=True)
class Inventory:
    hosts: dict
    alerts: Alerts
    tunnel: Tunnel | None = None
    key_release_port: int | None = None
    relay: Relay | None = None
    known_drops: tuple = ()

    def host(self, name: str) -> HostEntry | None:
        return self.hosts.get(name.lower())

    def known_drops_for(self, name: str) -> list[KnownDrop]:
        return [k for k in self.known_drops if not k.hosts or name in k.hosts]

    def with_role(self, role: str) -> list[HostEntry]:
        return [h for h in self.hosts.values() if role in h.roles]

    def own_domains(self) -> set[str]:
        """The domains of our own hosts: an alert must leave through, and reach, someone else's."""
        names = [n for n, h in self.hosts.items() if not h.placeholder] + ([self.relay.name] if self.relay else [])
        return {".".join(n.split(".")[-2:]) for n in names}

    def key_release_url(self) -> str | None:
        if self.tunnel is None or self.key_release_port is None:
            return None
        return f"http://{self.tunnel.client_address}:{self.key_release_port}"

    def relay_settings(self, commit: str, code_dir: str) -> RelaySettings:
        """The flat view the relay role's checks and package step read."""
        r = self.relay
        assert r is not None and self.tunnel is not None
        return RelaySettings(
            relay_host=r.host, key_release_host=self.tunnel.client, db_port=r.database.port,
            data_volume=r.data_volume, relay_commit=commit, code_dir=code_dir, relay_port=r.port,
            etcd_client_port=r.etcd_client_port, etcd_peer_port=r.etcd_peer_port,
            patroni_rest_port=r.patroni_rest_port, backup_repository=r.backup_repository,
        )


_HOST = re.compile(r"^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$")
_WINDOW = re.compile(r"^([01][0-9]|2[0-3]):[0-5][0-9]$")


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


def _fqdn(v: object, name: str) -> str:
    if not isinstance(v, str) or not _HOST.match(v.lower()):
        raise InventoryError(f"{name}: must be a full host name (for example out1.b3ap.com)")
    return v.lower()


def _int(v: object, name: str, lo: int, hi: int, what: str) -> int:
    if not isinstance(v, int) or isinstance(v, bool) or not lo <= v <= hi:
        raise InventoryError(f"{name}: must be {what} ({lo}-{hi})")
    return v


def _port(v: object, name: str) -> int:
    return _int(v, name, 1, 65535, "a port number")


def _abs_path(v: object, name: str) -> str:
    if not isinstance(v, str) or not v.startswith("/") or "\x00" in v or "/../" in v + "/":
        raise InventoryError(f"{name}: must be an absolute path")
    return v.rstrip("/") or "/"


def _public(v: object, name: str, version: int) -> str:
    try:
        addr = ipaddress.ip_address(v) if isinstance(v, str) else None
    except ValueError:
        addr = None
    if addr is None or addr.version != version:
        raise InventoryError(f"{name}: must be an IPv{version} address (in quotes for IPv6)")
    local = ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7")
    if (addr.is_loopback or addr.is_link_local or addr.is_multicast or addr.is_unspecified
            or any(addr in ipaddress.ip_network(n) for n in local if ipaddress.ip_network(n).version == version)):
        raise InventoryError(f"{name}: must be a public address")
    return str(addr)


def _host_entry(name: object, d: object) -> HostEntry:
    fq = _fqdn(name, "hosts")
    e = _section(d, f"hosts.{fq}", {"roles", "ipv4", "ipv6", "reboot_window"}, {"roles"})
    roles = e["roles"]
    if not isinstance(roles, list) or not roles or not all(isinstance(r, str) for r in roles):
        raise InventoryError(f"hosts.{fq}.roles: must be a non-empty list of roles ({', '.join(ROLES)})")
    unknown = [r for r in roles if r not in ROLES]
    if unknown:
        raise InventoryError(f"hosts.{fq}.roles: unknown role(s) {', '.join(unknown)} (known: {', '.join(ROLES)})")
    if len(set(roles)) != len(roles):
        raise InventoryError(f"hosts.{fq}.roles: a role is listed twice")
    if "base" in roles and "main-link" in roles:
        raise InventoryError(f"hosts.{fq}: main-link runs on main, whose firewall and hardening belong to "
                             "Plesk; the base role never runs there")
    if "relay" in roles and "base" not in roles:
        raise InventoryError(f"hosts.{fq}: the relay role needs the base role (the host's firewall owner)")
    for r in MAIL_ROLES:
        if r in roles and "base" not in roles:
            raise InventoryError(f"hosts.{fq}: the {r} role needs the base role (the host's firewall owner)")
    if fq.endswith(".invalid") and roles != ["main-link"]:
        raise InventoryError(f"hosts.{fq}: a name under .invalid is a placeholder for a host whose name is not "
                             "published; only main-link runs there")
    asked = e.get("ipv4") == "asked"
    if asked and roles != ["main-link"]:
        raise InventoryError(f"hosts.{fq}.ipv4: 'asked' is only for the main-link host (its address is asked on "
                             "the relay host and stays there)")
    window = e.get("reboot_window")
    if "base" in roles:
        if not isinstance(window, str) or not _WINDOW.match(window):
            raise InventoryError(f'hosts.{fq}.reboot_window: the base role needs a reboot time, "HH:MM" UTC, in quotes')
    elif window is not None:
        raise InventoryError(f"hosts.{fq}.reboot_window: only for hosts with the base role")
    return HostEntry(
        name=fq, roles=tuple(roles),
        ipv4=_public(e["ipv4"], f"hosts.{fq}.ipv4", 4) if "ipv4" in e and not asked else None,
        ipv6=_public(e["ipv6"], f"hosts.{fq}.ipv6", 6) if "ipv6" in e else None,
        reboot_window=window, ipv4_asked=asked,
    )


def _alerts(d: object) -> Alerts:
    a = _section(d, "alerts", {"smtp_host", "smtp_port", "tls"}, {"smtp_host", "smtp_port", "tls"})
    if a["smtp_host"] is None:
        raise InventoryError("alerts.smtp_host is not set. Which SMTP submission host does the alert mailbox "
                             "use? Enter it in inventory.yaml (the mailbox itself is asked on each host).")
    host = _fqdn(a["smtp_host"], "alerts.smtp_host")
    port = _port(a["smtp_port"], "alerts.smtp_port")
    tls = a["tls"]
    if (port, tls) not in ((465, "implicit"), (587, "starttls")):
        raise InventoryError("alerts: use port 465 with tls: implicit, or port 587 with tls: starttls")
    return Alerts(smtp_host=host, smtp_port=port, tls=tls)


def _relay(d: object, host: str) -> Relay:
    r = _section(d, "relay", {"host", "name", "port", "data_volume", "database", "etcd", "patroni",
                              "replicas", "backup_repository", "oidc"},
                 {"host", "name", "data_volume", "database", "replicas", "backup_repository"})
    if _fqdn(r["host"], "relay.host") != host:
        raise InventoryError(f"relay.host must be the host with the relay role ({host})")
    vol = _section(r["data_volume"], "relay.data_volume", {"file", "size_gib"}, {"file", "size_gib"})
    db = _section(r["database"], "relay.database", {"port", "shared_buffers_mb", "max_connections", "work_mem_mb"},
                  {"shared_buffers_mb", "max_connections", "work_mem_mb"})
    etcd = _section(r.get("etcd", {}), "relay.etcd", {"client_port", "peer_port"}, set())
    patroni = _section(r.get("patroni", {}), "relay.patroni", {"rest_port"}, set())
    if r["replicas"] != []:
        raise InventoryError("relay.replicas: one node in this version; leave it empty ([])")
    oidc = _section(r.get("oidc", {}), "relay.oidc", {"issuer", "audience"}, set())
    issuer = oidc.get("issuer", Oidc.issuer)
    if not isinstance(issuer, str) or not re.match(r"^https://[a-z0-9.-]+(/[A-Za-z0-9._~/-]*)?$", issuer) or issuer.endswith("/"):
        raise InventoryError("relay.oidc.issuer: the issuer URL, https://, without a trailing slash")
    audience = oidc.get("audience", Oidc.audience)
    if not isinstance(audience, str) or not re.match(r"^[A-Za-z0-9._-]{1,100}$", audience):
        raise InventoryError("relay.oidc.audience: the client id the tokens are issued for")
    relay = Relay(
        host=host,
        name=_fqdn(r["name"], "relay.name"),
        port=_port(r.get("port", 51249), "relay.port"),
        data_volume=DataVolume(file=_abs_path(vol["file"], "relay.data_volume.file"),
                               size_gib=_int(vol["size_gib"], "relay.data_volume.size_gib", 1, 16384, "whole GiB")),
        database=Database(
            port=_port(db.get("port", 5432), "relay.database.port"),
            shared_buffers_mb=_int(db["shared_buffers_mb"], "relay.database.shared_buffers_mb", 128, 65536, "MiB"),
            max_connections=_int(db["max_connections"], "relay.database.max_connections", 10, 1000, "a count"),
            work_mem_mb=_int(db["work_mem_mb"], "relay.database.work_mem_mb", 1, 1024, "MiB"),
        ),
        etcd_client_port=_port(etcd.get("client_port", 2379), "relay.etcd.client_port"),
        etcd_peer_port=_port(etcd.get("peer_port", 2380), "relay.etcd.peer_port"),
        patroni_rest_port=_port(patroni.get("rest_port", 8008), "relay.patroni.rest_port"),
        backup_repository=_backup(r["backup_repository"]),
        oidc=Oidc(issuer=issuer, audience=audience),
    )
    ports = [relay.port, relay.database.port, relay.etcd_client_port, relay.etcd_peer_port, relay.patroni_rest_port]
    if len(set(ports)) != len(ports):
        raise InventoryError("relay: every service needs its own port")
    return relay


_DAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")


def _backup(d: object) -> BackupRepository | None:
    if d is None:
        return None
    b = _section(d, "relay.backup_repository",
                 {"type", "endpoint", "region", "bucket", "path", "uri_style", "full_day", "time", "retention_full"},
                 {"type", "endpoint", "region", "bucket"})
    if b["type"] != "s3":
        raise InventoryError("relay.backup_repository.type: s3 (an S3 bucket with Object Lock)")
    if not isinstance(b["region"], str) or not re.match(r"^[a-z0-9-]{2,40}$", b["region"]):
        raise InventoryError("relay.backup_repository.region: the provider's region name (for example eu-central-2)")
    bucket = b["bucket"]
    if not isinstance(bucket, str) or not re.match(r"^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$", bucket):
        raise InventoryError("relay.backup_repository.bucket: a bucket name (3-63 of a-z 0-9 . -)")
    path = b.get("path", "/relay")
    if not isinstance(path, str) or not re.match(r"^/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$", path):
        raise InventoryError("relay.backup_repository.path: a path in the bucket, starting with / (for example /relay)")
    style = b.get("uri_style", "host")
    if style not in ("host", "path"):
        raise InventoryError("relay.backup_repository.uri_style: host or path")
    day = b.get("full_day", "Sun")
    if day not in _DAYS:
        raise InventoryError(f"relay.backup_repository.full_day: one of {', '.join(_DAYS)}")
    t = b.get("time", "02:30")
    if not isinstance(t, str) or not _WINDOW.match(t):
        raise InventoryError('relay.backup_repository.time: "HH:MM" UTC, in quotes')
    return BackupRepository(
        endpoint=_fqdn(b["endpoint"], "relay.backup_repository.endpoint"), region=b["region"], bucket=bucket,
        path=path, uri_style=style, full_day=day, time=t,
        retention_full=_int(b.get("retention_full", 2), "relay.backup_repository.retention_full", 1, 52, "a count"))


def _tunnel(d: object, server: str, client: str) -> Tunnel:
    t = _section(d, "tunnel", {"server", "client", "udp_port", "net"}, {"server", "client", "udp_port", "net"})
    if _fqdn(t["server"], "tunnel.server") != server:
        raise InventoryError(f"tunnel.server must be the relay host ({server})")
    if _fqdn(t["client"], "tunnel.client") != client:
        raise InventoryError(f"tunnel.client must be the main-link host ({client})")
    try:
        net = ipaddress.IPv4Network(t["net"]) if isinstance(t["net"], str) else None
    except ValueError:
        net = None
    if net is None or net.prefixlen != 30 or not net.is_private:
        raise InventoryError("tunnel.net: must be a private IPv4 /30 (for example 10.77.0.0/30)")
    return Tunnel(server=server, client=client, udp_port=_port(t["udp_port"], "tunnel.udp_port"), net=net)


_USER = re.compile(r"^([a-z_][a-z0-9_-]*\$?|[0-9]+)$")


def _known_drops(d: object, hosts: dict) -> tuple:
    if d is None:
        return ()
    if not isinstance(d, list):
        raise InventoryError("known_drops: must be a list (or left out)")
    out = []
    for n, e in enumerate(d, 1):
        name = f"known_drops[{n}]"
        k = _section(e, name, {"user", "proto", "port", "to", "hosts", "why"}, {"user", "proto", "why"})
        user = str(k["user"]) if isinstance(k["user"], (str, int)) and not isinstance(k["user"], bool) else ""
        if not _USER.match(user):
            raise InventoryError(f"{name}.user: a user name or a uid, as the alert names it")
        proto = k["proto"]
        if proto not in ("tcp", "udp", "icmp", "icmpv6"):
            raise InventoryError(f"{name}.proto: tcp, udp, icmp or icmpv6")
        port = None
        if "port" in k:
            if proto.startswith("icmp"):
                raise InventoryError(f"{name}.port: not for {proto}")
            port = _port(k["port"], f"{name}.port")
        to = None
        if "to" in k:
            try:
                to = str(ipaddress.ip_network(k["to"], strict=False)) if isinstance(k["to"], str) else None
            except ValueError:
                to = None
            if to is None:
                raise InventoryError(f"{name}.to: an address or network, in quotes (for example \"192.0.2.10\")")
        names = k.get("hosts", [])
        if not isinstance(names, list) or not all(isinstance(h, str) and h.lower() in hosts for h in names):
            raise InventoryError(f"{name}.hosts: a list of host names from hosts (or left out: every host)")
        why = k["why"]
        if not isinstance(why, str) or len(why.strip()) < 10 or "\n" in why.strip():
            raise InventoryError(f"{name}.why: one plain sentence: what sends it and why it is harmless")
        out.append(KnownDrop(user=user, proto=proto, why=why.strip().rstrip("."), port=port, to=to,
                             hosts=tuple(h.lower() for h in names)))
    return tuple(out)


def validate(doc: object) -> Inventory:
    top = _section(doc, "inventory", {"version", "hosts", "alerts", "tunnel", "key_release", "relay", "known_drops"},
                   {"version", "hosts", "alerts"})
    if top["version"] != 2:
        raise InventoryError("version: must be 2")
    if not isinstance(top["hosts"], dict) or not top["hosts"]:
        raise InventoryError("hosts: must name at least one host")
    hosts: dict[str, HostEntry] = {}
    for name, entry in top["hosts"].items():
        e = _host_entry(name, entry)
        if e.name in hosts:
            raise InventoryError(f"hosts: {e.name} is listed twice")
        hosts[e.name] = e
    alerts = _alerts(top["alerts"])
    known = _known_drops(top.get("known_drops"), hosts)

    relays = [h for h in hosts.values() if "relay" in h.roles]
    links = [h for h in hosts.values() if "main-link" in h.roles]
    if len(relays) > 1:
        raise InventoryError("hosts: exactly one relay host (F5); the relay role is listed on "
                             + ", ".join(h.name for h in relays))
    if len(links) > 1:
        raise InventoryError("hosts: one main-link host only")
    shared = {"relay", "tunnel", "key_release"} & set(top)
    if not relays:
        if links:
            raise InventoryError("hosts: main-link needs a relay host to link to")
        if shared:
            raise InventoryError(f"{', '.join(sorted(shared))}: no host has the relay role; add the role or remove "
                                 "the section")
        return Inventory(hosts=hosts, alerts=alerts, known_drops=known)
    relay_host = relays[0]
    if not links:
        raise InventoryError("hosts: the relay role needs a main-link host (key release and tunnel)")
    link = links[0]
    if link.ipv4 is None and not link.ipv4_asked:
        raise InventoryError(f"hosts.{link.name}.ipv4: needed, the relay host accepts the tunnel from it only "
                             "(an address, or 'asked': asked on the relay host and kept there)")
    missing = {"relay", "tunnel", "key_release"} - set(top)
    if missing:
        raise InventoryError(f"missing setting(s) for the relay role: {', '.join(sorted(missing))}")
    kr = _section(top["key_release"], "key_release", {"port"}, {"port"})
    return Inventory(
        hosts=hosts, alerts=alerts,
        tunnel=_tunnel(top["tunnel"], relay_host.name, link.name),
        key_release_port=_port(kr["port"], "key_release.port"),
        relay=_relay(top["relay"], relay_host.name),
        known_drops=known,
    )


def default_path(tool_dir: str) -> str:
    return posixpath.join(tool_dir, INVENTORY_NAME)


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
