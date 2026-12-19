"""Command line of hostctl."""

from __future__ import annotations

import argparse
import os
import posixpath
import sys

from . import (alerts, base, base_checks, facts as factsmod, firewall, health, link, mainlink, paths, plan, preflight,
               reboot, relay, relay_checks, relay_packages, state)
from . import pins
from .inventory import Inventory, InventoryError, default_path, load
from .report import Finding, Report, print_report
from .system import Host, HostError

TOOL_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NOT_BUILT = {"mail-in": "the mail-in role", "mail-out": "the mail-out role"}


def _requested(host: Host, inv: Inventory, args) -> str | None:
    """--host, or the host a placeholder name (main) was set up as by an earlier run."""
    if getattr(args, "host", None):
        return args.host
    done = inv.host(state.read(host).get("host") or "")
    return done.name if done is not None and done.placeholder else None


def relay_report(host: Host, inv: Inventory, me, args, f) -> Report:
    """The relay role's checks (relay_checks), in this report's form."""
    settings = inv.relay_settings(commit=f.checkout_commit or "HEAD", code_dir=f"{paths.CHECKOUT}/code")
    rr = relay_checks.run_checks(host, settings, args.inventory, TOOL_DIR)
    rep = Report()
    rep.findings = [Finding(x.level, x.text) for x in rr.findings]
    uid = host.run(["getent", "passwd", str(firewall.RELAY_UID)])
    if uid.ok and uid.out.split(":")[0] != firewall.RELAY_USER:
        rep.fail(f"uid {firewall.RELAY_UID} belongs to {uid.out.split(':')[0]}; the relay's user needs it "
                 "(the firewall and the image name this uid)")
    if not relay_checks.module_available(host, "wireguard"):
        rep.fail("WireGuard is not available in this kernel (module wireguard): the tunnel to main cannot be set up")
    rep.extend(offer_report(host))
    vol, made = inv.relay.data_volume.file, relay.state(host).get("volume")
    if made and not host.exists(vol):
        rep.fail(relay.missing_volume_text(vol, made))
    if host.exists(relay.partial_file(inv)):
        rep.info(f"{relay.partial_file(inv)}: an unfinished volume of a stopped run; it never held data. The next "
                 "run removes it after asking whether to create a new volume")
    local = link.read(host)
    if inv.with_role("main-link")[0].ipv4_asked:
        rep.info(f"main's address: {'kept on this host (' + link.LINK_FILE + ')' if local.get('main_ipv4') else 'asked by apply'}"
                 "; it is never printed")
    rep.info("main's public block: " + ("known" if local.get("main_wg") else "not yet; apply asks for it"))
    for line in relay.outage_lines(host):
        rep.info(line.split("]", 1)[1].strip())
    return rep


def offer_report(host: Host) -> Report:
    """Before apply writes anything: does PGDG offer the pinned builds for this release, and does
    this host's Ubuntu offer the packages taken from it? Only while step 2 has not run."""
    rep = Report()
    osr = relay_checks.os_release(host)
    ver, codename = osr.get("VERSION_ID", ""), osr.get("VERSION_CODENAME", "")
    arch = host.run(["dpkg", "--print-architecture"]).out.strip()
    if pins.UBUNTU_CODENAMES.get(ver) != codename or arch not in pins.SUPPORTED_ARCHITECTURES:
        return rep                      # the platform check above says why
    ubuntu = sorted(set(relay.UBUNTU_PACKAGES) - relay.installed(host, relay.UBUNTU_PACKAGES))
    if not relay.packages_in_place(host):
        ubuntu += list(relay_packages.UBUNTU_EXTRAS)
        problems, chosen = relay_packages.offer(host, ver, codename, arch)
        for p in problems:
            rep.fail(f"PGDG: {p}")
        if not problems:
            rep.ok(f"PGDG offers the pinned builds for Ubuntu {ver} and the pin file selects them (asked now, in an "
                   "apt setup of its own in a temporary directory): "
                   + ", ".join(f"{n} {v}" for n, v in chosen.items()))
    for n in relay_packages.ubuntu_offer_problems(host, ubuntu):
        rep.fail(f"Ubuntu {ver}: this host's package lists offer no {n} (apt-cache policy {n}); the relay role "
                 "installs it from Ubuntu")
    return rep


