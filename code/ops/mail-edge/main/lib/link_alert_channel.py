"""The independent alert channel: SMTP submission at a provider outside our servers.

Alerts about out1 must not depend on out1's own mail path: out1 mails its own
alerts through its own Postfix, and the link mails everything else through out1.
So the poll also sends, over this channel,
  - out1's alerts, read from out1's `status` (the gate answers even while
    out1's mail container is down), and
  - "out1 does not answer" when the status call fails.
Everything else keeps the path through out1 (link_poll.py).

The channel is one mailbox used for alerts only, at an independent provider,
and one receiving address that is also outside our servers (edge-config
checks both against our domains). Its password is a root-only file
(secrets/alert-smtp-password, written by `mail-edge-main set-alert-password`
on the host). TLS always (implicit TLS or STARTTLS, certificate and host name
verified, TLS 1.2 or later); the login happens only inside TLS.

Alert texts carry host state only. A text is forwarded only for the alert
keys listed in TEXT_KEYS, and any address-like word in it is replaced; other
keys (for example scan-<message-id>) are counted, never named.

A failure is logged and retried at the next poll (the notified state is only
updated after a successful send). It never raises into the poll, and every
network step has a timeout, so the status poll is never blocked by it.
"""

from __future__ import annotations

import email.utils
import re
import smtplib
import socket
import ssl
from email.message import EmailMessage

import link_common as C
from edge_config import Config

PASSWORD_NAME = "alert-smtp-password"
NOTIFIED_NAME = "notified-independent.json"
TIMEOUT = 20  # seconds, per network step

# out1 alert keys whose text is host state only (RUNBOOK.md "Alerts").
TEXT_KEYS = {
    "container", "health-reboot", "health-reboot-withheld", "disk-space", "image-update", "selftest",
    "health-check", "preflight", "stop-sending", "queue-backlog", "main-silent", "intake-unreachable",
    "intake-smtp", "extras", "send-budget-l0", "send-budget-high", "events-unread",
}
UNREACHABLE = "out1:unreachable"
OTHER = "out1:other"
_ADDRESS = re.compile(r"\S+@\S+")


def password_path() -> str:
    return f"{C.SECRETS}/{PASSWORD_NAME}"


def notified_path() -> str:
    return f"{C.STATE}/{NOTIFIED_NAME}"


def scrub(text: str) -> str:
    return _ADDRESS.sub("<address>", text)[:300]


def lines_for(cfg: Config, sender_status: dict | None) -> list[tuple[str, str]]:
    """(key, line) pairs to be known on the independent channel right now."""
    name = cfg.str("SENDER_HOSTNAME")
    if sender_status is None:
        return [(UNREACHABLE, f"[critical] {name} does not answer: status call failed (host down, network, "
                              "or gate error); its own alert mail cannot be relied on")]
    lines: list[tuple[str, str]] = []
    others: list[str] = []
    for alert in sender_status.get("alerts", []):
        severity = alert.get("severity")
        if severity == "info":
            continue
        key = str(alert.get("key", ""))
        if key in TEXT_KEYS:
            lines.append((f"out1:{key}", f"[{severity}] {name} {key}: {scrub(str(alert.get('text', '')))}"))
        else:
            others.append(severity)
    if others:
        worst = "critical" if "critical" in others else "warning"
        lines.append((OTHER, f"[{worst}] {name}: {len(others)} other alert(s); details only on the hosts "
                             "(mail-edge-main status)"))
    return lines


def _ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    return ctx


def send(cfg: Config, subject: str, body: str) -> bool:
    """One plain-text mail over the independent channel. False (and one log line) on any failure."""
    try:
        password = C.read_secret(password_path())
    except FileNotFoundError:
        C.log(f"independent alert channel: {password_path()} is missing (mail-edge-main set-alert-password)")
        return False
    except OSError as exc:
        C.log(f"independent alert channel: cannot read the password file: {exc}")
        return False
    host, port, tls = cfg.str("ALERT_SMTP_HOST"), cfg.int("ALERT_SMTP_PORT"), cfg.str("ALERT_SMTP_TLS")
    sender, rcpt = cfg.str("ALERT_SMTP_FROM"), cfg.str("ALERT_SMTP_TO")
    msg = EmailMessage()
    msg["From"] = f"mail-edge main <{sender}>"
    msg["To"] = rcpt
    msg["Subject"] = subject
    msg["Date"] = email.utils.formatdate(localtime=False)
    msg["Message-ID"] = email.utils.make_msgid(domain=sender.rpartition("@")[2])
    msg["Auto-Submitted"] = "auto-generated"
    msg.set_content(body, charset="utf-8", cte="quoted-printable")
    try:
        if tls == "implicit":
            smtp = smtplib.SMTP_SSL(host, port, timeout=TIMEOUT, context=_ssl_context())
        else:
            smtp = smtplib.SMTP(host, port, timeout=TIMEOUT)
        with smtp:
            smtp.ehlo()
            if tls == "starttls":
                if not smtp.has_extn("starttls"):
                    C.log(f"independent alert channel: {host} offers no STARTTLS; nothing sent")
                    return False
                smtp.starttls(context=_ssl_context())
                smtp.ehlo()
            smtp.login(cfg.str("ALERT_SMTP_USER"), password)
            refused = smtp.send_message(msg, from_addr=sender, to_addrs=[rcpt])
        if refused:
            C.log("independent alert channel: the provider refused the recipient")
            return False
        return True
    except smtplib.SMTPResponseException as exc:
        C.log(f"independent alert channel: {host} answered {exc.smtp_code}; will retry at the next poll")
    except (OSError, smtplib.SMTPException, ssl.SSLError, socket.timeout) as exc:
        C.log(f"independent alert channel: {type(exc).__name__} talking to {host}; will retry at the next poll")
    return False


def notify(cfg: Config, sender_status: dict | None) -> None:
    """Send what is due on the independent channel. Never raises."""
    try:
        _notify(cfg, sender_status)
    except Exception as exc:  # noqa: BLE001 - must never break the poll
        C.log(f"independent alert channel: {type(exc).__name__}: {str(exc)[:150]}")


def _notify(cfg: Config, sender_status: dict | None) -> None:
    now = C.now()
    lines = lines_for(cfg, sender_status)
    notified = C.read_json(notified_path(), {})
    repeat = cfg.int("ALERT_REPEAT_HOURS", 12) * 3600
    current = {k for k, _ in lines}
    due = [(k, t) for k, t in lines if k not in notified or now - notified[k] >= repeat]
    resolved = [k for k in notified if k not in current]
    if not due and not resolved:
        return
    worst = "critical" if any("[critical]" in t for _, t in due) else ("warning" if due else "resolved")
    names = [k.split(":", 1)[1] for k, _ in due] + [f"{k.split(':', 1)[1]} resolved" for k in resolved]
    body = ("\n".join(t for _, t in due) + "\n" + "".join(f"RESOLVED: {k}\n" for k in resolved)
            + "\nSent by the main server over the independent alert channel.\n")
    subject = f"[mail-edge out1] {worst}: " + ", ".join(names)[:150]
    if send(cfg, subject, body):
        for k, _ in due:
            notified[k] = now
        for k in resolved:
            notified.pop(k, None)
        C.write_json(notified_path(), notified)
