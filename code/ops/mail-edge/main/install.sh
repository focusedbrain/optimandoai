#!/bin/bash
# Mail link of the main server: install or update (idempotent).
#
#   main/install.sh --keys-only               generate the purpose keys and the
#                                             preparation key pair, print the
#                                             public values, change nothing else
#   main/install.sh [--config FILE] [--rebuild]
#                                             full install or update; FILE is the
#                                             same config file the edges use
#
# Runs on the main server (Ubuntu 24.04) from a checkout of the repository,
# as root. It follows the coordination relay's pattern: a rootful Podman
# container with --restart=always, image tags :latest and :previous, a health
# check, rollback to :previous when the new container does not get healthy.
#
# What it adds to the host (and nothing else):
#   /etc/mail-edge-main/         0700 root  config, purpose keys, pinned edge
#                                           host keys, secrets, preparation
#                                           PUBLIC keys, reserved names
#   /etc/mail-edge-main/limits.env  0600 root  the private abuse and trust
#                                           limits; written by the operator,
#                                           never in the repository; this
#                                           script refuses to run without it
#   /etc/mail-edge-prep/         0700 root  preparation PRIVATE keys; never
#                                           mounted into this container
#   /var/lib/mail-edge-main/     0700 root  database, queues, logs, audit log
#   /usr/local/sbin/mail-edge-main          operator command
#   Podman image mail-edge-main, container mail-edge-main (host network, no
#   published port, nothing listening), podman-restart.service enabled so
#   the container comes back after a reboot.
# It does not touch Plesk, Imunify360, their mail or firewall settings, the
# host's Postfix, Docker, Keycloak or the relay container. It opens no port.
#
# Secrets (Cloudflare token, Keycloak client secret) are stored separately
# with 'mail-edge-main set-token' and 'mail-edge-main set-keycloak-secret';
# this script never reads, prints or logs them.

set -Eeuo pipefail
umask 077

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
ETC=/etc/mail-edge-main
PREP=/etc/mail-edge-prep
VAR=/var/lib/mail-edge-main
WRAPPER=/usr/local/sbin/mail-edge-main
CONTAINER=mail-edge-main
IMAGE=mail-edge-main
PURPOSES="pull recipients learn cert submit logdrop"
HEALTH_WAIT_SECONDS=180

log()  { printf 'mail-edge-main install: %s\n' "$*"; }
warn() { printf 'mail-edge-main install: WARNING: %s\n' "$*" >&2; }
die()  { printf 'mail-edge-main install: ERROR: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '3,9p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

NEW_CONFIG=""
KEYS_ONLY=0
REBUILD=0
while [ "$#" -gt 0 ]; do
    case "$1" in
        --config) [ -n "${2:-}" ] || usage; NEW_CONFIG="$2"; shift 2 ;;
        --keys-only) KEYS_ONLY=1; shift ;;
        --rebuild) REBUILD=1; shift ;;
        *) usage ;;
    esac
done

# ------------------------------------------------------------------ preconditions
[ "$(id -u)" -eq 0 ] || die "run as root"
. /etc/os-release
[ "${ID:-}" = ubuntu ] && [ "${VERSION_ID:-}" = "24.04" ] || die "expected Ubuntu 24.04, found ${PRETTY_NAME:-unknown}"
for cmd in podman openssl ssh-keygen python3 chattr sha256sum; do
    command -v "$cmd" >/dev/null 2>&1 || die "$cmd is not installed"
done
[ -f "$SRC/main/Containerfile" ] || die "run from a checkout: $SRC/main/Containerfile not found"

install -d -m 0700 -o root -g root "$ETC" "$ETC/keys" "$ETC/secrets" "$ETC/prep" "$PREP" "$VAR"

# Hash key of this installation (contact and network-prefix hashes). Created
# once, never printed, never replaced: a new key makes every stored contact
# and prefix hash meaningless (see RUNBOOK, "Metadata on the main server").
if [ ! -s "$ETC/secrets/contact-hash.key" ]; then
    key_tmp="$(mktemp "$ETC/secrets/.tmp.XXXXXX")"
    openssl rand -hex 32 >"$key_tmp" || { rm -f "$key_tmp"; die "cannot create the contact hash key"; }
    chmod 0600 "$key_tmp"
    mv -f "$key_tmp" "$ETC/secrets/contact-hash.key"
    log "created $ETC/secrets/contact-hash.key (0600 root)"
