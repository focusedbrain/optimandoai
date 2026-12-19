"""The firewall: one table, inet hostctl, owned by the base role. The host's only firewall owner.

- Inbound: drop unless listed. Loopback, replies to this host's own connections, the ICMP and
  ICMPv6 a network needs, and TCP 22 from any address from the first run. Each role adds its own
  rules (role_rules); the base role writes them, no role touches the table itself.
- Outbound: drop unless listed (output_rules). Each rule names what it lets through, mostly by the
  user that sends: the local resolver, time sync, apt, root's HTTPS and name check, the alert
  sender on the alert port. No mail port is open except the alert port for the alert user; port
  25 comes only with a mail role. Everything else is refused at once and logged (rate limited).
- No forward chain: the base role does not route. fail2ban's table is left as it is.
- The provider's own firewall is a second layer hostctl never sets: provider_lines() prints what
  to allow there, by port only.

A run never cuts the session it runs in: port 22 and replies are accepted before anything is
dropped. A changed rule set is loaded live first, with a revert armed in systemd; it becomes the
boot rule set only after the author has confirmed from outside, in a second SSH session, that
port 22 still answers. Without that confirmation the previous rule set is back after 10 minutes,
even if this run was cut off. The confirmation counts only from an SSH session opened after it was
asked for: a session opened before proves only that an open connection survived.
"""

from __future__ import annotations

import difflib
import ipaddress
import json
import re
import secrets
import time
from dataclasses import dataclass

from . import dns, paths
from .facts import local_addresses
from .inventory import HostEntry, Inventory
from .plan import Change
from .system import Host, HostError

TABLE = "inet hostctl"
RULES_FILE = f"{paths.ETC}/firewall.nft"            # loaded at boot by hostctl-firewall.service
PENDING_FILE = f"{paths.STATE_DIR}/firewall.pending.nft"
REVERT_FILE = f"{paths.STATE_DIR}/firewall.revert.nft"
CONFIRM_FILE = f"{paths.RUN_DIR}/ssh-confirm.json"
WANTED_FILE = f"{paths.RUN_DIR}/ssh-confirm-wanted.json"   # code and time of the open request
REVERT_UNIT = "hostctl-firewall-revert"
ALERT_USER = "hostctl-alert"
REVERT_AFTER_S = 720    # the armed revert; the run itself gives up after CONFIRM_WAIT_S
CONFIRM_WAIT_S = 600
POLL_S = 2
CLOCK_SLACK_S = 1       # a session's start time is known to the second (boot time in /proc/stat)
MAIL_PORTS = (25, 465, 587, 2525)
# users the outbound rules name; nft refuses a rule set naming a user that does not exist
SERVICE_USERS = ("_apt", "systemd-resolve", "systemd-network")
METADATA_V4 = "169.254.169.254"   # the provider's metadata service, asked by cloud-init at boot
DROP_LOG = "hostctl-out-drop "
DROP_COUNTER = "out_dropped"       # every refused outbound packet, logged or not (the log is limited)
DROP_LOG_RATE = 6                  # log lines a minute; the counter counts the rest


@dataclass(frozen=True)
class OutRule:
    """One outbound permission: its nft lines, one plain sentence, and what the provider's own
    firewall must let through for it, as (protocol, port, purpose); empty: nothing there."""
    nft: tuple
    says: str
    provider: tuple = ()


# The relay process (in its container, on the host's network) runs as this user and uid. It has no
# outbound rule: it may send only inside this host (loopback). Fixed, so the rules and the
# container agree; the image creates the same uid (packages/coordination-service/Dockerfile).
RELAY_USER = "wrdesk-relay"
RELAY_UID = 51249


