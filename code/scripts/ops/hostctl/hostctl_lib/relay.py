"""The relay role on the relay host (out1): what apply does, in this order.

Before the firewall step of the base role (relay_steps_before):
  1. the pinned server packages (relay_packages: PostgreSQL, Patroni, pgBackRest from PGDG; etcd);
  2. Ubuntu packages: WireGuard tools, Clevis, cryptsetup, nginx, certbot, podman;
  3. the relay's own user, wrdesk-relay, uid and gid 51249 (firewall.RELAY_UID): no outbound rule;
  4. the tunnel: this host's WireGuard key (made here, never leaves) and interface wg-relay, which
     listens; main's public key once main's block is known.
The base role's firewall step then loads the relay's rules (firewall.role_rules).

After the outside check (relay_steps_after), only when main's block is known, so the tunnel and
the key release can answer:
  5. secrets: database passwords and the routing key, generated here, root only, never printed;
  6. the data volume: a LUKS2 file, unlocked by main's key release (Clevis and Tang, pinned by
     thumbprint) and by a recovery passphrase printed once; opened at boot by
     wrdesk-relay-volume.service, which retries and never blocks the boot;
  7. etcd and Patroni with PostgreSQL, one node, on 127.0.0.1, its data on the volume;
  8. the database: the relay database, its roles (db/bootstrap.sql) and their passwords;
  9. the login keys (JWKS): fetched by hostctl as root, served to the relay by nginx on loopback,
     so the relay itself needs no outbound connection;
 10. nginx: port 80 for the certificate challenge only; 443 once the certificate exists;
 11. the image, built here from this checkout (Dockerfile: base image by digest, pnpm by hash,
     packages by pnpm-lock.yaml); its migration; the relay container as uid 51249;
 12. the backup (pgBackRest to an S3 bucket), only with relay.backup_repository in the inventory;
 13. the certificate (Let's Encrypt, HTTP-01), once relay.<name> points to this host;
 14. on the first start, a reboot that measures how long the relay is down.
A step whose result is in place plans nothing: an unchanged relay keeps running.
"""

from __future__ import annotations

import base64
import hashlib
import json
import posixpath
import secrets
import time

from . import dns, firewall, paths, pins, relay_packages, services
from .inventory import HostEntry, Inventory
from .plan import Change
from .relay_checks import STATE_FILE, read_state
from .system import Host, HostError

IFACE = "wg-relay"
WG_DIR = "/etc/wireguard"
WG_KEY = f"{WG_DIR}/{IFACE}.key"
WG_CONF = f"{WG_DIR}/{IFACE}.conf"
WG_UNIT = f"wg-quick@{IFACE}.service"
ETC = "/etc/wrdesk-relay"
SECRETS = f"{ETC}/secrets"
PATRONI_CONF = f"{ETC}/patroni.yml"
PATRONI_ENV = f"{SECRETS}/patroni.env"
APP_PW = f"{SECRETS}/relay_app.password"
OWNER_PW = f"{SECRETS}/relay_owner.password"
ROUTING_KEYS = f"{SECRETS}/routing-keys.json"
DM_NAME = "wrdesk-relay-pgdata"
MAPPER = f"/dev/mapper/{DM_NAME}"
MOUNT = "/var/lib/wrdesk-relay/pgdata"
PG_DATA = f"{MOUNT}/data"
PG_BIN = f"/usr/lib/postgresql/{pins.POSTGRESQL_MAJOR}/bin"
PG_SOCKET = "/var/run/postgresql"
ETCD_DATA = "/var/lib/wrdesk-relay/etcd"
JWKS_DIR = "/var/lib/wrdesk-relay/jwks"
JWKS_FILE = f"{JWKS_DIR}/jwks.json"
JWKS_PORT = 51250
JWKS_REFRESH_S = 300
ACME_ROOT = "/var/www/wrdesk-acme"
NGINX_CONF = "/etc/nginx/conf.d/wrdesk-relay.conf"
NGINX_DEFAULT = "/etc/nginx/sites-enabled/default"
LE_LIVE = "/etc/letsencrypt/live"
PGBR_CONF = "/etc/pgbackrest/pgbackrest.conf"
PGBR_SECRETS = "/etc/pgbackrest/conf.d/hostctl-secrets.conf"
PGBR_LOG = "/var/log/pgbackrest"
STANZA = "relay"
IMAGE_REPO = "localhost/wrdesk-relay"
CONTAINER = "wrdesk-relay"
UNIT_VOLUME = "wrdesk-relay-volume.service"
UNIT_ETCD = "wrdesk-relay-etcd.service"
UNIT_PATRONI = "wrdesk-relay-patroni.service"
UNIT_RELAY = "wrdesk-relay.service"
UNIT_BACKUP = "wrdesk-relay-backup@.service"
TIMER_FULL = "wrdesk-relay-backup-full.timer"
TIMER_DIFF = "wrdesk-relay-backup-diff.timer"
UBUNTU_PACKAGES = ("wireguard-tools", "clevis", "clevis-luks", "cryptsetup", "nginx", "certbot", "podman")
# What the image is built from, inside this host's checkout. The image's name carries a hash of
# these (git object ids), so a new hostctl commit that leaves them alone keeps the relay running.
SOURCE_PATHS = ("code/package.json", "code/pnpm-lock.yaml", "code/pnpm-workspace.yaml", "code/.dockerignore",
                "code/packages/ingestion-core", "code/packages/coordination-service")
DOCKERFILE = "code/packages/coordination-service/Dockerfile"
BOOTSTRAP_SQL = "code/packages/coordination-service/db/bootstrap.sql"
PASSPHRASE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"   # no 0/o, 1/l/i: read from paper
UNLOCK_RETRY_S = 30
WAIT_PRIMARY_S = 180
WAIT_HEALTH_S = 90


class StepFailed(HostError):
    pass


# --- small helpers ----------------------------------------------------------------------------------
def _current(host: Host, path: str) -> str | None:
    try:
        return host.read_text(path) if host.exists(path) else None
    except OSError:
        return None


def _active(host: Host, unit: str) -> bool:
    return host.run(["systemctl", "is-active", unit]).out.strip() == "active"


def _enabled(host: Host, unit: str) -> bool:
    return host.run(["systemctl", "is-enabled", unit]).out.strip() == "enabled"


def installed(host: Host, names) -> set[str]:
    r = host.run(["dpkg-query", "-W", "-f", "${Package}\t${Status}\n", *names])
    return {l.split("\t")[0] for l in r.out.splitlines() if l.endswith("install ok installed")}


def mounted(host: Host) -> bool:
    return host.run(["findmnt", "-n", "-M", MOUNT]).ok


def volume_open(host: Host) -> bool:
    return host.exists(MAPPER)


def state(host: Host) -> dict:
    st = read_state(host)
    return {} if st.get("unreadable") else st


def save_state(host: Host, st: dict) -> None:
    relay_packages.write_state(host, st)


def _write(host: Host, path: str, text: str, mode: int, what: str, owner: str | None = None) -> None:
    host.make_dir(posixpath.dirname(path), 0o755, what)
    host.write_file(path, text.encode(), mode, what)
    if owner:
        host.change(["chown", f"{owner}:{owner}", path], f"{path} belongs to {owner}")


def _new_secret(nbytes: int = 32) -> str:
    return secrets.token_urlsafe(nbytes)


def passphrase(groups: int = 8) -> str:
    return "-".join("".join(secrets.choice(PASSPHRASE_ALPHABET) for _ in range(5)) for _ in range(groups))


