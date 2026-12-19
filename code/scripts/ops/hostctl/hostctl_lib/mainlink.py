"""The main-link role on main: the key release for the relay host, and nothing else.

main runs Plesk, Keycloak and the old relay (container beap-coordination, the way back). This role
touches none of them: no firewall (Plesk's), no SSH, no updates policy, no reboot timer. It adds:
  1. packages wireguard-tools and tang (Ubuntu's own builds); before tang is installed, its socket
     is set to the tunnel address, so it never takes port 80 from Plesk's web server;
  2. the tunnel: main's WireGuard key (made here, never leaves) and interface wg-relay, which
     connects to the relay host and keeps the connection up (keepalive 25 s);
  3. the key release (Tang) on the tunnel address only, port key_release.port; its keys are made
     here and stay here; the relay host pins the thumbprint of its signing key;
  4. main's own alerts (its own alert mailbox, asked here) and a health check every minute: the
     relay host does not answer through the tunnel, or the key release does not answer.
check prints the one rule Plesk's firewall needs. main's public block is printed after the run.
"""

from __future__ import annotations

import json

from . import alerts, link, paths
from .inventory import HostEntry, Inventory
from .plan import Change
from .relay import IFACE, WG_CONF, WG_KEY, _active, _current, installed, wg_conf_changes, wg_key_change, wg_public
from .report import Report
from .system import Host

PACKAGES = ("wireguard-tools", "tang")
TANG_DIR = "/var/lib/tang"
TANG_KEYGEN = "/usr/libexec/tangd-keygen"
TANG_SOCKET = "tangd.socket"
TANG_DROPIN = f"{paths.UNIT_DIR}/{TANG_SOCKET}.d/50-hostctl.conf"
HANDSHAKE_LATE_S = 180
SUPPORTED_UBUNTU = ("24.04", "26.04")


def wg_client_conf(inv: Inventory, local: dict) -> str:
    t = inv.tunnel
    relay = inv.host(t.server)
    return ("# Written by hostctl (main-link role). The tunnel to the relay host: main connects, keeps it up.\n"
            f"# The private key is in {WG_KEY} (root only) and never leaves this host.\n"
            "[Interface]\n"
            f"Address = {t.client_address}/{t.net.prefixlen}\n"
            f"PostUp = wg set %i private-key {WG_KEY}\n"
            "\n[Peer]\n"
            f"# {relay.name} (the relay host)\n"
            f"PublicKey = {local.get('relay_wg', '')}\n"
            f"Endpoint = {relay.ipv4}:{t.udp_port}\n"
            f"AllowedIPs = {t.server_address}/32\n"
            "PersistentKeepalive = 25\n")


def tang_dropin(inv: Inventory) -> str:
    return ("# Written by hostctl (main-link role): the key release listens on the tunnel address only.\n"
            "[Socket]\nListenStream=\n"
            f"ListenStream={inv.tunnel.client_address}:{inv.key_release_port}\nFreeBind=yes\n")


def signing_thumbprint(host: Host) -> str | None:
    """The thumbprint of Tang's signing key (the key with key_ops verify), as clevis pins it."""
    if not host.is_dir(TANG_DIR):
        return None
    thps = []
    for n in host.listdir(TANG_DIR):
        if not n.endswith(".jwk") or n.startswith("."):
            continue
        try:
            jwk = json.loads(host.read_text(f"{TANG_DIR}/{n}"))
        except (OSError, ValueError):
            continue
        if "verify" in jwk.get("key_ops", []):
            thps.append(link.thumbprint(jwk))
    return sorted(thps)[0] if len(thps) == 1 else None


def health_units() -> dict[str, str]:
    return {
        "hostctl-health.service": (
            "[Unit]\nDescription=hostctl: health check and alerts (main-link)\n\n"
            f"[Service]\nType=oneshot\nExecStart={paths.BIN_LINK} health\nTimeoutStartSec=300\n"),
        "hostctl-health.timer": (
            "[Unit]\nDescription=hostctl: health check every minute\n\n"
            "[Timer]\nOnBootSec=2min\nOnUnitActiveSec=1min\nAccuracySec=10s\n\n[Install]\nWantedBy=timers.target\n"),
    }


