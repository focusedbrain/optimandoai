"""Tests for the independent alert channel (main/lib/link_alert_channel.py).

Same environment as test_main.py (run as root in a disposable Ubuntu
container with python3-cryptography). The provider is a small local SMTP
server with a throwaway certificate: implicit TLS or STARTTLS, AUTH PLAIN.
"""

from __future__ import annotations

import base64
import datetime as dt
import importlib.machinery
import importlib.util
import os
import smtplib
import socketserver
import ssl
import types
import tempfile
import threading
import unittest

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

import test_main as T
from test_main import GATE, LinkTest

import edge_alerts
import link_alert_channel as AC
import link_common as C
import link_edges as E
import link_poll as POLL
from edge_config import Config

REAL_SMTP = smtplib.SMTP  # test_main's fixture replaces smtplib.SMTP globally for out1's local MTA
USER = "alerts-only@provider.test"
PASSWORD = os.urandom(12).hex()  # generated per run; no secret in the repository


def make_cert(directory: str) -> tuple[str, str]:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - dt.timedelta(minutes=5))
            .not_valid_after(now + dt.timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost")]), critical=False)
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
            .sign(key, hashes.SHA256()))
    cert_path, key_path = os.path.join(directory, "cert.pem"), os.path.join(directory, "key.pem")
    with open(cert_path, "wb") as fh:
        fh.write(cert.public_bytes(serialization.Encoding.PEM))
    with open(key_path, "wb") as fh:
        fh.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                   serialization.NoEncryption()))
    return cert_path, key_path


class Provider(socketserver.ThreadingTCPServer):
    """The independent provider: records every accepted message."""
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, mode: str, cert: str, key: str, offer_starttls: bool = True):
        self.mode, self.offer_starttls = mode, offer_starttls
        self.tls = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        self.tls.load_cert_chain(cert, key)
        self.messages: list[dict] = []
        self.logins: list[tuple[str, str]] = []
        super().__init__(("127.0.0.1", 0), ProviderHandler)
        threading.Thread(target=self.serve_forever, daemon=True).start()

    @property
    def port(self) -> int:
        return self.server_address[1]

    def stop(self) -> None:
        self.shutdown()
        self.server_close()


class ProviderHandler(socketserver.StreamRequestHandler):
    def setup(self):
        if self.server.mode == "implicit":
            self.request = self.server.tls.wrap_socket(self.request, server_side=True)
            self.secure = True
        else:
            self.secure = False
        super().setup()

    def send(self, line: str) -> None:
        self.wfile.write(line.encode() + b"\r\n")
        self.wfile.flush()

    def handle(self):
        self.send("220 provider.test ESMTP")
        mail = {"rcpts": []}
        while True:
            raw = self.rfile.readline()
            if not raw:
                return
            line = raw.decode().rstrip("\r\n")
            verb = line.split(" ", 1)[0].upper()
            if verb in ("EHLO", "HELO"):
                extra = ["STARTTLS"] if self.server.mode == "starttls" and self.server.offer_starttls \
                    and not self.secure else []
                for item in ["provider.test"] + extra:
                    self.send(f"250-{item}")
                self.send("250 AUTH PLAIN")
            elif verb == "STARTTLS":
                self.send("220 go ahead")
                self.request = self.server.tls.wrap_socket(self.request, server_side=True)
                self.secure = True
                self.rfile = self.request.makefile("rb")
                self.wfile = self.request.makefile("wb")
            elif verb == "AUTH":
                if not self.secure:
                    self.send("538 encryption required")
                    continue
                _, user, password = base64.b64decode(line.split()[2]).split(b"\0")
                self.server.logins.append((user.decode(), password.decode()))
                ok = (user.decode(), password.decode()) == (USER, PASSWORD)
                self.send("235 ok" if ok else "535 authentication failed")
            elif verb == "MAIL":
                mail = {"from": line, "rcpts": [], "tls": self.secure}
                self.send("250 ok")
            elif verb == "RCPT":
                mail["rcpts"].append(line)
                self.send("250 ok")
            elif verb == "DATA":
                self.send("354 go")
                body = []
                while True:
                    chunk = self.rfile.readline()
                    if chunk in (b".\r\n", b""):
                        break
                    body.append(chunk)
                mail["data"] = b"".join(body).decode("utf-8", "replace")
                self.server.messages.append(mail)
                self.send("250 queued")
            elif verb == "QUIT":
                self.send("221 bye")
                return
            else:
                self.send("250 ok")