def relay_first_rules() -> OutRule:
    """Right after loopback, before every other rule: nothing else from the relay's user leaves."""
    return OutRule((f"meta skuid {RELAY_UID} limit rate {DROP_LOG_RATE}/minute burst 10 packets log prefix "
                    f'"{DROP_LOG}" level info flags skuid',
                    f'meta skuid {RELAY_UID} counter name "{DROP_COUNTER}" reject with icmpx type admin-prohibited'),
                   f"The relay (user {RELAY_USER}, uid {RELAY_UID}) may send only inside this host (loopback: its "
                   "database, nginx, the local copy of the login keys); anything else it sends is refused here, "
                   "before any other rule (also root's HTTPS and time sync), counted and logged.")


def role_rules(inv: Inventory, me: HostEntry, local: dict | None = None) -> tuple[list[str], list[OutRule]]:
    """(input rules, output rules) the host's other roles need. The relay role: HTTPS and the
    certificate challenge in, the tunnel from main only; out: root to the key release through the
    tunnel, the tunnel's own packets to main, and pgBackRest (user postgres) to the backup store
    once a repository is in the inventory. local: the answers kept on this host (link.py)."""
    if "relay" not in me.roles or inv.tunnel is None or inv.relay is None:
        return [], []
    from .link import main_ipv4
    t, port = inv.tunnel, inv.key_release_port
    main = main_ipv4(inv, local or {})
    inp = ['tcp dport { 80, 443 } accept comment "relay: HTTPS, and HTTP for the certificate challenge only"']
    out = [OutRule((f'meta skuid 0 ip daddr {t.client_address} tcp dport {port} accept comment "key release on main"',),
                   f"root may reach the key release on main (Tang) at {t.client_address}:{port}, inside the tunnel: "
                   "it unlocks the relay's data volume after a boot.")]
    if main:
        inp.append(f'ip saddr {main} udp dport {t.udp_port} accept comment "tunnel from main"')
        out.append(OutRule((f'ip daddr {main} udp sport {t.udp_port} accept comment "tunnel to main"',),
                           f"The tunnel's own packets (WireGuard, from UDP {t.udp_port}) may reach main's address.",
                           (("UDP", t.udp_port, "tunnel to main (replies; to main's IPv4 only)"),)))
    if inv.relay.backup_repository is not None:
        b = inv.relay.backup_repository
        out.append(OutRule(('meta skuid "postgres" tcp dport 443 accept comment "pgBackRest to the backup store"',),
                           f"pgBackRest (user postgres) may reach the backup store over HTTPS (TCP 443, {b.endpoint}).",
                           (("TCP", 443, "the backup store (postgres)"),)))
    return inp, out


def _set(items) -> str:
    items = list(items)
    return str(items[0]) if len(items) == 1 else "{ " + ", ".join(str(i) for i in items) + " }"


def _and(items) -> str:
    items = [str(i) for i in items]
    return items[0] if len(items) == 1 else ", ".join(items[:-1]) + f" and {items[-1]}"


def listening_tcp_ports(inv: Inventory, me: HostEntry) -> list[int]:
    """The TCP ports this host accepts connections on (22; the roles add theirs)."""
    return sorted({port for proto, port, _ in inbound_ports(inv, me) if proto == "TCP" and port})


# A late reply of a server on this host (sshd answering a scanner that is gone) to a connection
# conntrack no longer tracks: from a listening port, never a SYN, conntrack state invalid (a FIN)
# or new (an ACK that conntrack's loose pickup takes up as a new connection). The first packet of
# every connection this host opens is a SYN alone, so it never matches and always reaches the log.
LATE_REPLY_FLAGS = "tcp flags & (fin|syn|rst|ack) != syn"


def late_replies_rule(inv: Inventory, me: HostEntry) -> OutRule:
    ports = listening_tcp_ports(inv, me)
    return OutRule((f"tcp sport {_set(ports)} {LATE_REPLY_FLAGS} ct state {{ new, invalid }} drop",),
                   f"Late replies from this host's listening ports (TCP {_and([str(p) for p in ports])}) to "
                   "connections the firewall no longer tracks, such as sshd answering a scanner that has gone, are "
                   "dropped without a log line; they never start with SYN, and every connection this host opens "
                   "does, so those always reach the log.")


