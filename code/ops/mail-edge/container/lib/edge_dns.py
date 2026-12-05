"""Minimal DNS client (stdlib only) for the host tools.

Queries go to the validating resolver in the container (127.0.0.1:53, host
networking) and fall back to the host's stub resolver when the container is
down. `ad` in the result tells whether the answer was DNSSEC-validated.
"""

from __future__ import annotations

import ipaddress
import random
import socket
import struct
from dataclasses import dataclass, field

TYPES = {"A": 1, "NS": 2, "CNAME": 5, "PTR": 12, "MX": 15, "TXT": 16, "AAAA": 28, "TLSA": 52}
NAMES = {v: k for k, v in TYPES.items()}
RCODES = {0: "NOERROR", 1: "FORMERR", 2: "SERVFAIL", 3: "NXDOMAIN", 4: "NOTIMP", 5: "REFUSED"}
SERVERS = [("127.0.0.1", 53), ("127.0.0.53", 53)]


class DNSError(Exception):
    pass


@dataclass
class Answer:
    rcode: str
    ad: bool
    records: list = field(default_factory=list)  # values of the requested type

    @property
    def ok(self) -> bool:
        return self.rcode == "NOERROR"


def _encode_name(name: str) -> bytes:
    out = b""
    for label in name.rstrip(".").split("."):
        raw = label.encode("idna") if any(ord(c) > 127 for c in label) else label.encode("ascii")
        if not 0 < len(raw) < 64:
            raise DNSError(f"bad label in {name!r}")
        out += bytes([len(raw)]) + raw
    return out + b"\x00"


def _read_name(msg: bytes, pos: int) -> tuple[str, int]:
    labels, jumped, end, hops = [], False, pos, 0
    while True:
        if pos >= len(msg):
            raise DNSError("truncated name")
        length = msg[pos]
        if length & 0xC0 == 0xC0:
            if not jumped:
                end = pos + 2
            pos = ((length & 0x3F) << 8) | msg[pos + 1]
            jumped, hops = True, hops + 1
            if hops > 20:
                raise DNSError("name pointer loop")
            continue
        if length == 0:
            if not jumped:
                end = pos + 1
            return ".".join(labels).lower(), end
        labels.append(msg[pos + 1:pos + 1 + length].decode("ascii", "replace"))
        pos += 1 + length


def _rdata(rtype: int, msg: bytes, pos: int, length: int):
    data = msg[pos:pos + length]
    if rtype == 1:
        return str(ipaddress.IPv4Address(data))
    if rtype == 28:
        return str(ipaddress.IPv6Address(data))
    if rtype in (2, 5, 12):
        return _read_name(msg, pos)[0]
    if rtype == 15:
        return (struct.unpack(">H", data[:2])[0], _read_name(msg, pos + 2)[0])
    if rtype == 16:
        parts, i = [], 0
        while i < len(data):
            n = data[i]
            parts.append(data[i + 1:i + 1 + n])
            i += 1 + n
        return b"".join(parts).decode("utf-8", "replace")
    if rtype == 52:
        return (data[0], data[1], data[2], data[3:].hex())
    return data


def _exchange(packet: bytes, server: tuple[str, int], timeout: float) -> bytes:
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.settimeout(timeout)
        sock.sendto(packet, server)
        reply, _ = sock.recvfrom(65535)
    if reply[:2] != packet[:2]:
        raise DNSError("id mismatch")
    if reply[2] & 0x02:  # truncated: retry over TCP
        with socket.create_connection(server, timeout=timeout) as sock:
            sock.sendall(struct.pack(">H", len(packet)) + packet)
            head = sock.recv(2)
            want = struct.unpack(">H", head)[0]
            reply = b""
            while len(reply) < want:
                chunk = sock.recv(want - len(reply))
                if not chunk:
                    raise DNSError("short TCP reply")
                reply += chunk
    return reply


def query(name: str, rtype: str, timeout: float = 5.0) -> Answer:
    qtype = TYPES[rtype]
    qid = random.randint(0, 0xFFFF)
    header = struct.pack(">HHHHHH", qid, 0x0120, 1, 0, 0, 1)  # RD + AD request
    question = _encode_name(name) + struct.pack(">HH", qtype, 1)
    opt = b"\x00" + struct.pack(">HHIH", 41, 4096, 0x00008000, 0)  # EDNS0, DO bit
    packet = header + question + opt
    last: Exception | None = None
    for server in SERVERS:
        try:
            reply = _exchange(packet, server, timeout)
            break
        except (OSError, DNSError) as exc:
            last = exc
    else:
        raise DNSError(f"no resolver answered: {last}")
    _, flags, qd, an, _, _ = struct.unpack(">HHHHHH", reply[:12])
    pos = 12
    for _ in range(qd):
        pos = _read_name(reply, pos)[1] + 4
    records = []
    for _ in range(an):
        _, pos = _read_name(reply, pos)
        rr_type, _, _, length = struct.unpack(">HHIH", reply[pos:pos + 10])
        pos += 10
        if rr_type == qtype:
            records.append(_rdata(rr_type, reply, pos, length))
        pos += length
    return Answer(RCODES.get(flags & 0x0F, str(flags & 0x0F)), bool(flags & 0x0020), records)


def reverse_name(ip: str) -> str:
    return ipaddress.ip_address(ip).reverse_pointer


def txt(name: str) -> list[str]:
    ans = query(name, "TXT")
    return ans.records if ans.ok else []


def spf_allows(domain: str, ip: str, depth: int = 0) -> bool | None:
    """Does the SPF record of `domain` authorise `ip`?

    Covers ip4, ip6, a, mx, include and redirect, which is what our own
    records use. Returns None when there is no SPF record or it cannot be
    evaluated (too deep, macros, exists, ptr).
    """
    if depth > 8:
        return None
    records = [t for t in txt(domain) if t.lower().startswith("v=spf1 ") or t.lower() == "v=spf1"]
    if len(records) != 1:
        return None
    addr = ipaddress.ip_address(ip)
    redirect = None
    for term in records[0].split()[1:]:
        qualifier = "+"
        if term[0] in "+-~?":
            qualifier, term = term[0], term[1:]
        mech, _, arg = term.partition(":")
        mech = mech.lower()
        matched = None
        if mech in ("ip4", "ip6"):
            try:
                matched = addr in ipaddress.ip_network(arg, strict=False)
            except ValueError:
                return None
        elif mech == "a" or mech.startswith("a/"):
            host = (arg or domain).split("/")[0]
            rtype = "A" if addr.version == 4 else "AAAA"
            matched = ip in query(host, rtype).records
        elif mech == "mx":
            hosts = [h for _, h in query(arg or domain, "MX").records]
            rtype = "A" if addr.version == 4 else "AAAA"
            matched = any(ip in query(h, rtype).records for h in hosts[:10])
        elif mech == "include":
            inner = spf_allows(arg, ip, depth + 1)
            if inner is None:
                return None
            matched = inner
        elif mech == "all":
            return qualifier == "+"
        elif term.lower().startswith("redirect="):
            redirect = term.split("=", 1)[1]
            continue
        elif mech in ("exists", "ptr") or "%" in term:
            return None
        else:
            continue
        if matched:
            return qualifier == "+"
    if redirect:
        return spf_allows(redirect, ip, depth + 1)
    return False
