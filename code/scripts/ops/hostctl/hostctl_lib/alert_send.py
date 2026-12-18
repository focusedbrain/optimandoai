"""Send one alert mail. Run by hostctl as the user hostctl-alert, the message on stdin (JSON).

Its own user lets the firewall pass this process alone to the submission port; no other user of
the host reaches a mail port. Standard library only.
TLS always: implicit TLS (465) or STARTTLS (587), certificate and host name verified, TLS 1.2 or
later; the login happens only inside TLS.

The steps are done one by one so that a failure names its step: name lookup, connect (each
address the system gives, in its order: IPv6 first when this host has IPv6 and the name has an
IPv6 address), greeting, TLS, login, sending. On failure it prints two lines, the failed step with
the address and port (and the provider's answer), then the usual cause in plain words, never the
password, and exits 1.
"""

from __future__ import annotations

import email.utils
import json
import smtplib
import socket
import ssl
import sys
from email.message import EmailMessage

CONNECT_TIMEOUT = 10
SMTP_TIMEOUT = 20
MAX_ADDRESSES = 4       # at most 4 x 10 s for the connect step: hostctl waits 120 s for the sender

BLOCKED = ("the port is blocked on the way out, most often by the server provider: many block 25, 465, 587 "
           "and 2525 for new servers until you ask them to unlock it. Less often: a wrong submission host or "
           "port in the inventory (alerts.smtp_host, alerts.smtp_port).")
CAUSES = {
    "name lookup": "this host cannot resolve the submission host: no DNS from this host, or a typo in "
                   "alerts.smtp_host in the inventory.",
    "timeout": BLOCKED,
    "refused": "the address answers, but not on this port, or a firewall on the way refuses it: check "
               "alerts.smtp_port in the inventory (587 with tls: starttls, 465 with tls: implicit).",
    "unreachable": "no route to that address (for example IPv6 without a route), or a firewall on the way "
                   "rejects it.",
    "greeting": "the connection was made, but no mail server greeted: something on the way intercepts mail "
                "ports, or the port is wrong.",
    "STARTTLS": "the server offers no STARTTLS on this port: port 465 needs tls: implicit in the inventory.",
    "TLS": "the TLS handshake failed: port and tls setting do not match (465: implicit, 587: starttls), or "
           "something on the way intercepts the connection.",
    "certificate": "the server's certificate does not match the submission host or is not trusted, or this "
                   "host's clock is wrong.",
    "login": "the provider refused the login: a wrong password; sending from an outside program (SMTP) not "
             "switched on at the provider (at some providers the switch is named POP3/IMAP); two-factor login "
             "on the mailbox (use an app password).",
    "sender": "the provider refused the sender: it differs from the login.",
    "recipient": "the provider refused the receiving address.",
    "message": "the provider refused the message: a sending limit or its spam filter.",
    "closed": "the connection was closed or timed out in the middle: the provider, or something on the way, "
              "ended it.",
}


class Failure(Exception):
    def __init__(self, step: str, detail: str, cause: str):
        super().__init__(f"{step} failed: {detail}")
        self.cause = cause


def _family(addr: str) -> str:
    return "IPv6" if ":" in addr else "IPv4"


def _reply(exc: smtplib.SMTPResponseException) -> str:
    text = exc.smtp_error.decode("utf-8", "replace") if isinstance(exc.smtp_error, bytes) else str(exc.smtp_error)
    return f"the provider answered {exc.smtp_code} {' '.join(text.split())[:120]}".rstrip()


def _connect(family: int, sockaddr: tuple, timeout: float) -> socket.socket:
    s = socket.socket(family, socket.SOCK_STREAM)
    try:
        s.settimeout(timeout)
        s.connect(sockaddr)
    except BaseException:
        s.close()
        raise
    return s


class _Connected(smtplib.SMTP):
    """smtplib on a socket already connected to one chosen address; the name stays the TLS name."""
    _presock: socket.socket

    def _get_socket(self, host, port, timeout):
        self._presock.settimeout(timeout)
        return self._presock


class _ConnectedTLS(smtplib.SMTP_SSL, _Connected):
    pass


def _make_smtp(implicit: bool, sock: socket.socket, ctx: ssl.SSLContext, name: str) -> smtplib.SMTP:
    smtp = _ConnectedTLS(timeout=SMTP_TIMEOUT, context=ctx) if implicit else _Connected(timeout=SMTP_TIMEOUT)
    smtp._presock = sock
    smtp._host = name            # smtplib verifies the certificate against _host
    return smtp


