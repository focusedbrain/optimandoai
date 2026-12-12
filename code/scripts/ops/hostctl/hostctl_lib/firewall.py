"""The firewall: one table, inet hostctl, owned by the base role. The host's only firewall owner.

- Inbound: drop unless listed. Loopback, replies to this host's own connections, the ICMP and
  ICMPv6 a network needs, and TCP 22 from any address from the first run. Each role adds its own
  rules (role_rules); the base role writes them, no role touches the table itself.
- Outbound: open. The alert sender's own user is let through first, so a role that later rejects
  outgoing submission (the mail roles) never blocks this host's alerts.
- No forward chain: the base role does not route. fail2ban's table is left as it is.

A run never cuts the session it runs in: port 22 and replies are accepted before anything is
dropped. A changed rule set is loaded live first, with a revert armed in systemd; it becomes the
boot rule set only after the author has confirmed from outside, in a second SSH session, that
port 22 still answers. Without that confirmation the previous rule set is back after 10 minutes,
even if this run was cut off.
"""

from __future__ import annotations

import difflib
import ipaddress
import secrets

from . import paths
from .facts import local_addresses
from .inventory import HostEntry, Inventory
from .plan import Change
from .system import Host, HostError

TABLE = "inet hostctl"
RULES_FILE = f"{paths.ETC}/firewall.nft"            # loaded at boot by hostctl-firewall.service
PENDING_FILE = f"{paths.STATE_DIR}/firewall.pending.nft"
REVERT_FILE = f"{paths.STATE_DIR}/firewall.revert.nft"
CONFIRM_FILE = f"{paths.RUN_DIR}/ssh-confirm.json"
REVERT_UNIT = "hostctl-firewall-revert"
ALERT_USER = "hostctl-alert"
REVERT_AFTER_S = 720    # the armed revert; the run itself gives up after CONFIRM_WAIT_S
CONFIRM_WAIT_S = 600
POLL_S = 2


def role_rules(inv: Inventory, me: HostEntry) -> tuple[list[str], list[str]]:
    """(input rules, output rules) the host's other roles need. None are built yet."""
    return [], []


