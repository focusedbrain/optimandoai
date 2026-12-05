# Sender role setup. Sourced by install.sh.
# shellcheck shell=bash

sender_setup() {
    install -d -m 0755 -o root -g root "$DATA" "$PF_SPOOL"
    local d
    for d in state state/alerts state/events state/submissions state/submissions/id state/submissions/qid main-logs; do
        install -d -m 0750 -o mailedge -g mailedge "$DATA/$d"
    done
    local selector key
    selector="$(cfg DKIM_SELECTOR)"
    key="$SECRETS/dkim/$selector.key"
    install -d -m 0700 -o root -g root "$SECRETS/dkim"
    if [ ! -s "$key" ]; then
        # Generated here and never copied off this host. The private key is
        # never printed; mail-edge dkim-record prints the public DNS record.
        ( umask 077; openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$key.tmp" 2>/dev/null )
        mv "$key.tmp" "$key"
        log "DKIM key generated for selector $selector"
    fi
    chown root:root "$key"
    chmod 0600 "$key"
}

sender_finish() {
    if ! "$PREFIX/bin/mail-edge" selftest; then
        die "self-test failed (see above)"
    fi
    log "preflight (PTR, A, DKIM, SPF):"
    if "$PREFIX/bin/mail-edge" preflight; then
        log "sending enabled"
    else
        warn "sending stays disabled until the preflight passes; the timer re-checks hourly, or run: mail-edge preflight"
    fi
    "$PREFIX/bin/edge-health" || true
    print_host_key SENDER_SSH_HOSTKEY
    echo
    log "DKIM record to publish (dns.md, step 2):"
    "$PREFIX/bin/mail-edge" dkim-record
}
