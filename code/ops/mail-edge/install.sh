#!/bin/bash
# mail-edge installer for the two edge hosts.
#
#   install.sh --role intake|sender [--operator-extras] [--config FILE]
#
# Idempotent: run it again after any change to the config or to this tree.
# A host is rebuilt from this tree plus the config file alone. The sender's
# DKIM key never leaves its host, so a rebuilt sender gets a new key: set a
# new DKIM_SELECTOR and publish its record (RUNBOOK.md "Rebuild a host").
#
# Secrets are never printed and never logged. Run as root on Ubuntu 24.04,
# from the console or through ProxyJump via the main server.

set -euo pipefail
umask 022

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=lib/common.sh
. "$SRC/lib/common.sh"

usage() {
    sed -n '3,4p' "$0" | sed 's/^# \{0,1\}//' >&2
    exit 2
}

ROLE=""
EXTRAS=no
NEW_CONFIG=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        --role) ROLE="${2:-}"; shift 2 ;;
        --operator-extras) EXTRAS=yes; shift ;;
        --config) NEW_CONFIG="${2:-}"; shift 2 ;;
        -h|--help) usage ;;
        *) usage ;;
    esac
done
case "$ROLE" in intake|sender) ;; *) usage ;; esac

[ "$(id -u)" -eq 0 ] || die "run as root"
. /etc/os-release
[ "${ID:-}" = ubuntu ] && [ "${VERSION_ID:-}" = "24.04" ] || die "Ubuntu 24.04 required (found ${PRETTY_NAME:-unknown})"
if [ "$EXTRAS" = yes ] && [ "$ROLE" != sender ]; then
    die "--operator-extras runs on the sender host (out1) only"
fi
if [ -f "$ETC/role" ] && [ "$(cat "$ETC/role")" != "$ROLE" ]; then
    die "this host is already installed as $(cat "$ETC/role"); run uninstall.sh --purge first"
fi

install -d -m 0750 -o root -g root "$ETC"
# out1's sending budget has no values in the repository: it lives in
# limits.env next to the config, read after it and overriding it
# (RUNBOOK.md, "Private limits"). Never printed or logged here.
LIMITS_ARGS=()
if [ "$ROLE" = sender ]; then
    [ -f "$LIMITS" ] || die "no $LIMITS: create it (root, not readable by others) with the SEND_CAP_* keys that config.example.env marks <REPLACE: ...>, then run this again"
    # The gate (user mailedge) reads it: 0640 root:mailedge, or 0600 root
    # until the first install has created the group.
    if getent group mailedge >/dev/null; then
        chown root:mailedge "$LIMITS"; chmod 0640 "$LIMITS"
    else
        chown root:root "$LIMITS"; chmod 0600 "$LIMITS"
    fi
    LIMITS_ARGS=(--limits "$LIMITS")
fi
if [ -n "$NEW_CONFIG" ]; then
    [ -f "$NEW_CONFIG" ] || die "config file $NEW_CONFIG not found"
    "$SRC/bin/edge-config" --file "$NEW_CONFIG" "${LIMITS_ARGS[@]}" check "$ROLE" || die "config check failed"
    install_file 0640 root:root "$NEW_CONFIG" "$CONFIG" && log "config installed" || true
fi
[ -f "$CONFIG" ] || die "no config at $CONFIG; pass --config FILE (start from config.example.env)"
"$SRC/bin/edge-config" --file "$CONFIG" "${LIMITS_ARGS[@]}" check "$ROLE" || die "config check failed"

# shellcheck source=lib/baseline.sh
. "$SRC/lib/baseline.sh"
# shellcheck source=lib/container.sh
. "$SRC/lib/container.sh"
# shellcheck source=lib/intake.sh
. "$SRC/lib/intake.sh"
# shellcheck source=lib/sender.sh
. "$SRC/lib/sender.sh"
# shellcheck source=lib/extras.sh
. "$SRC/lib/extras.sh"

guard_lockout

log "installing role $ROLE"
baseline_packages "$ROLE" "$EXTRAS"
baseline_accounts
install_tree
echo "$ROLE" | write_file 0644 root:root "$ETC/role" || true
baseline_config_permissions
baseline_host "$ROLE"
baseline_ssh "$ROLE"
baseline_firewall "$ROLE"
baseline_updates "$ROLE"

if [ "$ROLE" = intake ]; then intake_setup; else sender_setup; fi
if [ "$EXTRAS" = yes ]; then extras_setup; else extras_remove; fi

container_image
container_unit
host_units "$ROLE" "$EXTRAS"
container_start_and_wait

if [ "$ROLE" = intake ]; then intake_finish; else sender_finish; fi
log "done"