def show_once(host: Host, title: str, value: str, lines: list[str]) -> bool:
    """Print a secret once, wait until the author confirms it is on paper, and check the copy by
    having it typed back (not shown). True when confirmed; the screen is cleared afterwards."""
    host.say("=" * 72)
    host.say(title)
    for line in lines:
        host.say(line)
    host.say("")
    host.say(f"        {value}")
    host.say("")
    host.say("=" * 72)
    for _ in range(3):
        if host.ask("Type 'written down' once it is on paper (anything else asks again): ").strip().lower() == "written down":
            break
    else:
        return False
    for _ in range(3):
        if host.ask_secret("Type it from your paper, to check the copy (not shown): ").strip() == value:
            host.say("\033[2J\033[3J\033[H")
            host.say(f"[ok] {title}: the copy on paper is right. The screen and its scrollback were cleared.")
            return True
        host.say("[FAIL] that is not the same; compare the paper with the screen above")
    return False


def http_ok(host: Host, url: str, timeout: int = 5) -> tuple[bool, object]:
    try:
        status, body = host.http_get_json(url, timeout=timeout)
    except (OSError, ValueError) as e:
        return False, type(e).__name__
    return status == 200, body


def wait_for(host: Host, what: str, check, seconds: int, step: int = 3) -> None:
    deadline = host.now() + seconds
    while True:
        if check():
            return
        if host.now() >= deadline:
            raise StepFailed(f"{what}: no answer after {seconds} s")
        host.sleep(step)


def psql(host: Host, sql: str, db: str = "postgres", port: int = 5432, tuples: bool = False,
         secret: bool = False) -> str:
    """SQL as the database superuser over the local socket (peer login of the OS user postgres).
    The statements go on stdin; with secret=True an error says only that it failed."""
    argv = ["psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=terse", "-h", PG_SOCKET, "-p", str(port),
            "-d", db, *(["-t", "-A"] if tuples else [])]
    r = host.run_as("postgres", argv, sql, timeout=600)
    if not r.ok:
        detail = "(details withheld: the statements carry a password)" if secret else (r.err or r.out).strip()[-800:]
        raise StepFailed(f"psql on {db} failed (exit {r.rc}): {detail}")
    return r.out


def git_show(host: Host, path: str) -> str:
    r = host.run(["git", "-C", paths.CHECKOUT, "show", f"HEAD:{path}"])
    if not r.ok:
        raise StepFailed(f"{path} is not in the checkout at its commit: {r.err.strip()[-300:]}")
    return r.out


def checkout_commit(host: Host) -> str:
    return host.run(["git", "-C", paths.CHECKOUT, "rev-parse", "HEAD"]).out.strip()


def source_id(host: Host) -> str:
    """A hash of the git object ids of what the image is built from."""
    r = host.run(["git", "-C", paths.CHECKOUT, "rev-parse", *[f"HEAD:{p}" for p in SOURCE_PATHS]])
    if not r.ok:
        raise StepFailed(f"the relay's sources are not in the checkout: {r.err.strip()[-300:]}")
    return hashlib.sha256(r.out.encode()).hexdigest()[:16]


def image_name(host: Host) -> str:
    return f"{IMAGE_REPO}:src-{source_id(host)}"


# --- 1-4: before the firewall -------------------------------------------------------------------------
def packages_in_place(host: Host) -> bool:
    st = state(host)
    osr = relay_packages.os_release(host)
    try:
        patterns = pins.version_patterns(osr.get("VERSION_ID", ""))
    except ValueError:
        return False
    pk = st.get("packages", {})
    ok = all(pins.matches(patterns[n], pk.get(n, "")) for n in pins.SERVER_PACKAGES)
    arch = host.run(["dpkg", "--print-architecture"]).out.strip()
    return ok and st.get("etcd", {}).get("sha256") == pins.ETCD_SHA256.get(arch)


def relay_user_ok(host: Host) -> bool:
    r = host.run(["getent", "passwd", firewall.RELAY_USER])
    return r.ok and r.out.split(":")[2:4] == [str(firewall.RELAY_UID)] * 2


def wg_server_conf(inv: Inventory, local: dict) -> str:
    t = inv.tunnel
    text = (f"# Written by hostctl (relay role). The tunnel to main: this host listens, main connects.\n"
            f"# The private key is in {WG_KEY} (root only) and never leaves this host.\n"
            "[Interface]\n"
            f"Address = {t.server_address}/{t.net.prefixlen}\n"
            f"ListenPort = {t.udp_port}\n"
            f"PostUp = wg set %i private-key {WG_KEY}\n")
    if local.get("main_wg"):
        text += ("\n[Peer]\n# main (key release)\n"
                 f"PublicKey = {local['main_wg']}\n"
                 f"AllowedIPs = {t.client_address}/32\n")
    return text


def wg_public(host: Host) -> str | None:
    if not host.exists(WG_KEY):
        return None
    r = host.run_input(["wg", "pubkey"], host.read_text(WG_KEY))
    return r.out.strip() if r.ok else None


def _step2(host: Host) -> None:
    try:
        relay_packages.apply_step2(host)
    except relay_packages.StepError as e:
        raise StepFailed(str(e)) from e


def wg_key_change(host: Host, what_for: str) -> list[Change]:
    if host.exists(WG_KEY):
        return []

    def do() -> None:
        r = host.run(["wg", "genkey"])
        if not r.ok or not r.out.strip():
            raise StepFailed(f"wg genkey failed: {r.err.strip()}")
        host.make_dir(WG_DIR, 0o700, "WireGuard")
        host.write_file(WG_KEY, (r.out.strip() + "\n").encode(), 0o600, "this host's WireGuard private key")

    return [Change(f"tunnel: make this host's WireGuard key pair ({WG_KEY}, root only; the private key never "
                   f"leaves this host){what_for}", do)]


def wg_conf_changes(host: Host, text: str) -> list[Change]:
    out = services.settings_file(host, WG_UNIT, WG_CONF, text, 0o600, f"tunnel: interface {IFACE}", action="restart",
                                 dir_mode=0o700)
    return out + services.ensure(host, WG_UNIT, f"tunnel: interface {IFACE}", planned=out)


def steps_before(host: Host, inv: Inventory, me: HostEntry, local: dict) -> list[Change]:
    out: list[Change] = []
    if not packages_in_place(host):
        out.append(Change(f"relay: PostgreSQL {pins.POSTGRESQL_VERSION}, Patroni {pins.PATRONI_VERSION}, pgBackRest "
                          f"{pins.PGBACKREST_VERSION} from the PostgreSQL repository (key fingerprint pinned; versions "
                          f"pinned and held); etcd {pins.ETCD_VERSION} (SHA-256 pinned)", lambda: _step2(host)))
    missing = sorted(set(UBUNTU_PACKAGES) - installed(host, UBUNTU_PACKAGES))
    if missing:
        def install() -> None:
            host.change(["apt-get", "update"], "refresh the package lists", env={"DEBIAN_FRONTEND": "noninteractive"})
            host.change(["apt-get", "install", "-y", "--no-install-recommends", *missing], "install packages",
                        env={"DEBIAN_FRONTEND": "noninteractive"})
        out.append(Change(f"relay: install from Ubuntu: {', '.join(missing)}", install))
    if not relay_user_ok(host):
        u, uid = firewall.RELAY_USER, str(firewall.RELAY_UID)

        def user() -> None:
            host.change(["groupadd", "--system", "--gid", uid, u], f"create the group {u}")
            host.change(["useradd", "--system", "--uid", uid, "--gid", uid, "--no-create-home", "--home-dir",
                         "/nonexistent", "--shell", "/usr/sbin/nologin", u], f"create the user {u}")
        out.append(Change(f"relay: create the system user {u}, uid and gid {uid}: the relay process runs as it, and "
                          "the firewall lets it send nothing but loopback", user))
    out += wg_key_change(host, "")
    out += wg_conf_changes(host, wg_server_conf(inv, local))
    return out


def public_block_lines(host: Host, me: HostEntry) -> list[str]:
    from .link import block
    pub = wg_public(host)
    if pub is None:
        return []
    return ["--- this host's public block: paste it on main when hostctl apply asks for it there",
            f"    {block(me, pub)}"]