def _load(host: Host, path: str) -> Inventory | None:
    try:
        return load(path, host.read_text)
    except InventoryError as e:
        host.say(f"[QUESTION] {e}" if "?" in str(e) else f"[FAIL] {e}")
        return None


def _check_all(host: Host, args) -> tuple[Inventory | None, object, factsmod.Facts | None, Report]:
    rep = Report()
    inv = _load(host, args.inventory)
    if inv is None:
        return None, None, None, rep
    f = factsmod.collect(host, base.PACKAGES)
    me, idrep = base_checks.identify(host, inv, f, _requested(host, inv, args))
    rep.extend(base_checks.check_core(host, f, TOOL_DIR))
    rep.extend(idrep)
    if me is None:
        return inv, None, f, rep
    if "base" in me.roles:
        rep.extend(base_checks.check_base(host, inv, me, f))
    if "relay" in me.roles:
        rep.extend(relay_report(host, inv, me, args, f))
    if "main-link" in me.roles:
        rep.extend(mainlink.check(host, inv, me))
    for role in me.roles:
        if role in NOT_BUILT:
            rep.info(f"{NOT_BUILT[role]}: not built in this version of hostctl; nothing is done for it")
    if not {"base", "main-link"} & set(me.roles):
        rep.fail(f"{me.name} has no role this version of hostctl sets up ({', '.join(me.roles)})")
    return inv, me, f, rep


def _preflight_host(host: Host, inv: Inventory, requested: str | None, quiet: bool = False):
    """The inventory host preflight runs for: --host, or the one name this host already has."""
    requested = requested or _requested(host, inv, argparse.Namespace())
    if requested:
        me = inv.host(requested)
        if me is None and not quiet:
            host.say(f"[FAIL] --host {requested}: not in the inventory (hosts: {', '.join(sorted(inv.hosts))})")
        return me
    matches = {inv.host(n).name for n in host.hostnames() if inv.host(n)}
    if len(matches) == 1:
        return inv.host(matches.pop())
    if not quiet:
        host.say(f"[QUESTION] Which inventory host is this? Run again with --host NAME, NAME one of: "
             f"{', '.join(sorted(inv.hosts))}.")
    return None


def _run_preflight(host: Host, inv: Inventory, requested: str | None, quiet: bool = False) -> int | None:
    """None when the host is unknown; else the number of missing items."""
    me = _preflight_host(host, inv, requested, quiet)
    if me is None:
        return None
    return len(preflight.run(host, inv, me).missing)


def cmd_preflight(host: Host, args) -> int:
    if host.euid() != 0:
        host.say("[FAIL] preflight must run as root: it tests as the users the firewall lets through")
        return 1
    inv = _load(host, args.inventory)
    if inv is None:
        return 1
    missing = _run_preflight(host, inv, args.host)
    return 1 if missing is None or missing else 0


def cmd_check(host: Host, args) -> int:
    inv, me, f, rep = _check_all(host, args)
    if inv is None:
        return 1
    print_report(host, rep)
    if me is not None and "base" in me.roles:
        for line in firewall.provider_lines(inv, me):
            host.say(line)
    return 1 if rep.failures else 0