def output_rules(inv: Inventory, me: HostEntry, cloud_init: bool, local: dict | None = None) -> list[OutRule]:
    """Everything this host may send, in order. Policy drop; the last rules log and reject."""
    port = inv.alerts.smtp_port
    v4 = [r for r in dns.PUBLIC_RESOLVERS if ":" not in r]
    v6 = [r for r in dns.PUBLIC_RESOLVERS if ":" in r]
    rules = [
        OutRule(('oif "lo" accept',),
                "Traffic inside this host (loopback, also to its own addresses) is allowed."),
        *([relay_first_rules()] if "relay" in me.roles else []),
        OutRule(("ct state established,related accept",),
                "Replies to connections this host accepted (SSH) and to the ones allowed below, with their "
                "ICMP errors, are allowed."),
        late_replies_rule(inv, me),
        OutRule((f'meta skuid "{ALERT_USER}" tcp dport {port} accept comment "this host\'s alert mail"',),
                f"The alert sender (user {ALERT_USER}) may reach TCP {port} at the alert mailbox provider; "
                "no other user may use a mail port.",
                (("TCP", port, f"alert mail ({ALERT_USER})"),)),
        OutRule(("icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert, mld-listener-report, "
                 "mld2-listener-report } accept",),
                "IPv6 router solicitations, neighbour discovery and multicast listener reports, which IPv6 needs "
                "to work, are allowed."),
        OutRule(("icmp type echo-request accept", "icmpv6 type echo-request accept"),
                "Ping (ICMP and ICMPv6 echo requests) from this host is allowed, for diagnosis."),
        OutRule(('meta skuid "systemd-network" udp sport 68 udp dport 67 accept',
                 'meta skuid "systemd-network" udp sport 546 udp dport 547 accept'),
                "systemd-networkd (user systemd-network) may renew this host's address by DHCP (UDP 67) and "
                "DHCPv6 (UDP 547).",
                (("UDP", 67, "DHCP, if the provider's firewall filters it"),
                 ("UDP", 547, "DHCPv6, if the provider's firewall filters it"))),
        OutRule(('meta skuid "systemd-resolve" meta l4proto { tcp, udp } th dport 53 accept',),
                "The local resolver systemd-resolved (user systemd-resolve) may ask DNS servers on port 53 (UDP "
                "and TCP); every program's name lookups go through it.",
                (("UDP", 53, "DNS"), ("TCP", 53, "DNS"))),
        OutRule((f"meta skuid 0 ip daddr {_set(v4)} meta l4proto {{ tcp, udp }} th dport 53 accept",
                 f"meta skuid 0 ip6 daddr {_set(v6)} meta l4proto {{ tcp, udp }} th dport 53 accept"),
                f"root may ask the public resolvers of the name check ({', '.join(dns.PUBLIC_RESOLVERS)}) on "
                "port 53 (UDP and TCP).",
                (("UDP", 53, "DNS"), ("TCP", 53, "DNS"))),
        OutRule(("udp dport 123 accept", "tcp dport 4460 accept"),
                "Time sync may reach NTP servers on UDP 123 and NTS key exchange on TCP 4460 (any user: the "
                "time daemon's user differs between Ubuntu releases).",
                (("UDP", 123, "time (NTP)"), ("TCP", 4460, "time (NTS key exchange)"))),
        OutRule(('meta skuid "_apt" tcp dport { 80, 443 } accept',),
                "apt and unattended-upgrades download package lists and packages as user _apt over HTTP "
                "(TCP 80) and HTTPS (TCP 443).",
                (("TCP", 80, "updates (apt)"), ("TCP", 443, "updates (apt)"))),
        OutRule(("meta skuid 0 tcp dport 443 accept",),
                "root may open HTTPS connections (TCP 443): git fetch of the hostctl checkout in the bootstrap "
                "line, Ubuntu Pro and ESM.",
                (("TCP", 443, "git fetch of hostctl, Ubuntu Pro (root)"),)),
    ]
    if cloud_init:
        rules.append(OutRule((f"meta skuid 0 ip daddr {METADATA_V4} tcp dport 80 accept",),
                             f"cloud-init (root) may ask the provider's metadata service at {METADATA_V4} on TCP 80 "
                             "when it starts at boot."))
    rules += role_rules(inv, me, local)[1]
    rules.append(OutRule((f'limit rate {DROP_LOG_RATE}/minute burst 10 packets log prefix "{DROP_LOG}" level info '
                          "flags skuid",
                          f'counter name "{DROP_COUNTER}" reject with icmpx type admin-prohibited'),
                         f"Everything else is refused at once, counted, and logged with the sending user, at most "
                         f"{DROP_LOG_RATE} lines a minute (journalctl -k -g {DROP_LOG.strip()}); the health check alerts "
                         f"on it. In particular TCP {_and([p for p in MAIL_PORTS if p != port])}, "
                         f"and {port} for every user except {ALERT_USER}."))
    return rules


