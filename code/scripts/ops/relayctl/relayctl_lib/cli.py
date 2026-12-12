"""Command line of relayctl."""

from __future__ import annotations

import argparse
import os
import sys

from . import checks, inventory, packages
from .system import Host, HostError

TOOL_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _load(host: Host, path: str) -> inventory.Inventory | None:
    try:
        return inventory.load(path, host.read_text)
    except inventory.InventoryError as e:
        host.say(f"[FAIL] {e}")
        return None


def cmd_check(host: Host, args) -> int:
    inv = _load(host, args.inventory)
    if inv is None:
        return 1
    rep = checks.run_checks(host, inv, args.inventory, TOOL_DIR)
    checks.print_report(host, rep)
    return 1 if rep.failures else 0


NOT_BUILT = (
    "data volume (step 3)",
    "database: Patroni, etcd unit, roles, migration (step 4)",
    "relay unit (step 5)",
    "status, switch and switch-back (step 6)",
)


def cmd_apply(host: Host, args) -> int:
    inv = _load(host, args.inventory)
    if inv is None:
        return 1
    rep = checks.run_checks(host, inv, args.inventory, TOOL_DIR)
    checks.print_report(host, rep)
    if rep.failures:
        host.say("apply stopped: the check failed; nothing was changed")
        return 1
    host.say("--- step 2: packages and etcd" + (" (dry run: nothing is changed)" if host.dry_run else ""))
    try:
        packages.apply_step2(host)
    except packages.StepError as e:
        host.say(f"[FAIL] {e}")
        host.say("apply stopped")
        return 1
    host.say("step 2 done" if not host.dry_run else "dry run done: nothing was changed")
    host.say("not built yet in this version of relayctl: " + "; ".join(NOT_BUILT))
    host.say("[WARN] NO BACKUP REPOSITORY CONFIGURED (see check)")
    return 0


def main(argv: list[str] | None = None, host: Host | None = None) -> int:
    p = argparse.ArgumentParser(prog="relayctl", description="Provision the BEAP coordination relay (PostgreSQL).")
    p.add_argument("--inventory", default=inventory.DEFAULT_PATH, help=f"inventory file (default {inventory.DEFAULT_PATH})")
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("check", help="read-only preflight of this host")
    ap = sub.add_parser("apply", help="check, then install what this version of relayctl builds")
    ap.add_argument("--dry-run", action="store_true", help="print every change instead of making it")
    args = p.parse_args(argv)
    host = host or Host(dry_run=getattr(args, "dry_run", False))
    try:
        if args.command == "check":
            return cmd_check(host, args)
        if args.command == "apply":
            return cmd_apply(host, args)
    except HostError as e:
        host.say(f"[FAIL] {e}")
        return 1
    return 2


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
