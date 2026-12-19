"""Refused outbound traffic as a sensor: the health check reads the firewall's drop log and alerts.

On a healthy host nothing tries to reach anywhere the outbound rules do not allow, so the list is
empty. A program that suddenly does is the clearest cheap sign that someone is on the host, or
that a unit of the image was missed.

Every health run (each minute) reads the kernel log lines with the prefix hostctl-out-drop since
its last run (by journal cursor; the first run reads back 7 days), groups them by user and
destination (protocol, address, port), and alerts:
- a new user or a new destination at once;
- the same user and destination again at most once an hour, with what came since;
- in one mail per run, and at most 4 mails in a row, then one an hour (a scan of many
  destinations must not use up the alert mailbox's daily limit). A new user always goes out.
The first alert after the rule set was loaded says so: a missed unit of the image shows up there.

The log is limited to 6 lines a minute. The rule set also counts every refused packet (counter
out_dropped); what was refused but not logged is reported as such, without destination.

Traffic marked known and harmless in the inventory (known_drops) stays refused and is not
alerted. Apply writes that list to KNOWN_FILE, so it takes effect only through a plan.
"""

from __future__ import annotations

import json
import re
import time

from . import alerts, firewall, paths
from .inventory import HostEntry, Inventory, KnownDrop
from .state import read as read_json, write as write_json
from .system import Host

KNOWN_FILE = f"{paths.ETC}/known-drops.json"
STATE_FILE = f"{paths.STATE_DIR}/drops.json"
REPEAT_S = 3600            # the same user and destination: at most one alert an hour
FIRST_READ_S = 7 * 86400   # the first run reads back this far
BURST_MAILS = 4            # mails in a row before the hourly pace
REFILL_S = 3600
KEEP_S = 7 * 86400         # a quiet destination is forgotten after this; it is new again then
BOOT_ID = "/proc/sys/kernel/random/boot_id"
_FIELD = re.compile(r"\b([A-Z]+)=(\S*)")
_TCP_FLAGS = {"SYN", "ACK", "FIN", "RST", "PSH", "URG", "ECE", "CWR"}


# --- the known list, as apply writes it -------------------------------------------------------
def known_text(inv: Inventory, me: HostEntry) -> str | None:
    known = inv.known_drops_for(me.name)
    if not known:
        return None
    rows = [{"user": k.user, "proto": k.proto, "port": k.port, "to": k.to, "why": k.why} for k in known]
    return json.dumps(rows, indent=2, sort_keys=True) + "\n"


def known_lines(inv: Inventory, me: HostEntry) -> list[str]:
    return [f"  - {k.says()}" for k in inv.known_drops_for(me.name)]


def read_known(host: Host) -> tuple[list[KnownDrop], str | None]:
    """(the known list apply wrote, a problem reading it)."""
    if not host.exists(KNOWN_FILE):
        return [], None
    try:
        rows = json.loads(host.read_text(KNOWN_FILE))
        return [KnownDrop(user=r["user"], proto=r["proto"], why=r["why"], port=r.get("port"), to=r.get("to"))
                for r in rows], None
    except (OSError, ValueError, KeyError, TypeError) as e:
        return [], f"{KNOWN_FILE} is unreadable ({type(e).__name__}); every refused line is alerted"


# --- reading the log ----------------------------------------------------------------------------
def parse(message: str) -> dict | None:
    """One drop line: uid (None when not logged), proto, dst, port (None for ICMP), icmp type, and for
    TCP the source port and the flags."""
    at = message.find(firewall.DROP_LOG)
    if at < 0:
        return None
    text = message[at + len(firewall.DROP_LOG):].split("[", 1)[0]     # not the packet inside an ICMP error
    f = dict(_FIELD.findall(text))
    if "DST" not in f or "PROTO" not in f:
        return None
    proto = f["PROTO"].lower()
    port = int(f["DPT"]) if f.get("DPT", "").isdigit() else None
    d = {"uid": f.get("UID") or None, "proto": proto, "dst": f["DST"], "port": port,
         "icmp": f.get("TYPE") if proto.startswith("icmp") else None}
    if proto == "tcp":
        d["sport"] = int(f["SPT"]) if f.get("SPT", "").isdigit() else None
        d["flags"] = sorted(_TCP_FLAGS & set(text.split()))
    return d


def late_reply(d: dict, listening: list[int]) -> bool:
    """A late reply of a server on this host to a connection the firewall no longer tracks: from a
    listening TCP port, without SYN. The rule set drops these before the log (firewall.late_replies_rule);
    lines from before that rule are ignored here the same way. Never a connection this host opened."""
    return d["proto"] == "tcp" and d.get("sport") in listening and "SYN" not in d.get("flags", ["SYN"])