# --- 5-14: after the outside check ----------------------------------------------------------------------
def tang_url(inv: Inventory) -> str:
    return inv.key_release_url()


def tang_answers(host: Host, inv: Inventory) -> bool:
    ok, body = http_ok(host, tang_url(inv) + "/adv", timeout=10)
    return ok and isinstance(body, dict) and "payload" in body


def volume_unit(inv: Inventory) -> str:
    return ("[Unit]\nDescription=wrdesk relay: open the data volume (key release on main, retried)\n"
            f"Wants=network-online.target {WG_UNIT}\nAfter=network-online.target {WG_UNIT}\n"
            f"Before={UNIT_PATRONI}\n\n"
            "[Service]\nType=oneshot\nRemainAfterExit=yes\nTimeoutStartSec=infinity\n"
            f"ExecStart={paths.BIN_LINK} relay-volume open\nExecStop={paths.BIN_LINK} relay-volume close\n\n"
            "[Install]\nWantedBy=multi-user.target\n")


def etcd_unit(inv: Inventory, me: HostEntry) -> str:
    r = inv.relay
    c, p = r.etcd_client_port, r.etcd_peer_port
    return ("[Unit]\nDescription=wrdesk relay: etcd (Patroni's store; this host only)\nAfter=network.target\n\n"
            "[Service]\nUser=etcd\nGroup=etcd\n"
            f"ExecStart={pins.ETCD_INSTALL_DIR}/etcd --name {me.short} --data-dir {ETCD_DATA} "
            f"--listen-client-urls http://127.0.0.1:{c} --advertise-client-urls http://127.0.0.1:{c} "
            f"--listen-peer-urls http://127.0.0.1:{p} --initial-advertise-peer-urls http://127.0.0.1:{p} "
            f"--initial-cluster {me.short}=http://127.0.0.1:{p} --initial-cluster-state new "
            "--initial-cluster-token wrdesk-relay\n"
            "Restart=always\nRestartSec=5\nLimitNOFILE=65536\nNoNewPrivileges=yes\nProtectSystem=strict\n"
            f"ReadWritePaths={ETCD_DATA}\n\n[Install]\nWantedBy=multi-user.target\n")


def archive_command(active: bool) -> str:
    return f"pgbackrest --stanza={STANZA} archive-push %p" if active else "/bin/true"


def patroni_conf(inv: Inventory, me: HostEntry, backup_active: bool) -> str:
    r, db = inv.relay, inv.relay.database
    return f"""# Written by hostctl (relay role). No password here: they come from {PATRONI_ENV} (root only).
scope: wrdesk-relay
name: {me.short}
restapi:
  listen: 127.0.0.1:{r.patroni_rest_port}
  connect_address: 127.0.0.1:{r.patroni_rest_port}
etcd3:
  hosts: 127.0.0.1:{r.etcd_client_port}
bootstrap:
  dcs:
    ttl: 30
    loop_wait: 10
    retry_timeout: 10
    postgresql:
      use_pg_rewind: false
      use_slots: true
  initdb:
    - encoding: UTF8
    - locale: C.UTF-8
    - data-checksums
postgresql:
  listen: 127.0.0.1:{db.port}
  connect_address: 127.0.0.1:{db.port}
  use_unix_socket: true
  data_dir: {PG_DATA}
  bin_dir: {PG_BIN}
  pgpass: /var/lib/postgresql/.pgpass.patroni
  authentication:
    superuser:
      username: postgres
    replication:
      username: replicator
  parameters:
    unix_socket_directories: {PG_SOCKET}
    ssl: "off"
    password_encryption: scram-sha-256
    shared_buffers: {db.shared_buffers_mb}MB
    max_connections: {db.max_connections}
    work_mem: {db.work_mem_mb}MB
    wal_level: replica
    archive_mode: "on"
    archive_command: '{archive_command(backup_active)}'
    archive_timeout: {300 if backup_active else 0}
    log_statement: none
    log_line_prefix: '%m [%p] %q%u@%d '
  pg_hba:
    - local all postgres peer
    - local replication postgres peer
    - host all postgres 127.0.0.1/32 scram-sha-256
    - host replication replicator 127.0.0.1/32 scram-sha-256
    - host relay relay_app 127.0.0.1/32 scram-sha-256
    - host relay relay_owner 127.0.0.1/32 scram-sha-256
"""


def patroni_unit() -> str:
    return ("[Unit]\nDescription=wrdesk relay: Patroni and PostgreSQL (data on the encrypted volume)\n"
            f"Requires={UNIT_VOLUME}\nWants={UNIT_ETCD}\nAfter={UNIT_VOLUME} {UNIT_ETCD} network.target\n\n"
            f"[Service]\nType=simple\nUser=postgres\nGroup=postgres\nEnvironmentFile={PATRONI_ENV}\n"
            f"ExecStart=/usr/bin/patroni {PATRONI_CONF}\nExecReload=/bin/kill -HUP $MAINPID\nKillMode=process\n"
            "TimeoutSec=60\nRestart=on-failure\nRestartSec=10\n\n[Install]\nWantedBy=multi-user.target\n")


def relay_env(inv: Inventory, backup_active: bool) -> list[tuple[str, str]]:
    r = inv.relay
    return [
        ("COORD_HOST", "127.0.0.1"), ("COORD_PORT", str(r.port)),
        ("COORD_PG_HOST", "127.0.0.1"), ("COORD_PG_PORT", str(r.database.port)), ("COORD_PG_DATABASE", "relay"),
        ("COORD_PG_USER", "relay_app"), ("COORD_PG_SSLMODE", "disable"),
        ("COORD_PG_PASSWORD_FILE", "/run/secrets/coord_pg_password"),
        ("COORD_ROUTING_KEY_FILE", "/run/secrets/coord_routing_keys"),
        ("COORD_PG_REPLICAS_EXPECTED", str(len(r.replicas))),
        ("COORD_BACKUP_REPOSITORY_CONFIGURED", "1" if backup_active else "0"),
        ("COORD_OIDC_ISSUER", r.oidc.issuer), ("COORD_OIDC_AUDIENCE", r.oidc.audience),
        ("COORD_OIDC_JWKS_URL", f"http://127.0.0.1:{JWKS_PORT}/jwks.json"),
    ]


def _secret_mount(name: str, target: str) -> str:
    uid = firewall.RELAY_UID
    return f"--secret {name},type=mount,target={target},uid={uid},gid={uid},mode=0400"


CONTAINER_LIMITS = (f"--network=host --user {firewall.RELAY_UID}:{firewall.RELAY_UID} --read-only --cap-drop=all "
                    "--security-opt=no-new-privileges --pids-limit=512")


def relay_unit(inv: Inventory, image: str, backup_active: bool) -> str:
    env = " ".join(f"--env {k}={v}" for k, v in relay_env(inv, backup_active))
    return ("[Unit]\nDescription=wrdesk relay (container, uid 51249, host network, loopback only)\n"
            f"Wants=network-online.target {UNIT_PATRONI}\nAfter=network-online.target {UNIT_PATRONI}\n\n"
            "[Service]\nRestart=always\nRestartSec=5\nTimeoutStopSec=40\n"
            f"ExecStartPre=-/usr/bin/podman rm -f {CONTAINER}\n"
            f"ExecStart=/usr/bin/podman run --rm --name {CONTAINER} {CONTAINER_LIMITS} --memory=1g "
            f"--log-driver=journald {_secret_mount('wrdesk_relay_app_password', 'coord_pg_password')} "
            f"{_secret_mount('wrdesk_relay_routing_keys', 'coord_routing_keys')} {env} {image}\n"
            f"ExecStop=/usr/bin/podman stop -t 30 {CONTAINER}\n\n[Install]\nWantedBy=multi-user.target\n")