def connect(name: str, port: int, resolve=socket.getaddrinfo, opener=_connect) -> socket.socket:
    """The name lookup and the connect step: each address in the system's order until one answers."""
    try:
        infos = resolve(name, port, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP)
    except socket.gaierror as exc:
        raise Failure("name lookup", f"{name}: {exc.strerror or exc}", CAUSES["name lookup"]) from None
    addrs, seen = [], set()
    for family, _, _, _, sockaddr in infos:
        if sockaddr[0] not in seen:
            seen.add(sockaddr[0])
            addrs.append((family, sockaddr))
    if not addrs:
        raise Failure("name lookup", f"{name}: no address", CAUSES["name lookup"])
    tried = []
    for family, sockaddr in addrs[:MAX_ADDRESSES]:
        addr = sockaddr[0]
        try:
            return opener(family, sockaddr, CONNECT_TIMEOUT)
        except (TimeoutError, socket.timeout):
            tried.append((addr, f"no answer within {CONNECT_TIMEOUT} s", "timeout"))
        except ConnectionRefusedError:
            tried.append((addr, "refused", "refused"))
        except OSError as exc:
            tried.append((addr, exc.strerror or type(exc).__name__, "unreachable"))
    kinds = {k for _, _, k in tried}
    kind = "timeout" if "timeout" in kinds else "refused" if "refused" in kinds else "unreachable"
    v6 = "" if any(family == socket.AF_INET6 for family, _ in addrs) else " (the name has no IPv6 address)"
    more = f" ({len(addrs) - MAX_ADDRESSES} more not tried)" if len(addrs) > MAX_ADDRESSES else ""
    detail = f"{name} port {port}: " + "; ".join(f"{a} ({_family(a)}) {why}" for a, why, _ in tried) + v6 + more
    raise Failure("connect", detail, CAUSES[kind])


def deliver(m: dict, resolve=socket.getaddrinfo, opener=_connect, make_smtp=_make_smtp) -> None:
    """Send the message or raise Failure naming the step."""
    msg = EmailMessage()
    msg["From"] = f"hostctl {m['host']} <{m['from']}>"
    msg["To"] = m["to"]
    msg["Subject"] = m["subject"]
    msg["Date"] = email.utils.formatdate(localtime=False)
    msg["Message-ID"] = email.utils.make_msgid(domain=m["from"].rpartition("@")[2])
    msg["Auto-Submitted"] = "auto-generated"
    msg.set_content(m["body"], charset="utf-8", cte="quoted-printable")
    ctx = ssl.create_default_context()
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    name, port, implicit = m["smtp_host"], int(m["smtp_port"]), m["tls"] == "implicit"

    sock = connect(name, port, resolve, opener)
    where = f"{name} {sock.getpeername()[0]} port {port}"
    smtp = make_smtp(implicit, sock, ctx, name)
    step = "TLS" if implicit else "greeting"
    try:
        code, text = smtp.connect(name, port)       # implicit TLS: the handshake happens here
        step = "greeting"
        if code != 220:
            raise Failure("greeting", f"{where}: the server greeted with {code}", CAUSES["greeting"])
        smtp.ehlo()
        if not implicit:
            if not smtp.has_extn("starttls"):
                raise Failure("STARTTLS", f"{where}: not offered", CAUSES["STARTTLS"])
            step = "STARTTLS"
            smtp.starttls(context=ctx)
            smtp.ehlo()
        step = "login"
        smtp.login(m["user"], m["password"])
        step = "sending"
        smtp.send_message(msg, from_addr=m["from"], to_addrs=[m["to"]])
    except Failure:
        raise
    except ssl.SSLCertVerificationError as exc:
        raise Failure(step, f"{where}: certificate not accepted ({getattr(exc, 'verify_message', None) or exc})", CAUSES["certificate"]) from None
    except ssl.SSLError as exc:
        raise Failure(step, f"{where}: {getattr(exc, 'reason', None) or exc}", CAUSES["TLS"]) from None
    except smtplib.SMTPRecipientsRefused as exc:
        code, text = next(iter(exc.recipients.values()), (0, b""))
        reply = _reply(smtplib.SMTPResponseException(code, text))
        raise Failure("recipient", f"{where}: {reply}", CAUSES["recipient"]) from None
    except smtplib.SMTPSenderRefused as exc:
        raise Failure("sender", f"{where}: {_reply(exc)}", CAUSES["sender"]) from None
    except smtplib.SMTPDataError as exc:
        raise Failure("message", f"{where}: {_reply(exc)}", CAUSES["message"]) from None
    except smtplib.SMTPAuthenticationError as exc:
        raise Failure("login", f"{where}: {_reply(exc)}", CAUSES["login"]) from None
    except smtplib.SMTPNotSupportedError:
        raise Failure(step, f"{where}: the server offers no login on this port", CAUSES["login"]) from None
    except smtplib.SMTPResponseException as exc:
        raise Failure(step, f"{where}: {_reply(exc)}", CAUSES.get(step, CAUSES["closed"])) from None
    except (smtplib.SMTPServerDisconnected, OSError) as exc:
        raise Failure(step, f"{where}: {type(exc).__name__} {exc}".rstrip(), CAUSES["closed"]) from None
    finally:
        try:
            smtp.close()
        except OSError:
            pass


def main() -> int:
    m = json.loads(sys.stdin.read())
    try:
        deliver(m)
    except Failure as f:
        print(str(f))
        print(f"Usual cause: {f.cause}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