def cmd_apply(host: Host, args) -> int:
    if not args.dry_run and not host.interactive():
        host.say("[FAIL] apply is attended: run it at a terminal (or use --dry-run)")
        return 1
    # preflight first: what is missing outside the host is shown, apply goes on (check decides).
    # Not as another user than root, and not without an inventory or a known host: check says why.
    if host.euid() == 0:
        try:
            pre_inv = load(args.inventory, host.read_text)
        except InventoryError:
            pre_inv = None
        if pre_inv is not None:
            missing = _run_preflight(host, pre_inv, args.host, quiet=True)
            if missing:
                host.say(f"preflight: {missing} item(s) outside this host to do (above); apply goes on, check decides")
    inv, me, f, rep = _check_all(host, args)
    if inv is None:
        return 1
    print_report(host, rep)
    if rep.failures:
        host.say("apply stopped before any change")
        return 1
    if "main-link" in me.roles:
        return _apply_main_link(host, args, inv, me, f)
    st = state.read(host)
    answers = None
    if not alerts.configured(host) and not args.dry_run:
        answers = alerts.ask_answers(host, inv, me)
        if answers is None:
            host.say("apply stopped before any change: every host needs its alert mailbox")
            return 1
    is_relay = "relay" in me.roles
    local = link.read(host)
    new_link: dict = {}
    relay_answers: dict = {}
    if is_relay and not args.dry_run:
        new_link = link.ask(host, inv, me, local)
        if new_link is None:
            return 1
        relay_answers = relay.ask(host, inv, me, {**local, **new_link})
        if relay_answers is None:
            return 1
    local_all = {**local, **new_link}
    pending: list = []
    tool_entry = posixpath.join(TOOL_DIR, "hostctl")
    before = (link.changes(host, local, new_link) + relay.steps_before(host, inv, me, local_all)) if is_relay else []
    changes = base.changes(host, inv, me, f, tool_entry, answers, pending, first_run=not st.get("base_done"),
                           role_changes=before, local=local_all)
    notes: list[str] = []
    after = relay.steps_after(host, inv, me, local_all, relay_answers, notes) if is_relay else []
    previous = st.get("commit")
    commit_line = (f"tool commit {f.checkout_commit}" + ("" if previous == f.checkout_commit else
                   f" (previous run: {previous or 'none'})"))
    if args.dry_run and not alerts.configured(host):
        host.say("the alert mailbox is not set up yet: the real run asks for it before its plan")
    if args.dry_run and is_relay:
        host.say("the relay role's questions (main's address and block, the backup key, the certificate agreement) "
                 "are asked by the real run before its plan")
    plan.show(host, changes, commit_line, after)
    for note in notes:
        host.say(f"[later] {note}")
    if args.dry_run:
        for line in firewall.provider_lines(inv, me):
            host.say(line)
        host.say("dry run: nothing was changed")
        return 0
    if (changes or after) and not plan.confirm(host, me.name):
        return 1
    try:
        plan.execute(host, changes, total=len(changes) + len(after))
    except HostError as e:
        host.say(f"[FAIL] {link.redact(str(e), inv, local_all)}")
        if pending:
            firewall.revert_now(host)
        host.say("apply stopped; what was done before this step stays (run apply again)")
        return 1
    firewall.print_rules(host, shown=lambda t: link.redact(t, inv, local_all))
    confirmed = firewall.outside_check(host, me, bool(pending))
    st = state.read(host)
    st.update({"host": me.name, "commit": f.checkout_commit, "applied_at": int(host.now())})
    if confirmed or not pending:
        st["base_done"] = True
    state.write(host, st)
    ok = confirmed
    if answers:
        sent, detail = alerts.send(host, inv, me, f"[hostctl {me.short}] info: alert channel set up",
                                   f"{me.name} sends its own alerts from now on (hostctl).\n")
        for line in ([f"[ok] test alert sent to {answers['to']}: check that it arrived"] if sent
                     else alerts.failure_lines(detail)):
            host.say(line)
        ok = ok and sent
    for line in firewall.provider_lines(inv, me):
        host.say(line)
    if is_relay:
        for line in relay.public_block_lines(host, me):
            host.say(line)
    if after and not confirmed:
        host.say(f"the {len(after)} step(s) after the outside check were not run: port 22 was not confirmed")
        ok = False
    elif after:
        try:
            plan.execute(host, after, first=len(changes) + 1, total=len(changes) + len(after))
        except HostError as e:
            host.say(f"[FAIL] {link.redact(str(e), inv, local_all)}")
            host.say("apply stopped; what was done before this step stays (run apply again)")
            return 1
    host.say("apply done" if ok else "apply finished with a problem (see above)")
    return 0 if ok else 1