fi

# ------------------------------------------------------------------ operator command
# Installed first: it generates the preparation keys below.
rm -f "$WRAPPER.new"
install -m 0700 -o root -g root "$SRC/main/bin/mail-edge-main-host" "$WRAPPER.new"
mv -f "$WRAPPER.new" "$WRAPPER"   # also replaces the symlink of the earlier layout

# ------------------------------------------------------------------ keys
# Purpose keys: one per gate purpose. The private halves never leave this host.
for purpose in $PURPOSES; do
    key="$ETC/keys/$purpose"
    if [ ! -f "$key" ]; then
        ssh-keygen -q -t ed25519 -N "" -C "mail-edge-$purpose@$(hostname -s)" -f "$key"
        log "generated purpose key $purpose"
    fi
    chown root:root "$key" "$key.pub"
    chmod 0600 "$key"
    chmod 0644 "$key.pub"
done

# Preparation key pair (X25519). Intake seals every item to the public half;
# the private half is read only by the conversion stage on this host.
if [ ! -s "$PREP/current" ]; then
    kid="$("$WRAPPER" prep-new | sed -n 's/^PREP_KEY_ID=//p')"
    log "generated preparation key $kid"
fi
chmod 0700 "$PREP"
find "$PREP" -maxdepth 1 -type f -exec chown root:root {} + -exec chmod 0600 {} +
PREP_KID="$(cat "$PREP/current")"
[ -f "$PREP/$PREP_KID.pem" ] && [ -f "$ETC/prep/$PREP_KID.pub" ] || die "preparation key $PREP_KID is incomplete (see RUNBOOK.md, key rotation)"
PREP_PUB="$(tr -d '\n' < "$ETC/prep/$PREP_KID.pub")"

if [ "$KEYS_ONLY" -eq 1 ]; then
    echo
    log "public values for the config file (the same file on in1, out1 and here):"
    "$WRAPPER" keys
    exit 0
fi

# ------------------------------------------------------------------ config
CONF="$ETC/mail-edge.env"
# The abuse and trust limits have no values in the repository: they live in
# limits.env, read after the config file and overriding it (RUNBOOK.md,
# "Private limits"). Never printed or logged here.
LIMITS="$ETC/limits.env"
[ -f "$LIMITS" ] || die "no $LIMITS: create it (0600 root) with every key that config.example.env marks <REPLACE: ...>, then run this again"
chown root:root "$LIMITS"; chmod 0600 "$LIMITS"
check_config() { "$SRC/bin/edge-config" --file "$1" --limits "$LIMITS" check main; }
cfg() { "$SRC/bin/edge-config" --file "$CONF" get "$@"; }

OLD_CONF_SUM="$(sha256sum "$CONF" 2>/dev/null | cut -c1-64 || true)"
if [ -n "$NEW_CONFIG" ]; then
    [ -f "$NEW_CONFIG" ] || die "no such file: $NEW_CONFIG"
    check_config "$NEW_CONFIG" || die "config check failed; nothing changed"
    install -m 0600 -o root -g root "$NEW_CONFIG" "$CONF.new"
    # Kept until the new container is healthy; a rollback restores it.
    [ -f "$CONF" ] && install -m 0600 -o root -g root "$CONF" "$CONF.before"
    mv -f "$CONF.new" "$CONF"
fi
[ -f "$CONF" ] || die "no config yet; pass --config FILE"
chown root:root "$CONF"; chmod 0600 "$CONF"
check_config "$CONF" || die "config check failed"
[ "$(cfg PREP_KEY_ID)" = "$PREP_KID" ] && [ "$(cfg PREP_PUBLIC_KEY)" = "$PREP_PUB" ] \
    || die "PREP_KEY_ID/PREP_PUBLIC_KEY in the config are not the current preparation key $PREP_KID; put the lines from 'mail-edge-main keys' into the config (and into in1's)"
for purpose in $PURPOSES; do
    var="$(echo "$purpose" | tr a-z A-Z)_SSH_KEY"
    want="$(cut -d' ' -f2 "$ETC/keys/$purpose.pub")"
    have="$("$SRC/bin/edge-config" --file "$CONF" get "$var" "" | cut -d' ' -f2)"
    [ "$have" = "$want" ] || warn "$var in the config is not this host's $purpose key; the edge will refuse it (run 'mail-edge-main keys')"
