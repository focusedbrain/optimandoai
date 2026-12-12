"""Send one alert mail. Run by hostctl as the user hostctl-alert, the message on stdin (JSON).

Its own user lets the firewall pass this process alone to the submission port, also on a host
whose roles block outgoing submission for everyone else. Standard library only.
TLS always: implicit TLS (465) or STARTTLS (587), certificate and host name verified, TLS 1.2 or
later; the login happens only inside TLS. On failure it prints the error class and the SMTP code,
never the password, and exits 1.
"""

import email.utils
import json
import smtplib
import ssl
import sys
from email.message import EmailMessage

TIMEOUT = 20


def main() -> int:
    m = json.loads(sys.stdin.read())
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
    try:
        if m["tls"] == "implicit":
            smtp = smtplib.SMTP_SSL(m["smtp_host"], m["smtp_port"], timeout=TIMEOUT, context=ctx)
        else:
            smtp = smtplib.SMTP(m["smtp_host"], m["smtp_port"], timeout=TIMEOUT)
        with smtp:
            smtp.ehlo()
            if m["tls"] == "starttls":
                if not smtp.has_extn("starttls"):
                    print("the provider offers no STARTTLS; nothing sent")
                    return 1
                smtp.starttls(context=ctx)
                smtp.ehlo()
            smtp.login(m["user"], m["password"])
            refused = smtp.send_message(msg, from_addr=m["from"], to_addrs=[m["to"]])
        if refused:
            print("the provider refused the receiving address")
            return 1
        return 0
    except smtplib.SMTPResponseException as exc:
        print(f"the provider answered {exc.smtp_code}")
    except (OSError, smtplib.SMTPException, ssl.SSLError) as exc:
        print(f"{type(exc).__name__} talking to {m['smtp_host']}")
    return 1


if __name__ == "__main__":
    sys.exit(main())
