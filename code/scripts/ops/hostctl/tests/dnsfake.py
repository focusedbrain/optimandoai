"""DNS replies for the tests, built byte by byte here (not with hostctl's own encoder), so the
tests check hostctl's parser against the wire format and not against itself."""

from __future__ import annotations

import ipaddress
import struct

TYPES = {"A": 1, "AAAA": 28, "CNAME": 5, "PTR": 12, "MX": 15, "TXT": 16}
NAMES = {v: k for k, v in TYPES.items()}


def wire_name(name: str) -> bytes:
    return b"".join(bytes([len(l)]) + l.encode() for l in name.rstrip(".").split(".")) + b"\x00"


def read_query(q: bytes) -> tuple[int, str, int]:
    """(id, name, type) of a query."""
    qid = struct.unpack("!H", q[:2])[0]
    pos, labels = 12, []
    while q[pos]:
        labels.append(q[pos + 1:pos + 1 + q[pos]].decode())
        pos += 1 + q[pos]
    qtype = struct.unpack("!H", q[pos + 1:pos + 3])[0]
    return qid, ".".join(labels), qtype


def reply(q: bytes, records=(), rcode: int = 0, truncated: bool = False, qid: int | None = None) -> bytes:
    """A resolver's reply to q. records: (owner, type, value): an address (A, AAAA), a name
    (CNAME, PTR), (preference, name) (MX), a string (TXT, split in 255-byte chunks). An owner
    equal to the question name is written as a compression pointer to it."""
    rid, qname, qtype = read_query(q)
    flags = 0x8180 | rcode | (0x0200 if truncated else 0)
    out = struct.pack("!HHHHHH", rid if qid is None else qid, flags, 1, len(records), 0, 0)
    out += wire_name(qname) + struct.pack("!HH", qtype, 1)
    for owner, kind, value in records:
        out += b"\xc0\x0c" if owner == qname else wire_name(owner)
        if kind in ("CNAME", "PTR"):
            rdata = wire_name(value)
        elif kind == "MX":
            rdata = struct.pack("!H", value[0]) + wire_name(value[1])
        elif kind == "TXT":
            raw = value.encode()
            rdata = b"".join(bytes([len(raw[i:i + 255])]) + raw[i:i + 255] for i in range(0, max(len(raw), 1), 255))
        else:
            rdata = ipaddress.ip_address(value).packed
        out += struct.pack("!HHIH", TYPES[kind], 1, 300, len(rdata)) + rdata
    return out