done
NEW_CONF_SUM="$(sha256sum "$CONF" | cut -c1-64)"

install -m 0644 -o root -g root "$SRC/main/reserved-localparts.txt" "$ETC/reserved-localparts.txt"

# Pinned host keys of the edges (from the config, taken from the edges
# themselves, never from ssh-keyscan).
port="$(cfg SSH_PORT 22)"
host_entry() { if [ "$port" = 22 ]; then printf '%s,%s' "$1" "$2"; else printf '[%s]:%s,[%s]:%s' "$1" "$port" "$2" "$port"; fi; }
{
    printf '%s %s\n' "$(host_entry "$(cfg INTAKE_IPV4)" "$(cfg INTAKE_HOSTNAME)")" "$(cfg INTAKE_SSH_HOSTKEY)"
    printf '%s %s\n' "$(host_entry "$(cfg SENDER_IPV4)" "$(cfg SENDER_HOSTNAME)")" "$(cfg SENDER_SSH_HOSTKEY)"
} > "$ETC/known_hosts.new"
chmod 0644 "$ETC/known_hosts.new"
mv -f "$ETC/known_hosts.new" "$ETC/known_hosts"

MAIN_IP="$(cfg MAIN_IPV4)"
ip -o addr show | grep -qF "inet $MAIN_IP/" || die "MAIN_IPV4 $MAIN_IP is not configured on this host (the edges accept the purpose keys only from it)"

# ------------------------------------------------------------------ earlier layout
# The first version ran from the host with two systemd timers; remove them.
for unit in mail-edge-cert.timer mail-edge-poll.timer mail-edge-cert.service mail-edge-poll.service; do
    if [ -f "/etc/systemd/system/$unit" ]; then
        systemctl disable --now "$unit" >/dev/null 2>&1 || true
        rm -f "/etc/systemd/system/$unit"
        log "removed $unit of the earlier layout"
    fi
done
systemctl daemon-reload
rm -rf /usr/local/lib/mail-edge-main
if [ -d "$ETC/letsencrypt" ] && [ ! -e "$VAR/letsencrypt/config" ]; then
    # Keep the account and the certificate key (--reuse-key keeps TLSA valid).
    install -d -m 0700 "$VAR/letsencrypt"
    mv "$ETC/letsencrypt" "$VAR/letsencrypt/config"
    find "$VAR/letsencrypt/config/renewal" -name '*.conf' -exec \
        sed -i "s#$ETC/letsencrypt#$VAR/letsencrypt/config#g" {} +
    log "moved the certbot directory to $VAR/letsencrypt/config"
fi
getent group mailedge-main >/dev/null && groupdel mailedge-main && log "removed group mailedge-main of the earlier layout"

# ------------------------------------------------------------------ state
install -d -m 0700 -o root -g root "$VAR/audit"
# Created once. An append-only file refuses chmod, so later runs leave it as is.
[ -e "$VAR/audit/address-audit.jsonl" ] || install -m 0600 -o root -g root /dev/null "$VAR/audit/address-audit.jsonl"
if chattr +a "$VAR/audit/address-audit.jsonl" 2>/dev/null; then
    :
else
    warn "chattr +a failed on $VAR/audit; the audit log is hash-chained but not append-only on this file system"
fi

# ------------------------------------------------------------------ image
STAMP="$(cd "$SRC" && find main/Containerfile main/lib main/bin/mail-edge-main \
            container/lib/edge_config.py container/lib/edge_alerts.py -type f ! -name '*.pyc' -print0 \
         | sort -z | xargs -0 sha256sum | sha256sum | cut -c1-16)"
NEW_IMAGE="$IMAGE:src-$STAMP"
if [ "$REBUILD" -eq 1 ] || ! podman image exists "$NEW_IMAGE"; then
    log "building $NEW_IMAGE"
    build_flags=()
    [ "$REBUILD" -eq 1 ] && build_flags+=(--pull=always --no-cache)
    podman build "${build_flags[@]}" -f "$SRC/main/Containerfile" -t "$NEW_IMAGE" "$SRC" >/dev/null \
        || die "image build failed; the running container is unchanged"
    REBUILT=1
else
    REBUILT=0
fi
podman run --rm --network none --read-only "$NEW_IMAGE" selftest >/dev/null \
    || die "the new image fails its selftest; the running container is unchanged"

