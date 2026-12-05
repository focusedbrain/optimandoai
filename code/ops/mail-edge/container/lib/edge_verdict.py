"""Turn an rspamd scan result into the sidecar findings and the SMTP decision.

Decision rules (config keys in brackets):

1. DMARC p=reject failure (symbol DMARC_POLICY_REJECT) -> reject, unless the
   message carries a trusted ARC chain.
2. Effective score >= reject threshold [REJECT_SCORE] -> reject.
   With a trusted ARC chain the effective score excludes the scores of the
   SPF and DMARC failure symbols, so a trusted forwarder is never rejected
   for an SPF or DMARC failure. Every other symbol still counts.
   Exception: when the only symbols with a positive score are the free
   blocklists (UCEPROTECT L1, PSBL), the message is accepted whatever the
   score. Those lists add to the score but never reject on their own.
3. Otherwise accept. The full result, including any SPF or DMARC failure
   and the ARC override, is recorded in the sidecar.

A trusted ARC chain: rspamd validated the whole chain (ARC_ALLOW), and the
seal with the highest instance number (the hop that handed the message to
us) was made by a domain on the trusted-forwarder list [TRUSTED_ARC_SEALERS],
with cv=pass, or cv=none on instance 1.
"""

from __future__ import annotations

import email
import email.policy
import re
from dataclasses import dataclass

from edge_rspamd_feeds import FEED_SYMBOLS

# rspamd symbol names (rspamd 4.x).
SPF_SYMBOLS = {
    "R_SPF_ALLOW": "pass",
    "R_SPF_FAIL": "fail",
    "R_SPF_SOFTFAIL": "softfail",
    "R_SPF_NEUTRAL": "neutral",
    "R_SPF_DNSFAIL": "temperror",
    "R_SPF_PERMFAIL": "permerror",
    "R_SPF_NA": "none",
}
DKIM_SYMBOLS = {
    "R_DKIM_ALLOW": "pass",
    "R_DKIM_REJECT": "fail",
    "R_DKIM_TEMPFAIL": "temperror",
    "R_DKIM_PERMFAIL": "permerror",
    "R_DKIM_NA": "none",
}
DMARC_SYMBOLS = {
    "DMARC_POLICY_ALLOW": "pass",
    "DMARC_POLICY_ALLOW_WITH_FAILURES": "pass",
    "DMARC_POLICY_REJECT": "fail",
    "DMARC_POLICY_QUARANTINE": "fail",
    "DMARC_POLICY_SOFTFAIL": "fail",
    "DMARC_BAD_POLICY": "permerror",
    "DMARC_DNSFAIL": "temperror",
    "DMARC_NA": "none",
}
ARC_SYMBOLS = {
    "ARC_ALLOW": "pass",
    "ARC_REJECT": "fail",
    "ARC_INVALID": "fail",
    "ARC_DNSFAIL": "temperror",
    "ARC_NA": "none",
}
DKIM_TRACE_MARKS = {"+": "pass", "-": "fail", "?": "temperror", "~": "permerror"}

# Symbols whose score a trusted ARC chain removes from the decision.
AUTH_FAILURE_SYMBOLS = (
    "R_SPF_FAIL",
    "R_SPF_SOFTFAIL",
    "R_SPF_NEUTRAL",
    "R_SPF_PERMFAIL",
    "DMARC_POLICY_REJECT",
    "DMARC_POLICY_QUARANTINE",
    "DMARC_POLICY_SOFTFAIL",
)


def _first(symbols: dict, table: dict) -> tuple[str, str, list]:
    for name, result in table.items():
        if name in symbols:
            return name, result, list(symbols[name].get("options") or [])
    return "", "none", []


def parse_tags(value: str) -> dict[str, str]:
    tags: dict[str, str] = {}
    for part in value.split(";"):
        if "=" in part:
            key, val = part.split("=", 1)
            tags[key.strip().lower()] = re.sub(r"\s+", "", val)
    return tags