def _journal(host: Host, st: dict, now: float) -> tuple[list[tuple[float, dict]], str | None, str | None]:
    """(drops as (time, parsed), the new cursor, a problem)."""
    base = ["journalctl", "-o", "json", "--output-fields=MESSAGE", "--no-pager", "-q"]
    tries = []
    if st.get("cursor"):
        tries.append(f"--after-cursor={st['cursor']}")
    tries.append(f"--since=@{int(st.get('read_at') or now - FIRST_READ_S)}")
    r = None
    for where in tries:
        r = host.run([*base, where, "_TRANSPORT=kernel"], timeout=60)
        if r.ok:
            break
    if r is None or not r.ok:
        return [], st.get("cursor"), f"journalctl failed (exit {r.rc if r else '?'}): {(r.err or r.out).strip()[:200] if r else ''}"
    out, cursor = [], st.get("cursor")
    for line in r.out.splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        cursor = e.get("__CURSOR", cursor)
        msg = e.get("MESSAGE", "")
        if isinstance(msg, list):                 # journald gives bytes that are not UTF-8 as a list
            msg = bytes(b for b in msg if isinstance(b, int) and 0 <= b < 256).decode("utf-8", "replace")
        d = parse(msg) if isinstance(msg, str) else None
        if d:
            try:
                t = int(e.get("__REALTIME_TIMESTAMP", 0)) / 1e6
            except (TypeError, ValueError):
                t = now
            out.append((t or now, d))
    return out, cursor, None


def _user(host: Host, uid: str | None, cache: dict) -> str:
    if uid is None:
        return "?"
    if uid not in cache:
        r = host.run(["getent", "passwd", uid])
        cache[uid] = r.out.split(":", 1)[0] if r.ok and r.out else f"uid {uid}"
    return cache[uid]


def _key(d: dict) -> str:
    port = d["port"] if d["port"] is not None else (f"type {d['icmp']}" if d["icmp"] else "-")
    return f"{d['uid'] or '?'}|{d['proto']}|{d['dst']}|{port}"


def _utc(t: float, date: bool = True) -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S UTC" if date else "%H:%M:%S UTC", time.gmtime(t))


def _epoch(host: Host) -> str:
    """Changes whenever the counter starts again at 0: a boot, or a newly loaded rule set."""
    try:
        boot = host.read_text(BOOT_ID).strip()
    except OSError:
        boot = "?"
    try:
        loaded = str(int(host.mtime(firewall.RULES_FILE)))
    except OSError:
        loaded = "?"
    return f"{boot}:{loaded}"


# --- the run --------------------------------------------------------------------------------------
def check(host: Host, inv: Inventory, me: HostEntry, now: float) -> tuple[str, str] | None:
    """Reads, groups, alerts. Returns a health condition when the sensor itself cannot work."""
    st = read_json(host, STATE_FILE)
    if st.get("unreadable"):
        st = {}
    first_run = "read_at" not in st
    problems = []
    known, problem = read_known(host)
    if problem:
        problems.append(problem)
    drops, cursor, problem = _journal(host, st, now)
    if problem:
        problems.append(problem)
    else:
        st["cursor"], st["read_at"] = cursor, now

    groups: dict = st.setdefault("groups", {})
    names: dict = {}
    listening = firewall.listening_tcp_ports(inv, me)
    for t, d in drops:
        if late_reply(d, listening):
            continue
        user = _user(host, d["uid"], names)
        if any(k.matches(user, d["uid"] or "?", d["proto"], d["dst"], d["port"]) for k in known):
            continue
        g = groups.setdefault(_key(d), {"user": user, "uid": d["uid"], "proto": d["proto"], "dst": d["dst"],
                                        "port": d["port"], "icmp": d["icmp"], "first": t, "total": 0,
                                        "pending": 0, "alerted_at": None})
        g["total"] += 1
        g["last"] = max(g.get("last", t), t)
        if not g["pending"]:
            g["pending_first"] = t
        g["pending"] += 1
        g["pending_last"] = max(g.get("pending_last", t), t)

    # what the counter saw and the log did not (the log keeps at most 6 lines a minute)
    count, epoch = firewall.dropped_count(host), _epoch(host)
    un = st.setdefault("unlogged", {"pending": 0, "alerted_at": None})
    if count is None:
        if firewall.table_loaded(host):
            problems.append(f"the counter {firewall.DROP_COUNTER} cannot be read; refused packets beyond the log "
                            "limit go unseen")
    else:
        delta = count - st["counter"] if st.get("epoch") == epoch and count >= st.get("counter", 0) else count
        if first_run or "epoch" not in st:
            st["balance"] = 0                       # no baseline yet: the lines read back are older
        elif not problem:                           # without the log lines the difference means nothing
            st["balance"] = st.get("balance", 0) + delta - len(drops)
        st["counter"], st["epoch"] = count, epoch
        if st["balance"] > 0:                       # lines that arrive late make it negative for a while
            if not un["pending"]:
                un["pending_first"] = now
            un["pending"] += st["balance"]
            un["pending_last"] = now
            st["balance"] = 0

    _alert(host, inv, me, st, now)
    for k in [k for k, g in groups.items() if not g["pending"] and now - g.get("last", now) > KEEP_S]:
        groups.pop(k)
    write_json(host, st, STATE_FILE, "drop sensor state")
    return ("warning", "the outbound drop sensor: " + "; ".join(problems)) if problems else None


