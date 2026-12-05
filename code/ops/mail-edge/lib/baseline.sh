# Baseline for both roles: packages, accounts, SSH, firewall, updates,
# watchdog, journald, time. Sourced by install.sh.
# shellcheck shell=bash

# Refuse to run where finishing the install would lock the operator out.
# After install, admin SSH is accepted only from the main server (ProxyJump)
# and only with the configured admin keys.
guard_lockout() {
    local ip port main main6 fpr line
    ip="$(ssh_client_ip || true)"
    if [ -z "$ip" ]; then
        log "lockout guard: console session"
        return 0
    fi
    main="$(cfg MAIN_IPV4)"
    main6="$(cfg MAIN_IPV6 '')"
    if [ "$ip" != "$main" ] && { [ -z "$main6" ] || [ "$ip" != "$main6" ]; }; then
        die "this SSH session comes from $ip, not from the main server ($main).
After install, root SSH is accepted only from the main server. Reconnect through it:
    ssh -J root@<main server> root@<this host>
and run install.sh again (or use the provider console)."
    fi
    # Which key opened this session? sshd logs it with the client port.
    port="$(printf '%s' "$SSH_CONNECTION" | awk '{print $2}')"
    line="$(journalctl -q -u ssh.service -u ssh.socket --since '-7d' -o cat 2>/dev/null \
        | grep -F "Accepted publickey for root from $ip port $port " | tail -n 1 || true)"
    fpr="$(printf '%s' "$line" | grep -oE 'SHA256:[A-Za-z0-9+/]+' | tail -n 1 || true)"
    if [ -z "$fpr" ]; then
        if [ "$(id -un)" = root ] && [ -n "${SUDO_USER:-}" ]; then
            die "run install.sh from a direct root session (ProxyJump), not through sudo"
        fi
        warn "lockout guard: cannot tell which key opened this session; make sure it is one of ADMIN_SSH_KEY_n"
        return 0
    fi
    local n key
    for n in 1 2 3 4 5 6 7 8 9; do
        key="$(cfg "ADMIN_SSH_KEY_$n" '')"
        [ -n "$key" ] || continue
        if [ "$(printf '%s\n' "$key" | ssh-keygen -lf - 2>/dev/null | awk '{print $2}')" = "$fpr" ]; then
            log "lockout guard: ProxyJump session from the main server with admin key $n"
            return 0
        fi
    done
    die "this session uses key $fpr, which is not one of ADMIN_SSH_KEY_n; installing would lock it out"
}

baseline_packages() {
    local role="$1" extras="$2" pkgs
    pkgs=(podman nftables unattended-upgrades python3 openssl ca-certificates
          systemd-timesyncd iproute2 openssh-server)
    if [ "$extras" = yes ]; then pkgs+=(nmap); fi
    local missing=()
    for p in "${pkgs[@]}"; do
        dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q "install ok installed" || missing+=("$p")
    done
    if [ "${#missing[@]}" -gt 0 ]; then
        log "installing packages: ${missing[*]}"
        DEBIAN_FRONTEND=noninteractive apt-get update -qq
        DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${missing[@]}" >/dev/null
    fi
    # Nothing on the edge offers mail storage or access; make sure no MTA or
    # mail access package from the image is running on the host itself.
    local p
    for p in postfix exim4-daemon-light exim4-daemon-heavy dovecot-core; do
        if dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q "install ok installed"; then
            die "host package $p is installed; the MTA runs only in the container. Remove it first."
        fi
    done
}

baseline_accounts() {
    if ! getent group mailedge >/dev/null; then
        groupadd -g "$EDGE_UID" mailedge
    fi
    if ! id mailedge >/dev/null 2>&1; then
        useradd -u "$EDGE_UID" -g mailedge -d "$DATA" -M -s /bin/sh -c "mail-edge gate" mailedge
    fi
    [ "$(id -u mailedge)" = "$EDGE_UID" ] || die "user mailedge exists with uid $(id -u mailedge), expected $EDGE_UID"
    passwd -l mailedge >/dev/null 2>&1 || true
}

