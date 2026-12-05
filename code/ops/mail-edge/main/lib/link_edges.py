"""Calls to the edge gates over SSH (see INTERFACE.md).

One purpose key per call, pinned host keys, the source address bound to
MAIN_IPV4 (the edges accept their keys only from that address).
"""

from __future__ import annotations

import base64
import hashlib
import json
import shlex
import subprocess

import link_common as C
from edge_config import Config


def ssh_args(cfg: Config, which: str, purpose: str) -> list[str]:
    addr = cfg.str("INTAKE_IPV4" if which == "intake" else "SENDER_IPV4")
    return ["ssh", "-F", "/dev/null", "-i", f"{C.KEYS}/{purpose}", "-p", str(cfg.int("SSH_PORT", 22)),
            "-o", f"BindAddress={cfg.str('MAIN_IPV4')}",
            "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
            "-o", f"UserKnownHostsFile={C.KNOWN_HOSTS}", "-o", "GlobalKnownHostsFile=/dev/null",
            "-o", "UpdateHostKeys=no", "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=15",
            "-o", "ServerAliveCountMax=4", "-o", "LogLevel=ERROR", f"mailedge@{addr}"]


def call(cfg: Config, which: str, purpose: str, command: list[str], data: bytes | None = None,
         timeout: int = 120) -> tuple[int, str, bytes]:
    """Run one gate command. Returns (exit code, first output line, rest)."""
    try:
        res = subprocess.run(ssh_args(cfg, which, purpose) + [" ".join(shlex.quote(part) for part in command)], input=data,
                             capture_output=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        return 124, "error timeout", b""
    first, _, rest = res.stdout.partition(b"\n")
    line = first.decode("utf-8", "replace") or res.stderr.decode("utf-8", "replace").strip()[:200]
    return res.returncode, line, rest


def status(cfg: Config, which: str, purpose: str) -> dict | None:
    rc, line, _ = call(cfg, which, purpose, ["status"], timeout=60)
    if rc != 0 or not line.startswith("ok "):
        return None
    try:
        return json.loads(line[3:])
    except ValueError:
        return None


def hostkey_id(cfg: Config, key: str) -> str:
    """Short fingerprint of a pinned edge host key (changes when the edge is rebuilt)."""
    try:
        blob = base64.b64decode(cfg.str(key).split()[1])
    except (IndexError, ValueError):
        return "unknown"
    return hashlib.sha256(blob).hexdigest()[:16]
