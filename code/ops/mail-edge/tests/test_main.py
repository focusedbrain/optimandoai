"""Tests for the main server's mail link (main/lib) against the real gate code.

Run as root in a disposable Ubuntu 24.04 container with python3-cryptography
(the link checks that secret files are owned by root):
    python3 -m unittest discover -s tests -v

The gate (bin/edge-gate) is loaded as a module and called in-process with
the exact words the link would send over SSH (shlex-quoted, then split as
the gate splits SSH_ORIGINAL_COMMAND). Keycloak and out1's rspamd are small
local HTTP servers; out1's local MTA is replaced by a stub that queues.
"""

from __future__ import annotations

import base64
import http.server
import importlib.machinery
import importlib.util
import io
import json
import os
import shlex
import shutil
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, os.path.join(ROOT, "main", "lib"))
sys.path.insert(0, os.path.join(ROOT, "container", "lib"))

from cryptography.hazmat.primitives import hashes  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa  # noqa: E402
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature  # noqa: E402
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey  # noqa: E402
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat  # noqa: E402

import edge_alerts  # noqa: E402
import edge_seal  # noqa: E402
import link_addresses as A  # noqa: E402
import link_common as C  # noqa: E402
import link_edges as E  # noqa: E402
import link_inbound as IN  # noqa: E402
import link_outbound as OUT  # noqa: E402
import link_recipients as R  # noqa: E402
import link_store as S  # noqa: E402
from edge_config import Config  # noqa: E402
from link_keycloak import Keycloak, TokenRejected, token_fingerprint  # noqa: E402

ISSUER = "https://auth.example.com/realms/test"
AUDIENCE = "wrdesk-orchestrator"
PRIMARY = "example.com"
CLIENT_SECRET = os.urandom(16).hex()  # generated per run; no secret in the repository

# ======================================================================
# TEST VALUES ONLY. The abuse and trust limits below exist for these tests
# and are unrelated to any deployment: production values live only in the
# hosts' private limits.env (RUNBOOK.md "Private limits") and must differ.
# ======================================================================
TEST_LIMITS = {
    # main server
    "ADDRESS_MAX_ACTIVE_PER_ACCOUNT": "5", "ADDRESS_MAX_TOTAL_PER_ACCOUNT": "10",
    "ADDRESS_MAX_NEW_PER_ACCOUNT_PER_DAY": "1", "ADDRESS_MAX_NEW_PER_DAY": "100",
    "TRUST_LEVEL1_RULES": "paid attested delivered=20+replies=3", "TRUST_PAID_PLANS": "",
    "TRUST_L0_PER_DAY": "10", "TRUST_L0_NEW_PER_DAY": "3",
    "TRUST_L1_PER_HOUR": "50", "TRUST_L1_PER_DAY": "200", "TRUST_L1_NEW_PER_DAY": "20",
    "FOLLOWUP_WITHOUT_REPLY": "1", "REPLY_RCPTS_PER_DAY": "100",
    "HOLD_BOUNCE_WINDOW_DAYS": "7", "HOLD_BOUNCE_MIN_RCPTS": "10", "HOLD_BOUNCE_RATE": "0.10",
    "HOLD_COMPLAINTS": "1", "HOLD_COMPLAINT_WINDOW_DAYS": "30", "HOLD_OUTBOX_RCPTS_PER_DAY": "300",
    "HOLD_SAME_MESSAGE_RCPTS": "25", "HOLD_SAME_MESSAGE_WINDOW_HOURS": "24",
    "COHORT_PREFIX_V4": "24", "COHORT_PREFIX_V6": "48", "COHORT_WINDOW_HOURS": "24",
    "COHORT_BURST_ACCOUNTS": "5", "COHORT_BURST_MINUTES": "60",
    "MAX_RCPTS_PER_MESSAGE": "20", "INTERNAL_PER_DAY": "500",
    # in1
    "REJECT_SCORE": "15",
    # out1 (SUBMIT_MAX_RCPTS also on the main server)
    "SEND_CAP_L0_PER_HOUR": "500", "SEND_CAP_L0_PER_DAY": "5000",
    "SEND_CAP_HIGH_PER_HOUR": "500", "SEND_CAP_HIGH_PER_DAY": "5000",
    "SUBMIT_MAX_RCPTS": "20", "OUTBOUND_HOLD_SCORE": "10", "SCAN_MAX_RATE": "20",
}
B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


