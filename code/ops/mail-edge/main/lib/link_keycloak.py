"""Keycloak access for the mail link.

Two uses, nothing else:
1. Admin API, read only, as the confidential client KEYCLOAK_CLIENT_ID with a
   service account limited to reading users (realm-management: view-users):
   is an account enabled, is its e-mail verified, does it have a second
   factor on file, does it still exist.
2. Verification of a user's step-up token for address actions: signature
   against the realm's JWKS, issuer, audience, expiry, and the step-up
   claims (auth_time no older than STEPUP_MAX_AGE_SECONDS, acr / amr showing
   the second factor). The link has no login of its own.

KEYCLOAK_URL is where this host reaches Keycloak (preferably the local port);
KEYCLOAK_ISSUER is the issuer string in tokens (the public URL).
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

import link_common as C
from edge_config import Config

LEEWAY = 30
JWKS_TTL = 600
JWKS_MIN_REFRESH = 60
B64URL = re.compile(r"[A-Za-z0-9_-]*")


class KeycloakError(Exception):
    """Keycloak unreachable or answered unexpectedly (temporary)."""


class TokenRejected(Exception):
    """The step-up token does not satisfy the rules (permanent for this token)."""


def _b64url(data: str) -> bytes:
    """Strict base64url without padding: one encoding per value, so a token
    cannot be re-spelled to look new (see token_fingerprint)."""
    if not B64URL.fullmatch(data) or len(data) % 4 == 1:
        raise ValueError("not base64url")
    raw = base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))
    if base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii") != data:
        raise ValueError("not canonical base64url")
    return raw


def _int(data: str) -> int:
    return int.from_bytes(_b64url(data), "big")


class Keycloak:
    def __init__(self, cfg: Config, secret_path: str | None = None):
        self.cfg = cfg
        self.url = cfg.str("KEYCLOAK_URL").rstrip("/")
        self.realm = cfg.str("KEYCLOAK_REALM")
        self.issuer = cfg.str("KEYCLOAK_ISSUER").rstrip("/")
        self.client_id = cfg.str("KEYCLOAK_CLIENT_ID", "mail-edge-main")
        self.secret_path = secret_path
        self._token: tuple[str, float] | None = None
        self._jwks: tuple[dict, float] | None = None
        self._lock = threading.Lock()

    # ------------------------------------------------------------ HTTP

    def _request(self, url: str, data: bytes | None = None, headers: dict | None = None) -> tuple[int, bytes]:
        req = urllib.request.Request(url, data=data, headers={"User-Agent": "mail-edge-main", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return resp.status, resp.read(4 * 1024 * 1024)
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read(64 * 1024)
        except (OSError, ValueError) as exc:
            raise KeycloakError(f"Keycloak unreachable: {type(exc).__name__}") from None

    def _admin_token(self) -> str:
        with self._lock:
            if self._token and self._token[1] > time.time() + 30:
                return self._token[0]
            body = urllib.parse.urlencode({
                "grant_type": "client_credentials", "client_id": self.client_id,
                "client_secret": C.read_secret(self.secret_path or C.KEYCLOAK_SECRET),
            }).encode()
            code, raw = self._request(f"{self.url}/realms/{self.realm}/protocol/openid-connect/token", body,
                                      {"Content-Type": "application/x-www-form-urlencoded"})
            if code != 200:
                raise KeycloakError(f"service-account token refused (HTTP {code})")
            try:
                doc = json.loads(raw)
                self._token = (doc["access_token"], time.time() + int(doc.get("expires_in", 60)))
            except (ValueError, KeyError):
                raise KeycloakError("service-account token response not understood") from None
            return self._token[0]

    def _admin_get(self, path: str) -> tuple[int, object]:
        code, raw = self._request(f"{self.url}/admin/realms/{self.realm}{path}",
                                  headers={"Authorization": f"Bearer {self._admin_token()}"})
        if code == 404:
            return 404, None
        if code != 200:
            raise KeycloakError(f"admin API HTTP {code} for {path.split('/')[1]}")
        try:
            return 200, json.loads(raw)
        except ValueError:
            raise KeycloakError("admin API answer is not JSON") from None

    # ------------------------------------------------------------ accounts

    def user(self, sub: str) -> dict | None:
        """The user representation, or None when the account does not exist."""
        code, doc = self._admin_get(f"/users/{urllib.parse.quote(sub, safe='')}")
        if code == 404:
            return None
        if not isinstance(doc, dict) or doc.get("id") != sub:
            raise KeycloakError("admin API returned a different user id")
        return doc

    def second_factors(self, sub: str) -> list[str]:
        """Credential types of the account that count as a second factor."""
        code, doc = self._admin_get(f"/users/{urllib.parse.quote(sub, safe='')}/credentials")
        if code == 404 or not isinstance(doc, list):
            return []
        wanted = set(self.cfg.list("SECOND_FACTOR_TYPES") or ["otp", "webauthn"])
        return sorted({c.get("type") for c in doc if isinstance(c, dict) and c.get("type") in wanted})

    # ------------------------------------------------------------ step-up token

    def _jwks_keys(self, refresh: bool = False) -> dict:
        """Signing keys, cached for JWKS_TTL; an unknown key id refreshes them
        at most once per JWKS_MIN_REFRESH seconds."""
        with self._lock:
            if self._jwks:
                age = time.time() - self._jwks[1]
                if age < (JWKS_MIN_REFRESH if refresh else JWKS_TTL):
                    return self._jwks[0]
        code, raw = self._request(f"{self.url}/realms/{self.realm}/protocol/openid-connect/certs")
        if code != 200:
            raise KeycloakError(f"JWKS HTTP {code}")
        try:
            keys = {k["kid"]: k for k in json.loads(raw)["keys"] if k.get("use", "sig") == "sig" and "kid" in k}
        except (ValueError, KeyError, TypeError):
            raise KeycloakError("JWKS not understood") from None
        with self._lock:
            self._jwks = (keys, time.time())
        return keys

    @staticmethod
    def _verify_signature(alg: str, jwk: dict, signing_input: bytes, signature: bytes) -> None:
        digest = {"256": hashes.SHA256(), "384": hashes.SHA384(), "512": hashes.SHA512()}.get(alg[2:])
        if digest is None:
            raise TokenRejected("unsupported algorithm")
        try:
            if alg.startswith(("RS", "PS")):
                if jwk.get("kty") != "RSA":
                    raise TokenRejected("key type does not match algorithm")
                key = rsa.RSAPublicNumbers(_int(jwk["e"]), _int(jwk["n"])).public_key()
                pad = (padding.PKCS1v15() if alg.startswith("RS")
                       else padding.PSS(mgf=padding.MGF1(digest), salt_length=digest.digest_size))
                key.verify(signature, signing_input, pad, digest)
            elif alg.startswith("ES"):
                curves = {"P-256": (ec.SECP256R1(), 32), "P-384": (ec.SECP384R1(), 48), "P-521": (ec.SECP521R1(), 66)}
                if jwk.get("kty") != "EC" or jwk.get("crv") not in curves:
                    raise TokenRejected("key type does not match algorithm")
                curve, size = curves[jwk["crv"]]
                if len(signature) != 2 * size:
                    raise TokenRejected("bad signature length")
                key = ec.EllipticCurvePublicNumbers(_int(jwk["x"]), _int(jwk["y"]), curve).public_key()
                der = encode_dss_signature(int.from_bytes(signature[:size], "big"), int.from_bytes(signature[size:], "big"))
                key.verify(der, signing_input, ec.ECDSA(digest))
            else:
                raise TokenRejected("unsupported algorithm")
        except InvalidSignature:
            raise TokenRejected("signature invalid") from None
        except (KeyError, ValueError):
            raise TokenRejected("signing key not usable") from None

    def verify_stepup(self, token: str, now: float | None = None) -> dict:
        """Verify a step-up token; return its claims. Raises TokenRejected."""
        now = time.time() if now is None else now
        parts = token.strip().split(".")
        if len(parts) != 3:
            raise TokenRejected("not a signed JWT")
        try:
            header = json.loads(_b64url(parts[0]))
            claims = json.loads(_b64url(parts[1]))
            signature = _b64url(parts[2])
        except ValueError:
            raise TokenRejected("token not decodable") from None
        if not isinstance(header, dict) or not isinstance(claims, dict):
            raise TokenRejected("token not decodable")
        alg = header.get("alg")
        allowed = self.cfg.list("STEPUP_ALGORITHMS") or ["RS256", "PS256", "ES256"]
        if alg not in allowed:
            raise TokenRejected(f"algorithm {alg!r} not allowed")
        kid = header.get("kid")
        if not isinstance(kid, str) or not kid:
            raise TokenRejected("no key id")
        keys = self._jwks_keys()
        if kid not in keys:
            keys = self._jwks_keys(refresh=True)
        if kid not in keys:
            raise TokenRejected("signing key unknown")
        self._verify_signature(alg, keys[kid], f"{parts[0]}.{parts[1]}".encode("ascii"), signature)

        if str(claims.get("iss", "")).rstrip("/") != self.issuer:
            raise TokenRejected("wrong issuer")
        audience = self.cfg.str("STEPUP_AUDIENCE", "wrdesk-orchestrator")
        aud = claims.get("aud")
        if audience not in (aud if isinstance(aud, list) else [aud]):
            raise TokenRejected("wrong audience")
        types = self.cfg.list("STEPUP_TOKEN_TYPES") or ["ID"]
        if claims.get("typ") not in types:
            raise TokenRejected("wrong token type")
        if not isinstance(claims.get("sub"), str) or not claims["sub"]:
            raise TokenRejected("no subject")
        for key in ("exp", "iat", "auth_time"):
            if not isinstance(claims.get(key), (int, float)):
                raise TokenRejected(f"claim {key} missing")
        if claims["exp"] <= now - LEEWAY:
            raise TokenRejected("token expired")
        if claims["iat"] > now + LEEWAY or claims["auth_time"] > now + LEEWAY:
            raise TokenRejected("token issued in the future")
        if isinstance(claims.get("nbf"), (int, float)) and claims["nbf"] > now + LEEWAY:
            raise TokenRejected("token not yet valid")
        if now - claims["auth_time"] > self.cfg.int("STEPUP_MAX_AGE_SECONDS", 300):
            raise TokenRejected("authentication too old; authenticate again with the second factor")
        acr_values = self.cfg.list("STEPUP_ACR_VALUES") or ["2"]
        if str(claims.get("acr", "")) not in acr_values:
            raise TokenRejected("token does not show a second-factor authentication (acr)")
        amr_values = set(self.cfg.list("STEPUP_AMR_VALUES"))
        if amr_values:
            amr = claims.get("amr")
            if not isinstance(amr, list) or not amr_values & {str(a) for a in amr}:
                raise TokenRejected("token does not show a second-factor authentication (amr)")
        return claims


def token_fingerprint(token: str) -> str:
    """Identifies one authentication for single use: the hash of the signed
    part (header.payload). A copy with another valid signature (ECDSA
    signatures can be rewritten) has the same fingerprint."""
    signed = token.strip().rsplit(".", 1)[0]
    return hashlib.sha256(signed.encode("utf-8", "replace")).hexdigest()