def inbound_ports(inv: Inventory, me: HostEntry) -> list[tuple]:
    """(protocol, port, purpose) the provider's firewall must let in. The roles add theirs."""
    ports = [("TCP", 22, "SSH"), ("ICMP and ICMPv6", None, "ping, ICMP errors, IPv6 neighbour discovery")]
    if "relay" in me.roles and inv.tunnel is not None:
        ports += [("TCP", 80, "the relay's certificate challenge (Let's Encrypt)"), ("TCP", 443, "the relay (HTTPS)"),
                  ("UDP", inv.tunnel.udp_port, "tunnel from main (from main's IPv4 only)")]
    return ports


def _port_lines(entries) -> list[str]:
    merged: dict = {}
    for proto, port, why in entries:
        merged.setdefault((proto, port), [])
        if why not in merged[(proto, port)]:
            merged[(proto, port)].append(why)
    order = sorted(merged, key=lambda k: (k[1] is None, k[1] or 0, k[0]))
    return [f"  {proto}{'' if port is None else f' {port}'}: {', '.join(merged[(proto, port)])}" for proto, port in order]


def provider_lines(inv: Inventory, me: HostEntry) -> list[str]:
    """What the provider's firewall should allow for this host, by port only: a second layer that
    hostctl never sets. Built from the same rules as table inet hostctl."""
    out_entries = [p for r in output_rules(inv, me, cloud_init=False) for p in r.provider]
    out_entries.append(("ICMP and ICMPv6", None, "ping, ICMP errors, IPv6 neighbour discovery"))
    open_tcp = {port for proto, port, _ in out_entries if proto == "TCP"}
    closed = [p for p in MAIL_PORTS if p not in open_tcp]
    return [
        f"--- provider firewall for {me.name}: a second layer, set by you in the provider's panel; hostctl never "
        "sets it. By port only:",
        "inbound, allow:",
        *_port_lines(inbound_ports(inv, me)),
        "outbound, allow:",
        *_port_lines(out_entries),
        f"everything else blocked in both directions, in particular outbound TCP {_and(closed)}.",
        "If that firewall does not let replies to allowed connections through by itself, allow them as well.",
    ]