class AlertChannelTest(LinkTest):
    mode = "implicit"

    def setUp(self):
        super().setUp()
        # out1's local MTA stays the stub for the gate only; the channel talks real SMTP.
        smtplib.SMTP = REAL_SMTP
        GATE.smtplib = types.SimpleNamespace(SMTP=T.FakeSMTP, SMTPResponseException=smtplib.SMTPResponseException,
                                             SMTPException=smtplib.SMTPException)
        self.addCleanup(setattr, GATE, "smtplib", smtplib)
        self.certdir = tempfile.mkdtemp(prefix="alert-cert-")
        self.cert, self.key = make_cert(self.certdir)
        self.provider = Provider(self.mode, self.cert, self.key)
        self.addCleanup(self._stop_provider)
        trust = ssl.create_default_context(cafile=self.cert)
        trust.minimum_version = ssl.TLSVersion.TLSv1_2
        self._real_ctx = AC._ssl_context
        AC._ssl_context = lambda: trust
        self.addCleanup(setattr, AC, "_ssl_context", self._real_ctx)
        self.set_channel(self.provider.port)
        with open(AC.password_path(), "w") as fh:
            fh.write(PASSWORD + "\n")
        os.chmod(AC.password_path(), 0o600)

    def _stop_provider(self):
        try:
            self.provider.stop()
        except OSError:
            pass

    def set_channel(self, port: int) -> None:
        self.values.update({
            "ALERT_SMTP_HOST": "localhost", "ALERT_SMTP_PORT": str(port), "ALERT_SMTP_TLS": self.mode,
            "ALERT_SMTP_USER": USER, "ALERT_SMTP_FROM": USER, "ALERT_SMTP_TO": "ops@elsewhere.test",
            "ALERT_EMAIL": "ops@elsewhere.test",
        })
        self.cfg = Config(self.values)
        self.edges.cfg = self.cfg

    def out1_alert(self, key: str, text: str, severity: str = "critical") -> None:
        edge_alerts.raise_alert(key, text, severity, base=f"{GATE.STATE}/alerts")

    def out1_down(self) -> None:
        real = self.edges.call

        def call(cfg, which, purpose, command, data=None, timeout=120):
            if which == "sender":
                return 255, "", b""
            return real(cfg, which, purpose, command, data, timeout)
        E.call = call

    def log_text(self) -> str:
        text = ""
        for name in sorted(os.listdir(C.LOGDIR)):
            with open(os.path.join(C.LOGDIR, name), encoding="utf-8") as fh:
                text += fh.read()
        return text

    def channel_mail(self) -> list[dict]:
        return [m for m in self.provider.messages if any("ops@elsewhere.test" in r for r in m["rcpts"])]


class ImplicitTLS(AlertChannelTest):
    def test_out1_alerts_go_over_the_independent_channel_with_host_state_only(self):
        self.out1_alert("health-reboot-withheld", "key release did not answer; ops@example.com told", "critical")
        self.out1_alert("scan-abc123def", "held message abc123def from someone@example.org", "warning")
        POLL.poll(self.cfg)
        mails = self.channel_mail()
        self.assertEqual(len(mails), 1)
        data = mails[0]["data"]
        self.assertTrue(mails[0]["tls"])
        self.assertIn("health-reboot-withheld", data)
        self.assertIn("<address>", data)
        self.assertNotIn("ops@example.com", data)
        self.assertIn("1 other alert", data)
        self.assertNotIn("abc123def", data)
        self.assertNotIn("someone@", data)
        self.assertEqual(self.provider.logins, [(USER, PASSWORD)])

    def test_out1_down_is_reported_over_the_independent_channel(self):
        self.out1_down()
        self.assertFalse(POLL.poll(self.cfg))
        mails = self.channel_mail()
        self.assertEqual(len(mails), 1)
        self.assertIn("does not answer", mails[0]["data"])
        self.assertFalse([c for c in self.edges.calls if c[0] == "sender"])
        POLL.poll(self.cfg)
        self.assertEqual(len(self.channel_mail()), 1, "no repeat before ALERT_REPEAT_HOURS")

    def test_a_failed_channel_is_logged_retried_and_never_breaks_the_poll(self):
        self.out1_alert("container", "container not running for 12 min", "critical")
        port = self.provider.port
        self.provider.stop()
        POLL.poll(self.cfg)
        self.assertIsNotNone(C.read_json(f"{C.STATE}/edges.json", None), "the status poll completed")
        self.assertIn("independent alert channel", self.log_text())
        self.assertIn("will retry at the next poll", self.log_text())
        self.assertEqual(C.read_json(AC.notified_path(), {}), {})
        self.provider = Provider(self.mode, self.cert, self.key)
        self.set_channel(self.provider.port)
        self.assertNotEqual(port, 0)
        POLL.poll(self.cfg)
        self.assertEqual(len(self.channel_mail()), 1)
        self.assertIn("out1:container", C.read_json(AC.notified_path(), {}))

    def test_resolved_is_sent_once(self):
        self.out1_alert("disk-space", "less than 10 % free", "warning")
        POLL.poll(self.cfg)
        edge_alerts.clear_alert("disk-space", base=f"{GATE.STATE}/alerts")
        POLL.poll(self.cfg)
        POLL.poll(self.cfg)
        mails = self.channel_mail()
        self.assertEqual(len(mails), 2)
        self.assertIn("RESOLVED: out1:disk-space", mails[1]["data"])

    def test_nothing_due_sends_nothing(self):
        POLL.poll(self.cfg)
        self.assertEqual(self.channel_mail(), [])

    def test_the_password_file_must_be_root_only(self):
        os.chmod(AC.password_path(), 0o644)
        self.out1_alert("container", "container not running for 12 min")
        POLL.poll(self.cfg)
        self.assertEqual(self.channel_mail(), [])
        self.assertIn("must be owned by root with mode 0600", self.log_text())

    def test_a_refused_login_is_logged_with_its_code_and_never_the_password(self):
        with open(AC.password_path(), "w") as fh:
            fh.write("wrong-" + PASSWORD + "\n")
        self.out1_alert("container", "container not running for 12 min")
        POLL.poll(self.cfg)
        self.assertEqual(self.channel_mail(), [])
        log = self.log_text()
        self.assertIn("answered 535", log)
        self.assertNotIn(PASSWORD, log)

    def test_an_untrusted_certificate_sends_nothing(self):
        AC._ssl_context = self._real_ctx
        self.out1_alert("container", "container not running for 12 min")
        POLL.poll(self.cfg)
        self.assertEqual(self.channel_mail(), [])
        self.assertIn("SSLCertVerificationError", self.log_text())