def check(host: Host, inv: Inventory, me: HostEntry) -> Report:
    from .relay_checks import os_release
    rep = Report()
    osr = os_release(host)
    if osr.get("ID") != "ubuntu" or osr.get("VERSION_ID") not in SUPPORTED_UBUNTU:
        rep.fail(f"{me.name}: main-link supports Ubuntu {' and '.join(SUPPORTED_UBUNTU)} "
                 f"(this is {osr.get('PRETTY_NAME', 'unknown')})")
    else:
        rep.ok(f"Ubuntu {osr['VERSION_ID']}")
    if host.exists("/usr/local/psa") or host.which("plesk"):
        rep.ok("Plesk is installed: its firewall, web server, Keycloak and the old relay are left as they are")
    else:
        rep.info("no Plesk found; main-link changes no firewall all the same")
    conf = _current(host, WG_CONF)
    if conf is not None and not conf.startswith("# Written by hostctl"):
        rep.fail(f"{WG_CONF} exists and was not written by hostctl; the interface name {IFACE} is taken")
    dropin = _current(host, TANG_DROPIN)
    if "tang" in installed(host, ["tang"]) and dropin is None:
        rep.fail("tang is installed already, not by hostctl: its socket may listen on port 80; remove it or move it")
    port = inv.key_release_port
    users = [l for l in host.run(["ss", "-Hltn"]).out.splitlines() if l.split()[3:4] and
             l.split()[3].rsplit(":", 1)[-1] == str(port) and inv.tunnel.client_address not in l.split()[3]]
    if users:
        rep.fail(f"port {port} is in use on another address ({users[0].split()[3]}); the key release needs it")
    if not host.exists(TANG_KEYGEN) and "tang" in installed(host, ["tang"]):
        rep.fail(f"{TANG_KEYGEN} not found: this tang package keeps its key tool elsewhere")
    t = inv.tunnel
    relay = inv.host(t.server)
    rep.info(f"Plesk firewall on {me.short} (Tools & Settings > Firewall), add once by hand: allow incoming TCP "
             f"{port} and ICMP from {t.server_address} (the relay host, through the tunnel); if it filters outgoing "
             f"traffic, allow outgoing UDP to {relay.ipv4} port {t.udp_port}. The same in main's provider firewall, "
             "if it has one. hostctl never changes either.")
    return rep


def changes(host: Host, inv: Inventory, me: HostEntry, local: dict, alert_answers: dict | None,
            tool_entry: str) -> list[Change]:
    out: list[Change] = []
    out += _dropin_change(host, inv)
    missing = [p for p in PACKAGES if p not in installed(host, PACKAGES)]
    if missing:
        def install() -> None:
            host.change(["apt-get", "update"], "refresh the package lists", env={"DEBIAN_FRONTEND": "noninteractive"})
            host.change(["apt-get", "install", "-y", "--no-install-recommends", *missing], "install packages",
                        env={"DEBIAN_FRONTEND": "noninteractive"})
        out.append(Change(f"install from Ubuntu: {', '.join(missing)} (tang's socket is on the tunnel address "
                          "before it is installed)", install))
    if not host.run(["getent", "passwd", alerts.USER]).ok:
        out.append(Change(f"create the system user {alerts.USER} (sends main's own alerts)",
                          lambda: host.change(["useradd", "--system", "--no-create-home", "--home-dir", "/nonexistent",
                                               "--shell", "/usr/sbin/nologin", alerts.USER], "create the alert user")))
    if alert_answers:
        out += alerts.config_changes(host, alert_answers)
    out += wg_key_change(host, "")
    out += wg_conf_changes(host, wg_client_conf(inv, local))
    if not signing_thumbprint(host):
        def keygen() -> None:
            host.change([TANG_KEYGEN, TANG_DIR], "make Tang's keys")
            host.change(["chown", "-R", f"--reference={TANG_DIR}", TANG_DIR], "Tang's keys belong to its directory's owner")
        out.append(Change(f"key release: make Tang's keys in {TANG_DIR} (they stay on main)", keygen))
    if not _active(host, TANG_SOCKET):
        out.append(Change(f"key release: start {TANG_SOCKET} on {inv.tunnel.client_address}:{inv.key_release_port}",
                          lambda: host.change(["systemctl", "enable", "--now", TANG_SOCKET], "start Tang")))
    link_path = host.readlink(paths.BIN_LINK)
    if link_path != tool_entry:
        out.append(Change(f"link {paths.BIN_LINK} -> {tool_entry}",
                          lambda: host.change(["ln", "-sfn", tool_entry, paths.BIN_LINK], "link the hostctl command")))
    units = []
    for name, text in health_units().items():
        if _current(host, f"{paths.UNIT_DIR}/{name}") != text:
            units.append((name, text))
    if units or not _active(host, "hostctl-health.timer"):
        def enable() -> None:
            for name, text in units:
                host.write_file(f"{paths.UNIT_DIR}/{name}", text.encode(), 0o644, f"unit {name}")
            host.change(["systemctl", "daemon-reload"], "reload systemd")
            host.change(["systemctl", "enable", "--now", "hostctl-health.timer"], "start the health check")
        out.append(Change("health check every minute (hostctl-health.timer): the tunnel and the key release", enable))
    return out


