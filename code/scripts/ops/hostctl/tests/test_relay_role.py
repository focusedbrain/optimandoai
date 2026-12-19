"""The relay role on out1 and the main-link role on main, through hostctl apply."""

import json
import unittest
from unittest import mock

from aptpolicy import pgdg_policy, ubuntu_policy
from basehost import ALERT_REPLIES, TOOL
from hostctl_lib import cli, firewall, health, link, mainlink, paths, pins, relay
from hostctl_lib.relay_checks import STATE_FILE
from hostctl_lib.inventory import validate
from hostctl_lib.system import Result
from relayhost import (BACKUP, JWKS_URL, MAIN_IP, MAIN_WG, OUT1_WG, MainHost, RelayHost, relay_doc,
                       relay_host)

MAIN_BLOCK = f"hostctl-link main wg={MAIN_WG} tang={'T' * 43}"
OUT1_BLOCK = f"hostctl-link out1 wg={OUT1_WG}"


def run(h, *argv):
    with mock.patch.object(cli, "TOOL_DIR", TOOL):
        return cli.main(list(argv), host=h)


def text(h):
    return "\n".join(h.lines)


def first_run(h):
    """out1's first run with the relay role: alert mailbox, main's address, no block of main yet."""
    h.replies = [*ALERT_REPLIES, MAIN_IP, "", "out1.b3ap.com"]
    return run(h, "apply")


def second_run(h):
    """After main-link ran on main: main's block, then the volume's recovery passphrase."""
    h.replies = [MAIN_BLOCK, "out1.b3ap.com", "create a new volume", "written down"]
    return run(h, "apply")


def ran(h, *prefix):
    return [c for c in h.changes if c[0] in ("run", "input") and c[1][:len(prefix)] == prefix]


class FirstRunTest(unittest.TestCase):
    def test_packages_user_tunnel_and_firewall_and_the_block_to_paste_on_main(self):
        h = relay_host()
        self.assertEqual(first_run(h), 0, text(h))
        out = text(h)
        self.assertIn("relay: install from Ubuntu: certbot, clevis, clevis-luks, cryptsetup, nginx, podman, "
                      "wireguard-tools", out)
        self.assertIn("create the system user wrdesk-relay, uid and gid 51249", out)
        self.assertTrue(ran(h, "useradd", "--system", "--uid", "51249", "--gid", "51249"))
        self.assertIn(("write", relay.WG_KEY, 0o600), h.changes)
        conf = h.files[relay.WG_CONF].decode()
        self.assertIn("ListenPort = 51820\n", conf)
        self.assertNotIn("[Peer]", conf)          # main's key is not known yet
        self.assertNotIn("private-key-of-out1", conf)
        # the steps that need the tunnel wait; this host's block is printed for main
        self.assertIn("[later] the data volume, the database and the relay wait for main's public block", out)
        self.assertIn(f"    {OUT1_BLOCK}", out)
        self.assertFalse(ran(h, "cryptsetup"))
        # the rules carry main's address on the host only
        rules = h.files[firewall.RULES_FILE].decode()
        self.assertIn(f'ip saddr {MAIN_IP} udp dport 51820 accept comment "tunnel from main"', rules)
        self.assertEqual(json.loads(h.files[link.LINK_FILE])["main_ipv4"], MAIN_IP)

    def test_main_address_is_never_printed(self):
        h = relay_host()
        self.assertEqual(first_run(h), 0, text(h))
        self.assertNotIn(MAIN_IP, text(h))
        self.assertIn(f"ip saddr {link.MAIN_IPV4_SHOWN} udp dport 51820", text(h))      # the plan's diff
        h.lines.clear()
        self.assertEqual(run(h, "check"), 0, text(h))
        self.assertNotIn(MAIN_IP, text(h))
        self.assertIn("main's address: kept on this host", text(h))
        h.lines.clear()
        run(h, "apply", "--dry-run")
        self.assertNotIn(MAIN_IP, text(h))

    def test_not_a_public_address_stops_before_any_change(self):
        h = relay_host()
        h.replies = [*ALERT_REPLIES, "10.1.2.3"]
        self.assertEqual(run(h, "apply"), 1)
        self.assertIn("[FAIL] not a public IPv4 address; nothing has changed", text(h))
        self.assertEqual([c for c in h.changes if c[0] != "mkdir"], [])

    def test_a_block_of_the_wrong_host_is_refused(self):
        h = relay_host()
        h.replies = [*ALERT_REPLIES, MAIN_IP, OUT1_BLOCK]
        self.assertEqual(run(h, "apply"), 1)
        self.assertIn("this is the block of out1, not of main", text(h))


