#!/bin/bash
# mail-edge component for the main server.
#
#   main/install.sh --config FILE     install or update (idempotent)
#
# Installs: purpose keys (generated here if missing; private halves never
# leave this server), pinned edge host keys, certbot with the Cloudflare DNS
# plugin, mail-edge-main, and two timers:
#   mail-edge-cert.timer   twice daily: renew the intake certificate (Let's
#                          Encrypt, DNS-01 at Cloudflare, --reuse-key) and
#                          push it to intake with put-cert
#   mail-edge-poll.timer   every 5 minutes: status of both edges; intake
#                          alerts are mailed through out1
#
# The Cloudflare token is stored separately: mail-edge-main set-token.
# Nothing here opens an inbound port on the main server.

set -euo pipefail
umask 022

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
LIB=/usr/local/lib/mail-edge-main
ETC=/etc/mail-edge-main
UNIT_DIR=/etc/systemd/system

log()  { printf 'mail-edge-main: %s\n' "$*"; }
die()  { printf 'mail-edge-main: ERROR: %s\n' "$*" >&2; exit 1; }

NEW_CONFIG=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        --config) NEW_CONFIG="${2:-}"; shift 2 ;;
        *) sed -n '3,4p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2 ;;
    esac
done
[ "$(id -u)" -eq 0 ] || die "run as root"

install -d -m 0750 -o root -g root "$ETC" "$ETC/keys"
install -d -m 0700 -o root -g root "$ETC/secrets" /var/lib/mail-edge-main
if [ -n "$NEW_CONFIG" ]; then
    "$SRC/bin/edge-config" --file "$NEW_CONFIG" check main || die "config check failed"
    install -m 0640 -o root -g root "$NEW_CONFIG" "$ETC/mail-edge.env"
fi
[ -f "$ETC/mail-edge.env" ] || die "no config; pass --config FILE (the same file the edges use)"
"$SRC/bin/edge-config" --file "$ETC/mail-edge.env" check main || die "config check failed"
cfg() { "$SRC/bin/edge-config" --file "$ETC/mail-edge.env" get "$@"; }

log "installing packages"
DEBIAN_FRONTEND=noninteractive apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
    certbot python3-certbot-dns-cloudflare openssh-client openssl python3 >/dev/null

rm -rf "$LIB.new"
install -d -m 0755 "$LIB.new/bin" "$LIB.new/lib"
install -m 0755 "$SRC/main/bin/mail-edge-main" "$LIB.new/bin/"
install -m 0755 "$SRC/bin/edge-config" "$LIB.new/bin/"
install -m 0644 "$SRC/container/lib/edge_config.py" "$LIB.new/lib/"
# edge-config resolves its library relative to itself.
install -d -m 0755 "$LIB.new/container"
ln -sfn ../lib "$LIB.new/container/lib"
rm -rf "$LIB.old"; [ -d "$LIB" ] && mv "$LIB" "$LIB.old"; mv "$LIB.new" "$LIB"; rm -rf "$LIB.old"
ln -sfn "$LIB/bin/mail-edge-main" /usr/local/sbin/mail-edge-main

# Purpose keys: one per gate purpose, generated here, never copied anywhere.
# Group mailedge-main lets the main server's application read the keys it
# uses (pull, recipients, learn, submit, logdrop); the cert key is root only.
getent group mailedge-main >/dev/null || groupadd --system mailedge-main
chgrp mailedge-main "$ETC" "$ETC/keys"
chmod 0750 "$ETC" "$ETC/keys"
for purpose in pull recipients learn cert submit logdrop; do
    key="$ETC/keys/$purpose"
    if [ ! -f "$key" ]; then
        ssh-keygen -q -t ed25519 -N "" -C "mail-edge-$purpose@$(hostname -s)" -f "$key"
        log "generated purpose key $purpose"
    fi
    if [ "$purpose" = cert ]; then
        chown root:root "$key"; chmod 0600 "$key"
    else
        chown root:mailedge-main "$key"; chmod 0640 "$key"
    fi
    chmod 0644 "$key.pub"
done

# Pinned host keys of the edges (from the config, verified out of band).
port="$(cfg SSH_PORT 22)"
host_entry() { if [ "$port" = 22 ]; then printf '%s,%s' "$1" "$2"; else printf '[%s]:%s,[%s]:%s' "$1" "$port" "$2" "$port"; fi; }
{
    printf '%s %s\n' "$(host_entry "$(cfg INTAKE_IPV4)" "$(cfg INTAKE_HOSTNAME)")" "$(cfg INTAKE_SSH_HOSTKEY)"
    printf '%s %s\n' "$(host_entry "$(cfg SENDER_IPV4)" "$(cfg SENDER_HOSTNAME)")" "$(cfg SENDER_SSH_HOSTKEY)"
} > "$ETC/known_hosts.tmp"
chmod 0644 "$ETC/known_hosts.tmp"
mv "$ETC/known_hosts.tmp" "$ETC/known_hosts"

for unit in mail-edge-cert.service mail-edge-cert.timer mail-edge-poll.service mail-edge-poll.timer; do
    install -m 0644 "$SRC/main/systemd/$unit" "$UNIT_DIR/$unit"
done
systemctl daemon-reload
systemctl enable --now mail-edge-poll.timer >/dev/null

if [ -f "$ETC/secrets/cloudflare.ini" ]; then
    systemctl enable --now mail-edge-cert.timer >/dev/null
    log "certificate timer enabled"
else
    log "no Cloudflare token yet: run 'mail-edge-main set-token', then 'mail-edge-main verify-token',"
    log "then 'mail-edge-main cert-renew' and re-run this installer to enable the timer"
fi

echo
log "purpose keys for the edge config (public halves):"
"$LIB/bin/mail-edge-main" keys
