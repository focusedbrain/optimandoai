"""Public DNS: the A and AAAA records the world sees for a host name. Read-only.

hostctl asks public resolvers directly, over UDP port 53 (TCP when the answer is truncated). It
never goes through the system resolver: that answers from /etc/hosts first, and a provider image
maps the host's own name to 127.0.1.1 there; the local stub (systemd-resolved) also answers the
host's own name from /etc/hosts and synthesizes it. The resolvers are asked in the order below;
the first one that gives a definite answer (NOERROR or NXDOMAIN) for both record types is used.
A resolver that times out, refuses, or answers SERVFAIL is skipped. When none answers, the caller
stops with the list of what each one said. Standard library only.
"""

from __future__ import annotations

import ipaddress
import secrets
import struct
from dataclasses import dataclass, field

from .system import Host

# Quad9 and Cloudflare, IPv4 first; IPv6 only matters when IPv4 is not reachable.
PUBLIC_RESOLVERS = ("9.9.9.9", "1.1.1.1", "2620:fe::fe", "2606:4700:4700::1111")
TIMEOUT_S = 3.0
A, AAAA, CNAME, PTR, MX, TXT = 1, 28, 5, 12, 15, 16
IN = 1
NOERROR, NXDOMAIN = 0, 3
_RCODES = {1: "FORMERR", 2: "SERVFAIL", 4: "NOTIMP", 5: "REFUSED"}
_MAX_CNAMES = 8


class NoAnswer(Exception):
    """This resolver gave no usable answer (timeout, refusal, malformed reply)."""


class TimedOut(NoAnswer):
    """This resolver did not answer in time: down, unreachable, or still waiting for the servers
    of the zone asked about (a resolver that answers other names in the same run)."""


@dataclass
class Answer:
    server: str
    nxdomain: bool = False
    a: set = field(default_factory=set)
    aaaa: set = field(default_factory=set)


@dataclass
class Lookup:
    answer: Answer | None
    tried: list = field(default_factory=list)  # "9.9.9.9: timed out", for the message when none answered


def encode_name(name: str) -> bytes:
    out = b""
    for label in name.rstrip(".").split("."):
        raw = label.encode("ascii")
        if not 0 < len(raw) < 64:
            raise ValueError(f"not a DNS name: {name}")
        out += bytes([len(raw)]) + raw
    return out + b"\x00"


def query(qid: int, name: str, qtype: int) -> bytes:
    """A standard query with recursion desired."""
    return struct.pack("!HHHHHH", qid, 0x0100, 1, 0, 0, 0) + encode_name(name) + struct.pack("!HH", qtype, IN)


def _read_name(msg: bytes, pos: int) -> tuple[str, int]:
    """(name, position after it); follows compression pointers, refuses loops."""
    labels: list[str] = []
    end = None
    jumps = 0
    while True:
        if pos >= len(msg):
            raise NoAnswer("malformed reply")
        n = msg[pos]
        if n & 0xC0 == 0xC0:
            if pos + 1 >= len(msg) or jumps > 32:
                raise NoAnswer("malformed reply")
            if end is None:
                end = pos + 2
            pos = ((n & 0x3F) << 8) | msg[pos + 1]
            jumps += 1
        elif n & 0xC0:
            raise NoAnswer("malformed reply")
        elif n == 0:
            return ".".join(labels).lower(), (end if end is not None else pos + 1)
        else:
            labels.append(msg[pos + 1:pos + 1 + n].decode("ascii", "replace"))
            pos += 1 + n


def _value(msg: bytes, qtype: int, rdata: bytes, pos: int):
    """One record's value: an address (A, AAAA), a name (PTR), (preference, name) (MX), the joined
    strings (TXT); None when the record does not fit its type."""
    if qtype in (A, AAAA):
        return str(ipaddress.ip_address(rdata)) if len(rdata) == (4 if qtype == A else 16) else None
    if qtype == PTR:
        return _read_name(msg, pos)[0]
    if qtype == MX:
        return (struct.unpack("!H", rdata[:2])[0], _read_name(msg, pos + 2)[0]) if len(rdata) > 2 else None
    if qtype == TXT:
        out, i = b"", 0
        while i < len(rdata):
            out += rdata[i + 1:i + 1 + rdata[i]]
            i += 1 + rdata[i]
        return out.decode("utf-8", "replace")
    return None


