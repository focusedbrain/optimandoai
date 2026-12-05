"""Tests for the intake proxy: byte-exact capture, Received handling,
decisions, bounce marking and the sealing format.

Run (Ubuntu 24.04 with python3-cryptography, or the mail-edge image):
    python3 -m unittest discover -s tests -v

The proxy is exercised exactly as Postfix smtpd drives it in proxy mode:
EHLO, XFORWARD, MAIL, RCPT, DATA, then smtpd's own Received header followed
by the client's content, still dot-stuffed, each line ending in CRLF.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import http.server
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "container", "lib"))

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey  # noqa: E402
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat  # noqa: E402

import edge_intake  # noqa: E402
import edge_seal  # noqa: E402
import edge_smtp  # noqa: E402
import edge_verdict  # noqa: E402

HOST = "in1.example.net"

# TEST VALUE ONLY, unrelated to any deployment: production values live only
# in the hosts' private limits.env (RUNBOOK.md "Private limits").
TEST_REJECT_SCORE = 15.0
CLIENT_IP = "192.0.2.10"
DATE = "Sat,  5 Dec 2026 10:00:00 +0000 (UTC)"

TLS_LINES = [
    "\t(using TLSv1.3 with cipher TLS_AES_256_GCM_SHA384 (256/256 bits)",
    "\t key-exchange X25519 server-signature RSA-PSS (2048 bits) server-digest SHA256)",
    "\t(No client certificate requested)",
]


def received(rcpts: list[str], tls: bool = True, host: str = HOST, addr: str = CLIENT_IP) -> bytes:
    lines = [f"Received: from mail.example.org (mail.example.org [{addr}])"]
    proto = "ESMTPS" if tls else "ESMTP"
    if tls:
        lines += TLS_LINES
    if len(rcpts) == 1:
        lines += [f"\tby {host} (Postfix) with {proto}", f"\tfor <{rcpts[0]}>; {DATE}"]
    else:
        lines += [f"\tby {host} (Postfix) with {proto};", f"\t{DATE}"]
    return "".join(line + "\r\n" for line in lines).encode()


def stuff(original: bytes) -> bytes:
    """Dot-stuff CRLF-terminated content the way an SMTP client does."""
    assert original.endswith(b"\r\n") or original == b""
    out = bytearray()
    for line in original.split(b"\r\n")[:-1]:
        if line.startswith(b"."):
            out += b"."
        out += line + b"\r\n"
    return bytes(out)


SIMPLE = (
    b"From: Alice <alice@example.org>\r\n"
    b"To: bob@example.net\r\n"
    b"Subject: hello\r\n"
    b"Date: Sat, 5 Dec 2026 10:00:00 +0000\r\n"
    b"Message-ID: <1@example.org>\r\n"
    b"\r\n"
    b"Body line\r\n"
)


class FakeRspamd:
    """Minimal /checkv2 endpoint returning a configurable result."""

    def __init__(self):
        self.result = {"action": "no action", "score": 0.5, "required_score": 15, "symbols": {}}
        self.requests: list[dict] = []
        self.status = 200
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                length = int(self.headers["Content-Length"])
                body = self.rfile.read(length)
                outer.requests.append({"headers": self.headers, "body": body})
                payload = json.dumps(outer.result).encode()
                self.send_response(outer.status)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()


class IntakeTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        for sub in ("spool/new", "spool/tmp", "selftest", "ledger", "state/alerts"):
            os.makedirs(os.path.join(self.tmp, sub))
        self.private = X25519PrivateKey.generate()
        pub = self.private.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        self.rspamd = FakeRspamd()
        self.settings = edge_intake.Settings(
            hostname=HOST,
            domains=["example.net", "example-alias.net"],
            selftest_address=f"edge-selftest@{HOST}",
            listen_host="127.0.0.1",
            listen_port=0,
            message_limit=1_000_000,
            reject_score=TEST_REJECT_SCORE,
            trusted_sealers=["google.com", "microsoft.com"],
            recipient_key_b64=base64.b64encode(pub).decode(),
            recipient_kid="prep-test-1",
            bounce_localpart="bounces",
            delimiter="+",
            rspamd_host="127.0.0.1",
            rspamd_port=self.rspamd.port,
            rspamd_timeout=10,
            max_parallel=2,
            spool_max_bytes=100_000_000,
            min_free_bytes=0,
            data_dir=self.tmp,
            session_timeout=10,
        )

    def tearDown(self):
        self.rspamd.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    # -- driving the proxy like smtpd does

    def transact(self, original_wire: bytes, rcpts=("bob@example.net",), mail_from="alice@example.org",
                 mail_params="", recv: bytes | None = None, xaddr: str = CLIENT_IP, extra: list[bytes] | None = None):
        async def run():
            server = await edge_intake.IntakeServer(self.settings).start()
            port = server.sockets[0].getsockname()[1]
            reader, writer = await asyncio.open_connection("127.0.0.1", port, limit=4_000_000)
            replies = []

            async def cmd(line: bytes | None):
                if line is not None:
                    writer.write(line + b"\r\n")
                    await writer.drain()
                text = b""
                while True:
                    chunk = await reader.readuntil(b"\r\n")
                    text += chunk
                    if chunk[3:4] != b"-":
                        break
                replies.append(text.decode())
                return text.decode()

            await cmd(None)
            await cmd(b"EHLO " + HOST.encode())
            await cmd(f"XFORWARD NAME=mail.example.org ADDR={xaddr} PORT=40000 PROTO=ESMTP HELO=mail.example.org".encode())
            for line in extra or []:
                await cmd(line)
            await cmd(f"MAIL FROM:<{mail_from}>{mail_params}".encode("utf-8"))
            for rcpt in rcpts:
                await cmd(f"RCPT TO:<{rcpt}>".encode("utf-8"))
            last = await cmd(b"DATA")
            if last.startswith("354"):
                head = recv if recv is not None else received(list(rcpts))
                writer.write(head + original_wire + b".\r\n")
                await writer.drain()
                last = await cmd(None)
            await cmd(b"QUIT")
            writer.close()
            server.close()
            await server.wait_closed()
            return last, replies

        return asyncio.run(run())

    def items(self, where="spool/new"):
        path = os.path.join(self.tmp, where)
        return sorted(n for n in os.listdir(path) if n.endswith(".b3mi"))

    def open_item(self, where="spool/new"):
        names = self.items(where)
        self.assertEqual(len(names), 1, names)
        with open(os.path.join(self.tmp, where, names[0]), "rb") as fh:
            blob = fh.read()
        return edge_seal.open_sealed(blob, self.private)

    def assert_exact(self, original: bytes, **kw):
        reply, _ = self.transact(stuff(original), **kw)
        self.assertTrue(reply.startswith("250 "), reply)
        header, sidecar, got = self.open_item()
        self.assertEqual(got, original)
        self.assertEqual(sidecar["original"]["sha256"], hashlib.sha256(original).hexdigest())
        self.assertEqual(sidecar["original"]["size"], len(original))
        self.assertEqual(header["id"], sidecar["item_id"])
        self.assertEqual(self.rspamd.requests[-1]["body"], original)
        return sidecar

    def assert_nothing_stored(self):
        self.assertEqual(self.items(), [])


class CaptureExactness(IntakeTestBase):
    def test_simple(self):
        sidecar = self.assert_exact(SIMPLE)
        self.assertEqual(sidecar["smtp"]["client_address"], CLIENT_IP)
        self.assertEqual(sidecar["smtp"]["tls"]["protocol"], "TLSv1.3")
        self.assertEqual(sidecar["smtp"]["tls"]["client_certificate"], "not_requested")
        self.assertEqual(sidecar["kind"], "message")

    def test_line_over_998_bytes(self):
        self.assert_exact(SIMPLE + b"x" * 5000 + b"\r\n")

    def test_line_far_over_line_length_limit(self):
        # smtpd forwards a line longer than line_length_limit in pieces
        # without CRLF in between; the proxy sees one line.
        self.assert_exact(SIMPLE + b"y" * 200_000 + b"\r\n" + b"z" * 2049 + b"\r\n")

    def test_long_header_line(self):
        self.assert_exact(b"X-Long: " + b"h" * 10_000 + b"\r\n" + SIMPLE)

    def test_8bit_header_without_smtputf8(self):
        self.assert_exact(b"Subject: Gr\xfc\xdfe aus K\xf6ln\r\n" + SIMPLE)

    def test_utf8_header_with_smtputf8(self):
        original = "From: Jürgen <jürgen@example.org>\r\nSubject: Grüße 👋\r\n\r\nÄÖÜ\r\n".encode()
        sidecar = self.assert_exact(original, mail_from="jürgen@example.org", mail_params=" SMTPUTF8 BODY=8BITMIME")
        self.assertIn("SMTPUTF8", sidecar["smtp"]["mail_from_params"])
        self.assertEqual(sidecar["smtp"]["mail_from"], "jürgen@example.org")

    def test_nul_bytes(self):
        self.assert_exact(SIMPLE + b"a\x00b\x00\r\n\x00\r\n")

    def test_bare_cr_and_cr_cr_lf(self):
        # smtpd strips exactly one CR before LF and re-adds CRLF on forwarding.
        self.assert_exact(SIMPLE + b"a\rb\r\nline\r\r\nend\r\n")

    def test_dot_stuffing(self):
        self.assert_exact(SIMPLE + b".\r\n..\r\n.leading dot\r\n")

    def test_no_final_line_ending_is_not_representable_in_data(self):
        # A client must end DATA content with CRLF before the terminating dot,
        # so the digest covers the content including that CRLF. Content
        # without a final CRLF can only come through BDAT, which is refused.
        self.assert_exact(SIMPLE + b"last line\r\n")

    def test_bdat_refused(self):
        reply, replies = self.transact(stuff(SIMPLE), extra=[b"BDAT 10 LAST"])
        self.assertTrue(any(r.startswith("502") for r in replies), replies)

    def test_garbage_in_header_section_kept(self):
        # Postfix cleanup would insert an empty line before this line; the
        # proxy path stores it unchanged.
        self.assert_exact(b"From: a@example.org\r\nthis is not a header\r\nSubject: x\r\n\r\nbody\r\n")

    def test_return_path_and_content_length_kept(self):
        self.assert_exact(b"Return-Path: <x@example.org>\r\nContent-Length: 12\r\nBcc: c@example.org\r\n" + SIMPLE)

    def test_header_only_message(self):
        self.assert_exact(b"From: a@example.org\r\nSubject: no body\r\n")

    def test_multiple_recipients_received_variant(self):
        sidecar = self.assert_exact(SIMPLE, rcpts=("bob@example.net", "carol@example-alias.net"))
        rc = sidecar["smtp"]["rcpt_to"]
        self.assertEqual(rc[1]["canonical_address"], "carol@example.net")
        self.assertEqual(rc[1]["domain_role"], "alias")

    def test_no_tls(self):
        reply, _ = self.transact(stuff(SIMPLE), recv=received(["bob@example.net"], tls=False))
        self.assertTrue(reply.startswith("250"), reply)
        _, sidecar, _ = self.open_item()
        self.assertIsNone(sidecar["smtp"]["tls"])

    def test_oversize(self):
        reply, _ = self.transact(stuff(SIMPLE + b"o" * 1_100_000 + b"\r\n"))
        self.assertTrue(reply.startswith("552"), reply)
        self.assert_nothing_stored()


class ContentChangesRejected(IntakeTestBase):
    def test_mbox_from_line(self):
        reply, _ = self.transact(stuff(b"X-Mailbox-Line: From x@example.org Sat Dec  5 10:00:00 2026\r\n" + SIMPLE))
        self.assertTrue(reply.startswith("550 5.6.0"), reply)
        self.assert_nothing_stored()

    def test_leading_empty_line(self):
        reply, _ = self.transact(stuff(b"\r\n" + SIMPLE))
        self.assertTrue(reply.startswith("550 5.6.0"), reply)
        self.assert_nothing_stored()


class ReceivedDoubt(IntakeTestBase):
    def test_wrong_host(self):
        reply, _ = self.transact(stuff(SIMPLE), recv=received(["bob@example.net"], host="other.example.net"))
        self.assertTrue(reply.startswith("451"), reply)
        self.assert_nothing_stored()
        self.assertTrue(os.listdir(os.path.join(self.tmp, "state/alerts")))

    def test_xforward_mismatch(self):
        reply, _ = self.transact(stuff(SIMPLE), xaddr="198.51.100.7")
        self.assertTrue(reply.startswith("451"), reply)
        self.assert_nothing_stored()

    def test_missing_received(self):
        reply, _ = self.transact(stuff(SIMPLE), recv=b"")
        self.assertTrue(reply.startswith("451"), reply)
        self.assert_nothing_stored()

    def test_client_received_header_stays_in_original(self):
        # A Received header written by the client follows smtpd's own one
        # and is part of the original.
        forged = b"Received: from x (x [192.0.2.10])\r\n\tby in1.example.net (Postfix) with ESMTP\r\n\tfor <bob@example.net>; d\r\n"
        self.assert_exact(forged + SIMPLE)

    def test_rspamd_down(self):
        self.rspamd.status = 500
        reply, _ = self.transact(stuff(SIMPLE))
        self.assertTrue(reply.startswith("451"), reply)
        self.assert_nothing_stored()


def arc_headers(sealer: str, cv: str = "none", i: int = 1) -> bytes:
    return (
        f"ARC-Seal: i={i}; a=rsa-sha256; t=1; cv={cv}; d={sealer}; s=arc-2026; b=AAAA\r\n"
        f"ARC-Message-Signature: i={i}; a=rsa-sha256; c=relaxed/relaxed; d={sealer}; s=arc-2026; h=from; bh=x; b=y\r\n"
        f"ARC-Authentication-Results: i={i}; mx.{sealer}; spf=pass smtp.mailfrom=example.org; dkim=pass header.d=example.org; dmarc=pass header.from=example.org\r\n"
    ).encode()


class Decisions(IntakeTestBase):
    def test_score_reject(self):
        self.rspamd.result = {"action": "reject", "score": 16.0, "symbols": {"SOME_SPAM": {"score": 16.0}}}
        reply, _ = self.transact(stuff(SIMPLE))
        self.assertTrue(reply.startswith("550 5.7.1"), reply)
        self.assert_nothing_stored()

    def test_blocklists_alone_never_reject(self):
        # Even if both lists hit with an inflated score, they alone do not reject.
        self.rspamd.result = {"action": "reject", "score": 40.0, "symbols": {
            "RBL_UCEPROTECT_L1": {"score": 20.0}, "RBL_PSBL": {"score": 20.0}, "R_SPF_ALLOW": {"score": -0.2}}}
        sidecar = self.assert_exact(SIMPLE)
        self.assertEqual(sidecar["spam"]["decision"], "accepted")

    def test_blocklist_plus_other_evidence_rejects(self):
        self.rspamd.result = {"action": "reject", "score": 16.0, "symbols": {
            "RBL_UCEPROTECT_L1": {"score": 3.0}, "SOME_SPAM": {"score": 13.0}}}
        reply, _ = self.transact(stuff(SIMPLE))
        self.assertTrue(reply.startswith("550 5.7.1"), reply)
        self.assert_nothing_stored()

    def test_dmarc_reject(self):
        self.rspamd.result = {"action": "add header", "score": 6.0, "symbols": {
            "DMARC_POLICY_REJECT": {"score": 2.0, "options": ["example.org : No valid SPF, No valid DKIM", "reject"]},
            "R_SPF_FAIL": {"score": 1.0}}}
        reply, _ = self.transact(stuff(SIMPLE))
        self.assertTrue(reply.startswith("550 5.7.1"), reply)
        self.assert_nothing_stored()

    def test_trusted_arc_overrides_spf_and_dmarc(self):
        self.rspamd.result = {"action": "reject", "score": 16.0, "symbols": {
            "DMARC_POLICY_REJECT": {"score": 8.0}, "R_SPF_FAIL": {"score": 5.0},
            "ARC_ALLOW": {"score": -1.0, "options": ["google.com:s=arc-2026:i=1"]},
            "OTHER": {"score": 4.0}}}
        sidecar = self.assert_exact(arc_headers("google.com") + SIMPLE)
        self.assertEqual(sidecar["auth"]["arc"]["trusted_sealer"], "google.com")
        self.assertEqual(sidecar["auth"]["dmarc"]["result"], "fail")
        self.assertEqual(sidecar["auth"]["spf"]["result"], "fail")
        self.assertEqual(sidecar["spam"]["effective_score"], 3.0)
        self.assertEqual(sidecar["spam"]["arc_override"]["removed_symbol_scores"], {"DMARC_POLICY_REJECT": 8.0, "R_SPF_FAIL": 5.0})
        seals = sidecar["auth"]["arc"]["chain"]["seals"]
        self.assertEqual(seals[0]["d"], "google.com")
        self.assertEqual(sidecar["auth"]["arc"]["chain"]["authentication_results"][0]["i"], 1)

    def test_trusted_arc_does_not_cancel_other_spam(self):
        self.rspamd.result = {"action": "reject", "score": 30.0, "symbols": {
            "DMARC_POLICY_REJECT": {"score": 8.0}, "ARC_ALLOW": {"score": -1.0}, "OTHER": {"score": 23.0}}}
        reply, _ = self.transact(stuff(arc_headers("google.com") + SIMPLE))
        self.assertTrue(reply.startswith("550 5.7.1"), reply)

    def test_untrusted_arc_sealer(self):
        self.rspamd.result = {"action": "add header", "score": 5.0, "symbols": {
            "DMARC_POLICY_REJECT": {"score": 4.0}, "ARC_ALLOW": {"score": -1.0}}}
        reply, _ = self.transact(stuff(arc_headers("forwarder.example") + SIMPLE))
        self.assertTrue(reply.startswith("550"), reply)

    def test_invalid_arc_chain(self):
        self.rspamd.result = {"action": "add header", "score": 5.0, "symbols": {
            "DMARC_POLICY_REJECT": {"score": 4.0}, "ARC_INVALID": {"score": 1.0}}}
        reply, _ = self.transact(stuff(arc_headers("google.com") + SIMPLE))
        self.assertTrue(reply.startswith("550"), reply)

    def test_latest_seal_decides(self):
        chain = arc_headers("forwarder.example", "none", 1) + arc_headers("google.com", "pass", 2)
        fields = edge_smtp.header_section(chain + SIMPLE)
        found = edge_verdict.arc_chain(fields)
        self.assertEqual(edge_verdict.trusted_sealer(found, "pass", ["google.com"]), "google.com")
        chain = arc_headers("google.com", "none", 1) + arc_headers("forwarder.example", "pass", 2)
        found = edge_verdict.arc_chain(edge_smtp.header_section(chain + SIMPLE))
        self.assertIsNone(edge_verdict.trusted_sealer(found, "pass", ["google.com"]))

    def test_rspamd_request_headers(self):
        self.assert_exact(SIMPLE, rcpts=("bob@example.net", "carol@example.net"))
        hdrs = self.rspamd.requests[-1]["headers"]
        self.assertEqual(hdrs["IP"], CLIENT_IP)
        self.assertEqual(hdrs.get_all("Rcpt"), ["bob@example.net", "carol@example.net"])
        self.assertEqual(hdrs["MTA-Name"], HOST)


DSN = (
    b"From: MAILER-DAEMON@mx.example.com\r\n"
    b"To: bounces+tok123@example.net\r\n"
    b"Subject: Undelivered Mail Returned to Sender\r\n"
    b"MIME-Version: 1.0\r\n"
    b'Content-Type: multipart/report; report-type=delivery-status; boundary="B"\r\n'
    b"\r\n"
    b"--B\r\nContent-Type: text/plain\r\n\r\nfailed\r\n"
    b"--B\r\nContent-Type: message/delivery-status\r\n\r\n"
    b"Reporting-MTA: dns; mx.example.com\r\n\r\n"
    b"Final-Recipient: rfc822; gone@example.com\r\nAction: failed\r\nStatus: 5.1.1\r\n"
    b"Diagnostic-Code: smtp; 550 5.1.1 user unknown\r\n\r\n"
    b"--B\r\nContent-Type: text/rfc822-headers\r\n\r\n"
    b"From: alice@example.net\r\nMessage-ID: <orig-1@example.net>\r\n\r\n"
    b"--B--\r\n"
)


class Bounces(IntakeTestBase):
    def test_dsn_marked(self):
        sidecar = self.assert_exact(DSN, rcpts=("bounces+tok123@example.net",), mail_from="")
        self.assertEqual(sidecar["kind"], "bounce")
        self.assertEqual(sidecar["bounce"]["verp_tokens"], ["tok123"])
        self.assertEqual(sidecar["bounce"]["dsn_recipients"][0]["status"], "5.1.1")
        self.assertEqual(sidecar["bounce"]["original_message_id"], "<orig-1@example.net>")

    def test_delay_marked(self):
        sidecar = self.assert_exact(DSN.replace(b"Action: failed", b"Action: delayed"),
                                    rcpts=("bounces+tok123@example.net",), mail_from="")
        self.assertEqual(sidecar["kind"], "delay")

    def test_other_mail_to_bounce_address(self):
        sidecar = self.assert_exact(SIMPLE, rcpts=("bounces+t@example.net",))
        self.assertEqual(sidecar["kind"], "bounce_address_other")


class SelfTest(IntakeTestBase):
    def test_selftest_goes_to_selftest_dir(self):
        reply, _ = self.transact(stuff(SIMPLE), rcpts=(f"edge-selftest@{HOST}",))
        self.assertTrue(reply.startswith("250"), reply)
        self.assert_nothing_stored()
        header, sidecar, got = self.open_item("selftest")
        self.assertTrue(sidecar["selftest"])
        self.assertEqual(got, SIMPLE)

    def test_selftest_cannot_mix(self):
        reply, _ = self.transact(stuff(SIMPLE), rcpts=(f"edge-selftest@{HOST}", "bob@example.net"))
        self.assertTrue(reply.startswith("550"), reply)

    def test_foreign_recipient_refused(self):
        _, replies = self.transact(stuff(SIMPLE), rcpts=("x@elsewhere.example",))
        self.assertTrue(any(r.startswith("550 5.7.1") for r in replies), replies)


class SealFormat(unittest.TestCase):
    def test_round_trip_and_aad(self):
        priv = X25519PrivateKey.generate()
        blob = edge_seal.seal(edge_seal.new_item_id(), "kid-1", priv.public_key(), {"a": "b\nc"}, b"orig\r\n")
        header, sidecar, original = edge_seal.open_sealed(blob, priv)
        self.assertEqual(sidecar, {"a": "b\nc"})
        self.assertEqual(original, b"orig\r\n")
        self.assertEqual(header["kid"], "kid-1")
        tampered = blob.replace(b'"kid":"kid-1"', b'"kid":"kid-2"')
        with self.assertRaises(Exception):
            edge_seal.open_sealed(tampered, priv)

    def test_low_order_recipient_key_refused(self):
        # u = 0 and u = 1 are low-order points: the shared secret would be zero.
        for raw in (bytes(32), b"\x01" + bytes(31)):
            with self.assertRaises(edge_seal.SealError):
                edge_seal.load_recipient_key(base64.b64encode(raw).decode())
        good = X25519PrivateKey.generate().public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        edge_seal.load_recipient_key(base64.b64encode(good).decode())

    def test_item_id(self):
        ids = {edge_seal.new_item_id() for _ in range(1000)}
        self.assertEqual(len(ids), 1000)
        self.assertTrue(all(edge_seal.is_item_id(i) for i in ids))
        self.assertLess(edge_seal.new_item_id(1000), edge_seal.new_item_id(2000))


if __name__ == "__main__":
    unittest.main()