class OfferBeforeAnyChangeTest(unittest.TestCase):
    """out1 before step 2: check asks PGDG first; apply stops before it writes anything."""

    def fresh(self, policy_text):
        h = relay_host()
        del h.files[STATE_FILE]
        h.answers.update({
            ("gpg",): Result(0, "pub:-:4096:1:7FCC7D46ACCC4CF8:1:::-:::scESC:\n"
                                f"fpr:::::::::{pins.PGDG_KEY_FINGERPRINT}:\n"),
            ("apt-get", "-o"): Result(0),
            ("apt-cache", "-o"): Result(0, policy_text),
        })
        return h

    def test_nothing_on_offer_stops_apply_before_any_change_and_any_question(self):
        h = self.fresh(pgdg_policy("26.04", offered={}))
        h.replies = [*ALERT_REPLIES, MAIN_IP, "", "out1.b3ap.com"]
        self.assertEqual(run(h, "apply"), 1)
        out = text(h)
        self.assertIn("[FAIL]     PGDG: the repository offers nothing for this release: resolute-pgdg (Ubuntu 26.04)", out)
        self.assertIn("apply stopped before any change", out)
        self.assertNotIn("<ask", out)
        self.assertEqual([c for c in h.changes if c != ("rmtree", "/tmp/hostctl-test")], [])

    def test_the_offer_is_shown_when_it_is_there(self):
        h = self.fresh(pgdg_policy("26.04"))
        run(h, "check")
        self.assertIn("PGDG offers the pinned builds for Ubuntu 26.04 and the pin file selects them", text(h))
        self.assertIn("patroni 4.1.5-3.pgdg26.04+1", text(h))

    def test_a_missing_ubuntu_package_is_found_too(self):
        h = self.fresh(pgdg_policy("26.04"))
        h.answers[("apt-cache", "policy")] = Result(0, ubuntu_policy([*relay.UBUNTU_PACKAGES, "python3-etcd"],
                                                                     missing=("clevis-luks",)))
        self.assertEqual(run(h, "check"), 1)
        self.assertIn("Ubuntu 26.04: this host's package lists offer no clevis-luks", text(h))


