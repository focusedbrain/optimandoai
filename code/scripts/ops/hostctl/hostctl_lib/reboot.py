"""Reboots of hosts with the base role. apt never reboots by itself.

hostctl-reboot.timer runs `hostctl reboot-if-required` in the host's reboot window (UTC). When an
update needs a reboot, the host reboots, at most once in 6 hours, after one alert naming the
reason. On the relay host the reboot also needs the key release on main to answer through the
tunnel, because the relay's data volume is unlocked from there after a boot. If it does not
answer, the reboot is withheld, a critical alert names the reason, and the health check tries
again every 30 minutes until it can reboot.

The same rule serves any other reboot on the host (`hostctl reboot-gate`, used by mail-edge's
health check): this rule used to be the relay mark of mail-edge (f97db6a9).
"""

from __future__ import annotations

from . import alerts, state
from .facts import REBOOT_REQUIRED
from .inventory import HostEntry, Inventory
from .system import Host

GAP_S = 6 * 3600
RETRY_S = 1800
PKGS_FILE = REBOOT_REQUIRED + ".pkgs"


def gate(host: Host, inv: Inventory, me: HostEntry) -> tuple[bool, str]:
    """(may reboot, reason)."""
    if "relay" not in me.roles:
        return True, "no relay role on this host: no key release needed"
    url = inv.key_release_url()
    if url is None:
        return False, "the inventory names no key release"
    try:
        status, body = host.http_get_json(url + "/adv", timeout=10)
    except (OSError, ValueError) as exc:
        return False, f"the key release on main does not answer through the tunnel ({type(exc).__name__})"
    if status == 200 and isinstance(body, dict) and "payload" in body:
        return True, "the key release on main answered through the tunnel"
    return False, f"the key release gave an unexpected answer (HTTP {status})"


def _why(host: Host) -> str:
    try:
        pkgs = sorted({l.strip() for l in host.read_text(PKGS_FILE).splitlines() if l.strip()})
    except OSError:
        pkgs = []
    return "updates need a reboot" + (f" ({', '.join(pkgs[:8])}{' ...' if len(pkgs) > 8 else ''})" if pkgs else "")


def reboot_if_required(host: Host, inv: Inventory, me: HostEntry) -> int:
    st = state.read(host)
    rb = st.setdefault("reboot", {})
    now = host.now()
    if not host.exists(REBOOT_REQUIRED):
        if rb.pop("withheld", None) is not None:
            state.write(host, st)
        return 0
    if now - rb.get("last", 0) < GAP_S:
        host.say("reboot required, but the last one was less than 6 hours ago; next window")
        return 0
    why = _why(host)
    allowed, detail = gate(host, inv, me)
    rb["attempt"] = now
    if not allowed:
        rb["withheld"] = {"since": rb.get("withheld", {}).get("since", now), "reason": f"{why}, but {detail}"}
        state.write(host, st)
        host.say(f"reboot withheld: {why}, but {detail}")
        return 1
    rb.pop("withheld", None)
    rb["last"] = now
    state.write(host, st)
    alerts.event(host, inv, me, "warning", "reboot", f"{me.name} reboots now: {why}; {detail}")
    host.change(["systemctl", "reboot"], "reboot")
    return 0


def withheld(host: Host) -> dict | None:
    return state.read(host).get("reboot", {}).get("withheld")


def retry_due(host: Host) -> bool:
    rb = state.read(host).get("reboot", {})
    return bool(rb.get("withheld")) and host.now() - rb.get("attempt", 0) >= RETRY_S