def nginx_conf(inv: Inventory, with_tls: bool) -> str:
    r = inv.relay
    up = f"http://127.0.0.1:{r.port}"
    proxy = ("        proxy_http_version 1.1;\n"
             "        proxy_set_header Host $host;\n"
             "        proxy_set_header X-Forwarded-For $remote_addr;\n"
             "        proxy_set_header X-Forwarded-Proto https;\n"
             "        proxy_set_header Upgrade $http_upgrade;\n"
             "        proxy_set_header Connection $wrdesk_relay_upgrade;\n"
             "        proxy_read_timeout 3600s;\n"
             "        proxy_send_timeout 3600s;\n"
             f"        proxy_pass {up};\n")
    text = f"""# Written by hostctl (relay role). The relay is reached only through this file.
# Access log without query strings ($uri, not $request): tokens and pairing codes never reach a log.
log_format wrdesk_relay '$remote_addr [$time_local] "$request_method $uri $server_protocol" $status $body_bytes_sent $request_time';
map $http_upgrade $wrdesk_relay_upgrade {{
    default upgrade;
    ''      close;
}}

# The login keys for the relay, on loopback only (fetched by hostctl; the relay has no way out).
server {{
    listen 127.0.0.1:{JWKS_PORT};
    access_log off;
    location = /jwks.json {{
        root {JWKS_DIR};
        default_type application/json;
    }}
    location / {{
        return 404;
    }}
}}

# Port 80: the certificate challenge only.
server {{
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name {r.name};
    access_log /var/log/nginx/wrdesk-relay.access.log wrdesk_relay;
    location ^~ /.well-known/acme-challenge/ {{
        root {ACME_ROOT};
        default_type text/plain;
    }}
    location / {{
        return 404;
    }}
}}
"""
    if with_tls:
        text += f"""
# Port 443: the relay's routes, nothing else.
server {{
    listen 443 ssl default_server;
    listen [::]:443 ssl default_server;
    server_name {r.name};
    ssl_certificate {LE_LIVE}/{r.name}/fullchain.pem;
    ssl_certificate_key {LE_LIVE}/{r.name}/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_session_tickets off;
    client_max_body_size 16m;
    access_log /var/log/nginx/wrdesk-relay.access.log wrdesk_relay;
    error_log /var/log/nginx/wrdesk-relay.error.log warn;
    location = /beap/ws {{
        error_log /var/log/nginx/wrdesk-relay.error.log crit;
{proxy}    }}
    location /beap/ {{
{proxy}    }}
    location /api/coordination/ {{
{proxy}    }}
    location = /health {{
{proxy}    }}
    location / {{
        return 404;
    }}
}}
"""
    return text


def cert_path(inv: Inventory) -> str:
    return f"{LE_LIVE}/{inv.relay.name}/fullchain.pem"


def pgbackrest_conf(inv: Inventory) -> str:
    b, db = inv.relay.backup_repository, inv.relay.database
    style = "path" if b.uri_style == "path" else "host"
    return f"""# Written by hostctl (relay role). The S3 keys and the encryption key are in {PGBR_SECRETS}
# (user postgres, 0600), written on this host from its own answers; never in the repository.
[global]
repo1-type=s3
repo1-s3-endpoint={b.endpoint}
repo1-s3-region={b.region}
repo1-s3-bucket={b.bucket}
repo1-s3-uri-style={style}
repo1-path={b.path}
repo1-cipher-type=aes-256-cbc
repo1-retention-full-type=count
repo1-retention-full={b.retention_full}
repo1-bundle=y
compress-type=zst
process-max=2
start-fast=y
archive-check=y
archive-timeout=120
log-path={PGBR_LOG}
log-level-console=warn
log-level-file=info

[{STANZA}]
pg1-path={PG_DATA}
pg1-port={db.port}
pg1-socket-path={PG_SOCKET}
pg1-user=postgres
"""


def backup_units(inv: Inventory) -> dict[str, str]:
    b = inv.relay.backup_repository
    others = ",".join(d for d in ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun") if d != b.full_day)
    return {
        UNIT_BACKUP: ("[Unit]\nDescription=wrdesk relay: %i backup of the database (pgBackRest)\n"
                      f"Requires={UNIT_PATRONI}\nAfter={UNIT_PATRONI}\n\n"
                      f"[Service]\nType=oneshot\nUser=postgres\nGroup=postgres\nTimeoutStartSec=6h\n"
                      f"ExecStart=/usr/bin/pgbackrest --stanza={STANZA} --type=%i backup\n"
                      f"ExecStartPost=+{paths.BIN_LINK} relay-backup-recorded\n"),
        TIMER_FULL: (f"[Unit]\nDescription=wrdesk relay: full backup, {b.full_day} {b.time} UTC\n\n"
                     f"[Timer]\nOnCalendar={b.full_day} *-*-* {b.time}:00 UTC\nPersistent=true\n"
                     "Unit=wrdesk-relay-backup@full.service\n\n[Install]\nWantedBy=timers.target\n"),
        TIMER_DIFF: (f"[Unit]\nDescription=wrdesk relay: differential backup, {others} {b.time} UTC\n\n"
                     f"[Timer]\nOnCalendar={others} *-*-* {b.time}:00 UTC\nPersistent=true\n"
                     "Unit=wrdesk-relay-backup@diff.service\n\n[Install]\nWantedBy=timers.target\n"),
    }


def backup_active(host: Host, inv: Inventory) -> bool:
    b = inv.relay.backup_repository
    return b is not None and state(host).get("backup", {}).get("stanza") == b.signature()


def _file(host: Host, path: str, text: str, mode: int, what: str, after=None, restarts=(), detail: bool = True,
          owner: str | None = None) -> list[Change]:
    cur = _current(host, path)
    if cur == text:
        return []

    def do() -> None:
        _write(host, path, text, mode, what, owner)
        if after:
            after()

    return [Change(f"{'write' if cur is None else 'update'} {path}: {what}", do,
                   detail=text.rstrip("\n") if detail else "", restarts=tuple(restarts))]


def secrets_changes(host: Host) -> list[Change]:
    todo = [p for p in (PATRONI_ENV, APP_PW, OWNER_PW, ROUTING_KEYS) if not host.exists(p)]
    if not todo:
        return []

    def do() -> None:
        host.make_dir(ETC, 0o755, "relay settings")
        host.make_dir(SECRETS, 0o700, "relay secrets")
        values = {
            PATRONI_ENV: ("PATRONI_SUPERUSER_USERNAME=postgres\n"
                          f"PATRONI_SUPERUSER_PASSWORD={_new_secret()}\n"
                          "PATRONI_REPLICATION_USERNAME=replicator\n"
                          f"PATRONI_REPLICATION_PASSWORD={_new_secret()}\n"),
            APP_PW: _new_secret() + "\n",
            OWNER_PW: _new_secret() + "\n",
            ROUTING_KEYS: json.dumps({"active": 1, "keys": {"1": base64.b64encode(secrets.token_bytes(32)).decode()}}) + "\n",
        }
        for p in todo:
            host.write_file(p, values[p].encode(), 0o600, "relay secret (generated here, never printed)")

    return [Change(f"relay: generate its secrets in {SECRETS} (root only, never printed): " +
                   ", ".join(posixpath.basename(p) for p in todo), do)]


def volume_changes(host: Host, inv: Inventory, local: dict) -> list[Change]:
    vol = inv.relay.data_volume
    out = services.unit_file(host, UNIT_VOLUME, volume_unit(inv), "opens the data volume at boot, retrying, never "
                             "blocking the boot", action=None)     # never restarted: that would close it under the database
    out += services.ensure(host, UNIT_VOLUME, "data volume", planned=out, start=False)
    if not host.exists(vol.file):
        made = state(host).get("volume")
        if made:
            def refuse() -> None:
                raise StepFailed(missing_volume_text(vol.file, made))
            out.append(Change(f"data volume: {vol.file} is missing; hostctl makes no new one over it", refuse))
            return out
        out.append(Change(f"data volume: create a NEW, EMPTY {vol.file} ({vol.size_gib} GiB, LUKS2), unlocked by "
                          f"main's key release (thumbprint {local.get('tang_thp')}) and by a recovery passphrase printed "
                          "once; the run asks before it creates anything and waits until you have written the "
                          "passphrase down", lambda: create_volume(host, inv, local)))
    elif not (volume_open(host) and mounted(host)):
        out.append(Change(f"data volume: open {vol.file} through main's key release and mount it on {MOUNT}",
                          lambda: host.change(["systemctl", "start", UNIT_VOLUME], "open the data volume", timeout=300)))
    return out


NEW_VOLUME_ANSWER = "create a new volume"


def partial_file(inv: Inventory) -> str:
    return inv.relay.data_volume.file + ".partial"


def missing_volume_text(file: str, made: dict) -> str:
    at = made.get("created_at")
    when = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(at)) if isinstance(at, (int, float)) else "earlier"
    return (f"the data volume {file}, created by hostctl on {when}, is missing. hostctl makes no new, empty volume "
            "over it: put the file back (it opens with main's key release or the recovery passphrase). Only to start "
            "the relay empty on purpose: remove the entry \"volume\" from " + STATE_FILE + " and run apply again; it "
            "asks before it creates anything")


