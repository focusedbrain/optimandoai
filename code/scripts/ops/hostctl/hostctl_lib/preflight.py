"""`hostctl preflight --host NAME`: what has to be in place outside this host before apply.

Read-only; it changes nothing on the host. It runs on a bare host right after the bootstrap line,
and apply runs it first. One line per item, [ok], [missing], [cannot check], [later] (needed
only once a role that is not built yet goes live) or [info] (not needed by this host's roles);
under every item that is not ok one or two plain sentences: what it means, who fixes it, and
what exactly to enter.

Reverse DNS matters only to hosts that send or receive mail (a mail role): elsewhere what it finds
is [info]. Only the PTR record is compared with the host name; whether the name has an AAAA record
for that address is not asked. A reverse zone whose own servers do not answer keeps the resolvers
waiting: reverse lookups wait REVERSE_TIMEOUT_S, and a timeout from resolvers that answered other
lookups in the same run counts as that, with the zone to give to the provider's support. At the end one summary:
"ready to run apply", or what to do first, longest first, because the server provider's answer
is usually the slowest part.

Every host: the name in public DNS, reverse DNS of each public address, outbound to the alert
submission port, the alert mailbox (what to have ready), outbound to the package mirrors, time
and the public resolvers. Hosts with a mail role in the inventory, built or not: inbound 25
(mail-in, checkable only from outside), outbound 25, SPF, DMARC and DKIM (mail-out), and the MX
of the domain. The mail domain is the host name's domain (out1.b3ap.com: b3ap.com).

Reachability is tested as the user the firewall lets through (probe.py): hostctl-alert for the
alert port once it exists, _apt for the mirrors, root otherwise. DNS is asked from the public
resolvers directly, as the name check does.
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
from dataclasses import dataclass, field
from types import SimpleNamespace

from . import alerts, base_checks, dns, firewall
from .facts import local_addresses
from .inventory import MAIL_ROLES, HostEntry, Inventory
from .report import Report
from .system import Host

TAGS = {"ok": "[ok]", "missing": "[missing]", "cannot check": "[cannot check]", "later": "[later]", "info": "[info]"}
WIDTH = 15
# how long a fix usually takes, and who does it; the summary orders by the first value
LEAD = {
    "zone": (4, "days: the server provider's support"),          # a broken reverse zone: always first
    "support": (3, "days: the server provider's support"),
    "panel": (2, "up to hours: you, in the server provider's panel"),
    "dns": (2, "up to hours: you, at your DNS provider"),
    "you": (1, "minutes: you"),
}
NTP_SERVER = "ntp.ubuntu.com"
REVERSE_TIMEOUT_S = 8.0       # resolvers give up on a dead zone after a few seconds and answer SERVFAIL
REVERSE_STOP_AFTER = 2        # two resolvers that time out on it are enough to tell
PORT25_TARGET = "gmail-smtp-in.l.google.com"   # a mail server that always listens on 25; connect only
DEFAULT_MIRRORS = (("archive.ubuntu.com", 80), ("security.ubuntu.com", 80))
BLOCK_SENTENCE = ("Server providers often block mail ports (25, 465, 587, 2525) for new servers until a request "
                  "is approved, and that can take days.")


@dataclass
class Item:
    status: str                 # ok | missing | cannot check | later | info
    text: str
    help: tuple = ()            # under an item that is not ok: what it means, who fixes it, what to enter
    lead: str = ""              # LEAD key
    todo: str = ""              # its line in the summary


@dataclass
class Result:
    items: list = field(default_factory=list)

    @property
    def missing(self) -> list:
        return [i for i in self.items if i.status == "missing"]


# --- probes ----------------------------------------------------------------------------------------
def probe(host: Host, user: str, checks: list[dict]) -> list[dict]:
    """Run probe.py as `user`; one result per check (see probe.py). A probe that did not run gives
    results with "error"."""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "probe.py")
    r = host.run_as(user, ["/usr/bin/python3", "-I", path], json.dumps(checks), timeout=150)
    try:
        out = json.loads(r.out) if r.ok else None
    except ValueError:
        out = None
    if not isinstance(out, list) or len(out) != len(checks):
        why = (r.err or r.out).strip().splitlines()[-1:] or [f"exit {r.rc}"]
        return [{"error": why[0][:200]} for _ in checks]
    return out


def _tried(res: dict) -> str:
    if res.get("error"):
        return f"the probe did not run ({res['error']})"
    if res.get("lookup"):
        return f"name lookup failed ({res['lookup']})"
    return "; ".join(f"{a} {why}" for a, why in res.get("tried", [])) or "no address"


def _user_exists(host: Host, user: str) -> bool:
    return host.run(["getent", "passwd", user]).ok


# --- every host --------------------------------------------------------------------------------------
def name_item(host: Host, me: HostEntry, addresses: set[str]) -> Item:
    rep = Report()
    base_checks.check_public_name(rep, host, me, SimpleNamespace(addresses=addresses))
    fails = [f.text for f in rep.findings if f.level == "FAIL"]
    if not fails:
        return Item("ok", rep.findings[-1].text.replace("this host is ", "the name points to this host: ", 1))
    if "no public resolver answered" in fails[0]:
        return Item("cannot check", f"the name: {fails[0]}",
                    ("This host does not reach the public resolvers; see the resolver line below.",), "panel")
    own = sorted(base_checks.global_addresses(addresses), key=lambda a: (":" in a, a))
    v4 = [a for a in own if ":" not in a]
    v6 = [a for a in own if ":" in a]
    enter = f"{me.name} A {', '.join(v4) or '(this host has no public IPv4 address)'}"
    if v6:
        enter += f"; AAAA {v6[0]} is optional, but if there is an AAAA record it must be this address"
    return Item("missing", "the name: " + "; ".join(fails),
                ("Without it check stops: hostctl changes nothing on a host whose name does not point to it.",
                 f"Who: you, at your DNS provider. Enter: {enter}."), "dns",
                f"DNS record of {me.name}" + (f" (A {', '.join(v4)})" if v4 else ""))


def resolvers_answering(host: Host, me: HostEntry) -> tuple[list[str], list[str]]:
    """(the public resolvers that answer this host, "server: why" of those that do not)."""
    answered, failed = [], []
    for server in dns.PUBLIC_RESOLVERS:
        try:
            dns.exchange(host, server, me.name, dns.A)
            answered.append(server)
        except dns.NoAnswer as e:
            failed.append(f"{server}: {e}")
    return answered, failed


def reverse_zone(addr: str) -> str:
    """The reverse zone to name to the provider, with its network: the /24 of an IPv4 address, the
    /64 of an IPv6 one (the provider's delegation may be larger; the network tells them which)."""
    ptr = ipaddress.ip_address(addr).reverse_pointer
    if ":" not in addr:
        return f"{ptr.split('.', 1)[1]} ({ipaddress.ip_network(addr + '/24', strict=False)})"
    return f"{ptr.split('.', 16)[16]} ({ipaddress.ip_network(addr + '/64', strict=False)})"


def reverse_items(host: Host, me: HostEntry, addresses: set[str], answering: list[str]) -> list[Item]:
    mail = any(r in me.roles for r in MAIL_ROLES)
    out = []
    for addr in sorted(base_checks.global_addresses(addresses), key=lambda a: (":" in a, a)):
        ptr = ipaddress.ip_address(addr).reverse_pointer
        r = dns.lookup(host, ptr, dns.PTR, timeout=REVERSE_TIMEOUT_S, stop_after_timeouts=REVERSE_STOP_AFTER)
        label = f"reverse DNS of {addr}"
        panel = (f"Who: you, in the server provider's panel (reverse DNS, rDNS or PTR of {addr}). Enter: {me.name}.",)
        dead = r.status == "servfail" or (r.status == "none" and set(r.timeouts) & set(answering))
        if r.status == "answer" and me.name in r.values:
            out.append(Item("ok", f"{label}: {me.name}"))
            continue
        if r.status == "answer" and r.values:
            item = Item("missing", f"{label}: {', '.join(sorted(r.values))}, not {me.name}",
                        ("Mail servers compare it with the host name; a mismatch looks like a forged sender.",
                         *panel), "panel", f"reverse DNS of {addr}: {me.name}")
        elif r.status in ("answer", "nxdomain"):
            item = Item("missing", f"{label}: no entry", ("Mail servers distrust a host without reverse DNS.", *panel),
                        "panel", f"reverse DNS of {addr}: {me.name}")
        elif dead:
            zone = reverse_zone(addr)
            how = ("" if r.status == "servfail" else
                   "the resolvers answer other names in this run, but not this one: ")
            item = Item("missing", f"{label}: the provider's reverse zone {zone} does not answer ({how}"
                                   f"{'; '.join(r.tried)})",
                        (f"Only the server provider can fix this: ask their support to repair the reverse zone {zone}, "
                         "whose name servers do not answer.",
                         f"An entry in the panel ({me.name}) shows only after that."), "zone",
                        f"ask the server provider's support to repair the reverse zone {zone} (its name servers do "
                        "not answer)")
        else:
            out.append(Item("cannot check", f"{label}: no public resolver answered ({'; '.join(r.tried)})"))
            continue
        if not mail:
            # not needed by this host: no mail role sends or receives mail here
            item = Item("info", f"{item.text} (not needed: this host has no mail role)",
                        (f"Needed only if a mail role is added to {me.name}; then: {item.todo}.",), item.lead, item.todo)
        out.append(item)
    if not out:
        out.append(Item("cannot check", "reverse DNS: this host has no public address"))
    return out


def alert_port_item(host: Host, inv: Inventory) -> Item:
    a = inv.alerts
    user = alerts.USER if _user_exists(host, alerts.USER) else "root"
    res = probe(host, user, [{"kind": "tcp", "host": a.smtp_host, "port": a.smtp_port}])[0]
    label = f"outbound to {a.smtp_host} port {a.smtp_port} (alert mail, as {user})"
    if res.get("ok"):
        return Item("ok", f"{label}: reachable ({res['addr']})")
    if res.get("error"):
        return Item("cannot check", f"{label}: {_tried(res)}")
    if res.get("lookup"):
        return Item("missing", f"{label}: {_tried(res)}",
                    (f"This host cannot look up {a.smtp_host}: check its DNS (resolvectl status) and alerts.smtp_host "
                     "in the inventory.",), "you", f"name lookup of {a.smtp_host} on this host")
    return Item("missing", f"{label}: no connection ({_tried(res)})",
                (f"{BLOCK_SENTENCE} Without it no alert leaves this host.",
                 f"Who: you, by a request to the server provider (one request may cover all your servers). "
                 f"Ask for: outbound TCP {a.smtp_port}."), "support",
                f"ask the server provider to unlock outbound TCP {a.smtp_port} (alert mail)")


def mailbox_item(host: Host, inv: Inventory) -> Item:
    if alerts.configured(host):
        return Item("ok", "the alert mailbox is set up on this host (hostctl alert-test sends a test alert)")
    return Item("cannot check", "the alert mailbox: apply asks for it; nothing can be checked before",
                ("Have ready: a new mailbox used only for alerts (never personal or business, never one that receives "
                 "password resets) with a neutral address; sending from outside programs (SMTP) allowed at "
                 f"{inv.alerts.smtp_host}; login and sender the same address; no two-factor login, or an app password.",
                 "And its password, and the address where you read mail every day (apply explains why)."), "you",
                "the alert mailbox and its password (apply asks for them)")


def _mirrors(host: Host) -> list[tuple[str, int]]:
    """(host, port) of the apt sources: deb822 URIs: lines and one-line deb lines."""
    texts = []
    for d in ("/etc/apt/sources.list.d",):
        try:
            names = host.listdir(d)
        except OSError:
            names = []
        for n in names:
            if n.endswith((".sources", ".list")):
                try:
                    texts.append(host.read_text(f"{d}/{n}"))
                except OSError:
                    pass
    try:
        texts.append(host.read_text("/etc/apt/sources.list"))
    except OSError:
        pass
    out = []
    for text in texts:
        for m in re.finditer(r"\b(https?)://([A-Za-z0-9.-]+)(?::(\d+))?", "\n".join(
                l for l in text.splitlines() if not l.lstrip().startswith("#"))):
            hp = (m.group(2).lower(), int(m.group(3) or (443 if m.group(1) == "https" else 80)))
            if hp not in out:
                out.append(hp)
    return out or list(DEFAULT_MIRRORS)


def network_items(host: Host, me: HostEntry, answering: list[str], failed: list[str]) -> list[Item]:
    items = []
    mirrors = _mirrors(host)
    user = "_apt" if _user_exists(host, "_apt") else "root"
    results = probe(host, user, [{"kind": "tcp", "host": h, "port": p} for h, p in mirrors])
    bad = [f"{h}:{p} {_tried(r)}" for (h, p), r in zip(mirrors, results) if not r.get("ok")]
    label = f"outbound to the package mirrors ({', '.join(f'{h}:{p}' for h, p in mirrors)}, as {user})"
    if not bad:
        items.append(Item("ok", f"{label}: reachable"))
    elif any(r.get("error") for r in results):
        items.append(Item("cannot check", f"{label}: {'; '.join(bad)}"))
    else:
        items.append(Item("missing", f"{label}: {'; '.join(bad)}",
                          ("Without it no security updates arrive.",
                           "Who: you, in the server provider's firewall (allow outbound TCP 80 and 443); if it is "
                           "open there, the provider's support."), "panel", "outbound TCP 80 and 443 to the package mirrors"))
    res = probe(host, "root", [{"kind": "ntp", "host": NTP_SERVER}])[0]
    label = f"time: an NTP answer from {NTP_SERVER} (UDP 123)"
    if res.get("ok"):
        items.append(Item("ok", f"{label}: yes ({res['addr']})"))
    elif res.get("error"):
        items.append(Item("cannot check", f"{label}: {_tried(res)}"))
    else:
        items.append(Item("missing", f"{label}: no ({_tried(res)})",
                          ("Without it the clock drifts, and TLS and the alerts fail.",
                           "Who: you, in the server provider's firewall: allow outbound UDP 123 (and TCP 4460 for "
                           "NTS)."), "panel", "outbound UDP 123 (time)"))
    answered = answering
    label = "the public resolvers of the name check (UDP and TCP 53)"
    detail = (f"{', '.join(answered)} answer" if answered else "none answers") + (f"; {'; '.join(failed)}" if failed else "")
    if answered:
        items.append(Item("ok", f"{label}: {detail}"))
    else:
        items.append(Item("missing", f"{label}: {detail}",
                          ("hostctl's name check asks them directly; without them check stops.",
                           "Who: you, in the server provider's firewall: allow outbound UDP and TCP 53."), "panel",
                          "outbound UDP and TCP 53 (DNS)"))
    return items


# --- mail roles -----------------------------------------------------------------------------------------
def domain_of(me: HostEntry) -> str:
    return me.name.split(".", 1)[1]


def _spf_networks(record: str) -> list:
    nets = []
    for token in record.split()[1:]:
        qualifier = token[0] if token[0] in "+-~?" else "+"
        mech = token.lstrip("+-~?").lower()
        if qualifier == "+" and mech.startswith(("ip4:", "ip6:")):
            try:
                nets.append(ipaddress.ip_network(mech[4:], strict=False))
            except ValueError:
                pass
    return nets


def mail_out_items(host: Host, me: HostEntry, addresses: set[str]) -> list[Item]:
    items = []
    domain = domain_of(me)
    own = sorted(base_checks.global_addresses(addresses), key=lambda a: (":" in a, a))
    # outbound 25
    label = f"outbound TCP 25 (mail to other servers, as root, to {PORT25_TARGET})"
    if firewall.table_loaded(host):
        items.append(Item("cannot check", f"{label}: hostctl's firewall opens outbound 25 only with the mail-out role",
                          ("preflight checks it on a host before its first apply; on this host the provider's "
                           "confirmation that outbound 25 is unlocked is the answer until the role is built.",), "support",
                          "the server provider's confirmation that outbound TCP 25 is unlocked"))
    else:
        res = probe(host, "root", [{"kind": "tcp", "host": PORT25_TARGET, "port": 25}])[0]
        if res.get("ok"):
            items.append(Item("ok", f"{label}: reachable ({res['addr']})"))
        elif res.get("error"):
            items.append(Item("cannot check", f"{label}: {_tried(res)}"))
        else:
            items.append(Item("missing", f"{label}: no connection ({_tried(res)})",
                              (BLOCK_SENTENCE, "Who: you, by a request to the server provider. Ask for: outbound "
                               "TCP 25 for this server."), "support",
                              f"ask the server provider to unlock outbound TCP 25 for {me.name}"))
    # SPF
    r = dns.lookup(host, domain, dns.TXT)
    spf = [v for v in r.values if v.lower().startswith("v=spf1")]
    mechanisms = " ".join(f"ip{6 if ':' in a else 4}:{a}" for a in own)
    if not own:
        items.append(Item("cannot check", f"SPF of {domain}: this host has no public address to look for"))
    elif r.status in ("servfail", "none"):
        items.append(Item("cannot check", f"SPF of {domain}: no answer ({'; '.join(r.tried)})"))
    elif not spf:
        items.append(Item("missing", f"SPF of {domain}: no SPF record",
                          ("Without it receiving servers cannot tell this host may send for the domain.",
                           f'Who: you, at your DNS provider. Enter: {domain} TXT "v=spf1 {mechanisms} -all" (add '
                           "entries for anyone else who sends for the domain)."), "dns", f"SPF of {domain}: {mechanisms}"))
    else:
        nets = _spf_networks(spf[0])
        uncovered = [a for a in own if not any(ipaddress.ip_address(a) in n for n in nets)]
        if uncovered:
            add = " ".join(f"ip{6 if ':' in a else 4}:{a}" for a in uncovered)
            items.append(Item("missing", f"SPF of {domain} does not list {', '.join(uncovered)}: {spf[0]}",
                              ("Only ip4: and ip6: entries are checked; a:, mx: and include: are not followed.",
                               f"Who: you, at your DNS provider. Enter in that TXT record, before the all at the end: "
                               f"{add}."), "dns", f"SPF of {domain}: add {add}"))
        else:
            items.append(Item("ok", f"SPF of {domain} allows {', '.join(own)}"))
    # DMARC
    r = dns.lookup(host, f"_dmarc.{domain}", dns.TXT)
    dmarc = [v for v in r.values if v.replace(" ", "").lower().startswith("v=dmarc1")]
    if r.status in ("servfail", "none"):
        items.append(Item("cannot check", f"DMARC of {domain}: no answer ({'; '.join(r.tried)})"))
    elif dmarc:
        items.append(Item("ok", f"DMARC of {domain}: {dmarc[0]}"))
    else:
        items.append(Item("missing", f"DMARC of {domain}: no record",
                          ("Large mail providers expect it from domains that send mail.",
                           f'Who: you, at your DNS provider. Enter: _dmarc.{domain} TXT "v=DMARC1; p=none" to start; '
                           f"tighten it to p=quarantine once mail from {me.name} is signed."), "dns",
                          f"DMARC of {domain}: _dmarc.{domain} TXT \"v=DMARC1; p=none\""))
    items.append(Item("later", "DKIM: comes with the mail-out role (it creates the key and prints the DNS record to "
                               "enter)"))
    return items


def mail_in_items(host: Host, me: HostEntry) -> list[Item]:
    return [Item("cannot check", "inbound TCP 25 from outside: not checkable from this host itself",
                 ("It answers only once the mail-in role listens on port 25 and opens it in the firewall; then, "
                  f"from your own computer: Test-NetConnection {me.name} -Port 25 (Windows) or nc -vz {me.name} 25.",
                  f"Until then, the server provider's confirmation that inbound TCP 25 to {me.name} is unlocked."),
                 "support", f"the server provider's confirmation that inbound TCP 25 to {me.name} is unlocked")]


def mx_item(host: Host, inv: Inventory, me: HostEntry) -> Item:
    domain = domain_of(me)
    target = next((h.name for h in inv.with_role("mail-in") if domain_of(h) == domain), None)
    r = dns.lookup(host, domain, dns.MX)
    if r.status in ("servfail", "none"):
        return Item("cannot check", f"MX of {domain}: no answer ({'; '.join(r.tried)})")
    now = ", ".join(f"{p} {n}" for p, n in sorted(r.values)) or "none"
    if target is None:
        return Item("ok", f"MX of {domain}: {now} (no mail-in host for {domain} in the inventory)")
    if {n for _, n in r.values} == {target}:
        return Item("ok", f"MX of {domain}: {now}")
    return Item("later", f"MX of {domain}: now {now}; when {target} goes live it has to be {domain} MX 10 {target}",
                (f"Who: you, at your DNS provider, once the mail-in role on {target} accepts mail: replace the MX "
                 f"record(s) with {domain} MX 10 {target}.",
                 "Not before: mail would go to a host that does not accept it yet."), "dns",
                f"MX of {domain}: 10 {target}, when {target} goes live")


# --- the whole run ------------------------------------------------------------------------------------
def relay_items(host: Host, inv: Inventory, me: HostEntry) -> list[Item]:
    """The relay role: its public name (switched last) and what the provider's firewall lets in."""
    from .relay import dns_points_here
    name = inv.relay.name
    here, why = dns_points_here(host, inv, me)
    out = [Item("ok", f"{name} points to this host ({why})") if here else
           Item("later", f"{name}: {why}",
                (f"The switch, after the relay runs here: at your DNS provider set the A record of {name} to "
                 f"{me.ipv4} (Cloudflare: DNS only, not proxied), then run apply here again for the certificate.",),
                "dns", f"the DNS switch of {name}: A {me.ipv4}, DNS only (after the relay runs here)")]
    t = inv.tunnel
    out.append(Item("cannot check", "inbound TCP 80 and 443 from anywhere, and UDP "
                    f"{t.udp_port} from main only, in the provider's firewall",
                    ("Only something outside this host can test them: Let's Encrypt (port 80) at the certificate "
                     "step, the clients (443), main's tunnel (the next out1 run shows whether main connected).",),
                    "panel", f"provider firewall of {me.short}: inbound TCP 80, 443 from anywhere; UDP {t.udp_port} "
                             "from main's IPv4 only"))
    return out


def main_link_items(host: Host, inv: Inventory, me: HostEntry) -> list[Item]:
    t = inv.tunnel
    relay = inv.host(t.server)
    return [
        Item("ok", f"{me.name}: the name is not checked (main is reached through Cloudflare; its address is not "
                   "published)"),
        alert_port_item(host, inv),
        mailbox_item(host, inv),
        Item("cannot check", f"Plesk firewall: incoming TCP {inv.key_release_port} and ICMP from {t.server_address} "
                             f"(the tunnel); outgoing UDP to {relay.ipv4} port {t.udp_port} if it filters outgoing",
             ("Plesk's firewall belongs to Plesk; hostctl never changes it. The relay host's next run shows whether "
              "the key release answers through the tunnel.",),
             "you", f"Plesk firewall on {me.short}: allow TCP {inv.key_release_port} and ICMP from {t.server_address}"),
    ]


def collect(host: Host, inv: Inventory, me: HostEntry) -> Result:
    if "main-link" in me.roles:
        return Result(main_link_items(host, inv, me))
    addresses = local_addresses(host)
    answering, failed = resolvers_answering(host, me)     # first: the reverse lookups need it
    res = Result()
    res.items.append(name_item(host, me, addresses))
    res.items += reverse_items(host, me, addresses, answering)
    res.items.append(alert_port_item(host, inv))
    res.items.append(mailbox_item(host, inv))
    res.items += network_items(host, me, answering, failed)
    if "mail-in" in me.roles:
        res.items += mail_in_items(host, me)
    if "mail-out" in me.roles:
        res.items += mail_out_items(host, me, addresses)
    if any(r in me.roles for r in ("mail-in", "mail-out")):
        res.items.append(mx_item(host, inv, me))
    if "relay" in me.roles and inv.relay is not None:
        res.items += relay_items(host, inv, me)
    return res


def _by_lead(items: list) -> list:
    return sorted(items, key=lambda i: -LEAD.get(i.lead, (0, ""))[0])


def lines(res: Result, me: HostEntry) -> list[str]:
    out = [f"--- preflight for {me.name}: what has to be in place outside this host (read-only; nothing is changed)"]
    for i in res.items:
        out.append(f"{TAGS[i.status]:<{WIDTH}}{i.text}")
        if i.status != "ok":
            out += [f"{'':<{WIDTH}}{h}" for h in i.help]
    out.append(f"--- preflight summary for {me.name}")
    if res.missing:
        out.append("to do first, longest first (the server provider's answer is usually the slowest part):")
        for n, i in enumerate(_by_lead(res.missing), 1):
            out.append(f"  {n}. {i.todo or i.text} ({LEAD.get(i.lead, (0, 'you'))[1]})")
    else:
        out.append("ready to run apply")
    unchecked = [i for i in res.items if i.status == "cannot check"]
    if unchecked:
        out.append("check these yourself, they cannot be checked from here:")
        out += [f"  - {i.todo or i.text}" for i in _by_lead(unchecked)]
    later = [i for i in res.items if i.status == "later"]
    if later:
        out.append("later, when that role goes live:")
        out += [f"  - {i.todo or i.text}" for i in later]
    info = [i for i in res.items if i.status == "info"]
    if info:
        out.append("not needed by this host's roles (only if a mail role is added):")
        out += [f"  - {i.todo or i.text}" for i in _by_lead(info)]
    return out


def run(host: Host, inv: Inventory, me: HostEntry) -> Result:
    res = collect(host, inv, me)
    for line in lines(res, me):
        host.say(line)
    return res
