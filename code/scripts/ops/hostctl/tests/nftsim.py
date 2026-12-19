"""A small evaluator for the output chain hostctl renders, for the tests: which packet the rules
let out. It knows only the expressions hostctl writes and refuses anything else, so a rule it
cannot read fails the test instead of being skipped. It does not replace nft -c on a host."""

from __future__ import annotations

import shlex


def chain(text: str, name: str) -> tuple[str, list[list[str]]]:
    """(policy, rules as token lists) of one chain of the rendered rule set."""
    lines = text.splitlines()
    start = lines.index(f"\tchain {name} {{")
    policy, rules = "", []
    for line in lines[start + 1:]:
        if line == "\t}":
            break
        line = line.strip()
        if line.startswith("type filter hook"):
            policy = line.rstrip(";").rsplit("policy ", 1)[1]
            continue
        rules.append(shlex.split(line.replace(",", " , ")))
    return policy, rules


def _take_set(tokens: list[str], i: int) -> tuple[set[str], int]:
    if tokens[i] != "{":
        return {tokens[i]}, i + 1
    out, i = set(), i + 1
    while tokens[i] != "}":
        if tokens[i] != ",":
            out.add(tokens[i])
        i += 1
    return out, i + 1


def _matches(tokens: list[str], p: dict) -> str | None:
    """The verdict of one rule for packet p, or None when the rule does not match or has none."""
    i = 0
    while i < len(tokens):
        t = tokens[i]
        if t in ("oif", "iif"):
            if p.get(t, "eth0") != tokens[i + 1]:
                return None
            i += 2
        elif t == "ct" and tokens[i + 1] == "state":
            if tokens[i + 2] == "{":
                states, i = _take_set(tokens, i + 2)
            else:
                states, i = {tokens[i + 2]}, i + 3      # ct state a,b: a comma list without braces
                while i < len(tokens) and tokens[i] == ",":
                    states.add(tokens[i + 1])
                    i += 2
            if p.get("state", "new") not in states:
                return None
        elif t == "tcp" and tokens[i + 1] == "flags":    # tcp flags & (a|b|c) != x
            if tokens[i + 2] != "&" or tokens[i + 4] not in ("==", "!="):
                raise ValueError(f"nftsim does not know {' '.join(tokens)}")
            mask = set(tokens[i + 3].strip("()").split("|"))
            want = set(tokens[i + 5].split("|"))
            flags = p.get("flags", {"syn"}) if p["proto"] == "tcp" else None
            if flags is None:
                return None
            same = (set(flags) & mask) == want
            if same != (tokens[i + 4] == "=="):
                return None
            i += 6
        elif t == "meta" and tokens[i + 1] == "skuid":
            want = tokens[i + 2]
            user = p.get("user")
            if not (user == want or (want == "0" and user == "root")):
                return None
            i += 3
        elif t == "meta" and tokens[i + 1] == "l4proto":
            protos, i = _take_set(tokens, i + 2)
            if p["proto"] not in protos:
                return None
        elif t == "th" and tokens[i + 1] == "dport":
            ports, i = _take_set(tokens, i + 2)
            if str(p.get("dport")) not in ports:
                return None
        elif t in ("tcp", "udp") and tokens[i + 1] in ("dport", "sport"):
            ports, j = _take_set(tokens, i + 2)
            if p["proto"] != t or str(p.get(tokens[i + 1])) not in ports:
                return None
            i = j
        elif t in ("ip", "ip6") and tokens[i + 1] in ("daddr", "saddr"):
            addrs, j = _take_set(tokens, i + 2)
            if p.get("family", 4) != (4 if t == "ip" else 6) or p.get(tokens[i + 1]) not in addrs:
                return None
            i = j
        elif t in ("icmp", "icmpv6") and tokens[i + 1] == "type":
            types, j = _take_set(tokens, i + 2)
            if p["proto"] != t or p.get("icmp") not in types:
                return None
            i = j
        elif t == "limit":          # limit rate N/unit [burst N packets]: a rate limit, matches here
            i += 6 if i + 3 < len(tokens) and tokens[i + 3] == "burst" else 3
        elif t == "log":            # log prefix "..." level info [flags skuid]: no verdict
            i += 1
            while i < len(tokens) and tokens[i] in ("prefix", "level", "flags"):
                i += 2
        elif t == "counter" and tokens[i + 1] == "name":    # a named counter: counts, no verdict
            i += 3
        elif t == "comment":
            i += 2
        elif t in ("accept", "drop"):
            return t
        elif t == "reject":
            return "reject"
        else:
            raise ValueError(f"nftsim does not know {t!r} in {' '.join(tokens)}")
    return None


def verdict(text: str, name: str, **packet) -> str:
    policy, rules = chain(text, name)
    for tokens in rules:
        v = _matches(tokens, packet)
        if v:
            return v
    return policy