def _discard_partial(host: Host, inv: Inventory) -> None:
    """A volume a stopped run began and never finished: it never held data, so it goes."""
    part = partial_file(inv)
    if not host.exists(part):
        return
    if mounted(host):
        host.change(["umount", MOUNT], "unmount the unfinished volume")
    if volume_open(host):
        host.change(["cryptsetup", "close", DM_NAME], "close the unfinished volume")
    loop = _loop_of(host, part)
    if loop:
        host.change(["losetup", "-d", loop], "detach the unfinished volume")
    host.remove_file(part, "an unfinished volume of a stopped run (it never held data)")


def create_volume(host: Host, inv: Inventory, local: dict) -> None:
    """A new, empty volume, made under another name and renamed only once it is complete and main's
    key release has opened it: a stopped run never leaves a half-made volume under the real name."""
    vol = inv.relay.data_volume
    if host.exists(vol.file) or state(host).get("volume"):
        raise StepFailed(missing_volume_text(vol.file, state(host).get("volume") or {}) if not host.exists(vol.file)
                         else f"{vol.file} exists already; nothing was created")
    if not tang_answers(host, inv):
        raise StepFailed("the key release on main does not answer through the tunnel "
                         f"({tang_url(inv)}): run hostctl apply on main, check the Plesk firewall rule (hostctl check "
                         "on main prints it), then run apply again here. Nothing was created")
    host.say(f"--- no data volume at {vol.file}, and hostctl has no record of one on this host.")
    host.say(f"    The next lines create a NEW, EMPTY volume ({vol.size_gib} GiB) and print its recovery passphrase.")
    if host.ask(f"Type '{NEW_VOLUME_ANSWER}' to create it, anything else stops: ").strip().lower() != NEW_VOLUME_ANSWER:
        raise StepFailed("no new data volume was created (not confirmed)")
    _discard_partial(host, inv)
    pp = passphrase()
    if not show_once(host, "RECOVERY PASSPHRASE of the relay's data volume",
                     pp, ["It opens the volume when main's key release cannot. It is not stored anywhere: not on this",
                          "host, not on main, not in the repository. Write it on paper and keep the paper offline.",
                          f"Use: hostctl relay-volume open --passphrase"]):
        raise StepFailed("the recovery passphrase was not confirmed; nothing was created. Run apply again for a new one")
    tang = json.dumps({"url": tang_url(inv), "thp": local["tang_thp"]})
    part = partial_file(inv)
    host.make_dir(posixpath.dirname(vol.file), 0o755, "relay data (the volume file itself is root's only)")
    host.change(["fallocate", "-l", f"{vol.size_gib}G", part], f"reserve {vol.size_gib} GiB for the volume")
    host.change(["chmod", "0600", part], "the volume file is root's only")
    loop = host.change(["losetup", "--find", "--show", part], "attach the volume file").out.strip()
    host.change_input(["cryptsetup", "luksFormat", "--type", "luks2", "--batch-mode", "--key-file", "-", loop], pp,
                      "format the volume (LUKS2), recovery passphrase in key slot 0")
    host.change_input(["clevis", "luks", "bind", "-d", loop, "-k", "-", "tang", tang], pp,
                      "bind the volume to main's key release (thumbprint pinned)")
    host.change_input(["cryptsetup", "open", "--key-file", "-", loop, DM_NAME], pp, "open the volume")
    host.change(["mkfs.ext4", "-q", "-L", "wrdesk-pgdata", MAPPER], "make the file system")
    host.make_dir(MOUNT, 0o700, "the volume's mount point")
    host.change(["mount", "-o", "noatime,nodev,nosuid,noexec", MAPPER, MOUNT], "mount the volume")
    host.change(["chown", "postgres:postgres", MOUNT], "the volume belongs to postgres")
    host.change(["chmod", "0700", MOUNT], "only postgres reads the volume")
    host.change(["umount", MOUNT], "unmount the volume")
    host.change(["cryptsetup", "close", DM_NAME], "close the volume")
    # the key release must open it alone, as after a boot
    r = host.run(["clevis", "luks", "unlock", "-d", loop, "-n", DM_NAME], timeout=120)
    if not r.ok:
        raise StepFailed("the new volume was not kept: main's key release did not open it "
                         f"({(r.err or r.out).strip()[-200:]}). Check the tunnel, then run apply again (it asks again "
                         "and prints a new passphrase; the one on your paper belongs to the discarded volume)")
    host.change(["cryptsetup", "close", DM_NAME], "close the volume")
    host.change(["losetup", "-d", loop], "detach the volume file")
    host.change(["mv", "-T", part, vol.file], f"the volume is complete: {vol.file}")
    st = state(host)
    st["volume"] = {"created_at": int(host.now()), "file": vol.file}
    save_state(host, st)
    host.change(["systemctl", "start", UNIT_VOLUME], "the volume's unit: open it", timeout=300)


def _loop_of(host: Host, file: str) -> str | None:
    r = host.run(["losetup", "-j", file, "-O", "NAME", "-n"])
    name = r.out.strip().splitlines()[0].strip() if r.ok and r.out.strip() else ""
    return name or None


def open_volume(host: Host, inv: Inventory, with_passphrase: bool = False, retry: bool = True) -> int:
    """`hostctl relay-volume open`: attach, unlock through main's key release (retried every 30 s
    until it works, so a boot is never blocked by it), check and mount. With --passphrase the
    recovery passphrase is asked instead."""
    vol = inv.relay.data_volume
    if mounted(host):
        host.say(f"[ok] the data volume is open and mounted on {MOUNT}")
        return 0
    loop = _loop_of(host, vol.file) or host.change(["losetup", "--find", "--show", vol.file],
                                                   "attach the volume file").out.strip()
    if not volume_open(host):
        if with_passphrase:
            pp = host.ask_secret("Recovery passphrase of the data volume (not shown): ").strip()
            r = host.run_input(["cryptsetup", "open", "--key-file", "-", loop, DM_NAME], pp)
            if not r.ok:
                host.say("[FAIL] the passphrase does not open the volume")
                return 1
        else:
            while True:
                r = host.run(["clevis", "luks", "unlock", "-d", loop, "-n", DM_NAME], timeout=120)
                if r.ok:
                    break
                host.say(f"the key release on main did not unlock the volume ({(r.err or r.out).strip()[-200:]}); "
                         f"trying again in {UNLOCK_RETRY_S} s")
                if not retry:
                    return 1
                host.sleep(UNLOCK_RETRY_S)
    host.run(["e2fsck", "-p", MAPPER], timeout=1800)
    host.make_dir(MOUNT, 0o700, "the volume's mount point")
    host.change(["mount", "-o", "noatime,nodev,nosuid,noexec", MAPPER, MOUNT], "mount the volume")
    host.say(f"[ok] the data volume is open and mounted on {MOUNT}")
    return 0