RSA_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
EC_KEY = ec.generate_private_key(ec.SECP256R1())
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def jwks() -> dict:
    rn = RSA_KEY.public_key().public_numbers()
    en = EC_KEY.public_key().public_numbers()
    return {"keys": [
        {"kid": "rsa1", "kty": "RSA", "alg": "RS256", "use": "sig",
         "n": b64u(rn.n.to_bytes((rn.n.bit_length() + 7) // 8, "big")), "e": b64u(rn.e.to_bytes(3, "big"))},
        {"kid": "ec1", "kty": "EC", "crv": "P-256", "use": "sig",
         "x": b64u(en.x.to_bytes(32, "big")), "y": b64u(en.y.to_bytes(32, "big"))},
    ]}


def make_token(sub: str = "user-1", alg: str = "RS256", kid: str | None = None, key=None, **override) -> str:
    now = int(time.time())
    claims = {"iss": ISSUER, "aud": AUDIENCE, "typ": "ID", "sub": sub, "exp": now + 300, "iat": now - 5,
              "auth_time": now - 5, "acr": "2", "jti": os.urandom(8).hex()}
    claims.update(override)
    claims = {k: v for k, v in claims.items() if v is not None}
    header = {"alg": alg, "kid": kid or ("ec1" if alg == "ES256" else "rsa1"), "typ": "JWT"}
    signing = f"{b64u(json.dumps(header).encode())}.{b64u(json.dumps(claims).encode())}".encode()
    if alg == "RS256":
        sig = (key or RSA_KEY).sign(signing, padding.PKCS1v15(), hashes.SHA256())
    elif alg == "ES256":
        r, s = decode_dss_signature((key or EC_KEY).sign(signing, ec.ECDSA(hashes.SHA256())))
        sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    else:
        sig = b"x" * 32
    return f"{signing.decode()}.{b64u(sig)}"


# ---------------------------------------------------------------- local HTTP fakes


class FakeKeycloak(http.server.BaseHTTPRequestHandler):
    users: dict = {}
    credentials: dict = {}
    down = False

    def log_message(self, *args):  # noqa: D102
        pass

    def _send(self, code: int, doc=None):
        body = json.dumps(doc).encode() if doc is not None else b""
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length", 0))
        form = self.rfile.read(length).decode()
        if FakeKeycloak.down:
            return self._send(503)
        if self.path == "/realms/test/protocol/openid-connect/token" and f"client_secret={CLIENT_SECRET}" in form:
            return self._send(200, {"access_token": "admin-token", "expires_in": 300})
        return self._send(401, {"error": "unauthorized"})

    def do_GET(self):  # noqa: N802
        if FakeKeycloak.down:
            return self._send(503)
        if self.path == "/realms/test/protocol/openid-connect/certs":
            return self._send(200, jwks())
        if self.headers.get("Authorization") != "Bearer admin-token":
            return self._send(401)
        prefix = "/admin/realms/test/users/"
        if self.path.startswith(prefix):
            rest = self.path[len(prefix):]
            sub, _, tail = rest.partition("/")
            if sub not in FakeKeycloak.users:
                return self._send(404, {"error": "User not found"})
            if tail == "credentials":
                return self._send(200, FakeKeycloak.credentials.get(sub, []))
            if tail == "":
                return self._send(200, FakeKeycloak.users[sub])
        return self._send(404)


class FakeRspamd(http.server.BaseHTTPRequestHandler):
    score = 1.0
    requests: list = []

    def log_message(self, *args):  # noqa: D102
        pass

    def do_POST(self):  # noqa: N802
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        FakeRspamd.requests.append((self.path, dict(self.headers), self.headers.get_all("Rcpt"), len(body)))
        doc = json.dumps({"score": FakeRspamd.score, "action": "no action"}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(doc)))
        self.end_headers()
        self.wfile.write(doc)


def serve(handler) -> tuple[http.server.ThreadingHTTPServer, int]:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, server.server_address[1]


class FakeSMTP:
    """out1's local MTA: accepts everything and queues."""
    counter = 0
    sent: list = []

    def __init__(self, *args, **kwargs):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def ehlo(self):
        return 250, b"ok"

    def mail(self, sender, options=()):
        self.sender, self.rcpts = sender, []
        return 250, b"ok"

    def rcpt(self, rcpt):
        self.rcpts.append(rcpt)
        return 250, b"ok"

    def data(self, message):
        FakeSMTP.counter += 1
        FakeSMTP.sent.append((self.sender, list(self.rcpts)))
        return 250, f"2.0.0 Ok: queued as Q{FakeSMTP.counter:05d}".encode()


# ---------------------------------------------------------------- the gate, in-process


def load_gate():
    loader = importlib.machinery.SourceFileLoader("edge_gate", os.path.join(ROOT, "bin", "edge-gate"))
    spec = importlib.util.spec_from_loader("edge_gate", loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


GATE = load_gate()


class Edges:
    """Replaces link_edges.call: the same words over the same quoting, into the real gate."""

    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.calls: list[tuple[str, str, list[str]]] = []

    def call(self, cfg, which, purpose, command, data=None, timeout=120):
        wire = " ".join(shlex.quote(part) for part in command)
        words = shlex.split(wire)
        assert words == [str(p) for p in command], "quoting must round-trip"
        allowed = GATE.PURPOSES[which].get(purpose)
        assert allowed is not None and words[0] in allowed, f"{purpose} may not run {words[0]}"
        self.calls.append((which, purpose, words))
        GATE.host_role = lambda: which
        raw_out = io.BytesIO()
        stdout = io.TextIOWrapper(raw_out, write_through=True)
        stdin = io.TextIOWrapper(io.BytesIO(data or b""))
        saved = sys.stdin, sys.stdout
        sys.stdin, sys.stdout = stdin, stdout
        try:
            rc = GATE.HANDLERS[words[0]](words[1:], self.cfg)
        except GATE.GateError as err:
            GATE.out(f"error {err.code} {err.text}")
            rc = err.code
        finally:
            stdout.flush()
            sys.stdin, sys.stdout = saved
        first, _, rest = raw_out.getvalue().partition(b"\n")
        return rc, first.decode(), rest


# ---------------------------------------------------------------- fixture


class LinkTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.kc_server, kc_port = serve(FakeKeycloak)
        cls.rspamd_server, rspamd_port = serve(FakeRspamd)
        cls.kc_port, cls.rspamd_port = kc_port, rspamd_port

    @classmethod
    def tearDownClass(cls):
        for server in (cls.kc_server, cls.rspamd_server):
            server.shutdown()
            server.server_close()

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="link-test-")
        etc, var, data = (os.path.join(self.tmp, d) for d in ("etc", "var", "edge"))
        for name, value in {
            "ETC": etc, "CONFIG": f"{etc}/mail-edge.env", "KEYS": f"{etc}/keys", "KNOWN_HOSTS": f"{etc}/known_hosts",
            "SECRETS": f"{etc}/secrets", "CLOUDFLARE_INI": f"{etc}/secrets/cloudflare.ini",
            "KEYCLOAK_SECRET": f"{etc}/secrets/keycloak-client-secret", "PREP_PUBLIC": f"{etc}/prep",
            "CONTACT_KEY": f"{etc}/secrets/contact-hash.key",
            "RESERVED_FILE": f"{etc}/reserved-localparts.txt",
            "VAR": var, "DB": f"{var}/link.db", "INBOUND": f"{var}/inbound", "OUTBOUND": f"{var}/outbound",
            "REPORTS": f"{var}/reports", "STATE": f"{var}/state", "ALERTS": f"{var}/state/alerts",
            "LOGDIR": f"{var}/log", "AUDIT": f"{var}/audit/address-audit.jsonl", "LE_DIR": f"{var}/letsencrypt",
        }.items():
            setattr(C, name, value)
        os.makedirs(f"{etc}/secrets", mode=0o700)
        os.makedirs(f"{etc}/prep")
        shutil.copy(os.path.join(ROOT, "main", "reserved-localparts.txt"), C.RESERVED_FILE)
        with open(C.KEYCLOAK_SECRET, "w") as fh:
            fh.write(CLIENT_SECRET + "\n")
        os.chmod(C.KEYCLOAK_SECRET, 0o600)
        with open(C.CONTACT_KEY, "w") as fh:
            fh.write(os.urandom(32).hex() + "\n")
        os.chmod(C.CONTACT_KEY, 0o600)
        self.prep = X25519PrivateKey.generate()
        pub = self.prep.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        with open(f"{etc}/prep/prep-test.pub", "w") as fh:
            fh.write(base64.b64encode(pub).decode() + "\n")
        C.ensure_dirs()

        for name, value in {"DATA": data, "STATE": f"{data}/state", "SPOOL": f"{data}/spool/new",
                            "RECIPIENTS": f"{data}/recipients", "TLS": f"{data}/tls", "MAIN_LOGS": f"{data}/main-logs",
                            "EVENTS": f"{data}/state/events", "SUBMISSIONS": f"{data}/state/submissions",
                            "EVENTS_READ": f"{data}/state/events.read",
                            "SCAN_ALLOW": f"{data}/state/scan-allow"}.items():
            setattr(GATE, name, value)
        for d in (GATE.SPOOL, GATE.RECIPIENTS, GATE.EVENTS, f"{GATE.STATE}/alerts", GATE.SCAN_ALLOW):
            os.makedirs(d, exist_ok=True)
        open(f"{GATE.STATE}/preflight.ok", "w").close()

        def applied(path, expected, seconds=45):  # intake's reloader applies at once
            with open(path, "w") as fh:
                fh.write(expected + "\n")
            return True
        GATE.wait_for = applied
        GATE.smtplib.SMTP = FakeSMTP

        self.values = {
            "PRIMARY_DOMAIN": PRIMARY, "ALIAS_DOMAINS": "example.org", "MAIN_IPV4": "198.51.100.10",
            "INTAKE_IPV4": "198.51.100.20", "SENDER_IPV4": "198.51.100.30", "INTAKE_HOSTNAME": "in1.example.com",
            "SENDER_HOSTNAME": "out1.example.com", "SENDER_SSH_HOSTKEY": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOut1",
            "KEYCLOAK_URL": f"http://127.0.0.1:{self.kc_port}", "KEYCLOAK_REALM": "test", "KEYCLOAK_ISSUER": ISSUER,
            "RSPAMD_SCAN_PORT": str(self.rspamd_port), "INBOUND_MIN_FREE_BYTES": "1",
            **TEST_LIMITS,  # test values only, see TEST_LIMITS
        }
        self.cfg = Config(self.values)
        self.edges = Edges(self.cfg)
        self._real_call = E.call
        E.call = self.edges.call
        FakeKeycloak.users = {"user-1": {"id": "user-1", "enabled": True, "emailVerified": True},
                              "user-2": {"id": "user-2", "enabled": True, "emailVerified": True}}
        FakeKeycloak.credentials = {"user-1": [{"type": "password"}, {"type": "otp"}],
                                    "user-2": [{"type": "password"}, {"type": "webauthn"}]}
        FakeKeycloak.down = False
        FakeRspamd.score, FakeRspamd.requests = 1.0, []
        FakeSMTP.sent = []
        self.conn = S.connect()
        S.init(self.conn)
        self.kc = Keycloak(self.cfg)

    def tearDown(self):
        E.call = self._real_call
        self.conn.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    # helpers

    def assign(self, local: str, sub: str = "user-1", client_ip: str | None = None, **claims) -> dict:
        return A.assign(self.conn, self.kc, self.cfg, make_token(sub, **claims), local, client_ip)

    def age_addresses(self, seconds: int) -> None:
        self.conn.execute("UPDATE addresses SET created_at = created_at - ?", (seconds,))
        self.conn.execute("UPDATE accounts SET first_address_at = first_address_at - ?", (seconds,))

    def edge_alerts(self) -> set[str]:
        return {a["key"] for a in edge_alerts.active_alerts(f"{GATE.STATE}/alerts")}

    def link_alerts(self) -> set[str]:
        return {a["key"] for a in edge_alerts.active_alerts(C.ALERTS)}


# ---------------------------------------------------------------- address rules


class AddressRules(LinkTest):
    def test_local_part_rules(self):
        reserved = A.reserved_names(self.cfg)
        for good in ("anna", "anna.berg", "a-b", "x9z", "a" * 32):
            A.check_local_part(self.cfg, good, reserved)
        for bad, code in (("ab", "name-length"), ("a" * 33, "name-length"), ("Anna", "name-characters"),
                          (".anna", "name-characters"), ("anna.", "name-characters"), ("an..na", "name-characters"),
                          ("an_na", "name-characters"), ("an+na", "name-characters"), ("no-reply", "name-reserved"),
                          ("post.master", "name-reserved"), ("abuse", "name-reserved"), ("bounces", "name-reserved"),
                          ("edge-alerts", "name-reserved"), ("optirando", "name-reserved"), ("b3-ap", "name-reserved")):
            with self.assertRaises(A.Refused, msg=bad) as ctx:
                A.check_local_part(self.cfg, bad, reserved)
            self.assertEqual(ctx.exception.code, code, bad)


# ---------------------------------------------------------------- step-up token


class StepUp(LinkTest):
    def test_valid_tokens(self):
        self.assertEqual(self.kc.verify_stepup(make_token())["sub"], "user-1")
        self.assertEqual(self.kc.verify_stepup(make_token(alg="ES256"))["sub"], "user-1")

    def test_refusals(self):
        now = int(time.time())
        cases = {
            "wrong issuer": make_token(iss="https://evil.example/realms/test"),
            "wrong audience": make_token(aud="other-client"),
            "audience list without ours": make_token(aud=["a", "b"]),
            "wrong token type": make_token(typ="Bearer"),
            "expired": make_token(exp=now - 120),
            "too old": make_token(auth_time=now - 301),
            "no auth_time": make_token(auth_time=None),
            "future": make_token(iat=now + 600),
            "no second factor (acr 1)": make_token(acr="1"),
            "no acr": make_token(acr=None),
            "unknown kid": make_token(kid="nope"),
            "foreign signature": make_token(key=OTHER_KEY),
            "HS256": make_token(alg="HS256"),
            "none": make_token(alg="none"),
            "garbage": "abc.def",
        }
        for name, token in cases.items():
            with self.assertRaises(TokenRejected, msg=name):
                self.kc.verify_stepup(token)
        tampered = make_token().split(".")
        claims = json.loads(base64.urlsafe_b64decode(tampered[1] + "=="))
        claims["sub"] = "user-2"
        tampered[1] = b64u(json.dumps(claims).encode())
        with self.assertRaises(TokenRejected):
            self.kc.verify_stepup(".".join(tampered))

    def test_one_authentication_one_fingerprint(self):
        token = make_token()
        head, payload, sig = token.split(".")
        for name, variant in {
            "junk character": f"{head}.{payload}.{sig[:5]}*{sig[5:]}",
            "padding": f"{head}.{payload}.{sig}==",
            "unused trailing bits": f"{head}.{payload}.{sig[:-1]}{B64_ALPHABET[B64_ALPHABET.index(sig[-1]) ^ 1]}",
        }.items():
            with self.assertRaises(TokenRejected, msg=name):
                self.kc.verify_stepup(variant)
        # An ECDSA signature can be rewritten (s -> n - s) and still verify:
        # the copy must count as the same authentication.
        es = make_token(alg="ES256")
        head, payload, sig = es.split(".")
        raw = base64.urlsafe_b64decode(sig + "=" * (-len(sig) % 4))
        n = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551
        flipped = raw[:32] + (n - int.from_bytes(raw[32:], "big")).to_bytes(32, "big")
        copy = f"{head}.{payload}.{b64u(flipped)}"
        self.assertEqual(self.kc.verify_stepup(copy)["sub"], "user-1")
        self.assertEqual(token_fingerprint(copy), token_fingerprint(es))
        with self.assertRaises(TokenRejected):
            self.kc.verify_stepup(make_token(kid=["rsa1"]))

    def test_amr_required_when_configured(self):
        self.values["STEPUP_AMR_VALUES"] = "otp hwk"
        with self.assertRaises(TokenRejected):
            self.kc.verify_stepup(make_token(amr=["pwd"]))
        self.assertTrue(self.kc.verify_stepup(make_token(amr=["pwd", "otp"])))


# ---------------------------------------------------------------- assignment and retirement


class Assignment(LinkTest):
    def test_assign_and_single_use_token(self):
        token = make_token()
        result = A.assign(self.conn, self.kc, self.cfg, token, "anna")
        self.assertEqual(result, {"address": "anna@example.com", "status": "active"})
        self.age_addresses(2 * 86400)
        with self.assertRaises(A.Refused) as ctx:
            A.assign(self.conn, self.kc, self.cfg, token, "anna2")
        self.assertEqual(ctx.exception.code, "step-up")

    def test_refused_name_does_not_use_up_the_token(self):
        token = make_token()
        with self.assertRaises(A.Refused):
            A.assign(self.conn, self.kc, self.cfg, token, "admin")
        self.assertEqual(A.assign(self.conn, self.kc, self.cfg, token, "anna")["address"], "anna@example.com")

    def test_account_checks_at_assignment(self):
        FakeKeycloak.credentials["user-1"] = [{"type": "password"}]
        with self.assertRaises(A.Refused) as ctx:
            self.assign("anna")
        self.assertIn("second factor", ctx.exception.text)
        FakeKeycloak.credentials["user-1"] = [{"type": "otp"}]
        FakeKeycloak.users["user-1"]["emailVerified"] = False
        with self.assertRaises(A.Refused):
            self.assign("anna")
        FakeKeycloak.users["user-1"].update(emailVerified=True, enabled=False)
        with self.assertRaises(A.Refused):
            self.assign("anna")
        FakeKeycloak.users["user-1"]["enabled"] = True
        FakeKeycloak.down = True
        token = make_token()
        with self.assertRaises(A.Temporary):
            A.assign(self.conn, self.kc, self.cfg, token, "anna")
        FakeKeycloak.down = False
        self.assertEqual(A.assign(self.conn, self.kc, self.cfg, token, "anna")["status"], "active")

    def test_limits_per_account(self):
        self.assign("anna1")
        with self.assertRaises(A.Refused) as ctx:
            self.assign("anna2")
        self.assertEqual(ctx.exception.code, "limit-daily")
        for n in range(2, 6):
            self.age_addresses(2 * 86400)
            self.assign(f"anna{n}")
        self.age_addresses(2 * 86400)
        with self.assertRaises(A.Refused) as ctx:
            self.assign("anna6")
        self.assertEqual(ctx.exception.code, "limit-active")
        # Retire one, pick another; up to 10 ever created.
        for n in range(6, 11):
            A.retire(self.conn, self.kc, self.cfg, make_token(), f"anna{n - 5}@example.com")
            self.assign(f"anna{n}")
            self.age_addresses(2 * 86400)
        A.retire(self.conn, self.kc, self.cfg, make_token(), "anna6@example.com")
        with self.assertRaises(A.Refused) as ctx:
            self.assign("anna11")
        self.assertEqual(ctx.exception.code, "limit-total")

    def test_retired_names_are_never_reassigned(self):
        self.assign("anna")
        A.retire(self.conn, self.kc, self.cfg, make_token(), "anna@example.com")
        self.age_addresses(2 * 86400)
        for sub in ("user-1", "user-2"):
            with self.assertRaises(A.Refused) as ctx:
                self.assign("anna", sub=sub)
            self.assertEqual(ctx.exception.code, "name-taken")
        self.assertNotIn("anna@example.com", A.recipient_list(self.conn))

    def test_retire_only_own_address(self):
        self.assign("anna")
        with self.assertRaises(A.Refused) as ctx:
            A.retire(self.conn, self.kc, self.cfg, make_token("user-2"), "anna@example.com")
        self.assertEqual(ctx.exception.code, "not-found")

    def test_global_daily_cap_pauses(self):
        self.values["ADDRESS_MAX_NEW_PER_DAY"] = "1"
        self.assign("anna")
        with self.assertRaises(A.Refused) as ctx:
            self.assign("bert", sub="user-2")
        self.assertEqual(ctx.exception.code, "paused")
        self.assertIn("address-assignments-paused", self.link_alerts())
        self.values["ADDRESS_MAX_NEW_PER_DAY"] = "100"
        with self.assertRaises(A.Refused):
            self.assign("bert", sub="user-2")  # stays paused until the operator lifts it
        self.assertTrue(A.unpause_assignments(self.conn))
        self.assertEqual(self.assign("bert", sub="user-2")["status"], "active")

    def test_audit_chain(self):
        self.assign("anna")
        with self.assertRaises(A.Refused):
            self.assign("admin", sub="user-2")
        ok, lines, _ = A.verify_audit()
        self.assertTrue(ok)
        self.assertGreaterEqual(lines, 2)
        with open(C.AUDIT, "rb") as fh:
            raw = fh.read().split(b"\n")
        record = json.loads(raw[0])
        self.assertEqual((record["action"], record["result"], record["sub"]), ("assign", "ok", "user-1"))
        raw[0] = raw[0].replace(b'"ok"', b'"xx"')
        with open(C.AUDIT, "wb") as fh:
            fh.write(b"\n".join(raw))
        self.assertFalse(A.verify_audit()[0])

    def test_audit_chain_survives_long_input(self):
        self.assign("anna")
        with self.assertRaises(A.Refused) as ctx:
            A.retire(self.conn, self.kc, self.cfg, make_token(), "x" * 20000 + "@example.com")
        self.assertEqual(ctx.exception.code, "not-found")
        # A line longer than one read block (from an earlier version) is hashed whole.
        prev = A._last_line_hash(C.AUDIT)
        with open(C.AUDIT, "ab") as fh:
            fh.write(json.dumps({"action": "x", "prev": prev, "reason": "y" * 20000}, sort_keys=True,
                                separators=(",", ":")).encode() + b"\n")
        A.retire(self.conn, self.kc, self.cfg, make_token(), "anna@example.com")
        ok, _, detail = A.verify_audit()
        self.assertTrue(ok, detail)
        with open(C.AUDIT, "rb") as fh:
            self.assertLess(max(len(line) for line in fh if b'"y' not in line), 2000)

    def test_bad_secret_file_is_an_ordinary_error(self):
        os.chmod(C.KEYCLOAK_SECRET, 0o644)
        with self.assertRaises(C.SecretFileError) as ctx:
            Keycloak(self.cfg).user("user-1")
        self.assertIsInstance(ctx.exception, Exception)  # the scheduler catches it and retries


# ---------------------------------------------------------------- Keycloak sync


class Sync(LinkTest):
    def test_suspend_resume_retire(self):
        self.assign("anna")
        FakeKeycloak.users["user-1"]["enabled"] = False
        self.assertEqual(A.sync_accounts(self.conn, self.kc, self.cfg)["suspended"], 1)
        self.assertIn("anna@example.com", A.recipient_list(self.conn))  # suspended keeps receiving
        FakeKeycloak.users["user-1"]["enabled"] = True
        self.assertEqual(A.sync_accounts(self.conn, self.kc, self.cfg)["resumed"], 1)
        del FakeKeycloak.users["user-1"]
        self.assertEqual(A.sync_accounts(self.conn, self.kc, self.cfg)["deleted"], 0)  # not yet confirmed
        self.conn.execute("UPDATE accounts SET kc_missing_since = kc_missing_since - 7200")
        self.assertEqual(A.sync_accounts(self.conn, self.kc, self.cfg)["deleted"], 1)
        # Deleted in Keycloak: suspended, still receiving, nothing closed automatically.
        self.assertEqual(A.recipient_list(self.conn), ["anna@example.com"])
        self.assertEqual(self.conn.execute("SELECT status FROM addresses").fetchone()[0], "suspended")
        key = f"account-deleted-{A.account_key(ISSUER, 'user-1')}"
        self.assertIn(key, self.link_alerts())
        # Closing is the operator's command; it deletes the account's contact hashes.
        OUT.record_contact(self.conn, ISSUER, "user-1", "x@ext.net", C.now())
        self.conn.execute("INSERT INTO known_recipients VALUES (?, 'user-1', 'h', 1)", (ISSUER,))
        self.assertEqual(OUT.close_account(self.conn, ISSUER, "user-1", "deleted by the user"), ["anna@example.com"])
        for table in ("known_recipients", "inbound_contacts"):
            self.assertEqual(self.conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0], 0, table)
        self.assertEqual(A.recipient_list(self.conn), [])
        row = self.conn.execute("SELECT status, retired_reason FROM addresses").fetchone()
        self.assertEqual((row["status"], row["retired_reason"]), ("retired", "account-closed"))
        self.assertNotIn(key, self.link_alerts())

    def test_keycloak_error_changes_nothing(self):
        self.assign("anna")
        FakeKeycloak.users["user-1"]["enabled"] = False
        self.kc._token = None
        FakeKeycloak.down = True
        with self.assertRaises(Exception):
            A.sync_accounts(self.conn, self.kc, self.cfg)
        status = self.conn.execute("SELECT status FROM addresses").fetchone()["status"]
        self.assertEqual(status, "active")


# ---------------------------------------------------------------- recipient table


class Recipients(LinkTest):
    def test_push_matches_gate_version(self):
        self.assign("anna")
        self.age_addresses(2 * 86400)
        self.assign("bert.x")
        ok, detail = R.push(self.cfg)
        self.assertTrue(ok, detail)
        with open(os.path.join(GATE.RECIPIENTS, "version")) as fh:
            self.assertEqual(fh.read().strip(), R.encode(A.recipient_list(self.conn))[1])
        with open(os.path.join(GATE.RECIPIENTS, "postfix-map.txt")) as fh:
            table = fh.read()
        self.assertIn("anna@example.org\tOK", table)
        self.assertIn("postmaster@example.com\tOK", table)
        calls = len(self.edges.calls)
        self.assertTrue(R.push(self.cfg)[0])
        self.assertEqual(len(self.edges.calls), calls + 1)  # status only, no second put

    def test_drop_and_empty_guards(self):
        self.values["RECIPIENTS_MAX_DROP"] = "0"
        self.assign("anna")
        self.assertTrue(R.push(self.cfg)[0])
        A.retire(self.conn, self.kc, self.cfg, make_token(), "anna@example.com")
        ok, detail = R.push(self.cfg)
        self.assertFalse(ok)
        self.assertIn("recipients-push", self.link_alerts())
        ok, detail = R.push(self.cfg, force=True)
        self.assertFalse(ok)  # now the empty-list guard
        self.assertTrue(R.push(self.cfg, force=True, allow_empty=True)[0])


# ---------------------------------------------------------------- inbound


class Inbound(LinkTest):
    def put_item(self, kid: str = "prep-test") -> tuple[str, bytes]:
        item_id = edge_seal.new_item_id()
        blob = edge_seal.seal(item_id, kid, self.prep.public_key(), {"x": "y"}, b"Subject: s\r\n\r\nbody\r\n")
        with open(os.path.join(GATE.SPOOL, item_id + ".b3mi"), "wb") as fh:
            fh.write(blob)
        return item_id, blob

    def test_pull_stores_sealed_then_acks(self):
        item_id, blob = self.put_item()
        stats = IN.pull_once(self.cfg)
        self.assertEqual((stats["stored"], stats["acked"]), (1, 1))
        with open(os.path.join(C.INBOUND, "new", item_id + ".b3mi"), "rb") as fh:
            self.assertEqual(fh.read(), blob)  # byte-identical, still sealed
        self.assertFalse(os.path.exists(os.path.join(GATE.SPOOL, item_id + ".b3mi")))
        row = self.conn.execute("SELECT kid, acked_at FROM inbound_items WHERE item_id = ?", (item_id,)).fetchone()
        self.assertEqual(row["kid"], "prep-test")
        self.assertIsNotNone(row["acked_at"])

    def test_unknown_key_stays_on_intake(self):
        item_id, _ = self.put_item(kid="prep-other")
        stats = IN.pull_once(self.cfg)
        self.assertEqual(stats["stored"], 0)
        self.assertTrue(os.path.exists(os.path.join(GATE.SPOOL, item_id + ".b3mi")))
        self.assertIn("pull-unknown-key", self.link_alerts())

    def test_held_release_and_retention(self):
        self.assign("anna")
        held = os.path.join(C.INBOUND, "held", "anna@example.com")
        os.makedirs(held)
        old = os.path.join(held, "A.b3mi")
        open(old, "wb").close()
        A._set_state(self.conn, ISSUER, "user-1", "disabled", C.now())
        aged = time.time() - 50 * 86400
        os.utime(old, (aged, aged))
        IN.care(self.cfg)
        self.assertIn("held-expiring", self.link_alerts())
        aged = time.time() - 61 * 86400
        os.utime(old, (aged, aged))
        IN.care(self.cfg)
        self.assertFalse(os.path.exists(old))
        self.assertIn("held-expired", self.link_alerts())
        fresh = os.path.join(held, "B.b3mi")
        open(fresh, "wb").close()
        A._set_state(self.conn, ISSUER, "user-1", "enabled", C.now())
        IN.care(self.cfg)
        self.assertTrue(os.path.exists(os.path.join(C.INBOUND, "released", "anna@example.com", "B.b3mi")))


# ---------------------------------------------------------------- outbound


class Outbound(LinkTest):
    def setUp(self):
        super().setUp()
        self.assign("anna")
        self.age_addresses(2 * 86400)
        self.assign("bert", sub="user-2")
        self.conn.execute("UPDATE accounts SET first_address_at = ?", (C.now(),))  # level 0
        self.n = 0

    def outbox(self, rcpts, sender="anna@example.com", sub="user-1", from_header=None, body="hello"):
        self.n += 1
        id_ = f"m{self.n:04d}"
        eml = (f"From: Anna <{from_header or sender}>\r\nTo: x@example.net\r\nSubject: s\r\n\r\n{body} {self.n}\r\n").encode()
        base = os.path.join(C.OUTBOUND, "new", id_)
        with open(base + ".eml", "wb") as fh:
            fh.write(eml)
        with open(base + ".json", "w") as fh:
            json.dump({"schema": "b3-mail-outbound/1", "id": id_, "iss": ISSUER, "sub": sub, "from": sender,
                       "rcpt": rcpts}, fh)
        OUT.ingest(self.cfg, self.conn)
        return id_

    def state(self, id_):
        return self.conn.execute("SELECT state, reason FROM outbound_messages WHERE id = ?", (id_,)).fetchone()

    def test_ingest_refusals(self):
        self.assertEqual(self.state(self.outbox(["x@ext.net"], from_header="bert@example.com"))["state"], "rejected")
        self.assertEqual(self.state(self.outbox(["x@ext.net"], sender="bert@example.com"))["state"], "rejected")
        self.assertEqual(self.state(self.outbox([f"r{i}@ext.net" for i in range(21)]))["state"], "rejected")
        self.assertEqual(self.state(self.outbox(["not an address"]))["state"], "rejected")

    def test_level0_caps_and_internal_mail(self):
        first = self.outbox(["a@ext.net", "b@ext.net", "c@ext.net", "bert@example.com"])
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(first)["state"], "submitted")
        sender, rcpts = FakeSMTP.sent[-1]
        self.assertEqual(sender, f"bounces+{first}@example.com")
        self.assertEqual(len(rcpts), 4)
        second = self.outbox(["d@ext.net"])
        internal = self.outbox(["bert@example.org"])
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(second)["state"], "waiting")
        self.assertIn("first contacts", self.state(second)["reason"])
        self.assertIn("a paid plan or a hardware-attested device", self.state(second)["reason"])
        self.assertEqual(self.state(internal)["state"], "submitted")
        too_many = self.outbox([f"n{i}@ext.net" for i in range(4)])
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(too_many)["state"], "rejected")
        self.assertIn("a paid plan or a hardware-attested device", self.state(too_many)["reason"])
        with open(os.path.join(GATE.STATE, "send-window.json")) as fh:
            window = json.load(fh)
        self.assertEqual([(e[1], e[2]) for e in window], [(3, "l0")])  # external recipients only, level-0 pool

    def acct(self, sub="user-1"):
        return self.conn.execute("SELECT * FROM accounts WHERE sub = ?", (sub,)).fetchone()

    def test_trust_levels_are_a_lookup_table(self):
        self.values["TRUST_LEVEL1_RULES"] = "paid attested delivered=2+replies=1"
        self.conn.execute("UPDATE accounts SET first_address_at = first_address_at - 3650 * 86400")
        self.assertEqual(OUT.level_of(self.cfg, self.conn, self.acct()), 0)  # age alone never raises a level
        self.values["TRUST_PAID_PLANS"] = "pro team"
        self.conn.execute("UPDATE accounts SET plan = 'Pro' WHERE sub = 'user-1'")
        self.assertEqual(OUT.level_of(self.cfg, self.conn, self.acct()), 1)
        self.conn.execute("UPDATE accounts SET plan = NULL")
        # One attested device counts for one account only.
        self.assertTrue(OUT.record_attestation(self.conn, ISSUER, "user-1", "dev-a"))
        self.assertFalse(OUT.record_attestation(self.conn, ISSUER, "user-2", "dev-a"))
        self.assertEqual(OUT.level_of(self.cfg, self.conn, self.acct()), 1)
        self.assertEqual(OUT.level_of(self.cfg, self.conn, self.acct("user-2")), 0)
        # Delivered without bounce or complaint, and replies: both conditions of the rule.
        for rcpt in ("a@ext.net", "b@ext.net"):
            self.outbox([rcpt], sender="bert@example.com", sub="user-2")
        OUT.process(self.cfg, self.conn)
        self.conn.execute("UPDATE outbound_recipients SET status = 'sent'")
        self.assertEqual(OUT.account_facts(self.cfg, self.conn, self.acct("user-2"))["delivered"], 2)
        self.assertEqual(OUT.level_of(self.cfg, self.conn, self.acct("user-2")), 0)  # no reply yet
        self.inbound("r1", "bert@example.com", "a@ext.net")
        self.assertEqual(OUT.account_facts(self.cfg, self.conn, self.acct("user-2"))["replies"], 1)
        self.assertEqual(OUT.level_of(self.cfg, self.conn, self.acct("user-2")), 1)
        first = self.conn.execute("SELECT id FROM outbound_messages ORDER BY created_at, id LIMIT 1").fetchone()[0]
        self.conn.execute("UPDATE outbound_recipients SET status = 'bounced' WHERE message_id = ?", (first,))
        self.assertEqual(OUT.level_of(self.cfg, self.conn, self.acct("user-2")), 0)  # a bounce does not count
        self.conn.execute("UPDATE accounts SET level_override = 1 WHERE sub = 'user-2'")
        self.assertEqual(OUT.level_of(self.cfg, self.conn, self.acct("user-2")), 1)  # operator pin
        self.assertEqual(OUT.caps_of(self.cfg, 0), {"per_hour": 10, "per_day": 10, "new_per_day": 3})
        self.assertEqual(OUT.caps_of(self.cfg, 1), {"per_hour": 50, "per_day": 200, "new_per_day": 20})

    def inbound(self, report_id, to, sender, authenticated=True):
        with open(os.path.join(C.REPORTS, "new", f"{report_id}.json"), "w") as fh:
            json.dump({"schema": "b3-mail-report/1", "report_id": report_id, "type": "inbound", "to": to,
                       "from": sender, "authenticated": authenticated}, fh)
        OUT.apply_reports(self.cfg, self.conn)

    def test_replies_are_free_and_no_follow_up_without_reply(self):
        first = self.outbox(["a@ext.net"])
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(first)["state"], "submitted")
        again = self.outbox(["A@ext.net"])
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(again)["state"], "waiting")
        self.assertIn("no reply yet from recipient 1 of this message", self.state(again)["reason"])
        self.assertIn("a paid plan or a hardware-attested device", self.state(again)["reason"])
        self.inbound("r1", "anna@example.com", "a@ext.net", authenticated=False)  # forged senders do not count
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(again)["state"], "waiting")
        self.inbound("r2", "anna@example.com", "a@EXT.net")
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(again)["state"], "submitted")
        # An address that wrote first is not a first contact.
        self.inbound("r3", "anna@example.com", "w1@ext.net")
        self.inbound("r4", "anna@example.com", "w2@ext.net")
        self.inbound("r5", "anna@example.com", "w3@ext.net")
        answer = self.outbox(["w1@ext.net", "w2@ext.net", "w3@ext.net", "n1@ext.net", "n2@ext.net"])
        OUT.process(self.cfg, self.conn)
        row = self.conn.execute("SELECT state, new_count FROM outbound_messages WHERE id = ?", (answer,)).fetchone()
        self.assertEqual((row["state"], row["new_count"]), ("submitted", 2))
        self.assertEqual(OUT._usage(self.conn, ISSUER, "user-1", C.now())["new_day"], 3)
        # Level 1 has no follow-up rule.
        self.conn.execute("UPDATE accounts SET level_override = 1")
        more = self.outbox(["n1@ext.net"])
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(more)["state"], "submitted")

    def test_holds_are_plain_counters(self):
        self.values.update(HOLD_COMPLAINTS="2", HOLD_OUTBOX_RCPTS_PER_DAY="5")
        id_ = self.outbox(["a@ext.net"])
        OUT.process(self.cfg, self.conn)
        for n in (1, 2):
            with open(os.path.join(C.REPORTS, "new", f"c{n}.json"), "w") as fh:
                json.dump({"schema": "b3-mail-report/1", "report_id": f"c{n}", "type": "complaint", "message_id": id_}, fh)
            OUT.apply_reports(self.cfg, self.conn)
            self.assertEqual(self.acct()["send_state"], "ok" if n == 1 else "held")
        # Recipients put into the outbox (sent or waiting) against a fixed number.
        self.outbox(["b1@ext.net", "b2@ext.net", "b3@ext.net"], sender="bert@example.com", sub="user-2")
        self.assertEqual(self.acct("user-2")["send_state"], "ok")
        self.outbox(["b4@ext.net", "b5@ext.net", "b6@ext.net"], sender="bert@example.com", sub="user-2")
        self.assertEqual(self.acct("user-2")["send_state"], "held")
        self.assertIn("HOLD_OUTBOX_RCPTS_PER_DAY", self.acct("user-2")["send_reason"])

    def test_cohort_burst_holds_the_cohort(self):
        self.values.update(COHORT_BURST_ACCOUNTS="3", COHORT_BURST_MINUTES="60")
        for n in (1, 2, 3):
            FakeKeycloak.users[f"c{n}"] = {"id": f"c{n}", "enabled": True, "emailVerified": True}
            FakeKeycloak.credentials[f"c{n}"] = [{"type": "otp"}]
            self.assign(f"cohort{n}", sub=f"c{n}", client_ip=f"203.0.113.{n * 40}")
        with self.assertRaises(A.Refused) as ctx:
            self.assign("other", sub="user-2", client_ip="not-an-ip")
        self.assertEqual(ctx.exception.code, "client-ip")
        cohort = self.acct("c1")["cohort"]
        self.assertIsNotNone(cohort)
        self.assertEqual({self.acct(f"c{n}")["cohort"] for n in (1, 2, 3)}, {cohort})
        self.assertIsNone(self.acct("user-1")["cohort"])  # created without a client address
        sent = [self.outbox([f"x{n}@ext.net"], sender=f"cohort{n}@example.com", sub=f"c{n}") for n in (1, 2)]
        OUT.process(self.cfg, self.conn)
        self.assertEqual([self.state(i)["state"] for i in sent], ["submitted", "submitted"])
        third = self.outbox(["x3@ext.net"], sender="cohort3@example.com", sub="c3")
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(third)["state"], "waiting")
        follow = self.outbox(["y1@ext.net"], sender="cohort1@example.com", sub="c1")
        outsider = self.outbox(["z@ext.net"])
        OUT.process(self.cfg, self.conn)
        self.assertIn("cohort", self.state(third)["reason"])
        self.assertEqual(self.state(follow)["state"], "waiting")  # the whole cohort, not only the newcomer
        self.assertEqual(self.state(outsider)["state"], "submitted")
        self.assertIn(f"cohort-{cohort}", self.link_alerts())
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(third)["state"], "waiting")  # no timer
        self.assertEqual(OUT.release_cohort(self.conn, str(cohort)), "released")
        OUT.process(self.cfg, self.conn)
        self.assertEqual((self.state(third)["state"], self.state(follow)["state"]), ("submitted", "submitted"))
        self.assertFalse(any(k.startswith("cohort-") for k in self.link_alerts()))

    def test_replies_use_their_own_budget(self):
        self.values["REPLY_RCPTS_PER_DAY"] = "14"
        writers = [f"w{i}@ext.net" for i in range(12)]
        for i, sender in enumerate(writers):
            self.inbound(f"r{i}", "anna@example.com", sender)
        answer = self.outbox(writers)  # more than TRUST_L0_PER_DAY (10), all of them wrote first
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(answer)["state"], "submitted")
        fresh = self.outbox(["n1@ext.net", "n2@ext.net", "n3@ext.net"])  # the level-0 limit is untouched
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(fresh)["state"], "submitted")
        usage = OUT._usage(self.conn, ISSUER, "user-1", C.now())
        self.assertEqual((usage["ext_day"], usage["reply_day"], usage["new_day"]), (3, 12, 3))
        over = self.outbox(["w1@ext.net", "w2@ext.net", "w3@ext.net"])
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(over)["state"], "waiting")
        self.assertIn("reply budget", self.state(over)["reason"])
        too_many = self.outbox(writers + ["w12@ext.net", "w13@ext.net", "w14@ext.net"])
        for i in (12, 13, 14):
            self.inbound(f"x{i}", "anna@example.com", f"w{i}@ext.net")
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(too_many)["state"], "rejected")

    def test_cohort_rule_is_for_level0_accounts_only(self):
        self.values.update(COHORT_BURST_ACCOUNTS="3", COHORT_BURST_MINUTES="60", TRUST_PAID_PLANS="pro")
        for n in (1, 2, 3, 4, 5):
            FakeKeycloak.users[f"c{n}"] = {"id": f"c{n}", "enabled": True, "emailVerified": True}
            FakeKeycloak.credentials[f"c{n}"] = [{"type": "otp"}]
            self.assign(f"cohort{n}", sub=f"c{n}", client_ip=f"203.0.113.{n * 40}")
        self.assertTrue(OUT.record_attestation(self.conn, ISSUER, "c3", "dev-c3"))
        self.conn.execute("UPDATE accounts SET plan = 'pro' WHERE sub = 'c4'")
        self.values["TRUST_LEVEL1_RULES"] = "delivered=99"  # paid and attested do not raise the level here
        self.assertEqual(OUT.level_of(self.cfg, self.conn, self.acct("c3")), 0)
        first = {n: self.outbox([f"x{n}@ext.net"], sender=f"cohort{n}@example.com", sub=f"c{n}") for n in (1, 3, 4, 2)}
        OUT.process(self.cfg, self.conn)
        # c3 (attested) and c4 (paid) are not counted: c2 is only the second level-0 account.
        self.assertEqual({n: self.state(i)["state"] for n, i in first.items()},
                         {1: "submitted", 3: "submitted", 4: "submitted", 2: "submitted"})
        fifth = self.outbox(["x5@ext.net"], sender="cohort5@example.com", sub="c5")
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(fifth)["state"], "waiting")
        later = {n: self.outbox([f"y{n}@ext.net"], sender=f"cohort{n}@example.com", sub=f"c{n}") for n in (1, 3, 4)}
        OUT.process(self.cfg, self.conn)
        # The hold covers level-0 accounts; attested and paid accounts are never held by it.
        self.assertEqual({n: self.state(i)["state"] for n, i in later.items()},
                         {1: "waiting", 3: "submitted", 4: "submitted"})

    def test_no_plaintext_contacts_or_prefixes_are_stored(self):
        self.assign("carl", client_ip="203.0.113.77")
        self.inbound("r1", "anna@example.com", "friend@ext.net")
        self.inbound("r2", "bert@example.com", "friend@ext.net")
        sent = self.outbox(["friend@ext.net", "new@ext.net", "bert@example.com"])
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(sent)["state"], "submitted")
        with open(os.path.join(GATE.EVENTS, "2026-12-05.jsonl"), "w") as fh:
            fh.write(json.dumps({"seq": 1, "id": sent, "rcpt": "new@ext.net", "status": "bounced", "dsn": "5.1.1",
                                 "reply": "550 5.1.1 <new@ext.net>: user unknown", "relay": "mx.ext.net[192.0.2.1]:25",
                                 "time": C.now()}) + "\n")
        OUT.fetch_events(self.cfg, self.conn)
        with open(os.path.join(C.REPORTS, "new", "b1.json"), "w") as fh:
            json.dump({"schema": "b3-mail-report/1", "report_id": "b1", "type": "bounce", "message_id": sent,
                       "rcpt": "new@ext.net"}, fh)
        OUT.apply_reports(self.cfg, self.conn)
        self.assertEqual(self.conn.execute("SELECT reply FROM outbound_recipients WHERE status = 'bounced'").fetchone()[0],
                         "550 5.1.1 <<address>>: user unknown")
        dump = "\n".join(self.conn.iterdump())
        for needle in ("ext.net", "203.0.113", "192.0.2.1"):
            self.assertNotIn(needle, dump)
        for folder in (os.path.dirname(C.AUDIT), C.LOGDIR):
            for name in os.listdir(folder):
                with open(os.path.join(folder, name), encoding="utf-8") as fh:
                    text = fh.read()
                self.assertNotIn("ext.net", text, name)
                self.assertNotIn("203.0.113", text, name)
        self.assertFalse(os.listdir(os.path.join(C.OUTBOUND, "queue")))  # plaintext recipients gone with the message
        # The same address gives different hashes for different accounts.
        senders = {r[0] for r in self.conn.execute("SELECT sender_hash FROM inbound_contacts")}
        self.assertEqual(len(senders), 2)

    def cohort_accounts(self, count: int, ip_prefix: str = "203.0.113") -> list[str]:
        subs = []
        for n in range(1, count + 1):
            sub = f"c{n}"
            FakeKeycloak.users[sub] = {"id": sub, "enabled": True, "emailVerified": True}
            FakeKeycloak.credentials[sub] = [{"type": "otp"}]
            self.assign(f"cohort{n}", sub=sub, client_ip=f"{ip_prefix}.{n}")
            subs.append(sub)
        return subs

    def test_prefix_hash_expires_cohort_number_stays(self):
        subs = self.cohort_accounts(2)
        cohort = self.acct("c1")["cohort"]
        later = C.now() + 31 * 86400
        self.assertEqual(A.expire_prefixes(self.conn, self.cfg, C.now()), 0)
        self.assertEqual(A.expire_prefixes(self.conn, self.cfg, later), 1)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM cohorts WHERE prefix_hash IS NOT NULL").fetchone()[0], 0)
        self.assertEqual([self.acct(s)["cohort"] for s in subs], [cohort, cohort])  # membership stays
        OUT.close_account(self.conn, ISSUER, "c2", "closed")
        self.assertIsNone(self.acct("c2")["cohort"])  # until the account is closed

    def test_sleepers_of_one_cohort_are_held_together(self):
        subs = self.cohort_accounts(5)
        cohort = self.acct("c1")["cohort"]
        # 60 days pass: the prefix hash is gone, the cohort number is not.
        days60 = 60 * 86400
        self.conn.execute("UPDATE addresses SET created_at = created_at - ?, status_changed_at = status_changed_at - ?",
                          (days60, days60))
        self.conn.execute("UPDATE accounts SET first_address_at = first_address_at - ?", (days60,))
        self.conn.execute("UPDATE cohorts SET window_start = window_start - ?, created_at = created_at - ?", (days60, days60))
        self.assertEqual(A.expire_prefixes(self.conn, self.cfg), 1)
        self.assertEqual({self.acct(s)["cohort"] for s in subs}, {cohort})
        for n, sub in enumerate(subs, 1):
            self.assertEqual(OUT.level_of(self.cfg, self.conn, self.acct(sub)), 0)
        first = [self.outbox([f"x{n}@ext.net"], sender=f"cohort{n}@example.com", sub=sub) for n, sub in enumerate(subs, 1)]
        OUT.process(self.cfg, self.conn)
        states = sorted(self.state(i)["state"] for i in first)
        self.assertEqual(states, ["submitted"] * 4 + ["waiting"])  # the fifth starter triggers the hold
        self.assertIn(f"cohort-{cohort}", self.link_alerts())
        again = [self.outbox([f"y{n}@ext.net"], sender=f"cohort{n}@example.com", sub=sub) for n, sub in enumerate(subs, 1)]
        OUT.process(self.cfg, self.conn)
        self.assertEqual({self.state(i)["state"] for i in again}, {"waiting"})  # held together
        self.assertTrue(all(f"cohort {cohort} on hold" in self.state(i)["reason"] for i in again))

    def test_out1_deletes_only_read_event_files(self):
        loader = importlib.machinery.SourceFileLoader("edge_retention", os.path.join(ROOT, "bin", "edge-retention"))
        spec = importlib.util.spec_from_loader("edge_retention", loader)
        retention = importlib.util.module_from_spec(spec)
        loader.exec_module(retention)
        old = time.time() - 8 * 86400
        for day, seqs, mtime in (("2026-11-01", (1, 2), old), ("2026-11-02", (3, 4), old), ("2026-12-05", (5,), None)):
            path = os.path.join(GATE.EVENTS, f"{day}.jsonl")
            with open(path, "w") as fh:
                fh.write("".join(json.dumps({"seq": q, "id": "m1", "rcpt": "a@ext.net", "status": "sent"}) + "\n"
                                 for q in seqs))
            if mtime:
                os.utime(path, (mtime, mtime))
        alerts = f"{GATE.STATE}/alerts"
        rc, line, _ = self.edges.call(self.cfg, "sender", "submit", ["events", "--since", "2"])
        self.assertEqual(rc, 0, line)
        self.assertEqual(retention.expire_events(GATE.EVENTS, GATE.EVENTS_READ, 7 * 86400, alerts), (1, 1))
        self.assertEqual(sorted(os.listdir(GATE.EVENTS)), ["2026-11-02.jsonl", "2026-12-05.jsonl"])
        self.assertIn("events-unread", self.edge_alerts())  # unread and old: kept, alert
        self.edges.call(self.cfg, "sender", "submit", ["events", "--since", "5"])
        self.assertEqual(retention.expire_events(GATE.EVENTS, GATE.EVENTS_READ, 7 * 86400, alerts), (1, 0))
        self.assertEqual(os.listdir(GATE.EVENTS), ["2026-12-05.jsonl"])  # read but fresh: kept
        self.assertNotIn("events-unread", self.edge_alerts())

    def test_outbound_scan_holds_then_operator_releases(self):
        FakeRspamd.score = 12.5
        id_ = self.outbox(["a@ext.net"])
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(id_)["state"], "held")
        self.assertIn(f"scan-{id_}", self.edge_alerts())
        acct = self.conn.execute("SELECT send_state FROM accounts WHERE sub = 'user-1'").fetchone()
        self.assertEqual(acct["send_state"], "held")
        path, headers, rcpts, _ = FakeRspamd.requests[-1]
        self.assertEqual((path, headers["IP"], rcpts), ("/checkv2", "198.51.100.30", ["a@ext.net"]))
        self.assertNotIn("Settings-ID", headers)
        self.assertNotIn("User", headers)
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(id_)["state"], "held")  # never retried on its own
        # Operator: release on out1, then the message and the account on main.
        open(os.path.join(GATE.SCAN_ALLOW, id_), "w").close()
        self.assertEqual(OUT.release_message(self.conn, id_), "released")
        OUT.set_send_state(self.conn, ISSUER, "user-1", "ok", "false positive")
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(id_)["state"], "submitted")

    def test_drop(self):
        FakeRspamd.score = 50
        id_ = self.outbox(["a@ext.net"])
        OUT.process(self.cfg, self.conn)
        self.assertEqual(OUT.drop_message(self.conn, id_), "dropped")
        self.assertEqual(self.state(id_)["state"], "rejected")
        self.assertFalse(os.path.exists(os.path.join(C.OUTBOUND, "queue", id_ + ".eml")))

    def test_out1_budget_cannot_be_passed(self):
        self.values.update(SEND_CAP_L0_PER_HOUR="2", SEND_CAP_HIGH_PER_HOUR="2")
        self.conn.execute("UPDATE accounts SET level_override = 1 WHERE sub = 'user-2'")
        first = self.outbox(["a@ext.net", "b@ext.net"])
        second = self.outbox(["c@ext.net"])
        high = self.outbox(["h@ext.net"], sender="bert@example.com", sub="user-2")
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(first)["state"], "submitted")
        self.assertEqual(self.state(second)["state"], "queued")
        self.assertIn("level-0 sending budget", self.state(second)["reason"])
        self.assertEqual(self.state(high)["state"], "submitted")  # a full level-0 pool never delays higher levels
        self.assertEqual(self.edge_alerts() & {"send-budget-l0", "send-budget-high"}, {"send-budget-l0"})
        # A main server that claims a higher level for everything only reaches the other pool's fixed numbers.
        for n, expected in ((1, 0), (2, 76)):
            rc, line, _ = self.edges.call(self.cfg, "sender", "submit",
                                          ["submit", "--id", f"y{n}", "--level", "9", "--env-from", f"bounces+y{n}@example.com",
                                           "--rcpt", f"q{n}@ext.net"], data=b"From: anna@example.com\r\n\r\nhi\r\n")
            self.assertEqual(rc, expected, line)
        # Without a level the gate uses the level-0 pool.
        rc, line, _ = self.edges.call(self.cfg, "sender", "submit",
                                      ["submit", "--id", "y3", "--env-from", "bounces+y3@example.com",
                                       "--rcpt", "q3@ext.net"], data=b"From: anna@example.com\r\n\r\nhi\r\n")
        self.assertEqual(rc, 76, line)
        # Mail to hosted addresses does not use out1's budget.
        rc, line, _ = self.edges.call(self.cfg, "sender", "submit",
                                      ["submit", "--id", "x1", "--env-from", "bounces+x1@example.com",
                                       "--rcpt", "bert@example.com"],
                                      data=b"From: anna@example.com\r\n\r\nhi\r\n")
        self.assertEqual(rc, 0, line)
        # More recipients than out1 allows per message, straight at the gate.
        rc, line, _ = self.edges.call(self.cfg, "sender", "submit",
                                      ["submit", "--id", "x2", "--env-from", "bounces+x2@example.com"]
                                      + sum((["--rcpt", f"r{i}@ext.net"] for i in range(21)), []),
                                      data=b"From: anna@example.com\r\n\r\nhi\r\n")
        self.assertEqual(rc, 65, line)

    def test_same_message_to_many_recipients_holds(self):
        self.values["HOLD_SAME_MESSAGE_RCPTS"] = "3"
        self.conn.execute("UPDATE accounts SET level_override = 1")
        a = self.outbox(["a@ext.net", "b@ext.net"], body="same")
        OUT.process(self.cfg, self.conn)
        b = self.outbox(["c@ext.net", "d@ext.net"], body="same")
        self.conn.execute("UPDATE outbound_messages SET fingerprint = (SELECT fingerprint FROM outbound_messages WHERE id = ?) "
                          "WHERE id = ?", (a, b))
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(b)["state"], "waiting")
        self.assertEqual(self.conn.execute("SELECT send_state FROM accounts WHERE sub = 'user-1'").fetchone()[0], "held")

    def test_events_complaint_and_bounce_rate(self):
        self.conn.execute("UPDATE accounts SET level_override = 1")
        id_ = self.outbox(["a@ext.net", "b@ext.net", "c@ext.net"])
        OUT.process(self.cfg, self.conn)
        events = [{"seq": 1, "id": id_, "rcpt": "a@EXT.net", "status": "sent", "dsn": "2.0.0", "time": C.now()},
                  {"seq": 2, "id": id_, "rcpt": "b@ext.net", "status": "bounced", "dsn": "5.1.1", "time": C.now()},
                  {"seq": 3, "id": id_, "rcpt": None, "status": "expired", "dsn": "4.4.7", "time": C.now()}]
        with open(os.path.join(GATE.EVENTS, "2026-12-05.jsonl"), "w") as fh:
            fh.write("".join(json.dumps(e) + "\n" for e in events))
        self.assertEqual(OUT.fetch_events(self.cfg, self.conn), 3)
        status = dict(self.conn.execute("SELECT rcpt_hash, status FROM outbound_recipients WHERE message_id = ?",
                                        (id_,)).fetchall())
        self.assertEqual(status, {C.contact_hash(ISSUER, "user-1", a): s for a, s in
                                  (("a@ext.net", "sent"), ("b@ext.net", "bounced"), ("c@ext.net", "expired"))})
        self.assertEqual(OUT.fetch_events(self.cfg, self.conn), 0)  # cursor kept

        self.values.update(HOLD_BOUNCE_MIN_RCPTS="3", HOLD_BOUNCE_RATE="0.3")
        OUT.check_bounce_rates(self.cfg, self.conn)
        self.assertEqual(self.conn.execute("SELECT send_state FROM accounts WHERE sub = 'user-1'").fetchone()[0], "held")

        OUT.set_send_state(self.conn, ISSUER, "user-1", "ok", "checked")
        with open(os.path.join(C.REPORTS, "new", "r1.json"), "w") as fh:
            json.dump({"schema": "b3-mail-report/1", "report_id": "r1", "type": "complaint", "message_id": id_,
                       "source": "abuse@"}, fh)
        self.assertEqual(OUT.apply_reports(self.cfg, self.conn), 1)
        self.assertEqual(self.conn.execute("SELECT send_state FROM accounts WHERE sub = 'user-1'").fetchone()[0], "held")
        self.assertTrue(any(k.startswith("account-hold-") for k in self.link_alerts()))

    def test_release_after_same_message_hold_lets_the_mail_go(self):
        self.values["HOLD_SAME_MESSAGE_RCPTS"] = "3"
        self.conn.execute("UPDATE accounts SET level_override = 1")
        a = self.outbox(["a@ext.net", "b@ext.net", "bert@example.com"], body="same")
        OUT.process(self.cfg, self.conn)
        b = self.outbox(["c@ext.net", "d@ext.net"], body="same")
        self.conn.execute("UPDATE outbound_messages SET fingerprint = (SELECT fingerprint FROM outbound_messages WHERE id = ?) "
                          "WHERE id = ?", (a, b))
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(b)["state"], "waiting")
        OUT.set_send_state(self.conn, ISSUER, "user-1", "ok", "checked")
        self.conn.execute("UPDATE accounts SET send_changed_at = send_changed_at + 1")  # released after the first send
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(b)["state"], "submitted")
        self.assertEqual(self.conn.execute("SELECT send_state FROM accounts WHERE sub = 'user-1'").fetchone()[0], "ok")

    def test_one_failing_message_does_not_stall_the_queue(self):
        self.conn.execute("UPDATE accounts SET level_override = 1")
        refusals = {"slow@ext.net": 451, "gone@ext.net": 550}
        real_rcpt = FakeSMTP.rcpt

        def rcpt(smtp, address):
            if address in refusals:
                return refusals[address], b"refused"
            return real_rcpt(smtp, address)
        FakeSMTP.rcpt = rcpt
        try:
            slow = self.outbox(["slow@ext.net"])
            gone = self.outbox(["gone@ext.net"])
            later = self.outbox(["a@ext.net"])
            OUT.process(self.cfg, self.conn)  # slow: 75, the round stops
            self.assertEqual(self.state(slow)["state"], "queued")
            OUT.process(self.cfg, self.conn)  # the others go first now
            self.assertEqual(self.state(gone)["state"], "rejected")  # 5xx from out1's Postfix: permanent
            self.assertEqual(self.state(later)["state"], "submitted")
        finally:
            FakeSMTP.rcpt = real_rcpt

    def test_size_case_and_id_rules(self):
        self.values["MESSAGE_SIZE_LIMIT"] = str(65536 + 5000)  # fits as stored, not after the CRLF conversion
        big = self.outbox(["a@ext.net"], body="x" * 2000 + "\n" * 2100)  # grows past the limit as CRLF
        self.assertEqual(self.state(big)["state"], "rejected")
        self.assertIn("too large", self.state(big)["reason"])
        same = self.outbox(["Bob@ext.net", "bob@EXT.net"])
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(same)["state"], "submitted")
        self.assertEqual(FakeSMTP.sent[-1][1], ["Bob@ext.net"])
        for bad_id in ("..", ".", ".hidden"):
            rc, line, _ = self.edges.call(self.cfg, "sender", "submit",
                                          ["submit", "--id", bad_id, "--env-from", "bounces+x@example.com",
                                           "--rcpt", "a@ext.net"], data=b"From: anna@example.com\r\n\r\nhi\r\n")
            self.assertEqual(rc, 2, line)

    def test_reports_bounce_first_and_bad_entries(self):
        self.conn.execute("UPDATE accounts SET level_override = 1")
        id_ = self.outbox(["a@ext.net"])
        OUT.process(self.cfg, self.conn)
        os.makedirs(os.path.join(C.REPORTS, "new", "broken.json"))
        with open(os.path.join(C.REPORTS, "new", "r1.json"), "w") as fh:
            json.dump({"schema": "b3-mail-report/1", "report_id": "r1", "type": "bounce", "message_id": id_,
                       "rcpt": "a@ext.net"}, fh)
        self.assertEqual(OUT.apply_reports(self.cfg, self.conn), 1)
        self.assertIn("report-bad", self.link_alerts())
        self.assertFalse(os.path.exists(os.path.join(C.REPORTS, "new", "broken.json")))
        with open(os.path.join(GATE.EVENTS, "2026-12-05.jsonl"), "w") as fh:
            fh.write(json.dumps({"seq": 1, "id": id_, "rcpt": "a@ext.net", "status": "sent", "time": C.now()}) + "\n")
        OUT.fetch_events(self.cfg, self.conn)
        self.assertEqual(self.conn.execute("SELECT status FROM outbound_recipients WHERE message_id = ?",
                                           (id_,)).fetchone()[0], "bounced")

    def test_dropped_message_is_not_submitted(self):
        id_ = self.outbox(["a@ext.net"])
        self.assertEqual(OUT.drop_message(self.conn, id_), "dropped")
        stats = {"submitted": 0, "waiting": 0, "rejected": 0}
        self.assertTrue(OUT._process_one(self.cfg, self.conn, id_, C.now(), stats))
        self.assertEqual((self.state(id_)["state"], stats["submitted"], FakeSMTP.sent), ("rejected", 0, []))

    def test_block_rejects_waiting_mail(self):
        OUT.set_send_state(self.conn, ISSUER, "user-1", "held", "operator check")
        id_ = self.outbox(["a@ext.net"])
        OUT.process(self.cfg, self.conn)
        self.assertEqual(self.state(id_)["state"], "waiting")
        OUT.set_send_state(self.conn, ISSUER, "user-1", "blocked", "spam")
        self.assertEqual(self.state(id_)["state"], "rejected")