def render(inv: Inventory, me: HostEntry, cloud_init: bool = False, local: dict | None = None) -> str:
    inp, _ = role_rules(inv, me, local)
    lines = [
        "#!/usr/sbin/nft -f",
        f"# Written by hostctl (base role) for {me.name}. Do not edit: the next run replaces it.",
        "# The only firewall table of this host besides fail2ban's (inet f2b-table, left as it is).",
        f"table {TABLE}",
        f"delete table {TABLE}",
        f"table {TABLE} {{",
        f"\tcounter {DROP_COUNTER} {{",
        "\t\tpackets 0 bytes 0",
        "\t}",
        "\tchain input {",
        "\t\ttype filter hook input priority filter; policy drop;",
        '\t\tiif "lo" accept',
        "\t\tct state established,related accept",
        "\t\tct state invalid drop",
        "\t\ticmp type { destination-unreachable, time-exceeded, parameter-problem } accept",
        "\t\ticmp type echo-request limit rate 20/second accept",
        "\t\ticmpv6 type { destination-unreachable, packet-too-big, time-exceeded, parameter-problem, "
        "mld-listener-query, nd-router-advert, nd-neighbor-solicit, nd-neighbor-advert } accept",
        "\t\ticmpv6 type echo-request limit rate 20/second accept",
        "\t\tip6 saddr fe80::/10 udp sport 547 udp dport 546 accept",
        '\t\ttcp dport 22 accept comment "ssh: keys only, from any address"',
        *[f"\t\t{r}" for r in inp],
        "\t}",
        "\tchain output {",
        "\t\ttype filter hook output priority filter; policy drop;",
        *[f"\t\t{line}" for r in output_rules(inv, me, cloud_init, local) for line in r.nft],
        "\t}",
        "}",
    ]
    return "\n".join(lines) + "\n"


def _read(host: Host, path: str) -> str | None:
    try:
        return host.read_text(path) if host.exists(path) else None
    except OSError:
        return None


def table_loaded(host: Host) -> bool:
    return host.run(["nft", "list", "table", *TABLE.split()]).ok


def dropped_count(host: Host) -> int | None:
    """Refused outbound packets since the rule set was loaded (it starts at 0 on every load and
    boot), or None when it cannot be read (no table, or a rule set from before the counter)."""
    r = host.run(["nft", "list", "counter", *TABLE.split(), DROP_COUNTER])
    m = re.search(r"\bpackets (\d+)", r.out) if r.ok else None
    return int(m.group(1)) if m else None


def changes(host: Host, inv: Inventory, me: HostEntry, nft_installed: bool, pending: list,
            cloud_init: bool = False, before: Change | None = None, local: dict | None = None) -> list[Change]:
    """The firewall change of this run, if any. `pending` receives True when a rule set is loaded
    that still needs the outside confirmation before it becomes the boot rule set. `before` (the
    units switched off because the rules leave them nothing to reach) runs inside the firewall
    step, after nft has accepted the new rule set and before it is loaded; with no firewall
    change it is a step of its own."""
    text = render(inv, me, cloud_init, local)
    current = _read(host, RULES_FILE)
    loaded = nft_installed and table_loaded(host)
    if current == text and loaded:
        return [before] if before else []
    diff = "".join(difflib.unified_diff((current or "").splitlines(True), text.splitlines(True),
                                        RULES_FILE + " (now)", RULES_FILE + " (this run)"))

    def do() -> None:
        load_with_revert(host, text, current, before.do if before else None)
        pending.append(True)

    what = ("firewall: load table inet hostctl (port 22 open from the first rule set); it becomes the boot "
            "rule set after you confirm port 22 from outside, else it is reverted after 10 minutes")
    if before:
        what += f"; before loading it, {before.what}"
    sentences = ["outbound, policy drop; each rule in one sentence:",
                 *[f"  - {r.says}" for r in output_rules(inv, me, cloud_init, local)]]
    detail = "\n".join(sentences) + "\n" + (diff.rstrip("\n") or text.rstrip("\n"))
    if local:
        from .link import redact
        detail = redact(detail, inv, local)
    return [Change(what, do, detail=detail, restarts=("firewall table inet hostctl (atomic replace)",))]


