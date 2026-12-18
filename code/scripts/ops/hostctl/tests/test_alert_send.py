"""The alert sender names the step that failed, the address and port, and the usual cause."""

import io
import json
import smtplib
import socket
import ssl
import threading
import unittest
from contextlib import redirect_stdout
from unittest import mock

import fakes  # noqa: F401  (puts the tool on the path)
from hostctl_lib import alert_send

MESSAGE = {"host": "pack1", "smtp_host": "smtp.mailbox.example", "smtp_port": 587, "tls": "starttls",
           "user": "a@mailbox.example", "password": "secret-pw", "from": "a@mailbox.example",
           "to": "ops@elsewhere.example", "subject": "s", "body": "b"}


def info(*addrs):
    return [(socket.AF_INET6 if ":" in a else socket.AF_INET, socket.SOCK_STREAM, 6, "", (a, 587))
            for a in addrs]


class Opener:
    """Connect attempts: address -> exception, or a fake socket."""

    def __init__(self, **by_addr):
        self.by_addr = by_addr
        self.tried = []

    def __call__(self, family, sockaddr, timeout):
        self.tried.append(sockaddr[0])
        what = self.by_addr.get(sockaddr[0], TimeoutError())
        if isinstance(what, BaseException):
            raise what
        return what


class Sock:
    def __init__(self, addr):
        self.addr = addr

    def getpeername(self):
        return (self.addr, 587)


class FakeSMTP:
    def __init__(self, fail_at=None, exc=None, greeting=220, starttls=True):
        self.fail_at, self.exc, self.greeting, self.offers_starttls = fail_at, exc, greeting, starttls
        self.calls = []

    def __call__(self, implicit, sock, ctx, name):
        self.calls.append(("make", implicit, name))
        return self

    def _step(self, name):
        self.calls.append(name)
        if self.fail_at == name:
            raise self.exc

    def connect(self, host, port):
        self._step("connect")
        return self.greeting, b"hello"

    def ehlo(self):
        self._step("ehlo")

    def has_extn(self, name):
        return self.offers_starttls

    def starttls(self, context):
        self._step("starttls")

    def login(self, user, password):
        self._step("login")

    def send_message(self, msg, from_addr, to_addrs):
        self._step("send")

    def close(self):
        self.calls.append("close")


def fail(m=MESSAGE, resolve=None, opener=None, smtp=None):
    resolve = resolve or (lambda *a, **k: info("192.0.2.10"))
    opener = opener or Opener(**{"192.0.2.10": Sock("192.0.2.10")})
    with self_raises() as box:
        alert_send.deliver(m, resolve=resolve, opener=opener, make_smtp=smtp or FakeSMTP())
    return box.failure


class self_raises:
    def __enter__(self):
        self.failure = None
        return self

    def __exit__(self, kind, exc, tb):
        if isinstance(exc, alert_send.Failure):
            self.failure = exc
            return True
        if exc is None:
            raise AssertionError("no failure")
        return False


class ConnectTest(unittest.TestCase):
    def test_a_blocked_port_names_each_address_and_the_provider_block(self):
        opener = Opener()
        f = fail(resolve=lambda *a, **k: info("213.165.67.108", "213.165.67.124"), opener=opener)
        self.assertEqual(str(f), "connect failed: smtp.mailbox.example port 587: 213.165.67.108 (IPv4) no answer within "
                                 "10 s; 213.165.67.124 (IPv4) no answer within 10 s (the name has no IPv6 address)")
        self.assertIn("the port is blocked on the way out, most often by the server provider", f.cause)
        self.assertIn("25, 465, 587 and 2525", f.cause)

    def test_ipv6_is_tried_in_the_order_the_system_gives(self):
        opener = Opener(**{"2001:db8::25": OSError(101, "Network is unreachable")})
        f = fail(resolve=lambda *a, **k: info("2001:db8::25", "192.0.2.25"), opener=opener)
        self.assertEqual(opener.tried, ["2001:db8::25", "192.0.2.25"])
        self.assertIn("2001:db8::25 (IPv6) Network is unreachable; 192.0.2.25 (IPv4) no answer within 10 s", str(f))
        self.assertNotIn("has no IPv6 address", str(f))
        self.assertIn("blocked on the way out", f.cause)

    def test_refused_and_at_most_four_addresses(self):
        addrs = [f"192.0.2.{n}" for n in range(1, 7)]
        opener = Opener(**{a: ConnectionRefusedError() for a in addrs})
        f = fail(resolve=lambda *a, **k: info(*addrs), opener=opener)
        self.assertEqual(len(opener.tried), 4)
        self.assertIn("(2 more not tried)", str(f))
        self.assertIn("not on this port", f.cause)

    def test_the_name_lookup(self):
        def resolve(*a, **k):
            raise socket.gaierror(socket.EAI_NONAME, "Name or service not known")
        f = fail(resolve=resolve)
        self.assertEqual(str(f), "name lookup failed: smtp.mailbox.example: Name or service not known")
        self.assertIn("alerts.smtp_host", f.cause)