# ---------------------------------------------------------------- out1 rspamd feeds and config checks


class SenderFeedsAndConfig(unittest.TestCase):
    def test_sender_scans_with_the_intake_lists(self):
        import edge_rspamd_feeds as F
        base = tempfile.mkdtemp()
        try:
            os.makedirs(f"{base}/local.d")
            with open(f"{base}/local.d/rbl.conf", "w") as fh:
                fh.write("enabled = false;\n")  # left by an earlier version
            F.write(Config({"EXTERNAL_CHECKS": "yes", "OUTBOUND_HOLD_SCORE": TEST_LIMITS["OUTBOUND_HOLD_SCORE"]}), "sender", base)
            with open(f"{base}/override.d/rbl.conf") as fh:
                rbl = fh.read()
            with open(f"{base}/local.d/groups.conf") as fh:
                groups = fh.read()
            self.assertIn("dnsbl-1.uceprotect.net", rbl)
            self.assertIn("psbl.surriel.com", rbl)
            self.assertIn("RBL_PSBL", groups)
            self.assertNotIn("FUZZY", groups)
            self.assertFalse(os.path.exists(f"{base}/local.d/rbl.conf"))
            with self.assertRaises(SystemExit):
                F.write(Config({"OUTBOUND_HOLD_SCORE": "6"}), "sender", base)
        finally:
            shutil.rmtree(base)

    def check_main(self, role="main", limits=None, limits_mode=0o600, **changes) -> tuple[int, str]:
        """edge-config check on config.example.env (limits still the
        placeholders) plus a private limits.env next to it holding
        TEST_LIMITS (test values only) and any limit in changes."""
        import subprocess
        values = {}
        with open(os.path.join(ROOT, "config.example.env"), encoding="utf-8") as fh:
            for line in fh:
                if "=" in line and not line.startswith("#"):
                    key, _, value = line.strip().partition("=")
                    values[key] = value.strip('"')
        prep = X25519PrivateKey.generate().public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        values.update({
            "ADMIN_SSH_KEY_1": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAdmin",
            "INTAKE_SSH_HOSTKEY": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIntake",
            "SENDER_SSH_HOSTKEY": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISender",
            "PREP_PUBLIC_KEY": base64.b64encode(prep).decode(), "KEYCLOAK_URL": "http://127.0.0.1:8080",
            "MAIN_IPV4": "203.0.114.10",
        })
        if limits is None:
            limits = dict(TEST_LIMITS)
        for key, value in changes.items():
            (limits if key in TEST_LIMITS else values)[key] = value
        tmp = tempfile.mkdtemp()
        path = os.path.join(tmp, "mail-edge.env")
        with open(path, "w") as fh:
            fh.write("".join(f'{k}="{v}"\n' for k, v in values.items()))
        if limits is not False:
            lpath = os.path.join(tmp, "limits.env")
            with open(lpath, "w") as fh:
                fh.write("".join(f'{k}="{v}"\n' for k, v in limits.items()))
            os.chmod(lpath, limits_mode)
        try:
            res = subprocess.run([sys.executable, os.path.join(ROOT, "bin", "edge-config"), "--file", path, "check", role],
                                 capture_output=True, text=True, check=False)
        finally:
            shutil.rmtree(tmp)
        return res.returncode, res.stderr

    def test_limits_have_no_values_in_the_repository(self):
        import edge_config
        values = {}
        with open(os.path.join(ROOT, "config.example.env"), encoding="utf-8") as fh:
            for line in fh:
                if "=" in line and not line.startswith("#"):
                    key, _, value = line.strip().partition("=")
                    values[key] = value.strip('"')
        for role in ("main", "intake", "sender"):
            for key in edge_config.LIMIT_KEYS[role]:
                self.assertTrue(values.get(key, "").startswith("<REPLACE"), key)
        self.assertEqual(set(TEST_LIMITS), {k for keys in edge_config.LIMIT_KEYS.values() for k in keys})
        # No built-in value: a limit read without limits.env is an error.
        with self.assertRaises(edge_config.ConfigError):
            Config({}).int("TRUST_L0_PER_DAY")
        with self.assertRaises(ValueError):
            OUT.level1_rules(Config({}))

    def test_config_check_refuses_missing_limits(self):
        rc, err = self.check_main(limits=False)  # no limits.env: the example's placeholders stay
        self.assertEqual(rc, 1)
        self.assertIn("TRUST_L0_PER_DAY still has the placeholder: set it in limits.env", err)
        self.assertIn("COHORT_BURST_ACCOUNTS still has the placeholder", err)
        self.assertNotIn("<REPLACE", err)
        partial = {k: v for k, v in TEST_LIMITS.items() if k != "HOLD_COMPLAINTS"}
        rc, err = self.check_main(limits=partial)
        self.assertEqual(rc, 1)
        self.assertIn("HOLD_COMPLAINTS still has the placeholder", err)
        rc, err = self.check_main(limits={**TEST_LIMITS, "REPLY_RCPTS_PER_DAY": ""})
        self.assertIn("REPLY_RCPTS_PER_DAY is empty", err)
        rc, err = self.check_main(limits_mode=0o604)
        self.assertEqual(rc, 1)
        self.assertIn("must not be readable by others", err)
        # The values in limits.env are never echoed.
        rc, err = self.check_main(TRUST_L0_NEW_PER_DAY="4711")
        self.assertEqual(rc, 1)
        self.assertNotIn("4711", err)
        # Each edge needs its own limits, and only those.
        rc, err = self.check_main(role="sender", limits=False)
        for key in ("SEND_CAP_L0_PER_HOUR", "SUBMIT_MAX_RCPTS", "OUTBOUND_HOLD_SCORE", "SCAN_MAX_RATE"):
            self.assertIn(f"{key} still has the placeholder", err)
        self.assertNotIn("TRUST_", err)
        self.assertNotIn("REJECT_SCORE", err)
        rc, err = self.check_main(role="intake", limits=False)
        self.assertIn("REJECT_SCORE still has the placeholder", err)
        self.assertNotIn("SEND_CAP", err)
        self.assertNotIn("OUTBOUND_HOLD_SCORE", err)
        # A placeholder of another role's limit is not range-checked.
        rc, err = self.check_main(role="intake", limits={"REJECT_SCORE": "15"})
        self.assertNotIn("must be an integer", err)
        self.assertNotIn("SUBMIT_MAX_RCPTS", err)
        self.assertNotIn("SCAN_MAX_RATE", err)

    def test_link_refuses_to_start_without_limits(self):
        import edge_config
        self.assertEqual(edge_config.missing_limits(TEST_LIMITS, "main"), [])
        missing = edge_config.missing_limits({k: v for k, v in TEST_LIMITS.items() if k != "COHORT_PREFIX_V6"}, "main")
        self.assertEqual(missing, ["COHORT_PREFIX_V6 is missing: set it in limits.env"])

    def test_config_check_main(self):
        rc, err = self.check_main()
        self.assertEqual(rc, 0, err)
        for changes, needle in (
            ({"KEYCLOAK_URL": "http://auth.example.com"}, "KEYCLOAK_URL must use https"),
            ({"KEYCLOAK_ISSUER": "https://auth.example.com/realms/other"}, "KEYCLOAK_ISSUER must end"),
            ({"STEPUP_ALGORITHMS": "HS256"}, "unsupported HS256"),
            ({"MAX_RCPTS_PER_MESSAGE": "30"}, "MAX_RCPTS_PER_MESSAGE must not exceed SUBMIT_MAX_RCPTS"),
            ({"TRUST_L0_NEW_PER_DAY": "50"}, "TRUST_L0"),
            ({"TRUST_LEVEL1_RULES": "paid age=30"}, "TRUST_LEVEL1_RULES"),
            ({"TRUST_L1_MIN_AGE_DAYS": "14"}, "no longer used"),
            ({"HOLD_OUTBOX_RCPTS_PER_DAY": "100"}, "HOLD_OUTBOX_RCPTS_PER_DAY"),
            ({"REPLY_RCPTS_PER_DAY": "150"}, "TRUST_L1_PER_DAY + REPLY_RCPTS_PER_DAY"),
            ({"CONTACT_PREFIX_RETENTION_DAYS": "1"}, "CONTACT_PREFIX_RETENTION_DAYS"),
            ({"COHORT_BURST_ACCOUNTS": "1"}, "COHORT_BURST_ACCOUNTS"),
            ({"SUSPENDED_ALERT_DAYS": "60"}, "SUSPENDED_ALERT_DAYS"),
            ({"STEPUP_MAX_AGE_SECONDS": "301"}, "STEPUP_MAX_AGE_SECONDS"),
            ({"STEPUP_ACR_VALUES": "1 2"}, "STEPUP_ACR_VALUES"),
            ({"PREP_PUBLIC_KEY": "AAAA"}, "PREP_PUBLIC_KEY"),
            ({"OUTBOUND_HOLD_SCORE": "5"}, "OUTBOUND_HOLD_SCORE"),
        ):
            rc, err = self.check_main(**changes)
            self.assertEqual(rc, 1, changes)
            self.assertIn(needle, err, changes)


if __name__ == "__main__":
    unittest.main()