def close_volume(host: Host, inv: Inventory) -> int:
    if mounted(host):
        host.change(["umount", MOUNT], "unmount the volume")
    if volume_open(host):
        host.change(["cryptsetup", "close", DM_NAME], "close the volume")
    loop = _loop_of(host, inv.relay.data_volume.file)
    if loop:
        host.change(["losetup", "-d", loop], "detach the volume file")
    return 0


def etcd_changes(host: Host, inv: Inventory, me: HostEntry) -> list[Change]:
    out = services.unit_file(host, UNIT_ETCD, etcd_unit(inv, me), f"etcd {pins.ETCD_VERSION} on 127.0.0.1 only")
    return out + services.ensure(host, UNIT_ETCD, "etcd", planned=out, before=lambda: host.change(
        ["install", "-d", "-o", "etcd", "-g", "etcd", "-m", "0700", ETCD_DATA], "etcd's data directory"))


def patroni_changes(host: Host, inv: Inventory, me: HostEntry) -> list[Change]:
    """The unit first, then its settings, then enable and start: nothing is enabled before its unit exists."""
    out = services.unit_file(host, UNIT_PATRONI, patroni_unit(), "Patroni as user postgres; needs the volume")
    out += services.settings_file(host, UNIT_PATRONI, PATRONI_CONF, patroni_conf(inv, me, backup_active(host, inv)),
                                  0o644, "Patroni and PostgreSQL settings (no password)", action="reload")
    return out + services.ensure(host, UNIT_PATRONI, "Patroni and PostgreSQL", planned=out)


def primary_answers(host: Host, inv: Inventory) -> bool:
    return http_ok(host, f"http://127.0.0.1:{inv.relay.patroni_rest_port}/primary")[0]


def database_changes(host: Host, inv: Inventory) -> list[Change]:
    if state(host).get("database", {}).get("bootstrapped"):
        return []
    port = inv.relay.database.port

    def do() -> None:
        wait_for(host, "Patroni's primary", lambda: primary_answers(host, inv), WAIT_PRIMARY_S)
        if psql(host, "SELECT 1 FROM pg_database WHERE datname = 'relay';\n", port=port, tuples=True).strip() != "1":
            psql(host, "CREATE DATABASE relay TEMPLATE template0 ENCODING 'UTF8';\n", port=port)
        psql(host, git_show(host, BOOTSTRAP_SQL), db="relay", port=port)
        app, owner = (host.read_text(p).strip() for p in (APP_PW, OWNER_PW))
        psql(host, f"ALTER ROLE relay_app LOGIN PASSWORD '{app}';\nALTER ROLE relay_owner LOGIN PASSWORD '{owner}';\n",
             db="relay", port=port, secret=True)
        st = state(host)
        st["database"] = {"bootstrapped": True, "at": int(host.now())}
        save_state(host, st)

    return [Change("database: create the database relay, its roles (db/bootstrap.sql at this commit) and the "
                   "passwords of relay_app and relay_owner (from the secret files)", do)]


def jwks_check(data: object) -> str | None:
    """Why the answer is not a set of public login keys, or None."""
    if not isinstance(data, dict) or not isinstance(data.get("keys"), list) or not data["keys"]:
        return "no list of keys"
    for k in data["keys"]:
        if not isinstance(k, dict) or not k.get("kty") or not k.get("kid"):
            return "a key without kty or kid"
        if set(k) & {"d", "p", "q", "dp", "dq", "qi", "k"}:
            return "a key with private parts"
    return None


def refresh_jwks(host: Host, inv: Inventory, force: bool = False) -> str | None:
    """Fetch the identity provider's login keys (as root, over root's HTTPS rule) into JWKS_FILE.
    Returns None when the file is fresh, else what failed. The old file stays on failure."""
    if not force and host.exists(JWKS_FILE):
        try:
            if host.now() - host.mtime(JWKS_FILE) < JWKS_REFRESH_S:
                return None
        except OSError:
            pass
    url = inv.relay.oidc.jwks_url
    try:
        status, data = host.http_get_json(url, timeout=10)
    except (OSError, ValueError) as e:
        return f"{url}: {type(e).__name__}"
    why = f"HTTP {status}" if status != 200 else jwks_check(data)
    if why:
        return f"{url}: {why}"
    text = json.dumps(data, sort_keys=True) + "\n"
    host.make_dir(JWKS_DIR, 0o755, "the login keys for the relay")
    if _current(host, JWKS_FILE) != text:
        host.write_file(JWKS_FILE, text.encode(), 0o644, "the login keys (public)")
    else:
        host.run(["touch", JWKS_FILE])
    return None


def jwks_changes(host: Host, inv: Inventory) -> list[Change]:
    if host.exists(JWKS_FILE):
        return []

    def do() -> None:
        why = refresh_jwks(host, inv, force=True)
        if why:
            raise StepFailed(f"the login keys could not be fetched: {why}")

    return [Change(f"relay: fetch the login keys ({inv.relay.oidc.jwks_url}) into {JWKS_FILE}; the health check "
                   f"renews them every {JWKS_REFRESH_S // 60} minutes. nginx serves them to the relay on "
                   f"127.0.0.1:{JWKS_PORT}", do)]


NGINX_UNIT = "nginx.service"


def nginx_changes(host: Host, inv: Inventory, with_tls: bool) -> list[Change]:
    def prepare() -> None:
        host.make_dir(ACME_ROOT, 0o755, "certificate challenge")
        t = host.run(["nginx", "-t"])
        if not t.ok:
            raise StepFailed(f"nginx refuses the configuration: {(t.err or t.out).strip()[-600:]}")
    out = services.settings_file(host, NGINX_UNIT, NGINX_CONF, nginx_conf(inv, with_tls), 0o644,
                                 "nginx: " + ("443 with the relay's routes, " if with_tls else "") + "port 80 for the "
                                 "certificate challenge only, the login keys on loopback", action="reload")
    if host.exists(NGINX_DEFAULT):
        def drop() -> None:
            services.mark(host, NGINX_UNIT, "reload")
            host.remove_file(NGINX_DEFAULT, "Ubuntu's default site")
        out.append(Change(f"remove {NGINX_DEFAULT} (Ubuntu's default site, port 80)", drop, restarts=("nginx (reload)",)))
    return out + services.ensure(host, NGINX_UNIT, "nginx", planned=out, before=prepare)


def image_changes(host: Host, inv: Inventory) -> list[Change]:
    image = image_name(host)
    if host.run(["podman", "image", "exists", image]).ok:
        return []
    detail = "\n".join([
        f"podman build as root (rootful), network of the host: its traffic leaves as root (uid 0),",
        "through root's HTTPS rule, and fetches only pinned things:",
        "  - the base image node:22-bookworm-slim by digest (Dockerfile);",
        "  - pnpm by version and SHA-512 (package.json packageManager, checked by corepack);",
        "  - the npm packages of the relay by pnpm-lock.yaml (--frozen-lockfile, integrity hashes), no install scripts.",
        "Nothing else (no apt in the image). Built from git archive of this checkout's commit, not the work tree.",
    ])

    def do() -> None:
        tmp = host.temp_dir()
        try:
            tar = f"{tmp}/src.tar"
            host.change(["git", "-C", paths.CHECKOUT, "archive", "--format=tar", "-o", tar, "HEAD", *SOURCE_PATHS],
                        "export the relay's sources at this commit")
            host.change(["tar", "-x", "-f", tar, "-C", tmp], "unpack them")
            commit = checkout_commit(host)
            built = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(host.now()))
            host.change(["podman", "build", "--network=host", "--pull=missing", "-f", f"{tmp}/{DOCKERFILE}",
                         "--build-arg", f"WRDESK_BUILD_COMMIT={commit}", "--build-arg", f"WRDESK_BUILD_TIME={built}",
                         "-t", image, f"{tmp}/code"], f"build the image {image}", timeout=3600)
        finally:
            host.remove_tree(tmp)

    return [Change(f"relay: build the image {image}", do, detail=detail)]