class SecondRunTest(unittest.TestCase):
    def setUp(self):
        self.h = relay_host()
        self.assertEqual(first_run(self.h), 0, text(self.h))
        self.h.lines.clear()
        self.h.changes.clear()

    def test_everything_in_order_ending_with_the_measured_reboot(self):
        h = self.h
        self.assertEqual(second_run(h), 0, text(h))
        out = text(h)
        # the peer is added before the outside check; the rest after it
        self.assertIn(f"PublicKey = {MAIN_WG}\nAllowedIPs = 10.77.0.2/32\n", h.files[relay.WG_CONF].decode())
        after = out.split("after port 22 is confirmed from outside:")[1].split("restarted or reloaded")[0]
        steps = ["generate its secrets", "data volume: create", "etcd", "Patroni", "database: create the database relay",
                 "fetch the login keys", "nginx:", "build the image", "podman secrets", "schema migrations",
                 "unit wrdesk-relay.service", "reboot this host now"]
        at = [after.index(s) for s in steps]
        self.assertEqual(at, sorted(at), after)
        self.assertTrue(h.rebooted)
        self.assertTrue(relay.state(h)["relay"]["measured_reboot"]["from"])

    def test_the_volume_two_ways_to_open_it_and_the_passphrase_is_never_stored(self):
        h = self.h
        self.assertEqual(second_run(h), 0, text(h))
        pp = [l.strip() for l in h.lines if l.startswith(" " * 8) and l.strip().count("-") == 7][0]
        fmt = [d for a, d in h.input_log if a[:2] == ("cryptsetup", "luksFormat")]
        bind = [(a, d) for a, d in h.input_log if a[:3] == ("clevis", "luks", "bind")]
        self.assertEqual(fmt, [pp])
        self.assertEqual(bind[0][1], pp)
        self.assertEqual(json.loads(bind[0][0][-1]), {"url": "http://10.77.0.2:7500", "thp": "T" * 43})
        self.assertNotIn("-y", bind[0][0])          # the thumbprint is checked, nothing trusted blindly
        for path, content in h.files.items():
            self.assertNotIn(pp.encode(), content, path)
        for argv in h.log:
            self.assertNotIn(pp, " ".join(argv))
        # the run waited for "written down" and for the copy typed back, then cleared the screen
        self.assertIn("<ask> Type 'written down' once it is on paper", out := text(h))
        self.assertIn("\033[2J\033[3J\033[H", out)
        # opened once more through main's key release alone, before the run went on
        self.assertTrue([c for c in h.log if c[:3] == ["clevis", "luks", "unlock"]])
        self.assertIn("ExecStart=/usr/local/sbin/hostctl relay-volume open", h.files[f"{paths.UNIT_DIR}/{relay.UNIT_VOLUME}"].decode())

    def test_no_confirmation_on_paper_creates_nothing(self):
        h = self.h
        h.replies = [MAIN_BLOCK, "out1.b3ap.com", "create a new volume", "later", "no", "not yet"]
        self.assertEqual(run(h, "apply"), 1)
        self.assertIn("the recovery passphrase was not confirmed; nothing was created", text(h))
        self.assertFalse(ran(h, "fallocate"))
        self.assertFalse([a for a, _ in h.input_log if a[0] == "cryptsetup"])

    def test_the_key_release_does_not_answer(self):
        h = self.h
        del h.http["http://10.77.0.2:7500/adv"]
        h.replies = [MAIN_BLOCK, "out1.b3ap.com"]
        self.assertEqual(run(h, "apply"), 1)
        self.assertIn("the key release on main does not answer through the tunnel", text(h))
        self.assertIn("Nothing was created", text(h))

    def test_the_relay_container_runs_as_uid_51249_on_loopback(self):
        h = self.h
        self.assertEqual(second_run(h), 0, text(h))
        unit = h.files[f"{paths.UNIT_DIR}/{relay.UNIT_RELAY}"].decode()
        start = [l for l in unit.splitlines() if l.startswith("ExecStart=")][0]
        for part in ("--network=host", "--user 51249:51249", "--read-only", "--cap-drop=all",
                     "--security-opt=no-new-privileges", "--env COORD_HOST=127.0.0.1",
                     f"--env COORD_OIDC_JWKS_URL=http://127.0.0.1:{relay.JWKS_PORT}/jwks.json",
                     "--env COORD_PG_SSLMODE=disable", "uid=51249,gid=51249,mode=0400"):
            self.assertIn(part, start)
        self.assertNotIn(" -p ", start)
        self.assertNotIn("--privileged", start)
        self.assertNotIn("owner_password", start)     # the migration password is not mounted into the relay

    def test_the_image_is_built_from_the_commit_and_fetches_only_pinned_things(self):
        h = self.h
        self.assertEqual(second_run(h), 0, text(h))
        build = ran(h, "podman", "build")[0][1]
        self.assertIn("--network=host", build)
        self.assertTrue(any(a.startswith("WRDESK_BUILD_COMMIT=") for a in build))
        self.assertTrue(ran(h, "git", "-C", paths.CHECKOUT, "archive"))
        self.assertIn("pnpm by version and SHA-512", text(h))
        image = build[build.index("-t") + 1]
        self.assertRegex(image, r"^localhost/wrdesk-relay:src-[0-9a-f]{16}$")

    def test_database_passwords_go_on_stdin_and_are_never_printed(self):
        h = self.h
        self.assertEqual(second_run(h), 0, text(h))
        app = h.files[relay.APP_PW].decode().strip()
        sql = [s for _, s in h.pg_log if "ALTER ROLE relay_app" in s]
        self.assertEqual(len(sql), 1)
        self.assertIn(app, sql[0])
        self.assertNotIn(app, text(h))
        for argv, _ in h.pg_log:
            self.assertNotIn(app, " ".join(argv))
        self.assertIn(relay.BOOTSTRAP_SQL.split("/")[-1], text(h))

    def test_an_unchanged_relay_keeps_running(self):
        h = self.h
        self.assertEqual(second_run(h), 0, text(h))
        h.lines.clear()
        h.changes.clear()
        h.replies = ["out1.b3ap.com"]
        self.assertEqual(run(h, "apply"), 0, text(h))
        self.assertIn("nothing to change", text(h))
        self.assertFalse(ran(h, "systemctl", "restart"))
        # a new hostctl commit that leaves the relay's sources alone: same image, no restart
        h.answers[("git", "-C", paths.CHECKOUT, "rev-parse", "HEAD")] = Result(0, "f" * 40 + "\n")
        h.lines.clear()
        h.changes.clear()
        self.assertEqual(run(h, "apply"), 0, text(h))
        self.assertFalse(ran(h, "podman", "build"))
        self.assertFalse(ran(h, "systemctl", "restart", relay.UNIT_RELAY))

    def test_certificate_waits_for_the_dns_switch_then_one_run_fetches_it(self):
        h = self.h
        self.assertEqual(second_run(h), 0, text(h))
        self.assertIn("[later] certificate: waits for the DNS switch (relay.optirando.com: its A record is "
                      "198.51.100.200)", text(h))
        self.assertNotIn("listen 443", h.files[relay.NGINX_CONF].decode())
        # the switch: the A record points to out1 now
        h.dns_records[("relay.optirando.com", "A")] = [("relay.optirando.com", "A", "37.114.32.42")]
        h.lines.clear()
        h.changes.clear()
        h.replies = ["yes", "out1.b3ap.com"]
        self.assertEqual(run(h, "apply"), 0, text(h))
        certbot = ran(h, "certbot")[0][1]
        for part in ("--webroot", "--agree-tos", "--register-unsafely-without-email"):
            self.assertIn(part, certbot)
        self.assertIn("listen 443 ssl", h.files[relay.NGINX_CONF].decode())
        self.assertFalse(ran(h, "systemctl", "restart", relay.UNIT_RELAY))

    def test_refused_agreement_requests_no_certificate(self):
        h = self.h
        self.assertEqual(second_run(h), 0, text(h))
        h.dns_records[("relay.optirando.com", "A")] = [("relay.optirando.com", "A", "37.114.32.42")]
        h.replies = ["no", "out1.b3ap.com"]
        h.lines.clear()
        self.assertEqual(run(h, "apply"), 0, text(h))
        self.assertIn("subscriber agreement was not accepted", text(h))
        self.assertFalse(ran(h, "certbot"))


