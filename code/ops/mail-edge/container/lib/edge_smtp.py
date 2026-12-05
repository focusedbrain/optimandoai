"""SMTP helpers for the intake proxy: command parsing, XFORWARD, and the
split between Postfix's own Received header and the original message.

Byte-exactness argument (Postfix 3.8, smtpd in before-queue proxy mode,
see INTERFACE.md "Digest coverage"):

* smtpd reads each line, strips exactly one CR before LF (bare-newline
  detection on for every client), and forwards it to this proxy with CRLF.
  Lines longer than line_length_limit are forwarded in pieces without CRLF
  between them, so the proxy sees the line unchanged.
* smtpd does not un-stuff dots in proxy mode; the proxy un-stuffs.
* The cleanup daemon is not involved, so no header is added, dropped,
  folded or rewritten, and no separator line is inserted.
* smtpd itself changes the content in exactly three ways, all detected here:
  it prepends its Received header (removed and validated here), it turns a
  leading "From " line into "X-Mailbox-Line:" (rejected), and it inserts an
  empty line before content that starts with white space (rejected).
"""

from __future__ import annotations

import ipaddress
import re
from dataclasses import dataclass, field

CRLF = b"\r\n"


class Reject(Exception):
    """Permanent rejection: reply with a 5xx code; nothing is stored."""

    def __init__(self, reply: str):
        super().__init__(reply)
        self.reply = reply


class TempFail(Exception):
    """Temporary failure: reply with a 4xx code; nothing is stored."""

    def __init__(self, reply: str, alert: str | None = None):
        super().__init__(reply)
        self.reply = reply
        self.alert = alert


# ---------------------------------------------------------------- xtext / commands


def xtext_decode(value: str) -> str:
    """RFC 3461 xtext: +HH encodes one byte."""
    out = bytearray()
    i = 0
    raw = value.encode("utf-8", "surrogateescape")
    while i < len(raw):
        if raw[i] == 0x2B and i + 2 < len(raw):
            try:
                out.append(int(raw[i + 1 : i + 3].decode("ascii"), 16))
                i += 3
                continue
            except ValueError:
                pass
        out.append(raw[i])
        i += 1
    return out.decode("utf-8", "replace")


def parse_xforward(args: str) -> dict[str, str]:
    attrs: dict[str, str] = {}
    for token in args.split():
        if "=" not in token:
            continue
        name, value = token.split("=", 1)
        attrs[name.upper()] = xtext_decode(value)
    return attrs


def _parse_path(rest: str) -> tuple[str, str]:
    """Parse '<address> params'. Returns (address, params text)."""
    rest = rest.lstrip()
    if not rest.startswith("<"):
        raise Reject("501 5.5.4 Syntax: expected <address>")
    i = 1
    quoted = False
    while i < len(rest):
        ch = rest[i]
        if ch == "\\" and quoted:
            i += 2
            continue
        if ch == '"':
            quoted = not quoted
        elif ch == ">" and not quoted:
            return rest[1:i], rest[i + 1 :].strip()
        i += 1
    raise Reject("501 5.5.4 Syntax: unterminated <address>")


def parse_params(text: str) -> dict[str, str]:
    params: dict[str, str] = {}
    for token in text.split():
        if "=" in token:
            key, value = token.split("=", 1)
            params[key.upper()] = value
        else:
            params[token.upper()] = ""
    return params


def parse_mail(line: str) -> tuple[str, dict[str, str]]:
    if not line.upper().startswith("MAIL FROM:"):
        raise Reject("501 5.5.4 Syntax: MAIL FROM:<address>")
    address, rest = _parse_path(line[10:])
    return address, parse_params(rest)


def parse_rcpt(line: str) -> tuple[str, dict[str, str]]:
    if not line.upper().startswith("RCPT TO:"):
        raise Reject("501 5.5.4 Syntax: RCPT TO:<address>")
    address, rest = _parse_path(line[8:])
    if not address:
        raise Reject("501 5.1.3 Empty recipient")
    return address, parse_params(rest)