def load_with_revert(host: Host, text: str, previous: str | None, before_load=None) -> None:
    host.make_dir(paths.STATE_DIR, 0o700, "hostctl state")
    host.write_file(PENDING_FILE, text.encode(), 0o600, "firewall rule set waiting for the outside check")
    check = host.run(["nft", "-c", "-f", PENDING_FILE])
    if not check.ok:
        raise HostError(f"nft refused the rule set (nothing loaded): {(check.err or check.out).strip()[-500:]}")
    if before_load:
        before_load()
    revert = previous if previous is not None else f"table {TABLE}\ndelete table {TABLE}\n"
    host.write_file(REVERT_FILE, revert.encode(), 0o600, "the rule set to go back to without confirmation")
    host.run(["systemctl", "stop", f"{REVERT_UNIT}.timer", f"{REVERT_UNIT}.service"])
    host.run(["systemctl", "reset-failed", f"{REVERT_UNIT}.timer", f"{REVERT_UNIT}.service"])
    host.change(["systemd-run", f"--unit={REVERT_UNIT}", "--description=hostctl: revert the firewall unless confirmed",
                 f"--on-active={REVERT_AFTER_S}", "--timer-property=AccuracySec=1s",
                 "/usr/sbin/nft", "-f", REVERT_FILE], f"arm the firewall revert ({REVERT_AFTER_S // 60} minutes)")
    host.change(["nft", "-f", PENDING_FILE], "load the rule set")


def print_rules(host: Host, shown=lambda text: text) -> None:
    """The loaded table; shown() removes what must not be printed (main's address, link.redact)."""
    r = host.run(["nft", "list", "table", *TABLE.split()])
    host.say("--- firewall rule set now loaded (nft list table inet hostctl)")
    for line in shown(r.out if r.ok else f"(not loaded: {r.err.strip()})").splitlines():
        host.say(line)
    t = host.run(["nft", "list", "tables"])
    others = [l.strip() for l in t.out.splitlines() if l.strip() and l.strip() != f"table {TABLE}"]
    host.say("other nftables tables (not hostctl's): " + (", ".join(others) if others else "none"))


def _session(value: str) -> tuple[str, str] | None:
    """(client address, client port) of an SSH_CONNECTION value."""
    cols = value.split()
    return (cols[0], cols[1]) if len(cols) == 4 else None


def _utc(t: float) -> str:
    return time.strftime("%H:%M:%S UTC", time.gmtime(t))


def confirm_lines(me: HostEntry, code: str) -> list[str]:
    return [
        "Leave this session open. Confirm port 22 from a NEW connection, one of:",
        "  in a terminal on your own computer (not logged in to this host):",
        f"      ssh root@{me.name} {paths.BIN_LINK} confirm-ssh {code}",
        "  in a second SSH session to this host that you open from your own computer now:",
        f"      {paths.BIN_LINK} confirm-ssh {code}",
        "A session that was already open does not count: it shows only that an open connection survived.",
    ]


def outside_check(host: Host, me: HostEntry, rules_pending: bool) -> bool:
    """The author confirms from outside, in a new SSH session, that port 22 answers.

    With a pending rule set: confirmed -> it becomes the boot rule set; not confirmed -> the
    previous one is loaded again now. Returns True when confirmed."""
    code = secrets.token_hex(4)
    own = _session(host.env("SSH_CONNECTION"))
    host.make_dir(paths.RUN_DIR, 0o700, "hostctl run state")
    host.remove_file(CONFIRM_FILE, "an older confirmation")
    since = host.now()
    host.write_file(WANTED_FILE, json.dumps({"code": code, "since": since}).encode(), 0o600,
                    "the confirmation this run waits for")
    host.say("--- outside check: port 22 must still answer from outside")
    for line in confirm_lines(me, code):
        host.say(line)
    host.say(f"Waiting up to {CONFIRM_WAIT_S // 60} minutes." + (" Without it the firewall goes back to the previous "
             "rule set." if rules_pending else ""))
    deadline = host.now() + CONFIRM_WAIT_S
    confirmed = None
    next_note = host.now() + 60
    try:
        while host.now() < deadline:
            confirmed = _confirmation(host, code, own, since)
            if confirmed:
                break
            if host.now() >= next_note:
                host.say(f"still waiting ({int((deadline - host.now()) // 60) + 1} min left)")
                next_note += 60
            host.sleep(POLL_S)
    except KeyboardInterrupt:
        host.say("interrupted")
    host.remove_file(WANTED_FILE, "the confirmation is no longer waited for")
    if confirmed:
        host.say(f"[ok] port 22 answered from outside: a new session from {confirmed}")
        if rules_pending:
            persist(host)
        return True
    host.say("[FAIL] port 22 was not confirmed from outside")
    if rules_pending:
        revert_now(host)
    return False