class BackupTest(unittest.TestCase):
    def inv(self):
        return validate(relay_doc(backup_repository=BACKUP))

    def test_the_complete_configuration(self):
        conf = relay.pgbackrest_conf(self.inv())
        for line in ("repo1-type=s3", "repo1-s3-endpoint=s3.eu-central-2.example.net", "repo1-s3-region=eu-central-2",
                     "repo1-s3-bucket=wrdesk-relay-backup", "repo1-path=/relay", "repo1-cipher-type=aes-256-cbc",
                     "repo1-retention-full-type=count", "repo1-retention-full=2", "[relay]",
                     "pg1-path=/var/lib/wrdesk-relay/pgdata/data", "pg1-socket-path=/var/run/postgresql"):
            self.assertIn(line + "\n", conf)
        self.assertNotIn("repo1-s3-key=", conf)            # the keys are in the host's own file
        self.assertNotIn("cipher-pass", conf.split("\n", 2)[2])
        units = relay.backup_units(self.inv())
        self.assertIn("OnCalendar=Sun *-*-* 02:30:00 UTC", units[relay.TIMER_FULL])
        self.assertIn("OnCalendar=Mon,Tue,Wed,Thu,Fri,Sat *-*-* 02:30:00 UTC", units[relay.TIMER_DIFF])
        self.assertIn("ExecStart=/usr/bin/pgbackrest --stanza=relay --type=%i backup", units[relay.UNIT_BACKUP])
        self.assertIn("User=postgres", units[relay.UNIT_BACKUP])
        inv = self.inv()
        me = inv.host("out1.b3ap.com")
        self.assertIn("archive_command: '/bin/true'", relay.patroni_conf(inv, me, False))
        self.assertIn("archive_command: 'pgbackrest --stanza=relay archive-push %p'", relay.patroni_conf(inv, me, True))
        self.assertIn('archive_mode: "on"', relay.patroni_conf(inv, me, False))   # no restart when it is switched on

    def test_switched_on_by_the_inventory_entry_and_one_run(self):
        h = relay_host()
        self.assertEqual(first_run(h), 0, text(h))
        self.assertEqual(second_run(h), 0, text(h))
        h.files[f"{TOOL}/inventory.yaml"] = json.dumps(relay_doc(backup_repository=BACKUP)).encode()
        h.lines.clear()
        h.changes.clear()
        h.replies = ["AKIDEXAMPLE", "secret-of-the-bucket", "secret-of-the-bucket", "out1.b3ap.com", "written down"]
        self.assertEqual(run(h, "apply"), 0, text(h))
        out = text(h)
        # the firewall opens 443 for postgres, confirmed from outside, then the backup is switched on
        self.assertIn('meta skuid "postgres" tcp dport 443 accept', h.files[firewall.RULES_FILE].decode())
        pg = [" ".join(a) for a, _ in h.pg_log if a[0] == "pgbackrest"]
        self.assertEqual(pg[:3], ["pgbackrest --stanza=relay stanza-create", "pgbackrest --stanza=relay check",
                                  "pgbackrest --stanza=relay --type=full backup"])
        self.assertIn("archive-push", h.files[relay.PATRONI_CONF].decode())
        secrets_file = h.files[relay.PGBR_SECRETS].decode()
        self.assertIn("repo1-s3-key=AKIDEXAMPLE\n", secrets_file)
        self.assertNotIn("secret-of-the-bucket", out)
        key = [l.strip() for l in h.lines if l.startswith(" " * 8) and l.strip().count("-") == 9][0]
        self.assertIn(f"repo1-cipher-pass={key}\n", secrets_file)
        self.assertTrue(ran(h, "chown", "postgres:postgres", relay.PGBR_SECRETS))
        for t in (relay.TIMER_FULL, relay.TIMER_DIFF):
            self.assertTrue(ran(h, "systemctl", "enable", t))
            self.assertTrue(ran(h, "systemctl", "start", t))
        self.assertIn("--env COORD_BACKUP_REPOSITORY_CONFIGURED=1",
                      h.files[f"{paths.UNIT_DIR}/{relay.UNIT_RELAY}"].decode())
        self.assertTrue([s for _, s in h.pg_log if "relay.record_backup(true" in s])
        self.assertEqual(relay.state(h)["backup"]["stanza"], "s3://s3.eu-central-2.example.net/wrdesk-relay-backup/relay")


