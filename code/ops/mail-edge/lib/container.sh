# Container image, Quadlet unit and host timers. Sourced by install.sh.
# shellcheck shell=bash

container_image() {
    # The first build happens before the unit exists; edge-image promotes
    # only once mail-edge.service can start, so build and verify here.
    if ! podman image exists localhost/mail-edge:current; then
        local stamp
        stamp="$(cd "$PREFIX/container" && find . -type f ! -path '*/__pycache__/*' -print0 \
            | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -c1-12)"
        log "building the container image (first install, takes a few minutes)"
        podman build --pull=newer --format oci -t "localhost/mail-edge:src-$stamp" \
            -f "$PREFIX/container/Containerfile" "$PREFIX/container" > /var/log/mail-edge-image-build.log 2>&1 \
            || { tail -n 30 /var/log/mail-edge-image-build.log >&2; die "image build failed"; }
        podman run --rm --network none -v /etc/mail-edge:/etc/mail-edge:ro \
            --entrypoint /opt/mail-edge/bin/edge-verify "localhost/mail-edge:src-$stamp" \
            || die "the new image does not accept this config (see above)"
        podman tag "localhost/mail-edge:src-$stamp" localhost/mail-edge:current
        echo "$stamp" > "$DATA/state/image-source"
    fi
}

container_unit() {
    install -d -m 0755 "$QUADLET_DIR"
    # Returns 1 when unchanged; the container is restarted either way.
    install_file 0644 root:root "$PREFIX/systemd/mail-edge.container" "$QUADLET_DIR/mail-edge.container" || true
    systemctl daemon-reload
    /usr/lib/systemd/system-generators/podman-system-generator --dryrun >/dev/null 2>&1 \
        || die "Quadlet cannot parse $QUADLET_DIR/mail-edge.container"
}

host_units() {
    local role="$1" extras="$2" units u refresh
    units=(mail-edge-health mail-edge-retention mail-edge-image-refresh)
    if [ "$role" = sender ]; then
        units+=(mail-edge-preflight mail-edge-events mail-edge-watch mail-edge-alert-mail)
    fi
    if [ "$extras" = yes ]; then units+=(mail-edge-extras); fi
    if [ "$role" = intake ]; then refresh="$(cfg INTAKE_IMAGE_REFRESH 'Sun *-*-* 04:10:00')"
    else refresh="$(cfg SENDER_IMAGE_REFRESH 'Sun *-*-* 04:40:00')"; fi
    systemd-analyze calendar "$refresh" >/dev/null 2>&1 || die "image refresh schedule '$refresh' is not a valid OnCalendar value"

    for u in "${units[@]}"; do
        install_file 0644 root:root "$PREFIX/systemd/$u.service" "$UNIT_DIR/$u.service" || true
        sed -e "s|{{IMAGE_REFRESH}}|$refresh|" -e "s|{{EXTRAS_TIME}}|$(cfg EXTRAS_TIME 02:20)|" \
            "$PREFIX/systemd/$u.timer" | write_file 0644 root:root "$UNIT_DIR/$u.timer" || true
    done
    # Timers of the other role or of disabled extras must not linger.
    for u in mail-edge-preflight mail-edge-events mail-edge-watch mail-edge-alert-mail mail-edge-extras; do
        if [[ " ${units[*]} " != *" $u "* ]] && [ -f "$UNIT_DIR/$u.timer" ]; then
            systemctl disable --now "$u.timer" >/dev/null 2>&1 || true
            rm -f "$UNIT_DIR/$u.timer" "$UNIT_DIR/$u.service"
        fi
    done
    systemctl daemon-reload
    for u in "${units[@]}"; do
        systemctl enable --now "$u.timer" >/dev/null 2>&1
    done
}

container_start_and_wait() {
    # Quadlet units are generated, not enabled; [Install] makes them start
    # at boot. Config changes take effect at container start (edge-render).
    systemctl restart mail-edge.service
    for _ in $(seq 1 72); do
        if podman healthcheck run mail-edge >/dev/null 2>&1; then
            log "container healthy"
            # A changed tree gets a new image now that the unit is running.
            "$PREFIX/bin/edge-image" ensure || die "image update failed; previous image restored"
            return 0
        fi
        sleep 5
    done
    journalctl -u mail-edge.service -n 40 --no-pager >&2 || true
    die "container did not become healthy within 6 minutes"
}