def split_address(address: str) -> tuple[str, str]:
    if "@" not in address:
        return address, ""
    local, domain = address.rsplit("@", 1)
    return local, domain.lower().rstrip(".")


# ---------------------------------------------------------------- DATA un-stuffing


def unstuff_line(line: bytes) -> bytes:
    """Remove the transparency dot (RFC 5321 4.5.2) from one DATA line."""
    return line[1:] if line.startswith(b".") else line


# ---------------------------------------------------------------- Received split


@dataclass
class ReceivedInfo:
    helo: str
    client_name: str
    client_addr: str
    protocol: str
    tls: dict | None
    header_bytes: int
    lines: list[str] = field(default_factory=list)


_RX_FROM = re.compile(rb"^Received: from (.+) \(([^ ()\[\]]+) \[([^\]]+)\]\)$")
_RX_TLS_USING = re.compile(r"using (\S+) with cipher (\S+) \((\d+)/(\d+) bits\)")
_RX_TLS_KEX = re.compile(r"key-exchange (\S+)(?: \(([^)]+)\))?")
_RX_TLS_SSIG = re.compile(r"server-signature (\S+)(?: \(([^)]+)\))?(?: server-digest (\S+))?")
_RX_TLS_CSIG = re.compile(r"client-signature (\S+)(?: \(([^)]+)\))?(?: client-digest (\S+))?")
_RX_CLIENT_CERT = re.compile(r'^\t\(Client CN "(.*)", Issuer "(.*)" \((verified OK|not verified)\)\)$')
_MAX_RECEIVED_LINES = 16


def _normalize_addr(addr: str) -> str:
    text = addr.strip()
    if text.upper().startswith("IPV6:"):
        text = text[5:]
    try:
        return str(ipaddress.ip_address(text))
    except ValueError:
        return text


def _doubt(detail: str) -> TempFail:
    return TempFail(
        "451 4.3.0 Error: local processing problem, try again later",
        alert=f"received-header doubt: {detail}",
    )


def split_received(data: bytes, myhostname: str, mail_name: str, xforward_addr: str) -> tuple[ReceivedInfo, bytes]:
    """Separate the Received header that smtpd prepended from the original.

    Raises TempFail on any doubt, Reject for the two content changes smtpd
    makes that cannot be undone.
    """
    lines: list[bytes] = []
    pos = 0
    for _ in range(_MAX_RECEIVED_LINES):
        end = data.find(CRLF, pos)
        if end < 0:
            raise _doubt("stream ended inside the Received header")
        lines.append(data[pos:end])
        pos = end + 2
        if len(lines) >= 2 and lines[-1].startswith(b"\tby "):
            break
    else:
        raise _doubt("no by-line within the Received header")

    first = _RX_FROM.match(lines[0])
    if not first:
        raise _doubt("first line is not Postfix's Received header")
    helo = first.group(1).decode("utf-8", "replace")
    client_name = first.group(2).decode("utf-8", "replace")
    client_addr = first.group(3).decode("utf-8", "replace")
    if xforward_addr and _normalize_addr(client_addr) != _normalize_addr(xforward_addr):
        raise _doubt("client address in Received header differs from XFORWARD")

    by_line = lines[-1].decode("utf-8", "replace")
    rx_by = re.compile(r"^\tby " + re.escape(myhostname) + r" \(" + re.escape(mail_name) + r"\) with ([A-Z0-9]+)(;?)$")
    by = rx_by.match(by_line)
    if not by:
        raise _doubt("by-line does not name this host")
    protocol = by.group(1)

    middle = [ln.decode("utf-8", "replace") for ln in lines[1:-1]]
    for ln in middle:
        if not ln.startswith("\t"):
            raise _doubt("unexpected line inside the Received header")

    # The closing line: "\tfor <rcpt>; date" or "\tdate" after "with X;".
    end = data.find(CRLF, pos)
    if end < 0:
        raise _doubt("stream ended inside the Received header")
    closing = data[pos:end].decode("utf-8", "replace")
    pos = end + 2
    if by.group(2) == ";":
        if not closing.startswith("\t") or closing.startswith("\tfor <"):
            raise _doubt("date line missing after by-line")
    else:
        if not (closing.startswith("\tfor <") and "; " in closing):
            raise _doubt("for-line missing after by-line")

    tls = _parse_tls(middle) if middle else None
    if middle and tls is None:
        raise _doubt("unrecognised lines inside the Received header")
    if tls is not None and not protocol.endswith(("S", "SA")):
        raise _doubt("TLS lines present but protocol has no S marker")

    original = data[pos:]
    if original[:1] in (b" ", b"\t"):
        raise _doubt("original begins with white space after the Received header")

    info = ReceivedInfo(
        helo=helo,
        client_name=client_name,
        client_addr=_normalize_addr(client_addr),
        protocol=protocol,
        tls=tls,
        header_bytes=pos,
        lines=[lines[0].decode("utf-8", "replace")] + middle + [by_line, closing],
    )
    return info, original