class VolumeTest(unittest.TestCase):
    def test_open_retries_until_the_key_release_answers(self):
        h = relay_host()
        inv = validate(relay_doc())
        h.files[inv.relay.data_volume.file] = b""
        h.clevis_failures = 2
        start = h.clock
        self.assertEqual(relay.open_volume(h, inv), 0)
        self.assertEqual(h.clock - start, 2 * relay.UNLOCK_RETRY_S)
        self.assertTrue(ran(h, "mount"))

    def test_open_with_the_recovery_passphrase(self):
        h = relay_host()
        inv = validate(relay_doc())
        h.replies = ["the-passphrase"]
        self.assertEqual(relay.open_volume(h, inv, with_passphrase=True, retry=False), 0)
        self.assertEqual([d for a, d in h.input_log if a[:2] == ("cryptsetup", "open")], ["the-passphrase"])


class HealthTest(unittest.TestCase):
    def set_up(self):
        h = relay_host()
        self.assertEqual(first_run(h), 0, text(h))
        self.assertEqual(second_run(h), 0, text(h))
        inv = validate(relay_doc())
        return h, inv, inv.host("out1.b3ap.com")

    def test_after_the_reboot_the_outage_is_measured(self):
        h, inv, me = self.set_up()
        h.clock += 95
        cur = health.relay_conditions(h, inv, me)
        self.assertIn("answered again 95 s after the reboot began", cur["relay-reboot-measured"][1])
        self.assertEqual(cur["backup"][0], "info")
        self.assertIn("NO BACKUP REPOSITORY CONFIGURED", cur["backup"][1])

    def test_a_locked_volume_and_a_silent_relay_are_critical(self):
        h, inv, me = self.set_up()
        h.answers[("findmnt",)] = Result(1)
        del h.http["http://127.0.0.1:51249/health"]
        cur = health.relay_conditions(h, inv, me)
        self.assertEqual(cur["relay-volume"][0], "critical")
        self.assertIn("hostctl relay-volume open --passphrase", cur["relay-volume"][1])
        self.assertEqual(cur["relay"][0], "critical")
        self.assertEqual(cur["tunnel"][0], "warning")      # no handshake in the fake

    def test_login_keys_with_private_parts_are_refused(self):
        self.assertIsNone(relay.jwks_check({"keys": [{"kty": "EC", "kid": "a", "x": "1", "y": "2", "crv": "P-256"}]}))
        self.assertEqual(relay.jwks_check({"keys": [{"kty": "RSA", "kid": "a", "n": "1", "e": "2", "d": "3"}]}),
                         "a key with private parts")
        self.assertEqual(relay.jwks_check({"keys": []}), "no list of keys")
        h, inv, me = self.set_up()
        h.http[JWKS_URL] = (200, {"keys": [{"kty": "oct", "kid": "x", "k": "c2VjcmV0"}]})
        h.clock += 7200
        cur = health.relay_conditions(h, inv, me)
        self.assertIn("a key with private parts", cur["login-keys"][1])