def _confirmation(host: Host, code: str, own: tuple[str, str] | None, since: float) -> str | None:
    text = _read(host, CONFIRM_FILE)
    if not text:
        return None
    try:
        data = json.loads(text)
    except ValueError:
        return None
    if data.get("code") != code:
        return None
    session = _session(str(data.get("ssh_connection", "")))
    if session is None or session == own:
        return None
    started = data.get("session_started")
    if not isinstance(started, (int, float)) or started < since - CLOCK_SLACK_S:
        return None
    return session[0]


def confirm_ssh(host: Host, code: str) -> int:
    """Run by the author in a new SSH session (`hostctl confirm-ssh CODE`)."""
    session = _session(host.env("SSH_CONNECTION"))
    if session is None:
        host.say("[FAIL] this is not an SSH session: run it over SSH from your own computer")
        return 1
    try:
        client = ipaddress.ip_address(session[0])
    except ValueError:
        host.say("[FAIL] SSH_CONNECTION is not readable")
        return 1
    if client.is_loopback or str(client) in local_addresses(host):
        host.say("[FAIL] this session comes from this host itself; open it from your own computer")
        return 1
    if not (len(code) == 8 and all(c in "0123456789abcdef" for c in code)):
        host.say("[FAIL] the code is the 8 characters the first session printed")
        return 1
    try:
        wanted = json.loads(_read(host, WANTED_FILE) or "null")
    except ValueError:
        wanted = None
    if not isinstance(wanted, dict) or wanted.get("code") != code:
        host.say("[FAIL] no hostctl apply on this host waits for this code; use the code the first session "
                 "printed, while it waits")
        return 1
    started = host.session_started()
    if started is None:
        host.say("[FAIL] the start time of this SSH session cannot be read; open a new session and run it again")
        return 1
    since = float(wanted.get("since", 0))
    if started < since - CLOCK_SLACK_S:
        host.say(f"[FAIL] this SSH session was opened at {_utc(started)}, before the confirmation was asked for "
                 f"({_utc(since)}): it shows only that an open connection survived. Open a new SSH session from "
                 "your own computer and run the command there")
        return 1
    host.make_dir(paths.RUN_DIR, 0o700, "hostctl run state")
    host.write_file(CONFIRM_FILE, json.dumps({"code": code, "ssh_connection": host.env("SSH_CONNECTION"),
                                              "session_started": started}).encode(), 0o600, "outside check")
    host.say(f"recorded: port 22 answers from {client} in a session opened at {_utc(started)}. "
             "Go back to the first session.")
    return 0


def persist(host: Host) -> None:
    text = host.read_text(PENDING_FILE)
    host.make_dir(paths.ETC, 0o700, "hostctl settings")
    host.write_file(RULES_FILE, text.encode(), 0o600, "the boot rule set")
    host.change(["systemctl", "stop", f"{REVERT_UNIT}.timer"], "disarm the firewall revert")
    host.change(["systemctl", "enable", "hostctl-firewall.service"], "load the rule set at boot")
    host.remove_file(PENDING_FILE, "now the boot rule set")


def revert_now(host: Host) -> None:
    host.change(["nft", "-f", REVERT_FILE], "load the previous rule set again")
    host.run(["systemctl", "stop", f"{REVERT_UNIT}.timer"])
    host.remove_file(PENDING_FILE, "reverted")
    host.say("the firewall is back to the rule set it had before this run")
