"""Alerts: every host sends its own, directly, to a mailbox outside our servers.

No host depends on another to report its own state. The mailbox is asked on each host (login,
sender, receiving address, password); the password is asked on that host, kept there in a
root-only file, and never copied to another host. One password per host where the provider
offers it.

Alerts go out on change, not every minute:
- a new condition, or one that got worse, is sent at once;
- while it lasts it is repeated at most every 6 hours;
- when it is over, one "recovered" message follows;
- an information alert (for example a newer build of a held package) is sent once.
A failed send is logged and tried again at most every 5 minutes; nothing is lost meanwhile.
"""

from __future__ import annotations

import json
import os
import re

from . import paths
from .inventory import HostEntry, Inventory
from .plan import Change
from .state import read as read_json, write as write_json
from .system import Host

CONFIG_FILE = f"{paths.ETC}/alert.json"
PASSWORD_FILE = f"{paths.ETC}/alert-smtp-password"
REPEAT_S = 6 * 3600
RETRY_S = 300
USER = "hostctl-alert"
SEVERITY_ORDER = {"info": 0, "warning": 1, "critical": 2}
_ADDRESS = re.compile(r"^[^@\s]+@([A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)$")


def configured(host: Host) -> bool:
    return host.exists(CONFIG_FILE) and host.exists(PASSWORD_FILE)


def _outside(addr: str, own: set[str]) -> str | None:
    m = _ADDRESS.match(addr)
    if not m:
        return "not an e-mail address"
    domain = m.group(1).lower()
    if any(domain == d or domain.endswith("." + d) for d in own):
        return f"{domain} is one of our own domains; alerts must not depend on our own mail"
    return None


def ask_answers(host: Host, inv: Inventory, me: HostEntry) -> dict | None:
    """The alert mailbox of this host. Returns None when the author gives up."""
    own = inv.own_domains()
    host.say(f"--- alert mailbox of {me.name} (asked on this host only, never copied to another host)")
    host.say(f"Submission host from the inventory: {inv.alerts.smtp_host}:{inv.alerts.smtp_port} ({inv.alerts.tls} TLS).")
    user = host.ask("Login of the alert mailbox: ")
    if not user:
        return None
    sender = host.ask(f"Sender address of alert mails [{user}]: ") or user
    why = _outside(sender, own)
    if why:
        host.say(f"[FAIL] sender {sender}: {why}")
        return None
    rcpt = host.ask("Receiving address for alerts: ")
    why = _outside(rcpt, own)
    if why:
        host.say(f"[FAIL] receiving address {rcpt}: {why}")
        return None
    pw = host.ask_secret(f"Password of the alert mailbox for {me.name} (not shown; use one per host if the provider allows): ")
    if not pw or "\n" in pw:
        host.say("[FAIL] no password given")
        return None
    if host.ask_secret("The same password again: ") != pw:
        host.say("[FAIL] the two passwords differ")
        return None
    return {"user": user, "from": sender, "to": rcpt, "password": pw}


def config_changes(host: Host, answers: dict) -> list[Change]:
    cfg = {k: answers[k] for k in ("user", "from", "to")}

    def do() -> None:
        host.make_dir(paths.ETC, 0o700, "hostctl settings")
        host.write_file(CONFIG_FILE, (json.dumps(cfg, indent=2, sort_keys=True) + "\n").encode(), 0o600,
                        "alert mailbox (no password)")
        host.write_file(PASSWORD_FILE, (answers["password"] + "\n").encode(), 0o600, "alert mailbox password")

    return [Change(f"alerts: write {CONFIG_FILE} (mailbox {cfg['user']}, to {cfg['to']}) and the password file "
                   f"{PASSWORD_FILE} (root only, 0600)", do)]


