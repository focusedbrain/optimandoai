"""WR-KEM/1 — Python mirror of packages/wr-crypto/src/kem.ts.

Suite "WR-KEM-X25519-MLKEM768-HKDFSHA256-AES256GCM-v1". Specification:
packages/wr-crypto/docs/WR-KEM-1.md. Both implementations are tested against
the same vector file (tests/vectors/wr-kem-v1.json here, a byte-identical copy
of packages/wr-crypto/__tests__/vectors/wr-kem-v1.json).

    E, e        ephemeral X25519 key pair
    ss_x        X25519(e, pk_x)                 (all-zero output rejected)
    ct, ss_m    ML-KEM-768.Encaps(pk_m)
    th          SHA-256("WR-KEM/1" || lp(suite) || lp(context) || lp(ct)
                        || lp(E) || lp(pk_x) || lp(pk_m))
    PRK         HKDF-Extract(salt=th, IKM=ss_m || ss_x)
    K_label     HKDF-Expand(PRK, "WR-KEM/1|" || label, 32)

lp(x) is the 4-byte big-endian length of x followed by x. The wire block is
{"suite", "rkid", "epk", "ct"} with base64url values (no padding).

Requires pyca/cryptography 48 or later built with a backend that has ML-KEM
(the official wheels do). There is no fallback without ML-KEM: import fails.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
from typing import Any

from cryptography.hazmat.primitives.asymmetric.mlkem import (
    MLKEM768PrivateKey,
    MLKEM768PublicKey,
)
from cryptography.hazmat.primitives.asymmetric.x25519 import (
    X25519PrivateKey,
    X25519PublicKey,
)
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

SUITE = "WR-KEM-X25519-MLKEM768-HKDFSHA256-AES256GCM-v1"
_TAG = b"WR-KEM/1"
_LABEL_PREFIX = b"WR-KEM/1|"
_KID_PREFIX = b"WR-KID/1|kem|"

X25519_LEN = 32
MLKEM_SEED_LEN = 64
MLKEM_PK_LEN = 1184
MLKEM_CT_LEN = 1088
NONCE_LEN = 12


class WrKemError(Exception):
    """Raised for every rejection. `code` is KEM, FORMAT or DECRYPT."""

    def __init__(self, code: str, msg: str = "") -> None:
        super().__init__(f"{code}: {msg}" if msg else code)
        self.code = code


# ── encoding ────────────────────────────────────────────────────────────────

_B64U = re.compile(r"^[A-Za-z0-9_-]*$")


def b64u_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64u_decode(text: Any, length: int | None = None) -> bytes:
    """Strict: no padding, url-safe alphabet, canonical last character."""
    if not isinstance(text, str) or not _B64U.match(text) or len(text) % 4 == 1:
        raise WrKemError("FORMAT", "invalid base64url")
    data = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    if b64u_encode(data) != text:
        raise WrKemError("FORMAT", "non-canonical base64url")
    if length is not None and len(data) != length:
        raise WrKemError("FORMAT", "wrong length")
    return data


def _lp(data: bytes) -> bytes:
    return len(data).to_bytes(4, "big") + data


def canonical_json(value: Any) -> bytes:
    """Same bytes as canonicalJsonBytes in packages/ingestion-core/src/canonical.ts:
    members sorted by UTF-16 code units, no whitespace, safe integers only,
    strings escaped as JSON.stringify does, UTF-8."""
    out: list[str] = []

    def enc_str(s: str) -> str:
        try:
            s.encode("utf-8")
        except UnicodeEncodeError as exc:  # lone surrogate
            raise WrKemError("FORMAT", "string is not valid Unicode") from exc
        return json.dumps(s, ensure_ascii=False)

    def walk(v: Any) -> None:
        if v is None:
            out.append("null")
        elif v is True:
            out.append("true")
        elif v is False:
            out.append("false")
        elif isinstance(v, int):
            if abs(v) > 2**53 - 1:
                raise WrKemError("FORMAT", "integer outside the safe range")
            out.append(str(v))
        elif isinstance(v, str):
            out.append(enc_str(v))
        elif isinstance(v, list):
            out.append("[")
            for i, item in enumerate(v):
                if i:
                    out.append(",")
                walk(item)
            out.append("]")
        elif isinstance(v, dict):
            keys = list(v.keys())
            if not all(isinstance(k, str) for k in keys):
                raise WrKemError("FORMAT", "object keys must be strings")
            keys.sort(key=lambda k: k.encode("utf-16-be", "surrogatepass"))
            out.append("{")
            for i, k in enumerate(keys):
                if i:
                    out.append(",")
                out.append(enc_str(k))
                out.append(":")
                walk(v[k])
            out.append("}")
        else:
            raise WrKemError("FORMAT", f"type {type(v).__name__} is not canonicalisable")

    walk(value)
    return "".join(out).encode("utf-8")


# ── HKDF (RFC 5869, SHA-256), written out so salt and info are exact ──────


def hkdf_extract(salt: bytes, ikm: bytes) -> bytes:
    return hmac.new(salt, ikm, hashlib.sha256).digest()


def hkdf_expand(prk: bytes, info: bytes, length: int) -> bytes:
    out = b""
    block = b""
    counter = 1
    while len(out) < length:
        block = hmac.new(prk, block + info + bytes([counter]), hashlib.sha256).digest()
        out += block
        counter += 1
    return out[:length]


# ── key sets ────────────────────────────────────────────────────────────────


class KemSeeds:
    """Secret part of a recipient key set: X25519 seed (32 B), ML-KEM-768 seed d||z (64 B)."""

    __slots__ = ("x25519", "mlkem768")

    def __init__(self, x25519: bytes, mlkem768: bytes) -> None:
        if len(x25519) != X25519_LEN or len(mlkem768) != MLKEM_SEED_LEN:
            raise WrKemError("FORMAT", "seed lengths")
        self.x25519 = bytes(x25519)
        self.mlkem768 = bytes(mlkem768)

    def __repr__(self) -> str:  # never print key material
        return "KemSeeds(<redacted>)"

    @classmethod
    def generate(cls) -> "KemSeeds":
        return cls(os.urandom(X25519_LEN), os.urandom(MLKEM_SEED_LEN))

    def public_keys(self) -> "KemPublicKeys":
        x = X25519PrivateKey.from_private_bytes(self.x25519).public_key().public_bytes_raw()
        m = MLKEM768PrivateKey.from_seed_bytes(self.mlkem768).public_key().public_bytes_raw()
        return KemPublicKeys(x, m)


class KemPublicKeys:
    __slots__ = ("x25519", "mlkem768")

    def __init__(self, x25519: bytes, mlkem768: bytes) -> None:
        if len(x25519) != X25519_LEN or len(mlkem768) != MLKEM_PK_LEN:
            raise WrKemError("FORMAT", "public key lengths")
        self.x25519 = bytes(x25519)
        self.mlkem768 = bytes(mlkem768)

    def kid(self) -> str:
        return b64u_encode(hashlib.sha256(_KID_PREFIX + self.x25519 + self.mlkem768).digest()[:16])

    def to_json(self) -> dict[str, str]:
        return {"x25519": b64u_encode(self.x25519), "mlkem768": b64u_encode(self.mlkem768)}

    @classmethod
    def from_json(cls, obj: Any) -> "KemPublicKeys":
        if not isinstance(obj, dict) or sorted(obj.keys()) != ["mlkem768", "x25519"]:
            raise WrKemError("FORMAT", "KEM key set must have exactly x25519 and mlkem768")
        return cls(b64u_decode(obj["x25519"], X25519_LEN), b64u_decode(obj["mlkem768"], MLKEM_PK_LEN))


# ── KEM ─────────────────────────────────────────────────────────────────────


def _check_context(context: str) -> bytes:
    if not isinstance(context, str) or not 0 < len(context) <= 1024:
        raise WrKemError("FORMAT", "KEM context must be a non-empty string of at most 1024 characters")
    return context.encode("utf-8")


def transcript_hash(context: str, ct: bytes, epk: bytes, recipient: KemPublicKeys) -> bytes:
    return hashlib.sha256(
        _TAG
        + _lp(SUITE.encode("ascii"))
        + _lp(_check_context(context))
        + _lp(ct)
        + _lp(epk)
        + _lp(recipient.x25519)
        + _lp(recipient.mlkem768)
    ).digest()


def _x25519(private: bytes, peer: bytes) -> bytes:
    try:
        ss = X25519PrivateKey.from_private_bytes(private).exchange(X25519PublicKey.from_public_bytes(peer))
    except ValueError as exc:  # pyca rejects an all-zero result
        raise WrKemError("KEM", "X25519 produced an all-zero shared secret") from exc
    if not any(ss):
        raise WrKemError("KEM", "X25519 produced an all-zero shared secret")
    return ss


class KeySchedule:
    """Derived keys of one WR-KEM/1 exchange."""

    __slots__ = ("_prk",)

    def __init__(self, prk: bytes) -> None:
        self._prk = prk

    def __repr__(self) -> str:
        return "KeySchedule(<redacted>)"

    def key(self, label: str) -> bytes:
        if not isinstance(label, str) or not 0 < len(label) <= 200:
            raise WrKemError("FORMAT", "invalid key label")
        return hkdf_expand(self._prk, _LABEL_PREFIX + label.encode("utf-8"), 32)


def derive_schedule(th: bytes, ss_m: bytes, ss_x: bytes) -> KeySchedule:
    return KeySchedule(hkdf_extract(th, ss_m + ss_x))


def encapsulate(
    recipient: KemPublicKeys, context: str, *, _ephemeral_seed: bytes | None = None
) -> tuple[dict[str, str], KeySchedule]:
    """Sender side. The ML-KEM encapsulation is always randomised (pyca has no
    fixed-message API); `_ephemeral_seed` is for tests only."""
    _check_context(context)
    e = _ephemeral_seed if _ephemeral_seed is not None else os.urandom(X25519_LEN)
    epk = X25519PrivateKey.from_private_bytes(e).public_key().public_bytes_raw()
    ss_x = _x25519(e, recipient.x25519)
    ss_m, ct = MLKEM768PublicKey.from_public_bytes(recipient.mlkem768).encapsulate()
    if len(ct) != MLKEM_CT_LEN or len(ss_m) != 32:
        raise WrKemError("KEM", "unexpected ML-KEM output length")
    th = transcript_hash(context, ct, epk, recipient)
    block = {"suite": SUITE, "rkid": recipient.kid(), "epk": b64u_encode(epk), "ct": b64u_encode(ct)}
    return block, derive_schedule(th, ss_m, ss_x)


def decapsulate(block: Any, seeds: KemSeeds, context: str) -> KeySchedule:
    """Recipient side: one suite, exact members and lengths, addressed to `seeds`."""
    _check_context(context)
    if not isinstance(block, dict):
        raise WrKemError("KEM", "missing KEM block")
    if sorted(block.keys()) != ["ct", "epk", "rkid", "suite"]:
        raise WrKemError("KEM", "KEM block members")
    if block["suite"] != SUITE:
        raise WrKemError("KEM", "unsupported KEM suite")
    own = seeds.public_keys()
    if block["rkid"] != own.kid():
        raise WrKemError("KEM", "KEM block is addressed to another key")
    try:
        epk = b64u_decode(block["epk"], X25519_LEN)
        ct = b64u_decode(block["ct"], MLKEM_CT_LEN)
    except WrKemError as exc:
        raise WrKemError("KEM", "KEM block encoding") from exc
    ss_x = _x25519(seeds.x25519, epk)
    ss_m = MLKEM768PrivateKey.from_seed_bytes(seeds.mlkem768).decapsulate(ct)
    th = transcript_hash(context, ct, epk, own)
    return derive_schedule(th, ss_m, ss_x)


# ── AEAD and one-shot items ─────────────────────────────────────────────────


def aead_seal(key: bytes, plaintext: bytes, aad: bytes, nonce: bytes | None = None) -> dict[str, str]:
    n = nonce if nonce is not None else os.urandom(NONCE_LEN)
    return {"nonce": b64u_encode(n), "ct": b64u_encode(AESGCM(key).encrypt(n, plaintext, aad))}


def aead_open(key: bytes, box: Any, aad: bytes) -> bytes:
    if not isinstance(box, dict):
        raise WrKemError("DECRYPT", "missing AEAD box")
    try:
        nonce = b64u_decode(box.get("nonce"), NONCE_LEN)
        ct = b64u_decode(box.get("ct"))
    except WrKemError as exc:
        raise WrKemError("DECRYPT", "AEAD box encoding") from exc
    try:
        return AESGCM(key).decrypt(nonce, ct, aad)
    except Exception as exc:  # cryptography.exceptions.InvalidTag
        raise WrKemError("DECRYPT", "authentication failed") from exc


def seal_item(recipient: KemPublicKeys, context: str, label: str, header: dict, plaintext: bytes) -> dict:
    """AAD = canonical JSON of the header including the KEM block (as sealItem in kem.ts)."""
    if "kem" in header:
        raise WrKemError("FORMAT", "header must not contain kem")
    block, schedule = encapsulate(recipient, context)
    full = dict(header, kem=block)
    box = aead_seal(schedule.key(label), plaintext, canonical_json(full))
    return {"header": full, "nonce": box["nonce"], "ct": box["ct"]}


def open_item(sealed: Any, seeds: KemSeeds, context: str, label: str) -> tuple[dict, bytes]:
    if not isinstance(sealed, dict) or sorted(sealed.keys()) != ["ct", "header", "nonce"]:
        raise WrKemError("FORMAT", "sealed item members")
    header = sealed["header"]
    if not isinstance(header, dict):
        raise WrKemError("FORMAT", "sealed item header")
    schedule = decapsulate(header.get("kem"), seeds, context)
    plaintext = aead_open(schedule.key(label), {"nonce": sealed["nonce"], "ct": sealed["ct"]}, canonical_json(header))
    return header, plaintext