# ------------------------------------------------------------------ container
running_image() { podman inspect --format '{{.ImageName}}' "$CONTAINER" 2>/dev/null || true; }
is_healthy() { podman healthcheck run "$CONTAINER" >/dev/null 2>&1; }

start_container() {  # IMAGE
    podman rm -f "$CONTAINER" >/dev/null 2>&1 || true
    podman run -d --name "$CONTAINER" \
        --restart=always \
        --network host \
        --read-only \
        --cap-drop=all \
        --security-opt no-new-privileges \
        --init \
        --pids-limit 256 \
        -v "$ETC:$ETC:ro" \
        -v "$VAR:$VAR:rw" \
        --health-cmd "/opt/mail-edge-main/bin/mail-edge-main health" \
        --health-interval 60s --health-timeout 20s --health-retries 3 \
        --health-start-period 60s --health-on-failure=restart \
        "$1" run >/dev/null
}

wait_healthy() {
    local waited=0
    while [ "$waited" -lt "$HEALTH_WAIT_SECONDS" ]; do
        sleep 5; waited=$((waited + 5))
        podman container exists "$CONTAINER" || return 1
        is_healthy && return 0
    done
    return 1
}

systemctl enable podman-restart.service >/dev/null 2>&1 || warn "could not enable podman-restart.service; the container will not start after a reboot"

CURRENT="$(running_image)"
if [ "$CURRENT" = "localhost/$NEW_IMAGE" ] || [ "$CURRENT" = "$NEW_IMAGE" ]; then
    if [ "$OLD_CONF_SUM" = "$NEW_CONF_SUM" ] && [ "$REBUILT" -eq 0 ] && is_healthy; then
        log "container already runs $NEW_IMAGE with this config and is healthy; nothing to restart"
        DEPLOYED=0
        rm -f "$CONF.before"
    else
        DEPLOYED=1
    fi
else
    DEPLOYED=1
fi

if [ "$DEPLOYED" -eq 1 ]; then
    if podman image exists "$IMAGE:latest"; then
        podman tag "$IMAGE:latest" "$IMAGE:previous"
    fi
    log "starting $CONTAINER from $NEW_IMAGE"
    start_container "$NEW_IMAGE"
    if wait_healthy; then
        podman tag "$NEW_IMAGE" "$IMAGE:latest"
        rm -f "$CONF.before"
        log "$CONTAINER is healthy"
    else
        podman logs --tail 60 "$CONTAINER" >&2 || true
        if podman image exists "$IMAGE:previous" && [ -n "$CURRENT" ]; then
            warn "the new container did not get healthy; rolling back to $IMAGE:previous"
            if [ -f "$CONF.before" ]; then
                mv -f "$CONF.before" "$CONF"
                warn "restored the previous config; the rejected one was $(basename "$NEW_CONFIG")"
            fi
            start_container "$IMAGE:previous"
            wait_healthy || die "rollback failed too; see 'podman logs $CONTAINER'"
            die "deploy failed; the previous image runs again"
        fi
        die "the container did not get healthy; see 'podman logs $CONTAINER'"
    fi
fi

# Keep :latest, :previous and the image in use; drop older source stamps.
keep=" $(podman image inspect --format '{{.Id}}' "$IMAGE:latest" 2>/dev/null) $(podman image inspect --format '{{.Id}}' "$IMAGE:previous" 2>/dev/null) "
podman images --filter "reference=$IMAGE:src-*" --format '{{.Repository}}:{{.Tag}} {{.ID}}' | while read -r ref id; do
    case "$keep" in *" $id"*) ;; *) podman rmi "$ref" >/dev/null 2>&1 || true ;; esac
done

# ------------------------------------------------------------------ summary
echo
log "public values for the config file:"
"$WRAPPER" keys
echo
[ -f "$ETC/secrets/keycloak-client-secret" ] || log "next: mail-edge-main set-keycloak-secret, then mail-edge-main keycloak-check"
[ -f "$ETC/secrets/cloudflare.ini" ] || log "next: mail-edge-main set-token, then mail-edge-main verify-token and mail-edge-main cert-renew"
[ -f "$ETC/secrets/alert-smtp-password" ] || log "next: mail-edge-main set-alert-password, then mail-edge-main alert-test (independent alert channel)"
log "status: mail-edge-main status"