def _apply_main_link(host: Host, args, inv: Inventory, me, f) -> int:
    """main: no firewall, no outside check; the tunnel, the key release, main's own alerts."""
    st = state.read(host)
    answers = None
    if not alerts.configured(host) and not args.dry_run:
        answers = alerts.ask_answers(host, inv, me)
        if answers is None:
            host.say("apply stopped before any change: every host needs its alert mailbox")
            return 1
    local = link.read(host)
    new: dict = {}
    if not args.dry_run:
        new = link.ask(host, inv, me, local)
        if new is None:
            return 1
    tool_entry = posixpath.join(TOOL_DIR, "hostctl")
    changes = link.changes(host, local, new) + mainlink.changes(host, inv, me, {**local, **new}, answers, tool_entry)
    previous = st.get("commit")
    plan.show(host, changes, f"tool commit {f.checkout_commit}" + ("" if previous == f.checkout_commit else
                                                                   f" (previous run: {previous or 'none'})"))
    if args.dry_run:
        host.say("dry run: nothing was changed")
        return 0
    if changes and not plan.confirm(host, me.name):
        return 1
    try:
        plan.execute(host, changes)
    except HostError as e:
        host.say(f"[FAIL] {e}")
        host.say("apply stopped; what was done before this step stays (run apply again)")
        return 1
    st = state.read(host)
    st.update({"host": me.name, "commit": f.checkout_commit, "applied_at": int(host.now())})
    state.write(host, st)
    ok = True
    if answers:
        sent, detail = alerts.send(host, inv, me, f"[hostctl {me.short}] info: alert channel set up",
                                   f"{me.name} sends its own alerts from now on (hostctl).\n")
        for line in ([f"[ok] test alert sent to {answers['to']}: check that it arrived"] if sent
                     else alerts.failure_lines(detail)):
            host.say(line)
        ok = sent
    for line in mainlink.public_block_lines(host, me):
        host.say(line)
    age = mainlink.handshake_age(host, host.now())
    host.say(f"[ok] the tunnel is up (last handshake {int(age)} s ago)" if age is not None and age < 180 else
             "[info] the tunnel is not up yet: it comes up when the relay host has main's public block (its next run)")
    for x in mainlink.check(host, inv, me).findings:
        if x.text.startswith("Plesk firewall"):
            host.say(f"[todo] {x.text}")
    host.say("apply done" if ok else "apply finished with a problem (see above)")
    return 0 if ok else 1


def _me(host: Host, args) -> tuple[Inventory | None, object]:
    inv = _load(host, args.inventory)
    if inv is None:
        return None, None
    name = state.read(host).get("host")
    me = inv.host(name) if name else None
    if me is None:
        host.say("[FAIL] this host has not been set up by hostctl apply yet")
        return inv, None
    return inv, me


def cmd_health(host: Host, args) -> int:
    inv, me = _me(host, args)
    return 1 if me is None else health.run(host, inv, me)


def cmd_reboot_if_required(host: Host, args) -> int:
    inv, me = _me(host, args)
    return 1 if me is None else reboot.reboot_if_required(host, inv, me)


def cmd_reboot_gate(host: Host, args) -> int:
    inv, me = _me(host, args)
    if me is None:
        return 1
    allowed, reason = reboot.gate(host, inv, me)
    host.say(reason)
    return 0 if allowed else 1


