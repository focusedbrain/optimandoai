"""Poll both edges and mail alerts through out1.

Every POLL_MINUTES (5): `status` of intake (pull key) and out1 (submit key).
Intake's alerts and the link's own alerts are mailed to ALERT_EMAIL through
out1, like any other mail; a repeat goes out after ALERT_REPEAT_HOURS, and a
resolved alert sends one RESOLVED line. out1 mails its own alerts itself.
When out1 is unreachable nothing can be mailed through it: the link logs it
(podman logs / journal) and out1's watch alerts about a silent main server.

Alerts about out1 must not depend on out1's mail path: after the path through
out1, the poll hands out1's status (or "does not answer") to the independent
alert channel (link_alert_channel.py), which never raises and has its own
timeouts.
"""

from __future__ import annotations

import email.utils
import hashlib

import link_alert_channel as AC
import link_common as C
import link_edges as E
from edge_alerts import active_alerts
from edge_config import Config


def send_alert(cfg: Config, subject: str, body: str) -> bool:
    primary = cfg.str("PRIMARY_DOMAIN").lower()
    sender = f"{cfg.str('ALERT_FROM_LOCALPART', 'edge-alerts')}@{primary}"
    bounce = f"{cfg.str('BOUNCE_LOCALPART', 'bounces')}{cfg.str('RECIPIENT_DELIMITER', '+')}alerts@{primary}"
    msg = (
        f"From: mail-edge main <{sender}>\r\nTo: <{cfg.str('ALERT_EMAIL')}>\r\n"
        f"Subject: {subject}\r\nDate: {email.utils.formatdate()}\r\n"
        f"Message-ID: {email.utils.make_msgid(domain=primary)}\r\nAuto-Submitted: auto-generated\r\n"
        f"MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n"
        + body.replace("\n", "\r\n")
    ).encode("utf-8")
    client_id = "alert-" + hashlib.sha256(msg).hexdigest()[:24]
    rc, line, _ = E.call(cfg, "sender", "submit", ["submit", "--id", client_id, "--env-from", bounce,
                                                   "--rcpt", cfg.str("ALERT_EMAIL")], data=msg)
    if rc != 0:
        C.log(f"alert mail not sent: {line[:150]}")
    return rc == 0


def poll(cfg: Config) -> bool:
    now = C.now()
    intake = E.status(cfg, "intake", "pull")
    sender = E.status(cfg, "sender", "submit")
    C.write_json(f"{C.STATE}/edges.json", {"at": now, "intake": intake, "sender": sender})

    lines: list[tuple[str, str]] = []
    intake_name, main_name = cfg.str("INTAKE_HOSTNAME"), cfg.str("MAIN_HOSTNAME", "main server")
    if intake is None:
        lines.append(("intake:unreachable", f"[critical] {intake_name}: status call failed (host down, network, or gate error)"))
    else:
        for alert in intake.get("alerts", []):
            if alert.get("severity") != "info":
                lines.append((f"intake:{alert['key']}", f"[{alert['severity']}] {intake_name} {alert['key']}: {alert['text']}"))
    for alert in active_alerts(C.ALERTS):
        if alert.get("severity") != "info":
            lines.append((f"main:{alert['key']}", f"[{alert['severity']}] {main_name} {alert['key']}: {alert['text']}"))
    if sender is None:
        C.log(f"CRITICAL: {cfg.str('SENDER_HOSTNAME')} status call failed; alert mail through it is not possible "
              "until it answers")
        AC.notify(cfg, None)
        return False

    notified = C.read_json(f"{C.STATE}/notified.json", {})
    repeat = cfg.int("ALERT_REPEAT_HOURS", 12) * 3600
    current = {k for k, _ in lines}
    due = [(k, t) for k, t in lines if k not in notified or now - notified[k] >= repeat]
    resolved = [k for k in notified if k not in current]
    if due or resolved:
        worst = "critical" if any("[critical]" in t for _, t in due) else ("warning" if due else "resolved")
        names = [k.split(":", 1)[1] for k, _ in due] + [f"{k.split(':', 1)[1]} resolved" for k in resolved]
        body = "\n".join(t for _, t in due) + "\n" + "".join(f"RESOLVED: {k}\n" for k in resolved)
        if send_alert(cfg, f"[mail-edge] {worst}: " + ", ".join(names)[:150], body):
            for k, _ in due:
                notified[k] = now
            for k in resolved:
                notified.pop(k, None)
            C.write_json(f"{C.STATE}/notified.json", notified)
    AC.notify(cfg, sender)
    return intake is not None
