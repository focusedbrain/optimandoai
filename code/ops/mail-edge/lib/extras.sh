# Operator extras on out1 (install.sh --operator-extras): nightly
# reachability, a low-rate port scan of our own hosts, blocklist check.
# The timer is installed by host_units, nmap by baseline_packages.
# Sourced by install.sh.
# shellcheck shell=bash

extras_setup() {
    command -v nmap >/dev/null || die "nmap missing"
    log "operator extras enabled (nightly at $(cfg EXTRAS_TIME 02:20))"
}

extras_remove() {
    # host_units removes the timer; the last report stays for reference.
    :
}
