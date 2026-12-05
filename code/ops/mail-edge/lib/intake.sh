# Intake role setup. Sourced by install.sh.
# shellcheck shell=bash

intake_setup() {
    install -d -m 0755 -o root -g root "$DATA" "$PF_SPOOL"
    local d
    for d in spool spool/new spool/tmp selftest ledger state state/alerts recipients tls tls/releases; do
        install -d -m 0750 -o mailedge -g mailedge "$DATA/$d"
    done
    local licensed
    licensed="$(cfg LICENSED_RBL_FILE '')"
    if [ -n "$licensed" ]; then
        [ -f "$licensed" ] || die "LICENSED_RBL_FILE $licensed does not exist"
        chown root:root "$licensed"
        chmod 0600 "$licensed"
    fi
}

intake_finish() {
    log "running the self-test (live SMTP against $(cfg INTAKE_IPV4):25)"
    if ! "$PREFIX/bin/mail-edge" selftest; then
        die "self-test failed; do not set the MX record (see RUNBOOK.md \"Self-test failures\")"
    fi
    "$PREFIX/bin/edge-health" || true
    print_host_key INTAKE_SSH_HOSTKEY
    cat <<EOF

mail-edge intake is running on $(cfg INTAKE_HOSTNAME).
Next steps (RUNBOOK.md "Bring intake into service"):
  1. Main server: push the recipient table (purpose key "recipients").
  2. Main server: install main/, store the token, run mail-edge-main cert-renew; it pushes the
     certificate with put-cert. Then here: mail-edge tlsa-record (DANE, last DNS step).
  3. Main server: check that the pull works (purpose key "pull": list).
  4. Only then publish the MX record (dns.md, step 4).
EOF
}