class MainLinkTest(unittest.TestCase):
    def apply_main(self, h):
        h.replies = [*ALERT_REPLIES, OUT1_BLOCK, "main.invalid"]
        return run(h, "apply", "--host", "main.invalid")

    def test_tunnel_and_key_release_and_nothing_of_plesk(self):
        h = MainHost()
        self.assertEqual(self.apply_main(h), 0, text(h))
        out = text(h)
        conf = h.files[relay.WG_CONF].decode()
        for line in ("Address = 10.77.0.2/30", f"PublicKey = {OUT1_WG}", "Endpoint = 37.114.32.42:51820",
                     "AllowedIPs = 10.77.0.1/32", "PersistentKeepalive = 25"):
            self.assertIn(line + "\n", conf)
        self.assertIn("ListenStream=\nListenStream=10.77.0.2:7500\n", h.files[mainlink.TANG_DROPIN].decode())
        # Tang's socket is on the tunnel address before the package can start it on port 80
        writes = [i for i, c in enumerate(h.changes) if c[:2] == ("write", mainlink.TANG_DROPIN)]
        installs = [i for i, c in enumerate(h.changes) if c[0] == "run" and c[1][:2] == ("apt-get", "install")]
        self.assertLess(writes[0], installs[0])
        self.assertIn("tang", h.changes[installs[0]][1])
        # main's block with the signing key's thumbprint (not the exchange key's)
        thp = link.thumbprint({"crv": "P-521", "kty": "EC", "x": "AX", "y": "AY"})
        self.assertIn(f"    hostctl-link main wg={MAIN_WG} tang={thp}", out)
        self.assertIn("[todo] Plesk firewall on main", out)
        # no firewall, no SSH, no updates policy, no reboot timer on main
        self.assertFalse([c for c in h.changes if c[0] == "run" and c[1][0] in ("nft", "systemd-run", "hostnamectl")])
        touched = {c[1] for c in h.changes if c[0] == "write"}
        for p in (firewall.RULES_FILE, "/etc/ssh/sshd_config.d/50-hostctl.conf", f"{paths.UNIT_DIR}/hostctl-reboot.timer",
                  "/etc/apt/apt.conf.d/52hostctl-updates", "/etc/hosts"):
            self.assertNotIn(p, touched)
        self.assertIn(f"{paths.UNIT_DIR}/hostctl-health.timer", touched)

    def test_dry_run_on_main_asks_nothing_and_changes_nothing(self):
        h = MainHost()
        h.dry_run = True
        files, dirs = dict(h.files), set(h.dirs)
        self.assertEqual(run(h, "apply", "--dry-run", "--host", "main.invalid"), 0, text(h))
        out = text(h)
        self.assertNotIn("<ask", out)
        self.assertEqual(h.changes, [])
        self.assertEqual(h.input_log, [])
        self.assertEqual((h.files, h.dirs), (files, dirs))
        self.assertIn("dry run: nothing was changed", out)
        self.assertIn("Plesk is installed: its firewall, web server, Keycloak and the old relay are left as they are", out)
        self.assertIn("install from Ubuntu", out)                 # the plan is shown, not run

    def test_main_block_is_accepted_on_out1(self):
        thp = link.thumbprint({"crv": "P-521", "kty": "EC", "x": "AX", "y": "AY"})
        self.assertEqual(link.parse_block(f"hostctl-link main wg={MAIN_WG} tang={thp}", "main", True),
                         {"wg": MAIN_WG, "tang": thp})
        with self.assertRaises(link.LinkError):
            link.parse_block(f"hostctl-link main wg={MAIN_WG}", "main", True)
        with self.assertRaises(link.LinkError):
            link.parse_block(f"hostctl-link main wg=short tang={thp}", "main", True)

    def test_health_on_main_alerts_only_after_the_tunnel_was_up_once(self):
        h = MainHost()
        self.assertEqual(self.apply_main(h), 0, text(h))
        inv = validate(relay_doc())
        me = inv.host("main.invalid")
        st = {}
        self.assertEqual(mainlink.conditions(h, inv, me, st)["relay-host"][0], "info")
        h.answers[("wg", "show")] = Result(0, f"{OUT1_WG}\t{int(h.clock) - 10}\n")
        self.assertNotIn("relay-host", mainlink.conditions(h, inv, me, st))
        h.clock += 600
        self.assertEqual(mainlink.conditions(h, inv, me, st)["relay-host"][0], "critical")
        del h.http["http://10.77.0.2:7500/adv"]
        self.assertEqual(mainlink.conditions(h, inv, me, st)["key-release"][0], "critical")


if __name__ == "__main__":
    unittest.main()