def send(host: Host, inv: Inventory, me: HostEntry, subject: str, body: str) -> tuple[bool, str]:
    try:
        cfg = json.loads(host.read_text(CONFIG_FILE))
        password = host.read_text(PASSWORD_FILE).rstrip("\n")
    except (OSError, ValueError) as exc:
        return False, f"the alert mailbox is not set up ({type(exc).__name__}); run hostctl alert-setup"
    message = {
        "host": me.short, "smtp_host": inv.alerts.smtp_host, "smtp_port": inv.alerts.smtp_port,
        "tls": inv.alerts.tls, "user": cfg["user"], "password": password, "from": cfg["from"], "to": cfg["to"],
        "subject": subject, "body": body,
    }
    sender = os.path.join(os.path.dirname(os.path.abspath(__file__)), "alert_send.py")
    r = host.run_as(USER, ["/usr/bin/python3", "-I", sender], json.dumps(message), timeout=120)
    if r.ok:
        return True, "sent"
    return False, (r.out or r.err).strip().splitlines()[-1][:200] if (r.out or r.err).strip() else f"exit {r.rc}"


def event(host: Host, inv: Inventory, me: HostEntry, severity: str, key: str, text: str) -> bool:
    """One message about something that happened (a reboot), not a lasting state."""
    ok, detail = send(host, inv, me, f"[hostctl {me.short}] {severity}: {key}",
                      f"[{severity}] {key}: {text}\n\nSent by {me.name} itself (hostctl).\n")
    if not ok:
        host.say(f"alert {key} could not be sent: {detail}")
    return ok


def process(host: Host, inv: Inventory, me: HostEntry, current: dict, now: float) -> None:
    """current: key -> (severity, text). Sends what is due, in one message."""
    st = read_json(host, paths.ALERT_STATE_FILE)
    if st.get("unreadable"):
        st = {}
    active: dict = st.setdefault("active", {})
    infos: dict = st.setdefault("info_sent", {})
    recovered: dict = st.setdefault("recovered", {})

    due: list[tuple[str, str, str]] = []
    for key, (sev, text) in sorted(current.items()):
        if sev == "info":
            if infos.get(key) != text:
                due.append((key, sev, text))
            continue
        a = active.get(key)
        if a is None:
            active[key] = a = {"since": now, "sent": None, "sent_severity": None}
        a["severity"], a["text"] = sev, text
        worse = a["sent_severity"] is None or SEVERITY_ORDER[sev] > SEVERITY_ORDER[a["sent_severity"]]
        if worse or now - a["sent"] >= REPEAT_S:
            due.append((key, sev, text))
    for key in [k for k in active if k not in current or current[k][0] == "info"]:
        a = active.pop(key)
        if a["sent"] is not None:
            recovered[key] = a.get("text", "")
    for key in [k for k in infos if k not in current]:
        infos.pop(key)

    if not due and not recovered:
        write_json(host, st, paths.ALERT_STATE_FILE, "alert state")
        return
    if now - st.get("failed_at", 0) < RETRY_S:
        write_json(host, st, paths.ALERT_STATE_FILE, "alert state")
        return
    worst = max((s for _, s, _ in due), key=SEVERITY_ORDER.get, default="recovered")
    names = [k for k, _, _ in due] + [f"{k} recovered" for k in recovered]
    body = "".join(f"[{s}] {k}: {t}\n" for k, s, t in due)
    body += "".join(f"RECOVERED {k} (was: {t})\n" for k, t in sorted(recovered.items()))
    body += f"\nSent by {me.name} itself (hostctl health). A lasting alert is repeated every 6 hours.\n"
    ok, detail = send(host, inv, me, f"[hostctl {me.short}] {worst}: " + ", ".join(names)[:150], body)
    if ok:
        for k, s, t in due:
            if s == "info":
                infos[k] = t
            else:
                active[k]["sent"], active[k]["sent_severity"] = now, s
        st["recovered"] = {}
        st.pop("failed_at", None)
    else:
        st["failed_at"] = now
        host.say(f"alert mail could not be sent ({detail}); tried again in 5 minutes")
    write_json(host, st, paths.ALERT_STATE_FILE, "alert state")