class SmtpStepTest(unittest.TestCase):
    def test_success_uses_starttls_before_the_login(self):
        smtp = FakeSMTP()
        alert_send.deliver(MESSAGE, resolve=lambda *a, **k: info("192.0.2.10"),
                           opener=Opener(**{"192.0.2.10": Sock("192.0.2.10")}), make_smtp=smtp)
        self.assertEqual(smtp.calls, [("make", False, "smtp.mailbox.example"), "connect", "ehlo", "starttls", "ehlo",
                                      "login", "send", "close"])

    def test_each_step_and_its_cause(self):
        cases = [
            (FakeSMTP(starttls=False), "STARTTLS failed: smtp.mailbox.example 192.0.2.10 port 587: not offered", "465 needs"),
            (FakeSMTP(greeting=554), "greeting failed: smtp.mailbox.example 192.0.2.10 port 587: the server greeted with 554",
             "no mail server greeted"),
            (FakeSMTP("login", smtplib.SMTPAuthenticationError(535, b"5.7.8 Authentication credentials invalid")),
             "login failed: smtp.mailbox.example 192.0.2.10 port 587: the provider answered 535 5.7.8 Authentication "
             "credentials invalid", "a wrong password"),
            (FakeSMTP("send", smtplib.SMTPSenderRefused(553, b"sender not owned by user", "x@y")),
             "sender failed: smtp.mailbox.example 192.0.2.10 port 587: the provider answered 553 sender not owned by user",
             "it differs from the login"),
            (FakeSMTP("send", smtplib.SMTPRecipientsRefused({"ops@elsewhere.example": (550, b"no such user")})),
             "recipient failed: smtp.mailbox.example 192.0.2.10 port 587: the provider answered 550 no such user",
             "receiving address"),
            (FakeSMTP("send", smtplib.SMTPDataError(554, b"spam")), "message failed:", "spam filter"),
            (FakeSMTP("starttls", ssl.SSLCertVerificationError(1, "certificate verify failed")),
             "STARTTLS failed: smtp.mailbox.example 192.0.2.10 port 587: certificate not accepted", "clock is wrong"),
            (FakeSMTP("connect", smtplib.SMTPServerDisconnected("Connection unexpectedly closed")),
             "greeting failed: smtp.mailbox.example 192.0.2.10 port 587: SMTPServerDisconnected", "closed or timed out"),
        ]
        for smtp, first, cause in cases:
            f = fail(smtp=smtp)
            self.assertTrue(str(f).startswith(first), (str(f), first))
            self.assertIn(cause, f.cause)
            self.assertNotIn("secret-pw", str(f) + f.cause)
            self.assertEqual(smtp.calls[-1], "close")

    def test_implicit_tls_fails_in_the_tls_step(self):
        f = fail(m={**MESSAGE, "smtp_port": 465, "tls": "implicit"},
                 smtp=FakeSMTP("connect", ssl.SSLError(1, "wrong version number")))
        self.assertTrue(str(f).startswith("TLS failed:"), str(f))

    def test_main_prints_two_lines_and_never_the_password(self):
        stdin = io.StringIO(json.dumps(MESSAGE))
        out = io.StringIO()
        boom = alert_send.Failure("login", "x: the provider answered 535", alert_send.CAUSES["login"])
        with mock.patch("sys.stdin", stdin), mock.patch.object(alert_send, "deliver", side_effect=boom), redirect_stdout(out):
            self.assertEqual(alert_send.main(), 1)
        lines = out.getvalue().splitlines()
        self.assertEqual(lines[0], "login failed: x: the provider answered 535")
        self.assertTrue(lines[1].startswith("Usual cause: the provider refused the login"))
        self.assertEqual(len(lines), 2)
        self.assertNotIn("secret-pw", out.getvalue())


class RealSmtplibTest(unittest.TestCase):
    """smtplib on the socket hostctl connected itself, against a small local server (no TLS)."""

    def serve(self, script):
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)

        def run():
            conn, _ = srv.accept()
            with conn:
                f = conn.makefile("rb")
                for send, expect in script:
                    if send:
                        conn.sendall(send)
                    if expect and not f.readline().upper().startswith(expect):
                        return
            srv.close()

        threading.Thread(target=run, daemon=True).start()
        return srv.getsockname()[1]

    def test_no_starttls_from_a_real_server(self):
        port = self.serve([(b"220 test ESMTP\r\n", b"EHLO"), (b"250-test\r\n250 AUTH PLAIN\r\n", None)])
        m = {**MESSAGE, "smtp_host": "localhost", "smtp_port": port}
        resolve = lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]
        with self_raises() as box:
            alert_send.deliver(m, resolve=resolve)
        self.assertEqual(str(box.failure), f"STARTTLS failed: localhost 127.0.0.1 port {port}: not offered")

    def test_a_server_that_does_not_speak_tls_fails_in_the_tls_step(self):
        port = self.serve([(b"220 plain text, not TLS\r\n", None)])
        m = {**MESSAGE, "smtp_host": "localhost", "smtp_port": port, "tls": "implicit"}
        resolve = lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]
        with self_raises() as box:
            alert_send.deliver(m, resolve=resolve)
        self.assertTrue(str(box.failure).startswith(f"TLS failed: localhost 127.0.0.1 port {port}:"), str(box.failure))


if __name__ == "__main__":
    unittest.main()
