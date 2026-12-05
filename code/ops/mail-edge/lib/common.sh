# Shared helpers for install.sh and uninstall.sh. Sourced, not executed.
# shellcheck shell=bash

PREFIX=/usr/local/lib/mail-edge
ETC=/etc/mail-edge
CONFIG="$ETC/mail-edge.env"
LIMITS="$ETC/limits.env"   # out1: the private sending budget (never in the repository)
SECRETS="$ETC/secrets"
DATA=/var/lib/mail-edge
PF_SPOOL=/var/lib/mail-edge-postfix
GENERATED="$ETC/generated"
EDGE_UID=2650
UNIT_DIR=/etc/systemd/system
QUADLET_DIR=/etc/containers/systemd

log()  { printf 'mail-edge: %s\n' "$*"; }
warn() { printf 'mail-edge: WARNING: %s\n' "$*" >&2; }
die()  { printf 'mail-edge: ERROR: %s\n' "$*" >&2; exit 1; }

# cfg KEY [DEFAULT]: one value from the config, via edge-config (the file is
# never sourced).
cfg() {
    if [ "$#" -eq 2 ]; then
        "$SRC/bin/edge-config" --file "$CONFIG" get "$1" "$2"
    else
        "$SRC/bin/edge-config" --file "$CONFIG" get "$1"
    fi
}
cfg_list() { "$SRC/bin/edge-config" --file "$CONFIG" list "$1"; }

# install_file MODE OWNER:GROUP SRC DST: copy only when content differs.
install_file() {
    local mode="$1" owner="$2" src="$3" dst="$4"
    if [ -f "$dst" ] && cmp -s "$src" "$dst"; then
        chmod "$mode" "$dst"; chown "$owner" "$dst"
        return 1
    fi
    install -m "$mode" -o "${owner%%:*}" -g "${owner##*:}" "$src" "$dst"
    return 0
}

# write_file MODE OWNER:GROUP DST < content: same as install_file from stdin.
write_file() {
    local tmp
    tmp="$(mktemp)"
    cat > "$tmp"
    local rc=0
    install_file "$1" "$2" "$tmp" "$3" || rc=$?
    rm -f "$tmp"
    return "$rc"
}

# render SRC: replace {{KEY}} with config values; unknown keys are fatal.
render() {
    python3 - "$1" "$CONFIG" "$SRC/container/lib" <<'PY'
import re, sys
sys.path.insert(0, sys.argv[3])
from edge_config import Config
cfg = Config.from_file(sys.argv[2])
extra = dict(cfg.values)
text = open(sys.argv[1], encoding="utf-8").read()
def sub(m):
    key = m.group(1)
    if key not in extra:
        raise SystemExit(f"render: {sys.argv[1]} uses unknown setting {key}")
    return extra[key]
sys.stdout.write(re.sub(r"\{\{([A-Z0-9_]+)\}\}", sub, text))
PY
}

# Is this process running in an SSH session, and from which address?
ssh_client_ip() { [ -n "${SSH_CONNECTION:-}" ] && printf '%s' "${SSH_CONNECTION%% *}"; }

# Print this host's SSH host key in the form the main server's config pins.
print_host_key() {
    local key="$1"
    log "host key for the main server's config (main/install.sh pins it):"
    printf '%s="%s"\n' "$key" "$(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
}
