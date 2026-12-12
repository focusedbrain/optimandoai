"""Command line of relayctl."""

from __future__ import annotations

import argparse
import os
import sys

from . import checks, inventory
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


def main(argv: list[str] | None = None, host: Host | None = None) -> int:
    p = argparse.ArgumentParser(prog="relayctl", description="Provision the BEAP coordination relay (PostgreSQL).")
    p.add_argument("--inventory", default=inventory.DEFAULT_PATH, help=f"inventory file (default {inventory.DEFAULT_PATH})")
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("check", help="read-only preflight of this host")
    args = p.parse_args(argv)
    host = host or Host(dry_run=False)
    try:
        if args.command == "check":
            return cmd_check(host, args)
    except HostError as e:
        host.say(f"[FAIL] {e}")
        return 1
    return 2


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
