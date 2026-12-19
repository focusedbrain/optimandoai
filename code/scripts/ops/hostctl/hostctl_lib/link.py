"""The link between the relay host and main: what stays on the hosts, never in the repository.

The repository is public and main sits behind Cloudflare: its name and its address are not
published. The inventory names main by a placeholder (a name under .invalid) and gives its IPv4 as
`asked`. The relay host asks for the address once and keeps it in LINK_FILE (root, 0600), like the
alert mailbox. hostctl prints it nowhere: every rule set, diff and listing it shows has the address
replaced by MAIN_IPV4_SHOWN (redact()).

The two hosts exchange one public block each, by copy and paste at the terminal, once:
- out1's block: its WireGuard public key;
- main's block: its WireGuard public key and the thumbprint of its key release (Tang) signing key.
Private keys never leave their host; the blocks hold nothing secret.
"""

from __future__ import annotations

import base64
import json
import re

from . import paths
from .inventory import HostEntry, Inventory
from .plan import Change
from .system import Host

LINK_FILE = f"{paths.ETC}/link.json"
MAIN_IPV4_SHOWN = "<main's IPv4>"
BLOCK_TAG = "hostctl-link"
_WG_KEY = re.compile(r"^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$")     # 32 bytes, base64
_THP = re.compile(r"^[A-Za-z0-9_-]{43}$")                            # SHA-256, base64url without padding


class LinkError(Exception):
    pass


def read(host: Host) -> dict:
    if not host.exists(LINK_FILE):
        return {}
    try:
        data = json.loads(host.read_text(LINK_FILE))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def main_ipv4(inv: Inventory, local: dict) -> str | None:
    """main's IPv4: from the inventory when it is published there, else the one asked on this host."""
    link = inv.with_role("main-link")
    if link and link[0].ipv4:
        return link[0].ipv4
    return local.get("main_ipv4")


def redact(text: str, inv: Inventory, local: dict) -> str:
    """The text with main's asked address replaced: nothing hostctl prints carries it."""
    link = inv.with_role("main-link")
    addr = local.get("main_ipv4")
    if not link or not link[0].ipv4_asked or not addr:
        return text
    return re.sub(rf"(?<![0-9.]){re.escape(addr)}(?![0-9])", MAIN_IPV4_SHOWN, text)


# --- the public blocks ----------------------------------------------------------------------------
def block(me: HostEntry, wg_public: str, tang_thp: str | None = None) -> str:
    parts = [BLOCK_TAG, me.short, f"wg={wg_public}"]
    if tang_thp:
        parts.append(f"tang={tang_thp}")
    return " ".join(parts)


def parse_block(text: str, want_from: str, need_tang: bool) -> dict:
    """{"wg": key, "tang": thp or absent} from a pasted block of host `want_from` (its short name)."""
    cols = text.strip().split()
    if len(cols) < 3 or cols[0] != BLOCK_TAG:
        raise LinkError(f"not a public block: it starts with '{BLOCK_TAG} {want_from} wg=...'")
    if cols[1] != want_from:
        raise LinkError(f"this is the block of {cols[1]}, not of {want_from}")
    fields = dict(c.split("=", 1) for c in cols[2:] if "=" in c and not c.startswith("="))
    if set(fields) - {"wg", "tang"} or len(fields) != len(cols) - 2:
        raise LinkError("the block has a field hostctl does not know; paste it as printed")
    wg = fields.get("wg", "")
    if not _WG_KEY.match(wg):
        raise LinkError("wg=: not a WireGuard public key (44 characters of base64)")
    out = {"wg": wg}
    if need_tang:
        thp = fields.get("tang", "")
        if not _THP.match(thp):
            raise LinkError("tang=: not a key thumbprint (43 characters of base64url)")
        out["tang"] = thp
    elif "tang" in fields:
        raise LinkError(f"tang= belongs to main's block, not to {want_from}'s")
    return out


def thumbprint(jwk: dict) -> str:
    """RFC 7638 thumbprint (SHA-256, base64url) of a public EC key, as clevis compares it."""
    import hashlib
    if jwk.get("kty") != "EC" or not all(isinstance(jwk.get(k), str) for k in ("crv", "x", "y")):
        raise LinkError("not an EC public key")
    canon = json.dumps({"crv": jwk["crv"], "kty": "EC", "x": jwk["x"], "y": jwk["y"]}, separators=(",", ":"))
    return base64.urlsafe_b64encode(hashlib.sha256(canon.encode()).digest()).rstrip(b"=").decode()


# --- the answers -------------------------------------------------------------------------------------
def _public_ipv4(text: str) -> str | None:
    """The same rule as the inventory's addresses: no private, loopback, link-local or multicast address."""
    from .inventory import InventoryError, _public
    try:
        return _public(text.strip(), "main's address", 4)
    except InventoryError:
        return None


def ask(host: Host, inv: Inventory, me: HostEntry, local: dict) -> dict | None:
    """What this run needs to ask: on the relay host main's address (when the inventory has none)
    and main's block (Enter skips it while main-link has not run); on main out1's block. Returns
    the new answers ({} when nothing is asked), or None when the author stops."""
    new: dict = {}
    try:
        if "relay" in me.roles:
            link = inv.with_role("main-link")[0]
            if link.ipv4_asked and not local.get("main_ipv4"):
                host.say(f"--- main's address (asked once; it stays on this host in {LINK_FILE}, root only)")
                host.say("The repository is public and names main only by a placeholder. The tunnel is accepted "
                         "from this address only.")
                addr = _public_ipv4(host.ask("main's public IPv4 address: "))
                if addr is None:
                    host.say("[FAIL] not a public IPv4 address; nothing has changed")
                    return None
                new["main_ipv4"] = addr
            if not local.get("main_wg"):
                host.say("--- main's public block (printed by hostctl apply on main). Enter skips it: main-link has "
                         "not run on main yet, and the steps that need the tunnel wait for the next run.")
                text = host.ask("main's public block: ")
                if text.strip():
                    try:
                        b = parse_block(text, link.short, need_tang=True)
                    except LinkError as e:
                        host.say(f"[FAIL] {e}; nothing has changed")
                        return None
                    new.update({"main_wg": b["wg"], "tang_thp": b["tang"]})
        elif "main-link" in me.roles and not local.get("relay_wg"):
            relay = inv.with_role("relay")[0]
            host.say(f"--- {relay.short}'s public block (printed by hostctl apply on {relay.short}, its first run)")
            try:
                b = parse_block(host.ask(f"{relay.short}'s public block: "), relay.short, need_tang=False)
            except LinkError as e:
                host.say(f"[FAIL] {e}; nothing has changed")
                return None
            new["relay_wg"] = b["wg"]
    except KeyboardInterrupt:
        host.say("")
        host.say("stopped; nothing on this host has changed")
        return None
    return new


def changes(host: Host, local: dict, new: dict) -> list[Change]:
    if not new:
        return []
    merged = {**local, **new}
    shown = {k: (MAIN_IPV4_SHOWN if k == "main_ipv4" else v) for k, v in sorted(new.items())}

    def do() -> None:
        host.make_dir(paths.ETC, 0o700, "hostctl settings")
        host.write_file(LINK_FILE, (json.dumps(merged, indent=2, sort_keys=True) + "\n").encode(), 0o600,
                        "the link to the other host (public keys; main's address)")

    return [Change(f"link: write {LINK_FILE} (root only, 0600): " + ", ".join(f"{k} {v}" for k, v in shown.items()), do)]