def _relay_me(host: Host, args):
    inv, me = _me(host, args)
    if me is not None and "relay" not in me.roles:
        host.say(f"[FAIL] {me.name} has no relay role")
        return inv, None
    return inv, me


def cmd_relay_volume(host: Host, args) -> int:
    inv, me = _relay_me(host, args)
    if me is None:
        return 1
    if args.action == "close":
        return relay.close_volume(host, inv)
    return relay.open_volume(host, inv, with_passphrase=args.passphrase, retry=not args.passphrase)


def cmd_relay_backup_recorded(host: Host, args) -> int:
    inv, me = _relay_me(host, args)
    return 1 if me is None else relay.record_backup(host, inv)


def cmd_alert_setup(host: Host, args) -> int:
    inv, me = _me(host, args)
    if me is None:
        return 1
    answers = alerts.ask_answers(host, inv, me)
    if answers is None:
        return 1
    for c in alerts.config_changes(host, answers):
        c.do()
    return cmd_alert_test(host, args)


def cmd_alert_test(host: Host, args) -> int:
    inv, me = _me(host, args)
    if me is None:
        return 1
    sent, detail = alerts.send(host, inv, me, f"[hostctl {me.short}] info: test", f"Test alert from {me.name}.\n")
    for line in ["[ok] test alert sent"] if sent else alerts.failure_lines(detail):
        host.say(line)
    return 0 if sent else 1


def main(argv: list[str] | None = None, host: Host | None = None) -> int:
    p = argparse.ArgumentParser(prog="hostctl", description="Set up a host from bare Ubuntu, by the roles the inventory gives it.")
    p.add_argument("--inventory", default=default_path(TOOL_DIR), help="inventory file (default: the one in this checkout)")
    sub = p.add_subparsers(dest="command", required=True)
    for name, text in (("preflight", "read-only: what has to be in place outside this host before apply"),
                       ("check", "read-only check of this host"), ("apply", "preflight, check, show the plan, change after your typed confirmation")):
        sp = sub.add_parser(name, help=text)
        sp.add_argument("--host", help="this host's name in the inventory, when the host does not call itself so yet")
        if name == "apply":
            sp.add_argument("--dry-run", action="store_true", help="print the plan and change nothing")
    cs = sub.add_parser("confirm-ssh", help="run from a second SSH session during apply")
    cs.add_argument("code")
    sub.add_parser("health", help="health check and alerts (hostctl-health.timer)")
    sub.add_parser("reboot-if-required", help="reboot when an update needs it (hostctl-reboot.timer)")
    sub.add_parser("reboot-gate", help="exit 0 when this host may reboot now, else 1 with the reason")
    sub.add_parser("alert-setup", help="ask the alert mailbox again (for example a new password)")
    sub.add_parser("alert-test", help="send one test alert")
    rv = sub.add_parser("relay-volume", help="open or close the relay's data volume (wrdesk-relay-volume.service)")
    rv.add_argument("action", choices=("open", "close"))
    rv.add_argument("--passphrase", action="store_true", help="open it with the recovery passphrase (asked, not shown)")
    sub.add_parser("relay-backup-recorded", help="record the newest backup's time for /health (after each backup)")
    args = p.parse_args(argv)
    host = host or Host(dry_run=getattr(args, "dry_run", False))
    commands = {
        "preflight": cmd_preflight, "check": cmd_check, "apply": cmd_apply, "health": cmd_health, "reboot-if-required": cmd_reboot_if_required,
        "reboot-gate": cmd_reboot_gate, "alert-setup": cmd_alert_setup, "alert-test": cmd_alert_test,
        "relay-volume": cmd_relay_volume, "relay-backup-recorded": cmd_relay_backup_recorded,
    }
    try:
        if args.command == "confirm-ssh":
            return firewall.confirm_ssh(host, args.code)
        return commands[args.command](host, args)
    except HostError as e:
        host.say(f"[FAIL] {e}")
        return 1


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