def arc_chain(fields: list[tuple[str, str]]) -> dict:
    """Record every ARC set as found in the original header section."""
    seals = []
    aar = []
    ams = []
    for name, value in fields:
        lname = name.lower()
        if lname == "arc-seal":
            tags = parse_tags(value)
            seals.append({
                "i": _int_or_none(tags.get("i")),
                "d": tags.get("d", "").lower(),
                "s": tags.get("s", ""),
                "cv": tags.get("cv", "").lower(),
                "a": tags.get("a", ""),
            })
        elif lname == "arc-message-signature":
            tags = parse_tags(value)
            ams.append({"i": _int_or_none(tags.get("i")), "d": tags.get("d", "").lower(), "s": tags.get("s", "")})
        elif lname == "arc-authentication-results":
            match = re.match(r"\s*i\s*=\s*(\d+)\s*;?\s*(.*)$", value, re.S)
            aar.append({"i": int(match.group(1)) if match else None, "value": match.group(2) if match else value})
    seals.sort(key=lambda s: s["i"] or 0)
    return {"seals": seals, "message_signatures": ams, "authentication_results": aar}


def _int_or_none(text: str | None) -> int | None:
    try:
        return int(text) if text is not None else None
    except ValueError:
        return None


def trusted_sealer(chain: dict, arc_result: str, trusted: list[str]) -> str | None:
    if arc_result != "pass" or not chain["seals"]:
        return None
    latest = chain["seals"][-1]
    if latest["i"] is None or latest["d"] not in {d.lower() for d in trusted}:
        return None
    if latest["cv"] == "pass" or (latest["cv"] == "none" and latest["i"] == 1):
        return latest["d"]
    return None


def auth_findings(result: dict, fields: list[tuple[str, str]], mail_from: str, helo: str, trusted: list[str]) -> dict:
    symbols = result.get("symbols") or {}
    spf_sym, spf, spf_opts = _first(symbols, SPF_SYMBOLS)
    dkim_sym, dkim, dkim_opts = _first(symbols, DKIM_SYMBOLS)
    dmarc_sym, dmarc, dmarc_opts = _first(symbols, DMARC_SYMBOLS)
    arc_sym, arc, arc_opts = _first(symbols, ARC_SYMBOLS)

    signatures = []
    for opt in (symbols.get("DKIM_TRACE") or {}).get("options") or []:
        domain, _, mark = str(opt).rpartition(":")
        signatures.append({"domain": domain.lower(), "result": DKIM_TRACE_MARKS.get(mark, "unknown")})

    from_domains = [v for n, v in fields if n.lower() == "from"]
    chain = arc_chain(fields)
    sealer = trusted_sealer(chain, arc, trusted)
    return {
        "spf": {
            "result": spf,
            "symbol": spf_sym,
            "options": spf_opts,
            "mail_from_domain": mail_from.rpartition("@")[2].lower() if "@" in mail_from else "",
            "helo": helo,
        },
        "dkim": {"result": dkim, "symbol": dkim_sym, "options": dkim_opts, "signatures": signatures},
        "dmarc": {
            "result": dmarc,
            "symbol": dmarc_sym,
            "options": dmarc_opts,
            "policy_reject_failed": "DMARC_POLICY_REJECT" in symbols,
            "header_from_count": len(from_domains),
        },
        "arc": {
            "result": arc,
            "symbol": arc_sym,
            "options": arc_opts,
            "chain": chain,
            "trusted_sealer": sealer,
        },
    }


def authentication_results(result: dict) -> str | None:
    """The Authentication-Results value rspamd computed, if it returned one."""
    headers = ((result.get("milter") or {}).get("add_headers")) or {}
    value = headers.get("Authentication-Results")
    if isinstance(value, list) and value:
        value = value[0]
    if isinstance(value, dict):
        value = value.get("value")
    return value if isinstance(value, str) else None


@dataclass
class Decision:
    accept: bool
    reply: str
    reason: str
    score: float
    effective_score: float
    override: dict | None


def decide(result: dict, auth: dict, reject_score: float) -> Decision:
    symbols = result.get("symbols") or {}
    score = float(result.get("score") or 0.0)
    sealer = auth["arc"]["trusted_sealer"]
    override = None
    effective = score
    if sealer:
        removed = {name: float(symbols[name].get("score") or 0.0) for name in AUTH_FAILURE_SYMBOLS if name in symbols}
        if removed:
            effective = score - sum(removed.values())
            override = {"trusted_sealer": sealer, "removed_symbol_scores": removed}

    if auth["dmarc"]["policy_reject_failed"] and not sealer:
        return Decision(False, "550 5.7.1 Rejected by the sender domain's DMARC policy", "dmarc_reject", score, effective, None)
    if effective >= reject_score:
        cancelled = set(override["removed_symbol_scores"]) if override else set()
        evidence = {name for name, data in symbols.items()
                    if float(data.get("score") or 0.0) > 0 and name not in cancelled}
        if evidence and evidence <= FEED_SYMBOLS:
            # Free blocklists add to the score but never reject on their own.
            return Decision(True, "", "blocklist_only", score, effective, override)
        return Decision(False, "550 5.7.1 Message rejected as spam", "score", score, effective, override)
    return Decision(True, "", "accepted", score, effective, override)


