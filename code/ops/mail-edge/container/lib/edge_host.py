"""Shared helpers for the host-side tools (mail-edge CLI, health, watch,
events, extras, retention). Python stdlib only; runs as root on the host.
"""

from __future__ import annotations

import email.utils
import json
import os
import smtplib
import socket
import subprocess
import time
from email.message import EmailMessage

from edge_config import Config

PREFIX = "/usr/local/lib/mail-edge"
DATA = "/var/lib/mail-edge"
STATE = f"{DATA}/state"
ALERTS = f"{STATE}/alerts"
ROLE_FILE = "/etc/mail-edge/role"
# Host-local mark (not in the shared config file): this sender host also runs
# the coordination relay. Set by install.sh --relay-host, refused on intake.
RELAY_HOST_FILE = "/etc/mail-edge/relay-host"
CONTAINER = "mail-edge"


def relay_host() -> bool:
    """True only on the sender host carrying the relay mark; never on intake."""
    try:
        with open(RELAY_HOST_FILE, encoding="utf-8") as fh:
            marked = fh.read().strip() == "yes"
    except FileNotFoundError:
        return False
    return marked and role() == "sender"


def role() -> str:
    with open(ROLE_FILE, encoding="utf-8") as fh:
        value = fh.read().strip()
    if value not in ("intake", "sender"):
        raise SystemExit("mail-edge: host role not set; run install.sh")
    return value


def config() -> Config:
    return Config.from_file()


def read_json(path: str, default):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default


def write_json(path: str, value, mode: int = 0o644) -> None:
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(value, fh, sort_keys=True, indent=1, default=str)
        fh.write("\n")
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def run(args: list[str], timeout: float = 60, input: bytes | None = None) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(args, capture_output=True, timeout=timeout, input=input, check=False)
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(args, 124, b"", b"timeout")


def podman_exec(args: list[str], timeout: float = 60, input: bytes | None = None) -> subprocess.CompletedProcess:
    flags = ["-i"] if input is not None else []
    return run(["podman", "exec", *flags, CONTAINER, *args], timeout=timeout, input=input)


def container_healthy() -> bool:
    return run(["podman", "healthcheck", "run", CONTAINER], timeout=60).returncode == 0


def container_running() -> bool:
    res = run(["podman", "inspect", "--format", "{{.State.Running}}", CONTAINER], timeout=30)
    return res.returncode == 0 and res.stdout.strip() == b"true"


def systemctl(*args: str, timeout: float = 120) -> bool:
    return run(["systemctl", *args], timeout=timeout).returncode == 0


def tcp_open(host: str, port: int, timeout: float = 10) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def hostname_for_role(cfg: Config, which: str) -> str:
    return cfg.str("INTAKE_HOSTNAME" if which == "intake" else "SENDER_HOSTNAME").lower()


def inject_alert_mail(cfg: Config, subject: str, body: str) -> str:
    """Send one plain-text mail to ALERT_EMAIL through the local Postfix
    injection port (sender host only). DKIM-signed like all outbound mail.
    Returns the Postfix queue id reply."""
    primary = cfg.str("PRIMARY_DOMAIN").lower()
    sender = f"{cfg.str('ALERT_FROM_LOCALPART', 'edge-alerts')}@{primary}"
    msg = EmailMessage()
    msg["From"] = f"mail-edge {cfg.str('SENDER_HOSTNAME').split('.')[0]} <{sender}>"
    msg["To"] = cfg.str("ALERT_EMAIL")
    msg["Subject"] = subject
    msg["Date"] = email.utils.formatdate(localtime=False)
    msg["Message-ID"] = email.utils.make_msgid(domain=primary)
    msg["Auto-Submitted"] = "auto-generated"
    msg.set_content(body, charset="utf-8", cte="quoted-printable")
    port = cfg.int("SENDER_INJECT_PORT", 10587)
    with smtplib.SMTP("127.0.0.1", port, local_hostname=cfg.str("SENDER_HOSTNAME"), timeout=60) as smtp:
        smtp.ehlo()
        refused = smtp.send_message(msg, from_addr=sender, to_addrs=[cfg.str("ALERT_EMAIL")])
        if refused:
            raise smtplib.SMTPRecipientsRefused(refused)
    return msg["Message-ID"]


def now() -> int:
    return int(time.time())