def _parse_tls(middle: list[str]) -> dict | None:
    cert_line = middle[-1]
    tls_lines = middle[:-1]
    if not tls_lines or not tls_lines[0].startswith("\t(using "):
        return None
    joined = " ".join(ln.strip() for ln in tls_lines)
    using = _RX_TLS_USING.search(joined)
    if not using:
        return None
    tls: dict = {
        "protocol": using.group(1),
        "cipher": using.group(2),
        "cipher_bits": int(using.group(3)),
        "cipher_alg_bits": int(using.group(4)),
    }
    kex = _RX_TLS_KEX.search(joined)
    if kex:
        tls["key_exchange"] = kex.group(1)
        if kex.group(2):
            tls["key_exchange_detail"] = kex.group(2)
    ssig = _RX_TLS_SSIG.search(joined)
    if ssig:
        tls["server_signature"] = ssig.group(1)
    csig = _RX_TLS_CSIG.search(joined)
    if csig:
        tls["client_signature"] = csig.group(1)
    if cert_line == "\t(No client certificate requested)":
        tls["client_certificate"] = "not_requested"
    elif cert_line == "\t(Client did not present a certificate)":
        tls["client_certificate"] = "not_presented"
    else:
        cert = _RX_CLIENT_CERT.match(cert_line)
        if not cert:
            return None
        tls["client_certificate"] = "presented"
        tls["client_cn"] = cert.group(1)
        tls["client_issuer_cn"] = cert.group(2)
        tls["client_certificate_verified"] = cert.group(3) == "verified OK"
    return tls


def check_original(original: bytes) -> None:
    """Reject the content changes smtpd makes that cannot be undone."""
    if not original:
        raise Reject("550 5.6.0 Message has no content")
    if original.startswith(CRLF):
        # Either the message had no header section, or it began with white
        # space and smtpd inserted an empty line before it.
        raise Reject("550 5.6.0 Message must begin with a header field")
    if original[:15].lower() == b"x-mailbox-line:":
        # smtpd converts a leading mbox "From " line into this header.
        raise Reject("550 5.6.0 Message must not begin with an mbox From_ line")


# ---------------------------------------------------------------- header section


def header_section(original: bytes, limit: int = 1 << 20) -> list[tuple[str, str]]:
    """Unfolded (name, value) pairs of the top-level header section.

    Bytes are decoded as UTF-8 with replacement; this view is used for
    classification only and never written back into the original.
    """
    end = original.find(b"\r\n\r\n", 0, limit)
    block = original[: end if end >= 0 else min(len(original), limit)]
    fields: list[tuple[str, str]] = []
    for raw in block.split(CRLF):
        line = raw.decode("utf-8", "replace")
        if line[:1] in (" ", "\t") and fields:
            name, value = fields[-1]
            fields[-1] = (name, value + " " + line.strip())
        elif ":" in line:
            name, value = line.split(":", 1)
            fields.append((name.strip(), value.strip()))
    return fields