class StartTLS(AlertChannelTest):
    mode = "starttls"

    def test_starttls_is_used_before_the_login(self):
        self.out1_alert("container", "container not running for 12 min")
        POLL.poll(self.cfg)
        mails = self.channel_mail()
        self.assertEqual(len(mails), 1)
        self.assertTrue(mails[0]["tls"])

    def test_a_provider_without_starttls_gets_no_password(self):
        self.provider.offer_starttls = False
        self.out1_alert("container", "container not running for 12 min")
        POLL.poll(self.cfg)
        self.assertEqual(self.channel_mail(), [])
        self.assertEqual(self.provider.logins, [])
        self.assertIn("offers no STARTTLS", self.log_text())


def load_edge_config():
    loader = importlib.machinery.SourceFileLoader("edge_config_cli", os.path.join(T.ROOT, "bin", "edge-config"))
    spec = importlib.util.spec_from_loader("edge_config_cli", loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


class ChannelConfig(unittest.TestCase):
    GOOD = {"PRIMARY_DOMAIN": "example.com", "ALIAS_DOMAINS": "example.org", "ALERT_SMTP_HOST": "smtp.provider.net",
            "ALERT_SMTP_PORT": "465", "ALERT_SMTP_TLS": "implicit", "ALERT_SMTP_USER": "alerts@provider.net",
            "ALERT_SMTP_FROM": "alerts@provider.net", "ALERT_SMTP_TO": "ops@elsewhere.net"}

    def errors(self, **change) -> list[str]:
        cli = load_edge_config()
        errors: list[str] = []
        cli.check_alert_channel(Config({**self.GOOD, **change}), errors)
        return errors

    def test_a_provider_outside_our_domains_passes(self):
        self.assertEqual(self.errors(), [])
        self.assertEqual(self.errors(ALERT_SMTP_PORT="587", ALERT_SMTP_TLS="starttls"), [])

    def test_our_own_domains_are_refused(self):
        self.assertTrue(self.errors(ALERT_SMTP_TO="ops@example.com"))
        self.assertTrue(self.errors(ALERT_SMTP_TO="ops@mail.example.org"))
        self.assertTrue(self.errors(ALERT_SMTP_FROM="alerts@example.com"))
        self.assertTrue(self.errors(ALERT_SMTP_HOST="out1.example.com"))

    def test_port_and_tls_must_match(self):
        self.assertTrue(self.errors(ALERT_SMTP_PORT="25", ALERT_SMTP_TLS="starttls"))
        self.assertTrue(self.errors(ALERT_SMTP_PORT="465", ALERT_SMTP_TLS="starttls"))
        self.assertTrue(self.errors(ALERT_SMTP_TLS="none"))

    def test_the_main_role_requires_the_channel(self):
        cli = load_edge_config()
        for key in ("ALERT_SMTP_HOST", "ALERT_SMTP_PORT", "ALERT_SMTP_TLS", "ALERT_SMTP_USER",
                    "ALERT_SMTP_FROM", "ALERT_SMTP_TO"):
            self.assertIn(key, cli.ROLE_KEYS["main"])
            self.assertNotIn(key, cli.ROLE_KEYS["sender"])
            self.assertNotIn(key, cli.ROLE_KEYS["intake"])


if __name__ == "__main__":
    unittest.main()