PODMAN_SECRETS = {"wrdesk_relay_app_password": APP_PW, "wrdesk_relay_owner_password": OWNER_PW,
                  "wrdesk_relay_routing_keys": ROUTING_KEYS}


def podman_secret_changes(host: Host) -> list[Change]:
    todo = [n for n in PODMAN_SECRETS if not host.run(["podman", "secret", "inspect", n]).ok]
    if not todo:
        return []

    def do() -> None:
        for n in todo:
            host.change(["podman", "secret", "create", n, PODMAN_SECRETS[n]], f"podman secret {n}")
    return [Change("relay: podman secrets from the secret files (mounted read-only for uid 51249 only): " + ", ".join(todo), do)]


def migrate_changes(host: Host, inv: Inventory) -> list[Change]:
    image = image_name(host)
    if state(host).get("database", {}).get("migrated_image") == image:
        return []
    port = inv.relay.database.port

    def do() -> None:
        argv = ["podman", "run", "--rm", *CONTAINER_LIMITS.split(),
                *_secret_mount("wrdesk_relay_owner_password", "coord_pg_migrate_password").split(),
                "--env", "COORD_PG_HOST=127.0.0.1", "--env", f"COORD_PG_PORT={port}", "--env", "COORD_PG_DATABASE=relay",
                "--env", "COORD_PG_SSLMODE=disable", "--env", "COORD_PG_MIGRATE_PASSWORD_FILE=/run/secrets/coord_pg_migrate_password",
                image, "node", "packages/coordination-service/dist/pgMigrateCli.js", "apply"]
        wait_for(host, "Patroni's primary", lambda: primary_answers(host, inv), WAIT_PRIMARY_S)
        host.change(argv, "apply the schema migrations (as relay_owner; blocking ones refused)", timeout=900)
        psql(host, "SELECT relay.record_volume_status(true);\n", db="relay", port=port)
        st = state(host)
        st.setdefault("database", {})["migrated_image"] = image
        save_state(host, st)

    return [Change(f"database: schema migrations from {image} (as relay_owner, in the image, uid 51249); record "
                   "that the volume is encrypted", do)]


def relay_health(host: Host, inv: Inventory) -> tuple[bool, object]:
    return http_ok(host, f"http://127.0.0.1:{inv.relay.port}/health")


def relay_unit_changes(host: Host, inv: Inventory, active_backup: bool) -> list[Change]:
    image = image_name(host)
    text = relay_unit(inv, image, active_backup)

    def healthy() -> None:
        try:
            wait_for(host, "the relay's /health", lambda: relay_health(host, inv)[0], WAIT_HEALTH_S)
        except StepFailed as e:
            logs = host.run(["journalctl", "-u", UNIT_RELAY, "-n", "30", "--no-pager", "-o", "cat"]).out
            raise StepFailed(f"{e}. Last lines of the relay:\n{logs.rstrip()}") from e
        ok, body = relay_health(host, inv)
        host.say(f"[ok] relay /health: {json.dumps(body, sort_keys=True)[:600]}")
        st = state(host)
        st.setdefault("relay", {})["first_start"] = st.get("relay", {}).get("first_start") or int(host.now())
        save_state(host, st)
    out = services.unit_file(host, UNIT_RELAY, text, f"the relay container ({image}), uid {firewall.RELAY_UID}, "
                             "loopback only")
    if out:
        out[0].detail = text.rstrip("\n")
    return out + services.ensure(host, UNIT_RELAY, "the relay", planned=out, after=healthy)


def backup_secrets_needed(host: Host, inv: Inventory) -> bool:
    return inv.relay.backup_repository is not None and not host.exists(PGBR_SECRETS)


def backup_changes(host: Host, inv: Inventory, me: HostEntry, answers: dict) -> list[Change]:
    b = inv.relay.backup_repository
    if b is None:
        return []
    out = _file(host, PGBR_CONF, pgbackrest_conf(inv), 0o644, "pgBackRest: the repository (no key)")
    if not backup_active(host, inv):
        out.append(Change(f"backup: switch it on: S3 keys and a new encryption key into {PGBR_SECRETS} (encryption "
                          "key printed once, the run waits until it is written down), stanza, WAL archiving through "
                          "Patroni, a check, the first full backup now", lambda: activate_backup(host, inv, me, answers)))
    for name, text in backup_units(inv).items():
        if name.endswith(".timer"):
            unit = services.unit_file(host, name, text, "the backup schedule")
            out += unit + services.ensure(host, name, f"backup schedule, {'full' if name == TIMER_FULL else 'differential'}",
                                          planned=unit)
        else:
            out += services.unit_file(host, name, text, "one backup", action=None)   # started by its timers only
    return out


def as_postgres(host: Host, argv: list[str], what: str, timeout: int = 3600) -> str:
    r = host.run_as("postgres", argv, "", timeout=timeout)
    if not r.ok:
        raise StepFailed(f"{what} failed (exit {r.rc}): {(r.err or r.out).strip()[-1500:]}")
    return r.out


def activate_backup(host: Host, inv: Inventory, me: HostEntry, answers: dict) -> None:
    b = inv.relay.backup_repository
    if not host.exists(PGBR_SECRETS):
        key = passphrase(10)
        if not show_once(host, "ENCRYPTION KEY of the relay's backups",
                         key, ["Every backup and archived WAL segment is encrypted with it before it leaves this host.",
                               "Without it no backup can be restored. It is kept on this host (root and postgres only),",
                               "never in the repository and never sent anywhere. Write it on paper, keep it offline."]):
            raise StepFailed("the encryption key was not confirmed; the backup stays off. Run apply again")
        text = (f"# Written by hostctl. Secrets of the backup repository; never printed, never copied.\n[global]\n"
                f"repo1-s3-key={answers['s3_key']}\nrepo1-s3-key-secret={answers['s3_secret']}\n"
                f"repo1-cipher-pass={key}\n")
        host.make_dir(posixpath.dirname(PGBR_SECRETS), 0o755, "pgBackRest settings")
        host.write_file(PGBR_SECRETS, text.encode(), 0o600, "pgBackRest keys (never printed)")
        host.change(["chown", "postgres:postgres", PGBR_SECRETS], "pgBackRest's keys belong to postgres")
    host.change(["install", "-d", "-o", "postgres", "-g", "postgres", "-m", "0750", PGBR_LOG], "pgBackRest's log directory")
    wait_for(host, "Patroni's primary", lambda: primary_answers(host, inv), WAIT_PRIMARY_S)
    as_postgres(host, ["pgbackrest", f"--stanza={STANZA}", "stanza-create"], "pgBackRest stanza-create")
    _write(host, PATRONI_CONF, patroni_conf(inv, me, True), 0o644, "Patroni: WAL archiving to pgBackRest")
    host.change(["systemctl", "reload", UNIT_PATRONI], "reload Patroni's settings")
    want = archive_command(True)
    wait_for(host, "the archive command", lambda: psql(host, "SHOW archive_command;\n", port=inv.relay.database.port,
                                                         tuples=True).strip() == want, 60)
    as_postgres(host, ["pgbackrest", f"--stanza={STANZA}", "check"], "pgBackRest check (archives one WAL segment)")
    as_postgres(host, ["pgbackrest", f"--stanza={STANZA}", "--type=full", "backup"], "the first full backup")
    st = state(host)
    st["backup"] = {"stanza": b.signature(), "since": int(host.now())}
    save_state(host, st)
    record_backup(host, inv)