install_tree() {
    if [ "$SRC" = "$PREFIX" ]; then
        return 0
    fi
    local new="$PREFIX.new.$$"
    rm -rf "$new"
    install -d -m 0755 "$new"
    cp -a "$SRC/bin" "$SRC/container" "$SRC/lib" "$SRC/systemd" \
          "$SRC/install.sh" "$SRC/uninstall.sh" "$SRC/config.example.env" "$new/"
    cp -a "$SRC"/*.md "$new/" 2>/dev/null || true
    chown -R root:root "$new"
    chmod -R go-w "$new"
    chmod 0755 "$new"/bin/* "$new"/container/bin/* "$new/install.sh" "$new/uninstall.sh"
    find "$new" -name '__pycache__' -prune -exec rm -rf {} +
    rm -rf "$PREFIX.old"
    if [ -d "$PREFIX" ]; then mv "$PREFIX" "$PREFIX.old"; fi
    mv "$new" "$PREFIX"
    rm -rf "$PREFIX.old"
    ln -sfn "$PREFIX/bin/mail-edge" /usr/local/sbin/mail-edge
    log "installed tree to $PREFIX"
}

baseline_config_permissions() {
    chown root:mailedge "$ETC" "$CONFIG"
    chmod 0750 "$ETC"
    chmod 0640 "$CONFIG"
    # The intake filter (in1) and the gate (out1) read it as user mailedge.
    if [ -f "$LIMITS" ]; then
        chown root:mailedge "$LIMITS"
        chmod 0640 "$LIMITS"
    fi
    install -d -m 0700 -o root -g root "$SECRETS"
    install -d -m 0755 -o root -g root "$GENERATED"
}

baseline_host() {
    local role="$1" host ip v6 tz
    if [ "$role" = intake ]; then
        host="$(cfg INTAKE_HOSTNAME)"; ip="$(cfg INTAKE_IPV4)"; v6="$(cfg INTAKE_IPV6 '')"
    else
        host="$(cfg SENDER_HOSTNAME)"; ip="$(cfg SENDER_IPV4)"; v6="$(cfg SENDER_IPV6 '')"
    fi
    if [ "$(hostname -f 2>/dev/null || hostname)" != "$host" ]; then
        hostnamectl set-hostname "$host"
        log "hostname set to $host"
    fi
    local ip_re="${ip//./\\.}" host_re="${host//./\\.}"
    if ! grep -qE "^${ip_re}[[:space:]]+${host_re}( |$)" /etc/hosts; then
        sed -i "/[[:space:]]${host_re}\$/d; /[[:space:]]${host_re}[[:space:]]/d" /etc/hosts
        printf '%s %s %s\n' "$ip" "$host" "${host%%.*}" >> /etc/hosts
    fi
    tz="$(cfg TIMEZONE Etc/UTC)"
    if [ "$(timedatectl show -p Timezone --value 2>/dev/null)" != "$tz" ]; then
        timedatectl set-timezone "$tz"
    fi
    systemctl enable --now systemd-timesyncd.service >/dev/null 2>&1 || warn "timesyncd not started"

    {
        echo "# mail-edge baseline"
        echo "kernel.panic = 10"
        echo "kernel.panic_on_oops = 1"
        echo "vm.swappiness = 10"
        echo "net.ipv4.tcp_syncookies = 1"
        echo "net.ipv4.conf.all.accept_redirects = 0"
        echo "net.ipv4.conf.default.accept_redirects = 0"
        echo "net.ipv4.conf.all.send_redirects = 0"
        echo "net.ipv4.conf.all.accept_source_route = 0"
        if [ "$role" = intake ]; then
            echo "# redis (local fuzzy storage) background saves"
            echo "vm.overcommit_memory = 1"
        fi
        if [ -z "$v6" ]; then
            echo "# IPv4 only: no IPv6 address is configured for this host"
            echo "net.ipv6.conf.all.disable_ipv6 = 1"
            echo "net.ipv6.conf.default.disable_ipv6 = 1"
            echo "net.ipv6.conf.lo.disable_ipv6 = 0"
        fi
    } | write_file 0644 root:root /etc/sysctl.d/90-mail-edge.conf && sysctl -q --system >/dev/null || true

    # Swap: 2 GB hosts run rspamd; a small swap file absorbs peaks.
    if [ -z "$(swapon --noheadings --show=NAME)" ]; then
        fallocate -l 1G /swapfile && chmod 0600 /swapfile && mkswap -q /swapfile >/dev/null && swapon /swapfile
        grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
        log "1 GB swap file added"
    fi

    # Hang protection: systemd feeds a watchdog (softdog where the VM has no
    # hardware watchdog); a hung kernel or PID 1 reboots the host.
    printf 'softdog\n' | write_file 0644 root:root /etc/modules-load.d/mail-edge-softdog.conf || true
    if [ ! -e /dev/watchdog ]; then
        modprobe softdog 2>/dev/null || warn "softdog module not available; relying on the hypervisor watchdog"
    fi
    install -d -m 0755 /etc/systemd/system.conf.d
    printf '[Manager]\nRuntimeWatchdogSec=60s\nRebootWatchdogSec=10min\n' \
        | write_file 0644 root:root /etc/systemd/system.conf.d/50-mail-edge-watchdog.conf \
        && systemctl daemon-reexec || true

    # Journal: the mail container's Postfix and rspamd lines carry sender and
    # recipient addresses. A fixed retention of LOG_RETENTION_DAYS for the
    # whole journal of this single-purpose host; one journal file per day,
    # so a line is gone at most one day after the limit. Nothing is passed
    # on to a syslog daemon (no copy in /var/log with its own rotation).
    local log_days
    log_days="$(cfg LOG_RETENTION_DAYS 7)"
    if grep -Eqs '^[^#]*imjournal' /etc/rsyslog.conf /etc/rsyslog.d/*.conf; then
        die "rsyslog reads the journal directly (imjournal in /etc/rsyslog.conf or /etc/rsyslog.d): mail log lines would be kept in /var/log beyond LOG_RETENTION_DAYS; remove that module or rsyslog, then re-run"
    fi
    install -d -m 0755 /etc/systemd/journald.conf.d
    printf '[Journal]\nStorage=persistent\nSystemMaxUse=400M\nMaxRetentionSec=%sday\nMaxFileSec=1day\nForwardToSyslog=no\n' "$log_days" \
        | write_file 0644 root:root /etc/systemd/journald.conf.d/50-mail-edge.conf \
        && systemctl restart systemd-journald || true
}

baseline_ssh() {
    local role="$1" main main6 port allow from opts n key
    main="$(cfg MAIN_IPV4)"; main6="$(cfg MAIN_IPV6 '')"; port="$(cfg SSH_PORT 22)"
    from="$main"; allow="root@$main mailedge@$main"
    if [ -n "$main6" ]; then from="$from,$main6"; allow="$allow root@$main6 mailedge@$main6"; fi

    install -d -m 0755 -o root -g root /etc/ssh/authorized_keys
    {
        echo "# mail-edge admin keys (root). Generated by install.sh from ADMIN_SSH_KEY_n."
        for n in 1 2 3 4 5 6 7 8 9; do
            key="$(cfg "ADMIN_SSH_KEY_$n" '')"
            [ -n "$key" ] && printf 'from="%s",no-agent-forwarding,no-X11-forwarding,no-port-forwarding %s\n' "$from" "$key"
        done
    } | write_file 0644 root:root /etc/ssh/authorized_keys/root || true

    opts="restrict,from=\"$from\""
    {
        echo "# mail-edge purpose keys. Each key runs one forced command; see INTERFACE.md."
        if [ "$role" = intake ]; then
            printf '%s,command="%s/bin/edge-gate pull" %s\n'       "$opts" "$PREFIX" "$(cfg PULL_SSH_KEY)"
            printf '%s,command="%s/bin/edge-gate recipients" %s\n' "$opts" "$PREFIX" "$(cfg RECIPIENTS_SSH_KEY)"
            printf '%s,command="%s/bin/edge-gate learn" %s\n'      "$opts" "$PREFIX" "$(cfg LEARN_SSH_KEY)"
            printf '%s,command="%s/bin/edge-gate cert" %s\n'       "$opts" "$PREFIX" "$(cfg CERT_SSH_KEY)"
        else
            printf '%s,command="%s/bin/edge-gate submit" %s\n'     "$opts" "$PREFIX" "$(cfg SUBMIT_SSH_KEY)"
            printf '%s,command="%s/bin/edge-gate logdrop" %s\n'    "$opts" "$PREFIX" "$(cfg LOGDROP_SSH_KEY)"
        fi
    } | write_file 0644 root:root /etc/ssh/authorized_keys/mailedge || true

    local family=inet dropin=/etc/ssh/sshd_config.d/00-mail-edge.conf
    if [ -n "$(cfg "$( [ "$role" = intake ] && echo INTAKE_IPV6 || echo SENDER_IPV6 )" '')" ]; then family=any; fi
    if [ -f "$dropin" ]; then cp -p "$dropin" "$dropin.previous"; else rm -f "$dropin.previous"; fi
    cat <<EOF | write_file 0644 root:root "$dropin" || true
# mail-edge: generated by install.sh. Loaded first, so these values win.
Port $port
AddressFamily $family
PermitRootLogin prohibit-password
PubkeyAuthentication yes
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitEmptyPasswords no
AuthorizedKeysFile /etc/ssh/authorized_keys/%u
AllowUsers $allow
AllowAgentForwarding no
AllowTcpForwarding no
AllowStreamLocalForwarding no
X11Forwarding no
PermitTunnel no
PermitUserEnvironment no
MaxAuthTries 3
LoginGraceTime 20
ClientAliveInterval 120
ClientAliveCountMax 3
LogLevel VERBOSE
EOF
    if ! sshd -t; then
        if [ -f "$dropin.previous" ]; then mv "$dropin.previous" "$dropin"; else rm -f "$dropin"; fi
        die "sshd configuration test failed; previous SSH settings restored"
    fi
    rm -f "$dropin.previous"
    # Ubuntu 24.04 starts sshd through ssh.socket, which ignores Port and
    # address settings; run the plain service instead. Open sessions stay.
    if systemctl is-enabled ssh.socket >/dev/null 2>&1; then
        systemctl disable --now ssh.socket >/dev/null 2>&1 || true
        systemctl enable ssh.service >/dev/null 2>&1
        systemctl restart ssh.service
    else
        systemctl enable ssh.service >/dev/null 2>&1
        systemctl reload-or-restart ssh.service
    fi
    systemctl is-active --quiet ssh.service || die "ssh.service is not running; check from the console"
    log "ssh: key only, root and gate access from the main server only"
}

baseline_firewall() {
    local role="$1" main main6 port v6 own
    main="$(cfg MAIN_IPV4)"; main6="$(cfg MAIN_IPV6 '')"; port="$(cfg SSH_PORT 22)"
    if [ "$role" = intake ]; then v6="$(cfg INTAKE_IPV6 '')"; else v6="$(cfg SENDER_IPV6 '')"; fi
    {
        cat <<EOF
# mail-edge host firewall ($role). Generated by install.sh; loaded by
# mail-edge-firewall.service. Default deny inbound.
table inet mail_edge
delete table inet mail_edge
table inet mail_edge {
    chain input {
        type filter hook input priority filter; policy drop;
        iif "lo" accept
        ct state invalid drop
        ct state established,related accept
        ip protocol icmp icmp type { echo-request, destination-unreachable, time-exceeded, parameter-problem } limit rate 20/second accept
EOF
        if [ -n "$v6" ]; then
            cat <<EOF
        ip6 nexthdr icmpv6 icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-advert, echo-request, destination-unreachable, packet-too-big, time-exceeded, parameter-problem } limit rate 50/second accept
EOF
        fi
        echo "        ip saddr $main tcp dport $port accept"
        if [ -n "$main6" ] && [ -n "$v6" ]; then
            echo "        ip6 saddr $main6 tcp dport $port accept"
        fi
        if [ "$role" = intake ]; then
            echo "        tcp dport 25 accept"
        fi
        cat <<EOF
    }
    chain forward {
        type filter hook forward priority filter; policy drop;
    }
    chain output {
        type filter hook output priority filter; policy accept;
EOF
        if [ "$role" = intake ]; then
            echo "        # Intake never sends mail: no outbound SMTP."
            echo "        tcp dport { 25, 465, 587 } reject with tcp reset"
        else
            echo "        # The sender submits nowhere but port 25."
            echo "        tcp dport { 465, 587 } reject with tcp reset"
        fi
        cat <<EOF
    }
}
EOF
    } | write_file 0644 root:root "$GENERATED/firewall.nft" || true
    nft -c -f "$GENERATED/firewall.nft" || die "firewall rules do not parse"
    install_file 0644 root:root "$PREFIX/systemd/mail-edge-firewall.service" "$UNIT_DIR/mail-edge-firewall.service" || true
    systemctl daemon-reload
    systemctl enable mail-edge-firewall.service >/dev/null 2>&1
    systemctl restart mail-edge-firewall.service
    own="$( [ "$role" = intake ] && cfg INTAKE_IPV4 || cfg SENDER_IPV4 )"
    log "firewall: inbound default deny on $own; SSH from $main only$( [ "$role" = intake ] && echo '; SMTP 25 open' )"
}

baseline_updates() {
    local role="$1" when
    if [ "$role" = intake ]; then when="$(cfg INTAKE_REBOOT_TIME 03:10)"; else when="$(cfg SENDER_REBOOT_TIME 03:40)"; fi
    cat <<EOF | write_file 0644 root:root /etc/apt/apt.conf.d/20auto-upgrades || true
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
    cat <<EOF | write_file 0644 root:root /etc/apt/apt.conf.d/52mail-edge-unattended || true
// mail-edge: security updates install unattended; a required reboot
// happens in the night window below.
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-WithUsers "true";
Unattended-Upgrade::Automatic-Reboot-Time "$when";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
EOF
    systemctl enable --now unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1 || true
}
