"""SSH on hosts with the base role: one form only.

Port 22 from any address, keys only, passwords off. The base role checks the settings sshd
actually uses (sshd -T) and writes a drop-in only where one has drifted. It never touches any
authorized_keys file: the author's keys are neither removed, replaced nor reordered. fail2ban
stays as it is. A reload of sshd keeps every open session.
"""

from __future__ import annotations

from .facts import Facts
from .plan import Change
from .report import Report
from .system import Host, HostError

DROP_IN = "/etc/ssh/sshd_config.d/00-hostctl.conf"  # 00-: sshd keeps the first value it reads

# setting -> (accepted values as sshd -T prints them, value written when it drifted)
WANTED = {
    "passwordauthentication": (("no",), "PasswordAuthentication no"),
    "kbdinteractiveauthentication": (("no",), "KbdInteractiveAuthentication no"),
    "pubkeyauthentication": (("yes",), "PubkeyAuthentication yes"),
    "permitrootlogin": (("prohibit-password", "without-password", "forced-commands-only", "no"),
                        "PermitRootLogin prohibit-password"),
}

DROP_IN_TEXT = (
    "# Written by hostctl (base role). Keys only, passwords off; root logs in with a key.\n"
    "# Port 22 stays open from any address (firewall table inet hostctl). authorized_keys are never\n"
    "# changed by hostctl.\n"
    + "".join(line + "\n" for _, line in WANTED.values())
)


def drifted(facts: Facts) -> list[str]:
    out = []
    for key, (accepted, _) in WANTED.items():
        values = facts.sshd.get(key, [])
        if not values or values[0] not in accepted:
            out.append(f"{key} {values[0] if values else '(unset)'}")
    return out


def check(facts: Facts) -> Report:
    rep = Report()
    if not facts.sshd:
        rep.fail(f"sshd -T failed: {facts.sshd_error}")
        return rep
    on22 = any(p == 22 for _, p, _ in facts.listening)
    if not on22:
        other = sorted({f"{a}:{p}" for a, p, proc in facts.listening if "ssh" in proc})
        rep.question(f"nothing listens on port 22 (sshd: {', '.join(other) or 'not listening'}). The firewall "
                     "opens port 22 only: move sshd back to 22, or say which port the base role should open.")
    else:
        rep.ok("sshd listens on port 22")
    if facts.root_keys == 0:
        rep.fail("root has no authorized key: keys-only SSH would lock you out. hostctl never adds keys; "
                 "put yours in /root/.ssh/authorized_keys first")
    else:
        rep.ok(f"root has {facts.root_keys} authorized key(s); hostctl never changes them")
    d = drifted(facts)
    if d:
        rep.info(f"SSH settings to correct: {', '.join(d)}; apply writes {DROP_IN} and reloads sshd")
    else:
        rep.ok("SSH: keys only, passwords off")
    return rep


def changes(host: Host, facts: Facts) -> list[Change]:
    current = None
    if host.exists(DROP_IN):
        try:
            current = host.read_text(DROP_IN)
        except OSError:
            current = None
    d = drifted(facts)
    if not d and current in (None, DROP_IN_TEXT):
        return []

    def do() -> None:
        host.write_file(DROP_IN, DROP_IN_TEXT.encode(), 0o644, "SSH: keys only, passwords off")
        test = host.run(["/usr/sbin/sshd", "-t"])
        if not test.ok:
            if current is None:
                host.remove_file(DROP_IN, "sshd -t refused the drop-in")
            else:
                host.write_file(DROP_IN, current.encode(), 0o644, "restored: sshd -t refused the new drop-in")
            raise HostError(f"sshd -t refused the SSH settings; nothing was reloaded: {(test.err or test.out).strip()[-300:]}")
        host.change(["systemctl", "try-reload-or-restart", "ssh.service"], "reload sshd (open sessions stay)")

    why = ", ".join(d) if d else "drop-in differs from this version's"
    return [Change(f"SSH: write {DROP_IN} ({why}), test it with sshd -t, reload sshd", do,
                   detail=DROP_IN_TEXT.rstrip("\n"), restarts=("sshd (reload; open sessions stay)",))]
