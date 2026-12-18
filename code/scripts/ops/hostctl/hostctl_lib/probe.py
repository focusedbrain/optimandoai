"""Reachability probes for hostctl preflight. Run by hostctl as the user whose traffic the
firewall lets through (hostctl-alert for the alert port, _apt for the package mirrors, root
otherwise), the checks on stdin (JSON), one result each on stdout (JSON). Standard library only;
it sends nothing but a TCP connect (closed at once) or one NTP request, and changes nothing.

Check: {"kind": "tcp", "host": NAME, "port": N} or {"kind": "ntp", "host": NAME}.
Result: {"ok": bool, "addr": the address that answered, "tried": [[addr, why], ...],
         "lookup": the name lookup error, or ""}. Names are looked up through the system resolver,
as the real program would; at most 4 addresses, TCP_TIMEOUT seconds each.
"""

import json
import socket
import struct
import sys
import time

TCP_TIMEOUT = 5
NTP_TIMEOUT = 3
MAX_ADDRESSES = 4


def _addresses(host, port, kind):
    infos = socket.getaddrinfo(host, port, type=kind)
    out, seen = [], set()
    for family, _, _, _, sockaddr in infos:
        if sockaddr[0] not in seen:
            seen.add(sockaddr[0])
            out.append((family, sockaddr))
    return out[:MAX_ADDRESSES]


def _why(exc):
    if isinstance(exc, (TimeoutError, socket.timeout)):
        return "timeout"
    if isinstance(exc, ConnectionRefusedError):
        return "refused"
    return exc.strerror or type(exc).__name__


def tcp(host, port):
    res = {"ok": False, "addr": "", "tried": [], "lookup": ""}
    try:
        addrs = _addresses(host, port, socket.SOCK_STREAM)
    except socket.gaierror as exc:
        res["lookup"] = exc.strerror or str(exc)
        return res
    for family, sockaddr in addrs:
        s = socket.socket(family, socket.SOCK_STREAM)
        s.settimeout(TCP_TIMEOUT)
        try:
            s.connect(sockaddr)
            res.update(ok=True, addr=sockaddr[0])
            return res
        except OSError as exc:
            res["tried"].append([sockaddr[0], _why(exc)])
        finally:
            s.close()
    return res


def ntp(host):
    res = {"ok": False, "addr": "", "tried": [], "lookup": ""}
    try:
        addrs = _addresses(host, 123, socket.SOCK_DGRAM)
    except socket.gaierror as exc:
        res["lookup"] = exc.strerror or str(exc)
        return res
    request = b"\x23" + 47 * b"\x00"           # NTP v4, client mode
    for family, sockaddr in addrs:
        s = socket.socket(family, socket.SOCK_DGRAM)
        s.settimeout(NTP_TIMEOUT)
        try:
            s.connect(sockaddr)
            s.send(request)
            reply = s.recv(512)
            if len(reply) >= 48 and reply[0] & 0x07 == 4 and struct.unpack("!I", reply[40:44])[0]:
                res.update(ok=True, addr=sockaddr[0])
                return res
            res["tried"].append([sockaddr[0], "not an NTP answer"])
        except OSError as exc:
            res["tried"].append([sockaddr[0], _why(exc)])
        finally:
            s.close()
    return res


def main():
    checks = json.loads(sys.stdin.read())
    out = []
    for c in checks:
        started = time.monotonic()
        r = tcp(c["host"], int(c["port"])) if c["kind"] == "tcp" else ntp(c["host"])
        r["seconds"] = round(time.monotonic() - started, 1)
        out.append(r)
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
