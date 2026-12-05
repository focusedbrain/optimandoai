"""Intake capture service: Postfix before-queue proxy target.

Postfix smtpd (behind postscreen) relays each accepted SMTP transaction to
this service on 127.0.0.1:10025 (smtpd_proxy_filter). This service:

  1. receives envelope and content, un-stuffs dots,
  2. removes and validates Postfix's own Received header (tempfail on doubt),
  3. scans the original with rspamd over its HTTP API,
  4. decides at end of DATA (reject / tempfail / accept),
  5. on accept: writes the sidecar, seals sidecar + original to the
     preparation-stage key, stores the item in the spool, records the digest,
     and only then answers 250.

Nothing is stored before the item is sealed. The Postfix queue is not used
for inbound mail. Logs carry identifiers, sizes and verdicts only.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import hashlib
import http.client
import json
import logging
import os
import sys
from dataclasses import dataclass, field

import edge_alerts
import edge_seal
import edge_smtp
import edge_verdict
from edge_config import Config
from edge_smtp import Reject, TempFail

LOG = logging.getLogger("edge-intake")
MAIL_NAME = "Postfix"
COMMAND_LIMIT = 4096
RECEIVED_ALLOWANCE = 64 * 1024


@dataclass
class Settings:
    hostname: str
    domains: list[str]
    selftest_address: str
    listen_host: str
    listen_port: int
    message_limit: int
    reject_score: float
    trusted_sealers: list[str]
    recipient_key_b64: str
    recipient_kid: str
    bounce_localpart: str
    delimiter: str
    rspamd_host: str
    rspamd_port: int
    rspamd_timeout: float
    max_parallel: int
    spool_max_bytes: int
    min_free_bytes: int
    data_dir: str = "/var/lib/mail-edge"
    session_timeout: float = 300.0

    @classmethod
    def from_config(cls, cfg: Config) -> "Settings":
        hostname = cfg.str("INTAKE_HOSTNAME").lower()
        return cls(
            hostname=hostname,
            domains=cfg.domains(),
            selftest_address=f"{cfg.str('SELFTEST_LOCALPART', 'edge-selftest')}@{hostname}".lower(),
            listen_host="127.0.0.1",
            listen_port=cfg.int("INTAKE_PROXY_PORT", 10025),
            message_limit=cfg.int("MESSAGE_SIZE_LIMIT", 41943040),
            reject_score=cfg.float("REJECT_SCORE", 15.0),
            trusted_sealers=[d.lower() for d in cfg.list("TRUSTED_ARC_SEALERS")],
            recipient_key_b64=cfg.str("PREP_PUBLIC_KEY"),
            recipient_kid=cfg.str("PREP_KEY_ID"),
            bounce_localpart=cfg.str("BOUNCE_LOCALPART", "bounces"),
            delimiter=cfg.str("RECIPIENT_DELIMITER", "+"),
            rspamd_host="127.0.0.1",
            rspamd_port=cfg.int("RSPAMD_SCAN_PORT", 11333),
            rspamd_timeout=cfg.float("RSPAMD_TIMEOUT", 120.0),
            max_parallel=cfg.int("INTAKE_MAX_PARALLEL", 4),
            spool_max_bytes=cfg.int("SPOOL_MAX_BYTES", 8 * 1024**3),
            min_free_bytes=cfg.int("SPOOL_MIN_FREE_BYTES", 2 * 1024**3),
        )

    @property
    def spool_new(self) -> str:
        return os.path.join(self.data_dir, "spool", "new")

    @property
    def spool_tmp(self) -> str:
        return os.path.join(self.data_dir, "spool", "tmp")

    @property
    def selftest_dir(self) -> str:
        return os.path.join(self.data_dir, "selftest")

    @property
    def ledger_dir(self) -> str:
        return os.path.join(self.data_dir, "ledger")

    @property
    def alert_dir(self) -> str:
        return os.path.join(self.data_dir, "state", "alerts")


@dataclass
class Envelope:
    xforward: dict = field(default_factory=dict)
    mail_from: str | None = None
    mail_params: dict = field(default_factory=dict)
    rcpts: list[tuple[str, dict]] = field(default_factory=list)


# ---------------------------------------------------------------- rspamd


def rspamd_scan(settings: Settings, env: Envelope, info: edge_smtp.ReceivedInfo, original: bytes, item_id: str) -> dict:
    headers: list[tuple[str, bytes]] = [
        ("Content-Length", str(len(original)).encode()),
        ("IP", info.client_addr.encode()),
        ("Helo", info.helo.encode("utf-8")),
        ("From", (env.mail_from or "").encode("utf-8")),
        ("Queue-Id", item_id.encode()),
        ("MTA-Name", settings.hostname.encode()),
    ]
    if info.client_name and info.client_name.lower() != "unknown":
        headers.append(("Hostname", info.client_name.encode("utf-8")))
    for rcpt, _ in env.rcpts:
        headers.append(("Rcpt", rcpt.encode("utf-8")))
    conn = http.client.HTTPConnection(settings.rspamd_host, settings.rspamd_port, timeout=settings.rspamd_timeout)
    try:
        conn.putrequest("POST", "/checkv2", skip_accept_encoding=True)
        for name, value in headers:
            conn.putheader(name, value)
        conn.endheaders()
        conn.send(original)
        resp = conn.getresponse()
        body = resp.read()
        if resp.status != 200:
            raise TempFail("451 4.3.0 Error: content scanner unavailable, try again later", alert=f"rspamd HTTP {resp.status}")
        result = json.loads(body)
    except (OSError, http.client.HTTPException, ValueError) as exc:
        raise TempFail("451 4.3.0 Error: content scanner unavailable, try again later", alert=f"rspamd error: {type(exc).__name__}") from None
    finally:
        conn.close()
    if result.get("action") == "soft reject":
        raise TempFail("451 4.7.1 Try again later")
    return result


# ---------------------------------------------------------------- storage


def _fsync_dir(path: str) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_atomic(tmp_dir: str, final_dir: str, name: str, data: bytes) -> None:
    tmp_path = os.path.join(tmp_dir, f".{name}.tmp")
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o640)
    try:
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            view = view[written:]
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp_path, os.path.join(final_dir, name))
    _fsync_dir(final_dir)


def spool_usage(path: str) -> int:
    total = 0
    with os.scandir(path) as entries:
        for entry in entries:
            if entry.is_file(follow_symlinks=False):
                total += entry.stat(follow_symlinks=False).st_size
    return total


def check_capacity(settings: Settings, incoming: int) -> None:
    stat = os.statvfs(settings.spool_new)
    free = stat.f_bavail * stat.f_frsize
    if free - incoming * 2 < settings.min_free_bytes:
        raise TempFail("452 4.3.1 Insufficient system storage", alert="spool disk below minimum free space")
    if spool_usage(settings.spool_new) + incoming * 2 > settings.spool_max_bytes:
        raise TempFail("452 4.3.1 Insufficient system storage", alert="spool reached SPOOL_MAX_BYTES (pull is not keeping up)")


def append_ledger(settings: Settings, item_id: str, received_at: str, sha256: str, size: int, sealed_sha256: str, kind: str) -> None:
    day = received_at[:10]
    path = os.path.join(settings.ledger_dir, f"{day}.tsv")
    line = f"{item_id}\t{received_at}\t{sha256}\t{size}\t{sealed_sha256}\t{kind}\n"
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o640)
    try:
        os.write(fd, line.encode("ascii"))
        os.fsync(fd)
    finally:
        os.close(fd)


# ---------------------------------------------------------------- processing


def _domain_role(settings: Settings, address: str) -> tuple[str, str]:
    local, domain = edge_smtp.split_address(address)
    if address.lower() == settings.selftest_address:
        return "selftest", address
    if domain == settings.domains[0]:
        return "primary", address
    if domain in settings.domains[1:]:
        return "alias", f"{local}@{settings.domains[0]}"
    return "foreign", address


def process(settings: Settings, env: Envelope, data: bytes, recipient_key) -> str:
    item_id = edge_seal.new_item_id()
    received_at = dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    info, original = edge_smtp.split_received(data, settings.hostname, MAIL_NAME, env.xforward.get("ADDR", ""))
    edge_smtp.check_original(original)
    if len(original) > settings.message_limit:
        raise Reject("552 5.3.4 Message size exceeds fixed limit")

    roles = [(_domain_role(settings, rcpt), rcpt, params) for rcpt, params in env.rcpts]
    selftest = all(role == "selftest" for (role, _), _, _ in roles)
    if any(role == "selftest" for (role, _), _, _ in roles) and not selftest:
        raise Reject("550 5.5.0 Self-test address cannot be combined with other recipients")

    check_capacity(settings, len(original))
    result = rspamd_scan(settings, env, info, original, item_id)
    fields = edge_smtp.header_section(original)
    auth = edge_verdict.auth_findings(result, fields, env.mail_from or "", info.helo, settings.trusted_sealers)
    decision = edge_verdict.decide(result, auth, settings.reject_score)
    if not decision.accept and not selftest:
        LOG.info("event=rejected reason=%s score=%.2f effective=%.2f client=%s", decision.reason, decision.score, decision.effective_score, info.client_addr)
        return decision.reply

    kind, bounce = edge_verdict.classify(
        original, env.mail_from or "", [r for r, _ in env.rcpts], fields,
        settings.domains[0], settings.bounce_localpart, settings.delimiter,
    )
    sha256 = hashlib.sha256(original).hexdigest()
    sidecar = {
        "schema": "b3-mail-intake-sidecar/1",
        "item_id": item_id,
        "received_at": received_at,
        "intake_host": settings.hostname,
        "selftest": selftest,
        "original": {"sha256": sha256, "size": len(original), "digest_coverage": "smtp-data-v1"},
        "smtp": {
            "client_address": info.client_addr,
            "client_port": env.xforward.get("PORT"),
            "client_name": info.client_name,
            "client_helo": info.helo,
            "protocol": info.protocol,
            "xforward": env.xforward,
            "mail_from": env.mail_from or "",
            "mail_from_params": env.mail_params,
            "rcpt_to": [
                {"address": rcpt, "params": params, "canonical_address": canonical, "domain_role": role}
                for (role, canonical), rcpt, params in roles
            ],
            "tls": info.tls,
            "postfix_received_header": info.lines,
        },
        "auth": {
            **auth,
            "authserv_id": settings.hostname,
            "authentication_results": edge_verdict.authentication_results(result),
        },
        "spam": {
            "score": decision.score,
            "effective_score": decision.effective_score,
            "reject_score": settings.reject_score,
            "rspamd_action": result.get("action"),
            "rspamd_required_score": result.get("required_score"),
            "decision": "accepted" if decision.accept else f"selftest-would-reject:{decision.reason}",
            "arc_override": decision.override,
            "symbols": edge_verdict.symbol_list(result),
        },
        "kind": kind,
        "bounce": bounce,
    }
    blob = edge_seal.seal(item_id, settings.recipient_kid, recipient_key, sidecar, original)
    sealed_sha256 = hashlib.sha256(blob).hexdigest()
    name = f"{item_id}.b3mi"
    if selftest:
        write_atomic(settings.selftest_dir, settings.selftest_dir, name, blob)
        meta = json.dumps({"item_id": item_id, "sha256": sha256, "size": len(original), "sealed_sha256": sealed_sha256, "kind": kind,
                           "decision": sidecar["spam"]["decision"], "tls": info.tls}).encode()
        write_atomic(settings.selftest_dir, settings.selftest_dir, f"{item_id}.json", meta)
    else:
        write_atomic(settings.spool_tmp, settings.spool_new, name, blob)
        append_ledger(settings, item_id, received_at, sha256, len(original), sealed_sha256, kind)
    LOG.info(
        "event=accepted id=%s size=%d kind=%s score=%.2f spf=%s dkim=%s dmarc=%s arc=%s arc_override=%s rcpts=%d selftest=%s",
        item_id, len(original), kind, decision.score, auth["spf"]["result"], auth["dkim"]["result"],
        auth["dmarc"]["result"], auth["arc"]["result"], bool(decision.override), len(env.rcpts), selftest,
    )
    return f"250 2.0.0 Ok: queued as {item_id}"


# ---------------------------------------------------------------- SMTP server


class IntakeServer:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.recipient_key = edge_seal.load_recipient_key(settings.recipient_key_b64)
        self.slots = asyncio.Semaphore(settings.max_parallel)

    async def start(self) -> asyncio.base_events.Server:
        return await asyncio.start_server(
            self.session, self.settings.listen_host, self.settings.listen_port,
            limit=self.settings.message_limit + RECEIVED_ALLOWANCE + 1024,
        )

    def _alert(self, text: str) -> None:
        try:
            edge_alerts.raise_alert("intake-processing", text, "critical", base=self.settings.alert_dir)
        except OSError:
            LOG.error("event=alert-write-failed")

    async def session(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        env = Envelope()
        timeout = self.settings.session_timeout

        async def reply(text: str) -> None:
            writer.write(text.encode("utf-8") + b"\r\n")
            await writer.drain()

        try:
            await reply(f"220 {self.settings.hostname} edge-intake")
            while True:
                try:
                    raw = await asyncio.wait_for(reader.readuntil(b"\r\n"), timeout)
                except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError):
                    return
                if len(raw) > COMMAND_LIMIT:
                    await reply("500 5.5.2 Line too long")
                    continue
                line = raw[:-2].decode("utf-8", "surrogateescape")
                verb = line.split(" ", 1)[0].upper()
                if verb in ("EHLO", "HELO"):
                    env = Envelope()
                    await reply(
                        f"250-{self.settings.hostname}\r\n"
                        "250-XFORWARD NAME ADDR PROTO HELO SOURCE PORT IDENT\r\n"
                        f"250-SIZE {self.settings.message_limit}\r\n"
                        "250-8BITMIME\r\n250-SMTPUTF8\r\n250 ENHANCEDSTATUSCODES"
                        if verb == "EHLO" else f"250 {self.settings.hostname}"
                    )
                elif verb == "XFORWARD":
                    env.xforward.update(edge_smtp.parse_xforward(line[8:]))
                    await reply("250 2.0.0 Ok")
                elif verb == "MAIL":
                    try:
                        env.mail_from, env.mail_params = edge_smtp.parse_mail(line)
                        env.rcpts = []
                        await reply("250 2.1.0 Ok")
                    except Reject as rej:
                        await reply(rej.reply)
                elif verb == "RCPT":
                    if env.mail_from is None:
                        await reply("503 5.5.1 Error: need MAIL command")
                        continue
                    try:
                        address, params = edge_smtp.parse_rcpt(line)
                    except Reject as rej:
                        await reply(rej.reply)
                        continue
                    role, _ = _domain_role(self.settings, address)
                    if role == "foreign":
                        await reply("550 5.7.1 Relay access denied")
                        continue
                    env.rcpts.append((address, params))
                    await reply("250 2.1.5 Ok")
                elif verb == "DATA":
                    if env.mail_from is None or not env.rcpts:
                        await reply("503 5.5.1 Error: need RCPT command")
                        continue
                    await reply("354 End data with <CR><LF>.<CR><LF>")
                    data = await self._read_data(reader, timeout)
                    if data is None:
                        return
                    if data is False:
                        await reply("552 5.3.4 Message size exceeds fixed limit")
                    else:
                        async with self.slots:
                            text = await asyncio.to_thread(self._process_guarded, env, data)
                        del data
                        await reply(text)
                    env = Envelope(xforward=env.xforward)
                elif verb == "RSET":
                    env = Envelope(xforward=env.xforward)
                    await reply("250 2.0.0 Ok")
                elif verb == "NOOP":
                    await reply("250 2.0.0 Ok")
                elif verb == "QUIT":
                    await reply("221 2.0.0 Bye")
                    return
                else:
                    await reply("502 5.5.2 Error: command not recognized")
        except (ConnectionError, OSError):
            return
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except (ConnectionError, OSError):
                pass

    async def _read_data(self, reader: asyncio.StreamReader, timeout: float):
        """Return the un-stuffed content, False when over the limit, None on EOF."""
        limit = self.settings.message_limit + RECEIVED_ALLOWANCE
        buf = bytearray()
        too_big = False
        mid_line = False
        while True:
            try:
                line = await asyncio.wait_for(reader.readuntil(b"\r\n"), timeout)
            except asyncio.LimitOverrunError as exc:
                # One line longer than the stream limit: the message is too
                # big. Discard what is buffered and keep reading to the end.
                too_big = True
                buf = bytearray()
                try:
                    await asyncio.wait_for(reader.readexactly(max(exc.consumed, 1)), timeout)
                except (asyncio.IncompleteReadError, asyncio.TimeoutError):
                    return None
                mid_line = True
                continue
            except (asyncio.IncompleteReadError, asyncio.TimeoutError):
                return None
            if mid_line:
                mid_line = False
                continue
            if line == b".\r\n":
                return False if too_big else bytes(buf)
            if too_big:
                continue
            line = edge_smtp.unstuff_line(line)
            if len(buf) + len(line) > limit:
                too_big = True
                buf = bytearray()
                continue
            buf += line

    def _process_guarded(self, env: Envelope, data: bytes) -> str:
        try:
            text = process(self.settings, env, data, self.recipient_key)
            edge_alerts.clear_alert("intake-processing", base=self.settings.alert_dir)
            return text
        except Reject as rej:
            LOG.info("event=rejected reason=content reply=%s", rej.reply[:3])
            return rej.reply
        except TempFail as tmp:
            LOG.warning("event=tempfail reply=%s detail=%s", tmp.reply[:3], tmp.alert or "-")
            if tmp.alert:
                self._alert(tmp.alert)
            return tmp.reply
        except Exception as exc:  # noqa: BLE001 - never store on an unexpected error
            LOG.error("event=error type=%s", type(exc).__name__)
            self._alert(f"unexpected {type(exc).__name__} while processing a message")
            return "451 4.3.0 Error: local processing problem, try again later"


def main() -> int:
    logging.basicConfig(stream=sys.stdout, level=logging.INFO, format="edge-intake: %(levelname)s %(message)s")
    cfg = Config.from_file(os.environ.get("MAIL_EDGE_CONFIG", "/etc/mail-edge/mail-edge.env"))
    settings = Settings.from_config(cfg)
    for path in (settings.spool_new, settings.spool_tmp, settings.selftest_dir, settings.ledger_dir, settings.alert_dir):
        if not os.path.isdir(path):
            LOG.error("event=missing-directory path=%s", path)
            return 1

    async def run() -> None:
        server = await IntakeServer(settings).start()
        LOG.info("event=listening port=%d", settings.listen_port)
        async with server:
            await server.serve_forever()

    try:
        asyncio.run(run())
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