def _dropin_change(host: Host, inv: Inventory) -> list[Change]:
    text = tang_dropin(inv)
    cur = _current(host, TANG_DROPIN)
    if cur == text:
        return []

    def do() -> None:
        host.make_dir(f"{paths.UNIT_DIR}/{TANG_SOCKET}.d", 0o755, "tang socket settings")
        host.write_file(TANG_DROPIN, text.encode(), 0o644, "Tang on the tunnel address only")
        host.change(["systemctl", "daemon-reload"], "reload systemd")
        if _active(host, TANG_SOCKET):
            host.change(["systemctl", "restart", TANG_SOCKET], "move Tang to the tunnel address")
    return [Change(f"{'write' if cur is None else 'update'} {TANG_DROPIN}: Tang listens on "
                   f"{inv.tunnel.client_address}:{inv.key_release_port} only", do, detail=text.rstrip("\n"))]


def public_block_lines(host: Host, me: HostEntry) -> list[str]:
    pub, thp = wg_public(host), signing_thumbprint(host)
    if not pub or not thp:
        return ["[FAIL] main's public block cannot be made yet (WireGuard key or Tang signing key missing)"]
    return ["--- main's public block: paste it on the relay host when hostctl apply asks for it there",
            f"    {link.block(me, pub, thp)}"]


def handshake_age(host: Host, now: float) -> float | None:
    r = host.run(["wg", "show", IFACE, "latest-handshakes"])
    if not r.ok:
        return None
    stamps = [int(c[1]) for c in (l.split() for l in r.out.splitlines()) if len(c) == 2 and c[1].isdigit()]
    if not stamps or max(stamps) == 0:
        return None
    return now - max(stamps)


def conditions(host: Host, inv: Inventory, me: HostEntry, st: dict) -> dict[str, tuple[str, str]]:
    cur: dict[str, tuple[str, str]] = {}
    t = inv.tunnel
    now = host.now()
    age = handshake_age(host, now)
    if age is not None:
        st["tunnel_seen"] = True
    if age is None or age > HANDSHAKE_LATE_S:
        if st.get("tunnel_seen"):
            when = "never" if age is None else f"{int(age)} s ago"
            cur["relay-host"] = ("critical", f"the relay host does not answer through the tunnel (last handshake "
                                             f"{when}); its reboots are withheld while this lasts")
        else:
            cur["relay-host"] = ("info", "the tunnel has not come up yet: the relay host needs main's public block")
    ok, _ = _tang_ok(host, inv)
    if not ok:
        cur["key-release"] = ("critical", f"the key release (Tang) does not answer on {t.client_address}:"
                                          f"{inv.key_release_port}; the relay host cannot open its volume after a boot")
    total, free = host.disk_usage("/")
    if total and free < 2 * 1024**3:
        cur["disk-space"] = ("warning", f"disk /: {free / 1024**3:.1f} GiB free")
    return cur


def _tang_ok(host: Host, inv: Inventory) -> tuple[bool, object]:
    try:
        status, body = host.http_get_json(inv.key_release_url() + "/adv", timeout=5)
    except (OSError, ValueError) as e:
        return False, type(e).__name__
    return status == 200 and isinstance(body, dict) and "payload" in body, body