def symbol_list(result: dict) -> list[dict]:
    out = []
    for name, data in sorted((result.get("symbols") or {}).items()):
        out.append({"name": name, "score": data.get("score"), "options": list(data.get("options") or [])})
    return out


# ---------------------------------------------------------------- bounce marking


def _bounce_token(address: str, primary: str, localpart: str, delimiter: str) -> str | None:
    local, _, domain = address.rpartition("@")
    if domain.lower() != primary:
        return None
    if local.lower() == localpart.lower():
        return ""
    prefix = (localpart + delimiter).lower()
    if delimiter and local.lower().startswith(prefix):
        return local[len(prefix):]
    return None


def classify(original: bytes, mail_from: str, rcpts: list[str], fields: list[tuple[str, str]],
             primary: str, bounce_localpart: str, delimiter: str) -> tuple[str, dict | None]:
    tokens = {}
    for rcpt in rcpts:
        token = _bounce_token(rcpt, primary, bounce_localpart, delimiter)
        if token is not None:
            tokens[rcpt] = token
    ctype = ""
    for name, value in fields:
        if name.lower() == "content-type":
            ctype = value.lower()
            break
    report_type = ""
    match = re.search(r'report-type\s*=\s*"?([a-z0-9-]+)', ctype)
    if ctype.startswith("multipart/report") and match:
        report_type = match.group(1)

    if not tokens:
        if report_type == "feedback-report":
            return "feedback_report", {"bounce_recipients": [], "verp_tokens": [], "null_sender": mail_from == ""}
        return "message", None

    info: dict = {
        "bounce_recipients": sorted(tokens),
        "verp_tokens": sorted({t for t in tokens.values() if t}),
        "null_sender": mail_from == "",
        "report_type": report_type or None,
    }
    if report_type == "feedback-report":
        return "feedback_report", info
    if report_type != "delivery-status":
        return "bounce_address_other", info
    dsn = _parse_dsn(original)
    info.update(dsn)
    actions = {r.get("action", "").lower() for r in dsn.get("dsn_recipients", [])}
    if actions and actions <= {"delayed"}:
        return "delay", info
    return "bounce", info


def _parse_dsn(original: bytes) -> dict:
    out: dict = {"dsn_recipients": [], "original_message_id": None}
    try:
        msg = email.message_from_bytes(original, policy=email.policy.compat32)
    except Exception:  # noqa: BLE001 - malformed DSNs are recorded as such
        out["dsn_parse_error"] = True
        return out
    for part in msg.walk():
        ctype = part.get_content_type()
        if ctype == "message/delivery-status":
            payload = part.get_payload()
            blocks = payload if isinstance(payload, list) else []
            for block in blocks[1:]:
                out["dsn_recipients"].append({
                    "final_recipient": _clip(block.get("Final-Recipient")),
                    "original_recipient": _clip(block.get("Original-Recipient")),
                    "action": _clip(block.get("Action")),
                    "status": _clip(block.get("Status")),
                    "diagnostic_code": _clip(block.get("Diagnostic-Code"), 500),
                    "remote_mta": _clip(block.get("Remote-MTA")),
                })
        elif ctype in ("message/rfc822", "text/rfc822-headers", "message/rfc822-headers") and out["original_message_id"] is None:
            if ctype == "message/rfc822":
                inner = part.get_payload()
                inner = inner[0] if isinstance(inner, list) and inner else None
                mid = inner.get("Message-ID") if inner is not None else None
            else:
                text = part.get_payload(decode=True) or b""
                hdrs = email.message_from_bytes(text, policy=email.policy.compat32)
                mid = hdrs.get("Message-ID")
            out["original_message_id"] = _clip(mid)
    return out


def _clip(value, limit: int = 300) -> str | None:
    if value is None:
        return None
    text = " ".join(str(value).split())
    return text[:limit]
