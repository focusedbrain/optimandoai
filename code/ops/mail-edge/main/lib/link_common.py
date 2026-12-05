"""Paths, config, logging and small file helpers of the main server's mail link.

The link runs in the container mail-edge-main. Mounted from the host:
  /etc/mail-edge-main      read-only: config, purpose keys, pinned edge host
                           keys, secrets, preparation PUBLIC keys
  /var/lib/mail-edge-main  read-write: database, queues, state, logs
The preparation private keys live in /etc/mail-edge-prep on the host and are
never mounted here.

Logs carry metadata only: no message content, no subjects, no secrets, no
external addresses. External addresses and client network prefixes are
stored only as keyed hashes (contact_hash, prefix_hash; key in
secrets/contact-hash.key).
"""

from __future__ import annotations

import contextlib
import datetime as dt
import fcntl
import hashlib
import hmac
import json
import os
import sys
import time

from edge_config import Config

ETC = "/etc/mail-edge-main"
CONFIG = f"{ETC}/mail-edge.env"
LIMITS = f"{ETC}/limits.env"  # private abuse and trust limits, read after CONFIG
KEYS = f"{ETC}/keys"
KNOWN_HOSTS = f"{ETC}/known_hosts"
SECRETS = f"{ETC}/secrets"
CLOUDFLARE_INI = f"{SECRETS}/cloudflare.ini"
KEYCLOAK_SECRET = f"{SECRETS}/keycloak-client-secret"
CONTACT_KEY = f"{SECRETS}/contact-hash.key"
PREP_PUBLIC = f"{ETC}/prep"
RESERVED_FILE = f"{ETC}/reserved-localparts.txt"

VAR = "/var/lib/mail-edge-main"
DB = f"{VAR}/link.db"
INBOUND = f"{VAR}/inbound"
OUTBOUND = f"{VAR}/outbound"
REPORTS = f"{VAR}/reports"
STATE = f"{VAR}/state"
ALERTS = f"{STATE}/alerts"
LOGDIR = f"{VAR}/log"
AUDIT = f"{VAR}/audit/address-audit.jsonl"
LE_DIR = f"{VAR}/letsencrypt"

PURPOSES = ["pull", "recipients", "learn", "cert", "submit", "logdrop"]


def config() -> Config:
    return Config.from_file(os.environ.get("MAIL_EDGE_MAIN_CONFIG", CONFIG))


def now() -> int:
    return int(time.time())


def iso(ts: float | None = None) -> str:
    when = dt.datetime.fromtimestamp(ts if ts is not None else time.time(), dt.timezone.utc)
    return when.isoformat(timespec="seconds").replace("+00:00", "Z")


def log(text: str) -> None:
    """One line to stdout (podman logs) and to the daily link log."""
    line = f"{iso()} mail-edge-main: {text}"
    print(line, flush=True)
    try:
        os.makedirs(LOGDIR, mode=0o700, exist_ok=True)
        with open(f"{LOGDIR}/link-{dt.datetime.now(dt.timezone.utc):%Y-%m-%d}.log", "a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except OSError:
        print("mail-edge-main: cannot write the link log", file=sys.stderr, flush=True)


def read_json(path: str, default):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default


def fsync_dir(path: str) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_atomic(path: str, data: bytes, mode: int = 0o600) -> None:
    """Write via a temporary file in the same directory, fsync, rename."""
    tmp = f"{path}.{os.getpid()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            view = view[written:]
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, path)
    fsync_dir(os.path.dirname(path))


def write_json(path: str, value) -> None:
    write_atomic(path, json.dumps(value, sort_keys=True, indent=1, default=str).encode())


class SecretFileError(PermissionError):
    """A secret file is not root-only. An ordinary exception: a scheduler job
    that meets it fails this round and is retried, the scheduler keeps running."""


def read_secret(path: str) -> str:
    """A root-only secret file; refuses anything readable by others."""
    st = os.stat(path)
    if st.st_uid != 0 or st.st_mode & 0o077:
        raise SecretFileError(f"{path} must be owned by root with mode 0600")
    with open(path, encoding="utf-8") as fh:
        return fh.read().strip()


_key_cache: dict[tuple, bytes] = {}


def contact_key() -> bytes:
    """The installation's hash key (64 hex characters, root-only; created by
    the installer, never printed)."""
    try:
        st = os.stat(CONTACT_KEY)
    except FileNotFoundError:
        raise SecretFileError(f"{CONTACT_KEY} is missing; main/install.sh creates it") from None
    ident = (CONTACT_KEY, st.st_ino, st.st_mtime_ns)
    if ident not in _key_cache:
        try:
            key = bytes.fromhex(read_secret(CONTACT_KEY))
        except ValueError:
            key = b""
        if len(key) < 32:
            raise SecretFileError(f"{CONTACT_KEY} must hold at least 32 random bytes as hex")
        _key_cache.clear()
        _key_cache[ident] = key
    return _key_cache[ident]


def contact_hash(iss: str, sub: str, address: str) -> str:
    """Keyed hash of an external address as one account's contact. The
    account is part of the input: the same address gives different values
    for different accounts. The plaintext address is never stored."""
    data = "\n".join(("contact", iss, sub, address.strip().lower())).encode()
    return hmac.new(contact_key(), data, hashlib.sha256).hexdigest()


def prefix_hash(prefix: str) -> str:
    """Keyed hash of a client network prefix (cohort rule): equal prefixes
    give equal values across accounts, the prefix itself is never stored."""
    return hmac.new(contact_key(), "\n".join(("prefix", prefix)).encode(), hashlib.sha256).hexdigest()[:24]


@contextlib.contextmanager
def file_lock(name: str):
    """Exclusive lock shared by the scheduler and operator commands (separate
    processes), e.g. 'pull' so that pull-now never overlaps a scheduled pull."""
    os.makedirs(STATE, mode=0o700, exist_ok=True)
    fd = os.open(os.path.join(STATE, f"{name}.lock"), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def ensure_dirs() -> None:
    for path in (VAR, STATE, ALERTS, LOGDIR, os.path.dirname(AUDIT), LE_DIR,
                 INBOUND, f"{INBOUND}/tmp", f"{INBOUND}/new", f"{INBOUND}/cur",
                 f"{INBOUND}/held", f"{INBOUND}/released",
                 OUTBOUND, f"{OUTBOUND}/tmp", f"{OUTBOUND}/new", f"{OUTBOUND}/queue",
                 REPORTS, f"{REPORTS}/tmp", f"{REPORTS}/new"):
        os.makedirs(path, mode=0o700, exist_ok=True)