def _alert(host: Host, inv: Inventory, me: HostEntry, st: dict, now: float) -> None:
    groups, un = st["groups"], st["unlogged"]
    seen_users = set(st.setdefault("users_alerted", []))
    due = {k: g for k, g in groups.items()
           if g["pending"] and (g["alerted_at"] is None or now - g["alerted_at"] >= REPEAT_S)}
    un_due = un["pending"] > 0 and (un["alerted_at"] is None or now - un["alerted_at"] >= REPEAT_S)
    if not due and not un_due:
        return
    if now - st.get("failed_at", 0) < alerts.RETRY_S:
        return
    tokens = min(BURST_MAILS, st.get("tokens", BURST_MAILS) + (now - st.get("tokens_at", now)) / REFILL_S)
    st["tokens"], st["tokens_at"] = tokens, now
    new_user = any((g["uid"] or "?") not in seen_users for g in due.values())
    if tokens < 1 and not new_user:
        return                                      # held: goes out when the pace allows, nothing is lost

    try:
        loaded = host.mtime(firewall.RULES_FILE)
    except OSError:
        loaded = None
    first_after_load = loaded is not None and st.get("last_alert_at", 0) <= loaded
    subject, body = message(me, due, un if un_due else None, seen_users, first_after_load, loaded)
    ok, detail = alerts.send(host, inv, me, subject, body)
    if not ok:
        st["failed_at"] = now
        host.say(f"drop alert could not be sent ({detail.splitlines()[0] if detail else 'no detail'}); "
                 "tried again in 5 minutes")
        return
    st.pop("failed_at", None)
    st["tokens"] = max(0.0, tokens - 1)
    st["last_alert_at"] = now
    for g in due.values():
        g["alerted_at"], g["pending"] = now, 0
        seen_users.add(g["uid"] or "?")
    if un_due:
        un["alerted_at"], un["pending"] = now, 0
    st["users_alerted"] = sorted(seen_users)


def _dest(g: dict) -> str:
    where = f"{g['proto'].upper()} to {g['dst']}"
    if g["port"] is not None:
        return f"{where} port {g['port']}"
    return f"{where} (type {g['icmp']})" if g.get("icmp") else where


def message(me: HostEntry, due: dict, un: dict | None, seen_users: set, first_after_load: bool,
            loaded: float | None) -> tuple[str, str]:
    rows = sorted(due.values(), key=lambda g: (g["alerted_at"] is not None, -g["pending"]))
    lines = []
    for g in rows:
        who = f"user {g['user']}" + (f" (uid {g['uid']})" if g["uid"] and g["user"] != f"uid {g['uid']}" else "")
        if g["uid"] is None:
            who = "user unknown (logged before the rule set named the user)"
        new = ("new user" if (g["uid"] or "?") not in seen_users else
               "new destination" if g["alerted_at"] is None else "again, since the last alert")
        lines.append(f"  {who}: {_dest(g)}: {g['pending']} logged, first {_utc(g['pending_first'])}, "
                     f"last {_utc(g['pending_last'])} [{new}]")
    if un:
        lines.append(f"  not in the log: {un['pending']} more refused packets (the log keeps at most "
                     f"{firewall.DROP_LOG_RATE} lines a minute; counter {firewall.DROP_COUNTER}), between "
                     f"{_utc(un['pending_first'])} and {_utc(un['pending_last'])}; their users and destinations "
                     "are not known")
    head = rows[0] if rows else None
    what = f"{head['user']} -> {_dest(head)}" if head else "refused packets beyond the log limit"
    more = f" (+{len(rows) - 1} more)" if len(rows) > 1 else ""
    subject = f"[hostctl {me.short}] critical: outbound refused: {what}{more}"[:200]
    body = [f"{me.name} tried to send traffic that its outbound firewall rules do not allow. It was refused.", "",
            *lines, ""]
    if first_after_load:
        body += [f"This is the first such alert since the firewall rule set was loaded"
                 f"{f' ({_utc(loaded)})' if loaded else ''}. A program of the image that the outbound rules do not "
                 "allow shows up here too, for example a timer that runs once a day or once a week.", ""]
    body += [
        "If you do not know what sent it, treat it as a sign that someone may be on this host. Look now:",
        "  journalctl -k -g hostctl-out-drop      (every logged line)",
        "  ss -tupan; ps -fu USER                  (what runs as that user)",
        "  last -a; journalctl -u ssh --since -1d  (who logged in)",
        "",
        "If it is known and harmless, do not open the port. Mark it in the inventory under known_drops",
        "(user, proto, port, to, why). The next apply shows the list in its plan; the traffic stays",
        "refused and only its alert stops. If the program is not needed, switch it off instead.",
        "",
        f"Sent by {me.name} itself (hostctl health). The same user and destination alert again at most once an",
        "hour; a new user or destination at once.",
    ]
    return subject, "\n".join(body) + "\n"