def parse(msg: bytes, qid: int, name: str, qtype: int) -> tuple[int, set, bool]:
    """(rcode, values of qtype for name after its CNAME chain, truncated) of a reply: addresses
    for A and AAAA, names for PTR, (preference, name) for MX, strings for TXT."""
    if len(msg) < 12:
        raise NoAnswer("malformed reply")
    rid, flags, qd, an, _, _ = struct.unpack("!HHHHHH", msg[:12])
    if rid != qid or qd != 1 or not flags & 0x8000 or (flags >> 11) & 0xF:
        raise NoAnswer("reply does not match the query")
    truncated = bool(flags & 0x0200)
    rcode = flags & 0xF
    pos = 12
    want = name.rstrip(".").lower()
    qname, pos = _read_name(msg, pos)
    if pos + 4 > len(msg):
        raise NoAnswer("malformed reply")
    t, c = struct.unpack("!HH", msg[pos:pos + 4])
    pos += 4
    if (qname, t, c) != (want, qtype, IN):
        raise NoAnswer("reply does not match the query")
    if truncated:
        return rcode, set(), True
    records: dict[str, list[tuple[int, bytes, int]]] = {}
    for _ in range(an):
        owner, pos = _read_name(msg, pos)
        if pos + 10 > len(msg):
            raise NoAnswer("malformed reply")
        t, c, _, rdlen = struct.unpack("!HHIH", msg[pos:pos + 10])
        pos += 10
        if pos + rdlen > len(msg):
            raise NoAnswer("malformed reply")
        if c == IN:
            records.setdefault(owner, []).append((t, msg[pos:pos + rdlen], pos))
        pos += rdlen
    target = want
    for _ in range(_MAX_CNAMES):
        cname = next((p for t, _, p in records.get(target, []) if t == CNAME), None)
        if cname is None:
            break
        target, _ = _read_name(msg, cname)
    out = set()
    for t, rdata, p in records.get(target, []):
        if t == qtype:
            v = _value(msg, qtype, rdata, p)
            if v is not None:
                out.add(v)
    return rcode, out, False


def ask(host: Host, server: str, name: str, qtype: int) -> tuple[int, set[str]]:
    """(rcode, values) from one resolver: UDP, then TCP if the UDP answer was truncated. Any
    rcode other than NOERROR and NXDOMAIN is NoAnswer."""
    rcode, values = exchange(host, server, name, qtype)
    if rcode not in (NOERROR, NXDOMAIN):
        raise NoAnswer(_RCODES.get(rcode, f"rcode {rcode}"))
    return rcode, values


def exchange(host: Host, server: str, name: str, qtype: int, timeout: float = TIMEOUT_S) -> tuple[int, set]:
    """(rcode, values) from one resolver, whatever the rcode; NoAnswer only when it did not answer."""
    qid = secrets.randbits(16)
    q = query(qid, name, qtype)
    for tcp in (False, True):
        try:
            reply = host.dns_exchange(server, q, tcp, timeout)
        except TimeoutError:
            raise TimedOut("timed out") from None
        except OSError as e:
            raise NoAnswer(e.strerror or type(e).__name__) from None
        rcode, values, truncated = parse(reply, qid, name, qtype)
        if not truncated:
            return rcode, values
    raise NoAnswer("truncated over TCP")


def public_lookup(host: Host, name: str, servers=PUBLIC_RESOLVERS) -> Lookup:
    look = Lookup(None)
    for server in servers:
        try:
            rcode, a = ask(host, server, name, A)
            if rcode == NXDOMAIN:
                look.answer = Answer(server, nxdomain=True)
                return look
            _, aaaa = ask(host, server, name, AAAA)
        except NoAnswer as e:
            look.tried.append(f"{server}: {e}")
            continue
        look.answer = Answer(server, a=a, aaaa=aaaa)
        return look
    return look


@dataclass
class Records:
    """One record type of one name, as public DNS gives it. status: "answer" (values, maybe
    none), "nxdomain", "servfail" (every resolver that answered failed: the zone's own servers
    do not answer, only their operator can fix that), "none" (no resolver answered)."""
    status: str
    values: set = field(default_factory=set)
    server: str = ""
    tried: list = field(default_factory=list)
    timeouts: list = field(default_factory=list)    # the resolvers that did not answer in time


def lookup(host: Host, name: str, qtype: int, servers=PUBLIC_RESOLVERS, timeout: float = TIMEOUT_S,
           stop_after_timeouts: int | None = None) -> Records:
    """stop_after_timeouts: give up after that many resolvers timed out (a zone whose own servers
    do not answer keeps every resolver waiting; asking all of them only takes longer)."""
    tried, failed, timeouts = [], False, []
    for server in servers:
        try:
            rcode, values = exchange(host, server, name, qtype, timeout)
        except TimedOut as e:
            tried.append(f"{server}: {e} after {timeout:g} s")
            timeouts.append(server)
            if stop_after_timeouts and len(timeouts) >= stop_after_timeouts:
                break
            continue
        except NoAnswer as e:
            tried.append(f"{server}: {e}")
            continue
        if rcode == NOERROR:
            return Records("answer", values, server, tried, timeouts)
        if rcode == NXDOMAIN:
            return Records("nxdomain", set(), server, tried, timeouts)
        failed = True
        tried.append(f"{server}: {_RCODES.get(rcode, f'rcode {rcode}')}")
    return Records("servfail" if failed else "none", set(), "", tried, timeouts)