def last_backup(host: Host) -> tuple[float | None, str]:
    """(end of the newest backup, epoch seconds, or None; detail) from pgbackrest info."""
    r = host.run_as("postgres", ["pgbackrest", f"--stanza={STANZA}", "--output=json", "info"], "", timeout=300)
    if not r.ok:
        return None, (r.err or r.out).strip()[-300:] or f"exit {r.rc}"
    try:
        info = json.loads(r.out)
        backups = info[0].get("backup", [])
        return (float(backups[-1]["timestamp"]["stop"]) if backups else None), info[0].get("status", {}).get("message", "")
    except (ValueError, KeyError, IndexError, TypeError) as e:
        return None, f"unreadable pgbackrest info ({type(e).__name__})"


def record_backup(host: Host, inv: Inventory) -> int:
    """`hostctl relay-backup-recorded` (after each backup): the newest backup's time for /health."""
    stop, detail = last_backup(host)
    if stop is None:
        host.say(f"no backup found: {detail}")
        return 1
    psql(host, f"SELECT relay.record_backup(true, to_timestamp({int(stop)}));\n", db="relay",
         port=inv.relay.database.port)
    host.say(f"recorded: last backup ended {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime(stop))}")
    return 0


def dns_points_here(host: Host, inv: Inventory, me: HostEntry) -> tuple[bool, str]:
    look = dns.public_lookup(host, inv.relay.name)
    if look.answer is None:
        return False, "no public resolver answered"
    a, aaaa = look.answer.a, look.answer.aaaa
    own = {x for x in (me.ipv4, me.ipv6) if x}
    if not a or a - own:
        return False, f"its A record is {', '.join(sorted(a)) or 'missing'}"
    if aaaa - own:
        return False, f"its AAAA record is {', '.join(sorted(aaaa))}, not this host's (remove it until the switch is done)"
    return True, f"A {', '.join(sorted(a))}"


def certificate_changes(host: Host, inv: Inventory, me: HostEntry, answers: dict, notes: list[str]) -> list[Change]:
    name = inv.relay.name
    if host.exists(cert_path(inv)):
        return []
    here, why = dns_points_here(host, inv, me)
    if not here:
        notes.append(f"certificate: waits for the DNS switch ({name}: {why}); after it, run apply again")
        return []
    if not answers.get("le_agree") and not state(host).get("relay", {}).get("le_agreed"):
        notes.append("certificate: not requested, Let's Encrypt's subscriber agreement was not accepted")
        return []

    def do() -> None:
        host.make_dir(ACME_ROOT, 0o755, "certificate challenge")
        host.change(["certbot", "certonly", "--webroot", "-w", ACME_ROOT, "-d", name, "--non-interactive",
                     "--agree-tos", "--register-unsafely-without-email", "--key-type", "ecdsa",
                     "--deploy-hook", "systemctl reload nginx"], f"fetch the certificate for {name} (HTTP-01)", timeout=600)
        st = state(host)
        st.setdefault("relay", {})["le_agreed"] = True
        save_state(host, st)
        for c in nginx_changes(host, inv, with_tls=True):
            c.do()
        r = host.run(["curl", "-fsS", "--max-time", "10", "--resolve", f"{name}:443:127.0.0.1", f"https://{name}/health"])
        host.say(f"[ok] https://{name}/health answers through nginx" if r.ok else
                 f"[WARN] https://{name}/health does not answer through nginx yet: {r.err.strip()[-200:]}")

    return [Change(f"certificate: {name} points to this host ({why}); fetch its certificate from Let's Encrypt "
                   "(HTTP-01 on port 80; renewed by certbot.timer, nginx reloaded) and open 443", do,
                   restarts=("nginx (reload)",))]


def reboot_changes(host: Host, inv: Inventory, me: HostEntry) -> list[Change]:
    rl = state(host).get("relay", {})
    if rl.get("measured_reboot"):
        return []

    def do() -> None:
        from . import reboot
        allowed, why = reboot.gate(host, inv, me)
        if not allowed:
            raise StepFailed(f"no reboot: {why}")
        st = state(host)
        st.setdefault("relay", {})["measured_reboot"] = {"from": host.now()}
        save_state(host, st)
        host.say("rebooting now; the health check records when the relay answers again (hostctl check shows it)")
        try:
            host.change(["systemctl", "reboot"], "reboot to measure the relay's outage")
        except HostError:
            st = state(host)
            st.get("relay", {}).pop("measured_reboot", None)     # no reboot: the next run plans it again
            save_state(host, st)
            raise

    return [Change("reboot this host now and measure how long the relay is down (it comes back by itself: volume "
                   "through main's key release, Patroni, relay)", do, restarts=("the whole host (reboot)",))]


def steps_after(host: Host, inv: Inventory, me: HostEntry, local: dict, answers: dict,
                notes: list[str]) -> list[Change]:
    """The steps that need the tunnel; none while main's block is not known."""
    if not local.get("main_wg") or not local.get("tang_thp"):
        notes.append("the data volume, the database and the relay wait for main's public block: run hostctl apply on "
                     "main with this host's block, then apply here again and paste main's block")
        return []
    out: list[Change] = []
    out += secrets_changes(host)
    out += volume_changes(host, inv, local)
    out += etcd_changes(host, inv, me)
    out += patroni_changes(host, inv, me)
    out += database_changes(host, inv)
    out += jwks_changes(host, inv)
    out += nginx_changes(host, inv, with_tls=host.exists(cert_path(inv)))
    out += image_changes(host, inv)
    out += podman_secret_changes(host)
    out += migrate_changes(host, inv)
    b = inv.relay.backup_repository
    out += backup_changes(host, inv, me, answers)
    out += relay_unit_changes(host, inv, b is not None)
    out += certificate_changes(host, inv, me, answers, notes)
    out += reboot_changes(host, inv, me)
    if b is None:
        notes.append("NO BACKUP REPOSITORY CONFIGURED: the relay runs, /health and the alerts say so. Switch it on with "
                     "relay.backup_repository in the inventory and one apply")
    return out


# --- questions before the plan ---------------------------------------------------------------------------
def ask(host: Host, inv: Inventory, me: HostEntry, local: dict) -> dict | None:
    """The backup store's access key (when a repository is new) and Let's Encrypt's agreement (when
    the certificate is due). {} when nothing is asked; None when the author stops."""
    out: dict = {}
    if not local.get("main_wg"):
        return out
    try:
        if backup_secrets_needed(host, inv):
            b = inv.relay.backup_repository
            host.say(f"--- the backup store {b.signature()}: an access key for this bucket only, made at the provider. "
                     f"It is kept on this host in {PGBR_SECRETS} (postgres, 0600), never printed.")
            key = host.ask("Access key id of the backup bucket: ").strip()
            secret = host.ask_secret("Secret access key (not shown): ").strip()
            if not key or not secret or secret != host.ask_secret("The same secret again: ").strip():
                host.say("[FAIL] no key, or the two secrets differ; nothing has changed")
                return None
            if any(c.isspace() for c in key + secret):
                host.say("[FAIL] a key with a space or line break; nothing has changed")
                return None
            out.update({"s3_key": key, "s3_secret": secret})
        if (not host.exists(cert_path(inv)) and not state(host).get("relay", {}).get("le_agreed")
                and dns_points_here(host, inv, me)[0]):
            host.say("--- the certificate for " + inv.relay.name + " comes from Let's Encrypt, under its subscriber "
                     "agreement: https://letsencrypt.org/repository/ (no e-mail address is registered).")
            out["le_agree"] = host.ask("Accept the agreement for this host? (yes/no): ").strip().lower() == "yes"
    except KeyboardInterrupt:
        host.say("")
        host.say("stopped; nothing on this host has changed")
        return None
    return out


# --- what the outage measurement and the health check read -------------------------------------------------
def outage_lines(host: Host) -> list[str]:
    m = state(host).get("relay", {}).get("measured_reboot")
    if not isinstance(m, dict):
        return []
    if "seconds" in m:
        return [f"[info]     the measured reboot: the relay answered again {m['seconds']} s after the reboot began"]
    return ["[info]     the measured reboot: waiting for the relay to answer again"]

