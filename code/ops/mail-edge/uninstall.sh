#!/bin/bash
# Remove mail-edge from an edge host.
#
#   uninstall.sh            stop and remove the services; keep data, config,
#                           keys, SSH restrictions and the firewall
#   uninstall.sh --purge    also delete data, config, keys (the sender's DKIM
#                           key is destroyed), image, account, SSH and
#                           firewall settings and the baseline drop-ins
#   --force                 proceed although unpulled items (intake) or
#                           queued mail (sender) would be lost
#
# Admin access survives --purge: the admin keys are copied to
# /root/.ssh/authorized_keys (still limited to the main server's address)
# before the SSH restrictions are removed.

set -euo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=lib/common.sh
. "$SRC/lib/common.sh"

PURGE=no
FORCE=no
for arg in "$@"; do
    case "$arg" in
        --purge) PURGE=yes ;;
        --force) FORCE=yes ;;
        *) sed -n '3,13p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2 ;;
    esac
done
[ "$(id -u)" -eq 0 ] || die "run as root"
ROLE="$(cat "$ETC/role" 2>/dev/null || true)"
[ -n "$ROLE" ] || warn "no role file; removing what is present"

if [ "$FORCE" != yes ]; then
    if [ "$ROLE" = intake ] && [ -n "$(ls -A "$DATA/spool/new" 2>/dev/null)" ]; then
        die "$(ls "$DATA/spool/new" | wc -l) unpulled items in the spool; let the main server pull them or pass --force"
    fi
    if [ "$ROLE" = sender ] && podman container exists mail-edge 2>/dev/null; then
        queued="$(podman exec mail-edge postqueue -j 2>/dev/null | wc -l || echo 0)"
        [ "$queued" -eq 0 ] || die "$queued messages in the outbound queue; wait or pass --force"
    fi
fi

log "stopping services"
for t in mail-edge-health mail-edge-retention mail-edge-image-refresh mail-edge-preflight \
         mail-edge-events mail-edge-watch mail-edge-alert-mail mail-edge-extras; do
    systemctl disable --now "$t.timer" >/dev/null 2>&1 || true
    rm -f "$UNIT_DIR/$t.timer" "$UNIT_DIR/$t.service"
done
systemctl stop mail-edge.service >/dev/null 2>&1 || true
rm -f "$QUADLET_DIR/mail-edge.container"
systemctl daemon-reload
rm -f /usr/local/sbin/mail-edge

if [ "$PURGE" != yes ]; then
    log "services removed; data, config, keys, SSH restrictions and firewall kept (use --purge to remove them)"
    exit 0
fi

log "purging"
# Keep admin access: plain authorized_keys for root, still bound to the main server.
if [ -s /etc/ssh/authorized_keys/root ]; then
    install -d -m 0700 /root/.ssh
    grep -v '^#' /etc/ssh/authorized_keys/root >> /root/.ssh/authorized_keys
    sort -u -o /root/.ssh/authorized_keys /root/.ssh/authorized_keys
    chmod 0600 /root/.ssh/authorized_keys
fi
rm -f /etc/ssh/sshd_config.d/00-mail-edge.conf
rm -rf /etc/ssh/authorized_keys
sshd -t && systemctl reload-or-restart ssh.service

systemctl disable --now mail-edge-firewall.service >/dev/null 2>&1 || true
rm -f "$UNIT_DIR/mail-edge-firewall.service"
nft delete table inet mail_edge 2>/dev/null || true
nft delete table inet mail_edge_stop 2>/dev/null || true

podman rm -f mail-edge >/dev/null 2>&1 || true
podman images --format '{{.Repository}}:{{.Tag}}' | grep '^localhost/mail-edge:' | xargs -r podman rmi -f >/dev/null 2>&1 || true

rm -rf "$DATA" "$PF_SPOOL" "$ETC" "$PREFIX"
rm -f /etc/sysctl.d/90-mail-edge.conf /etc/apt/apt.conf.d/52mail-edge-unattended \
      /etc/systemd/system.conf.d/50-mail-edge-watchdog.conf /etc/systemd/journald.conf.d/50-mail-edge.conf \
      /etc/modules-load.d/mail-edge-softdog.conf /var/log/mail-edge-image-build.log
userdel mailedge >/dev/null 2>&1 || true
groupdel mailedge >/dev/null 2>&1 || true
systemctl daemon-reload
log "purged. The host keeps unattended upgrades, swap and the hostname."