def render(inv: Inventory, me: HostEntry) -> str:
    inp, out = role_rules(inv, me)
    alert_port = inv.alerts.smtp_port
    lines = [
        "#!/usr/sbin/nft -f",
        f"# Written by hostctl (base role) for {me.name}. Do not edit: the next run replaces it.",
        "# The only firewall table of this host besides fail2ban's (inet f2b-table, left as it is).",
        f"table {TABLE}",
        f"delete table {TABLE}",
        f"table {TABLE} {{",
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
        "\t\ttype filter hook output priority filter; policy accept;",
        f'\t\tmeta skuid "{ALERT_USER}" tcp dport {alert_port} accept comment "this host\'s alert mail"',
        *[f"\t\t{r}" for r in out],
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


def changes(host: Host, inv: Inventory, me: HostEntry, nft_installed: bool, pending: list) -> list[Change]:
    """The firewall change of this run, if any. `pending` receives True when a rule set is loaded
    that still needs the outside confirmation before it becomes the boot rule set."""
    text = render(inv, me)
    current = _read(host, RULES_FILE)
    loaded = nft_installed and table_loaded(host)
    if current == text and loaded:
        return []
    diff = "".join(difflib.unified_diff((current or "").splitlines(True), text.splitlines(True),
                                        RULES_FILE + " (now)", RULES_FILE + " (this run)"))

    def do() -> None:
        load_with_revert(host, text, current)
        pending.append(True)

    what = ("firewall: load table inet hostctl (port 22 open from the first rule set); it becomes the boot "
            "rule set after you confirm port 22 from outside, else it is reverted after 10 minutes")
    return [Change(what, do, detail=diff.rstrip("\n") or text.rstrip("\n"), restarts=("firewall table inet hostctl (atomic replace)",))]


def load_with_revert(host: Host, text: str, previous: str | None) -> None:
    host.make_dir(paths.STATE_DIR, 0o700, "hostctl state")
    host.write_file(PENDING_FILE, text.encode(), 0o600, "firewall rule set waiting for the outside check")
    check = host.run(["nft", "-c", "-f", PENDING_FILE])
    if not check.ok:
        raise HostError(f"nft refused the rule set (nothing loaded): {(check.err or check.out).strip()[-500:]}")
    revert = previous if previous is not None else f"table {TABLE}\ndelete table {TABLE}\n"
    host.write_file(REVERT_FILE, revert.encode(), 0o600, "the rule set to go back to without confirmation")
    host.run(["systemctl", "stop", f"{REVERT_UNIT}.timer", f"{REVERT_UNIT}.service"])
    host.run(["systemctl", "reset-failed", f"{REVERT_UNIT}.timer", f"{REVERT_UNIT}.service"])
    host.change(["systemd-run", f"--unit={REVERT_UNIT}", "--description=hostctl: revert the firewall unless confirmed",
                 f"--on-active={REVERT_AFTER_S}", "--timer-property=AccuracySec=1s",
                 "/usr/sbin/nft", "-f", REVERT_FILE], f"arm the firewall revert ({REVERT_AFTER_S // 60} minutes)")
    host.change(["nft", "-f", PENDING_FILE], "load the rule set")


def print_rules(host: Host) -> None:
    r = host.run(["nft", "list", "table", *TABLE.split()])
    host.say("--- firewall rule set now loaded (nft list table inet hostctl)")
    for line in (r.out if r.ok else f"(not loaded: {r.err.strip()})").splitlines():
        host.say(line)
    t = host.run(["nft", "list", "tables"])
    others = [l.strip() for l in t.out.splitlines() if l.strip() and l.strip() != f"table {TABLE}"]
    host.say("other nftables tables (not hostctl's): " + (", ".join(others) if others else "none"))


def _session(value: str) -> tuple[str, str] | None:
    """(client address, client port) of an SSH_CONNECTION value."""
    cols = value.split()
    return (cols[0], cols[1]) if len(cols) == 4 else None


def outside_check(host: Host, me: HostEntry, rules_pending: bool) -> bool:
    """The author confirms from outside, in a second SSH session, that port 22 answers.

    With a pending rule set: confirmed -> it becomes the boot rule set; not confirmed -> the
    previous one is loaded again now. Returns True when confirmed."""
    code = secrets.token_hex(4)
    own = _session(host.env("SSH_CONNECTION"))
    host.make_dir(paths.RUN_DIR, 0o700, "hostctl run state")
    host.remove_file(CONFIRM_FILE, "an older confirmation")
    host.say("--- outside check: port 22 must still answer from outside")
    host.say("Leave this session open. From your own computer, open a second SSH session to this host and run:")
    host.say(f"    ssh root@{me.name} {paths.BIN_LINK} confirm-ssh {code}")
    host.say(f"Waiting up to {CONFIRM_WAIT_S // 60} minutes." + (" Without it the firewall goes back to the previous "
             "rule set." if rules_pending else ""))
    deadline = host.now() + CONFIRM_WAIT_S
    confirmed = None
    next_note = host.now() + 60
    try:
        while host.now() < deadline:
            confirmed = _confirmation(host, code, own)
            if confirmed:
                break
            if host.now() >= next_note:
                host.say(f"still waiting ({int((deadline - host.now()) // 60) + 1} min left)")
                next_note += 60
            host.sleep(POLL_S)
    except KeyboardInterrupt:
        host.say("interrupted")
    if confirmed:
        host.say(f"[ok] port 22 answered from outside: a new session from {confirmed}")
        if rules_pending:
            persist(host)
        return True
    host.say("[FAIL] port 22 was not confirmed from outside")
    if rules_pending:
        revert_now(host)
    return False


def _confirmation(host: Host, code: str, own: tuple[str, str] | None) -> str | None:
    import json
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
    return session[0]


def confirm_ssh(host: Host, code: str) -> int:
    """Run by the author in the second session (`hostctl confirm-ssh CODE`)."""
    import json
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
    host.make_dir(paths.RUN_DIR, 0o700, "hostctl run state")
    host.write_file(CONFIRM_FILE, json.dumps({"code": code, "ssh_connection": host.env("SSH_CONNECTION")}).encode(),
                    0o600, "outside check")
    host.say(f"recorded: port 22 answers from {client}. Go back to the first session.")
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
