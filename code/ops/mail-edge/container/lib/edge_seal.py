"""Sealing format for mail intake items (b3mi, version 1).

An item is one file named ``<item-id>.b3mi``:

    line 1   cleartext header: compact JSON, sorted keys, UTF-8, ends with LF
    rest     AES-256-GCM ciphertext followed by the 16-byte tag

Header fields:
    v      1
    alg    "X25519-HKDF-SHA256-AES-256-GCM"
    info   "b3-mail-intake-v1"           (HKDF info string)
    kid    recipient key id               (from config)
    id     item id (26-char ULID)
    epk    ephemeral X25519 public key, base64 (32 bytes)
    salt   HKDF salt, base64 (16 bytes)
    nonce  GCM nonce, base64 (12 bytes)

Key schedule (same chain as quarantine-blob-v1 in the desktop app, with a
different info string and with associated data):

    shared = X25519(ephemeral_private, recipient_public)
    key    = HKDF-SHA256(ikm=shared, salt=salt, info="b3-mail-intake-v1", L=32)
    ct     = AES-256-GCM(key, nonce, plaintext, aad=<header line incl. LF>)

Plaintext:

    <sidecar JSON, compact, UTF-8, no raw LF>  LF  <original message bytes>

The intake holds only the recipient public key. It cannot decrypt items.
"""

from __future__ import annotations

import base64
import json
import os
import secrets
import time

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.x25519 import (
    X25519PrivateKey,
    X25519PublicKey,
)
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

VERSION = 1
ALG = "X25519-HKDF-SHA256-AES-256-GCM"
HKDF_INFO = "b3-mail-intake-v1"
SALT_BYTES = 16
NONCE_BYTES = 12
KEY_BYTES = 32
MAX_HEADER_BYTES = 4096

_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


class SealError(Exception):
    """Raised when an item cannot be sealed or parsed."""


def new_item_id(now_ms: int | None = None) -> str:
    """Return a ULID: 48-bit millisecond time plus 80 random bits, Crockford base32."""
    if now_ms is None:
        now_ms = time.time_ns() // 1_000_000
    value = (now_ms & ((1 << 48) - 1)) << 80 | secrets.randbits(80)
    out = []
    for _ in range(26):
        out.append(_CROCKFORD[value & 31])
        value >>= 5
    return "".join(reversed(out))


def is_item_id(text: str) -> bool:
    return len(text) == 26 and all(c in _CROCKFORD for c in text)


def load_recipient_key(b64: str) -> X25519PublicKey:
    raw = base64.b64decode(b64.strip(), validate=True)
    if len(raw) != 32:
        raise SealError("recipient X25519 public key must be 32 bytes")
    key = X25519PublicKey.from_public_bytes(raw)
    # A low-order point (the all-zero key among them) gives an all-zero
    # shared secret; the library refuses the exchange. Find that at start-up,
    # not on the first message.
    try:
        X25519PrivateKey.generate().exchange(key)
    except ValueError as exc:
        raise SealError("recipient X25519 public key is a low-order point; use the real preparation key") from exc
    return key


def _derive(shared: bytes, salt: bytes) -> bytes:
    return HKDF(
        algorithm=hashes.SHA256(),
        length=KEY_BYTES,
        salt=salt,
        info=HKDF_INFO.encode("ascii"),
    ).derive(shared)


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def encode_sidecar(sidecar: dict) -> bytes:
    """Compact JSON; ensure_ascii keeps the line free of raw LF and non-ASCII."""
    data = json.dumps(sidecar, separators=(",", ":"), sort_keys=True, ensure_ascii=True)
    return data.encode("ascii")


def seal(item_id: str, kid: str, recipient: X25519PublicKey, sidecar: dict, original: bytes) -> bytes:
    """Return the complete sealed item file content."""
    if not is_item_id(item_id):
        raise SealError("invalid item id")
    ephemeral = X25519PrivateKey.generate()
    epk = ephemeral.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    salt = os.urandom(SALT_BYTES)
    nonce = os.urandom(NONCE_BYTES)
    header = {
        "alg": ALG,
        "epk": _b64(epk),
        "id": item_id,
        "info": HKDF_INFO,
        "kid": kid,
        "nonce": _b64(nonce),
        "salt": _b64(salt),
        "v": VERSION,
    }
    header_line = json.dumps(header, separators=(",", ":"), sort_keys=True).encode("ascii") + b"\n"
    if len(header_line) > MAX_HEADER_BYTES:
        raise SealError("header too long")
    key = bytearray(_derive(ephemeral.exchange(recipient), salt))
    try:
        plaintext = encode_sidecar(sidecar) + b"\n" + original
        ciphertext = AESGCM(bytes(key)).encrypt(nonce, plaintext, header_line)
    finally:
        for i in range(len(key)):
            key[i] = 0
    return header_line + ciphertext


def parse_header(blob: bytes) -> tuple[dict, bytes, bytes]:
    """Split a sealed item into (header dict, header line, ciphertext)."""
    end = blob.find(b"\n", 0, MAX_HEADER_BYTES)
    if end < 0:
        raise SealError("no header line")
    header_line = blob[: end + 1]
    header = json.loads(header_line)
    if header.get("v") != VERSION or header.get("alg") != ALG or header.get("info") != HKDF_INFO:
        raise SealError("unsupported item version or algorithm")
    return header, header_line, blob[end + 1 :]


def open_sealed(blob: bytes, recipient_private: X25519PrivateKey) -> tuple[dict, dict, bytes]:
    """Decrypt an item. Used by tests and by the main server reference code.

    Returns (header, sidecar, original).
    """
    header, header_line, ciphertext = parse_header(blob)
    epk = X25519PublicKey.from_public_bytes(base64.b64decode(header["epk"]))
    key = _derive(recipient_private.exchange(epk), base64.b64decode(header["salt"]))
    plaintext = AESGCM(key).decrypt(base64.b64decode(header["nonce"]), ciphertext, header_line)
    split = plaintext.index(b"\n")
    sidecar = json.loads(plaintext[:split])
    return header, sidecar, plaintext[split + 1 :]
