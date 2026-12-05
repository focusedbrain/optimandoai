# mail-edge runbook

Two edge hosts in front of the main server:

| Host | Address | Role | Open to the internet |
|---|---|---|---|
| `in1.b3ap.com` | 87.106.187.35 | intake: receives mail for b3ap.com, b3apmail.com, beapmail.com | TCP 25 only |
| `out1.b3ap.com` | 85.215.199.236 | sender: delivers mail from the main server, DKIM-signed | nothing |

The main server opens no new port. It **pulls** sealed items from in1 and
**pushes** recipient tables, certificates, outgoing mail and log copies to
the edges, each over SSH with its own purpose key and forced command
(INTERFACE.md). Admin access to the edges is root with a key, only through
the main server (ProxyJump).

There is no webmail, no IMAP/POP and no mailbox storage on the edges.
Intake stores each message bit for bit, encrypted to the preparation
stage's public key, until the main server confirms the pull.

Contents: [Layout](#layout) · [First installation](#first-installation) ·
[Admin access](#admin-access) · [Secrets](#secrets) ·
[Cloudflare token](#cloudflare-token) · [External lookups](#external-lookups) ·
[Licensed feed](#licensed-feed) · [Daily operation](#daily-operation) ·
[Alerts](#alerts) · [Stop sending](#stop-sending) ·
[Configuration changes](#configuration-changes) · [Updates](#updates) ·
[Key rotation](#key-rotation) · [Rebuild a host](#rebuild-a-host) ·
[Self-test failures](#self-test-failures) · [Uninstall](#uninstall)

## Layout

```
code/ops/mail-edge/
  install.sh, uninstall.sh       edge installer (both roles)
  config.example.env             the one config file (all hosts)
  dns.md, INTERFACE.md, RUNBOOK.md
  bin/                           host tools: edge-gate (forced command), mail-edge (CLI),
                                 edge-health, edge-retention, edge-events, edge-watch,
                                 edge-extras, edge-image, edge-firewall, edge-config, edge-alert
  lib/                           installer parts: baseline, container, intake, sender, extras
  systemd/                       Quadlet unit mail-edge.container, firewall unit, timers
  container/                     image: Containerfile, templates (Postfix, rspamd, unbound,
                                 redis), runit services, capture proxy and libraries
  main/                          main-server component: certificate, status poll
  tests/                         capture and seal tests
```

On an edge host:

| Path | Content |
|---|---|
| `/etc/mail-edge/mail-edge.env` | config (root:mailedge 0640) |
| `/etc/mail-edge/role` | `intake` or `sender` |
| `/etc/mail-edge/secrets/` | root-only: DKIM keys (out1), licensed feed file (in1) |
| `/etc/mail-edge/generated/firewall.nft` | generated firewall |
| `/usr/local/lib/mail-edge/` | installed copy of this tree |
| `/var/lib/mail-edge/` | spool, ledger, tls, recipients, state, alerts, events, main-logs |
| `/var/lib/mail-edge-postfix/` | Postfix queue (persists across image updates) |
| `/etc/ssh/authorized_keys/{root,mailedge}` | admin keys, purpose keys (generated) |

One container per host (`mail-edge`, Podman Quadlet, host networking) runs
Postfix, rspamd, unbound (validating resolver on 127.0.0.1) and, on intake,
redis (local fuzzy storage) and the capture proxy. The same image serves
both roles.

## First installation

Order matters: DNS basics, main component, edges, then the remaining DNS.

1. **DNS step 1** (dns.md): A records exist; set PTR at the provider.
2. **Main server**: copy `config.example.env` to a private place, fill in
   the site values. Then on the main server:
   ```
   main/install.sh --config /root/mail-edge.env
   ```
   It generates the six purpose keys and prints their public halves. Put
   them into the config (`PULL_SSH_KEY` ... `LOGDROP_SSH_KEY`). The
   `*_SSH_HOSTKEY` values are not known yet; leave the examples, the main
   install is repeated in step 5.
3. **Admin keys**: put the operator's public keys into `ADMIN_SSH_KEY_1`
   (up to `_9`). The private keys stay on the operator's PC.
4. **Edges**: copy this tree and the config to each edge and install from a
   root session that comes **through the main server** (or the provider
   console):
   ```
   ssh -J root@<main> root@87.106.187.35
   ./install.sh --role intake --config /root/mail-edge.env

   ssh -J root@<main> root@85.215.199.236
   ./install.sh --role sender --operator-extras --config /root/mail-edge.env
   ```
   The lockout guard refuses to run from any other SSH source, and refuses a
   session whose key is not an admin key. At the end each install runs the
   self-test and prints its SSH host key line.
5. **Pin host keys**: put the printed lines into the config
   (`INTAKE_SSH_HOSTKEY`, `SENDER_SSH_HOSTKEY`) and run
   `main/install.sh --config ...` again. Copy the final config to the edges
   too (`install.sh --role ... --config ...`); all hosts keep the same file.
6. **Token and certificate** (main server): see
   [Cloudflare token](#cloudflare-token), then
   ```
   mail-edge-main verify-token
   mail-edge-main cert-renew
   main/install.sh --config ...      # enables the renewal timer
   ```
   `cert-renew` obtains the certificate for `in1.b3ap.com` and pushes it;
   in1 turns STARTTLS on.
7. **Recipients**: the main server's application pushes the table
   (`put-recipients`, INTERFACE.md). `mail-edge status` on in1 shows
   `recipients ... applied: true`.
8. **DNS steps 2 and 3** (SPF, DKIM, DMARC). On out1: `mail-edge dkim-record`,
   publish, then `mail-edge preflight` until it passes. Sending is disabled
   until then.
9. **Bring intake into service**: work through dns.md step 4 (the checks),
   then publish the MX records.
10. **DNS steps 5–7** when ready: TLS-RPT, MTA-STS (separate), and last
    DNSSEC plus TLSA.

## Admin access

- Root on the edges accepts only the keys in `ADMIN_SSH_KEY_n`, only from
  the main server's address, only public-key authentication. Passwords and
  keyboard-interactive are off. Agent and TCP forwarding are off on the
  edges.
- The operator connects with ProxyJump. The main server only relays the
  TCP stream; the admin private key never touches it. `~/.ssh/config` on
  the operator's PC:
  ```
  Host main
      HostName <main server name or address>
      User root
  Host in1
      HostName 87.106.187.35
      User root
      ProxyJump main
  Host out1
      HostName 85.215.199.236
      User root
      ProxyJump main
  ```
  ProxyJump needs TCP forwarding for the operator's account on the main
  server (sshd default; `AllowTcpForwarding` must not be `no` there).
- The main server stores only the purpose keys in
  `/etc/mail-edge-main/keys/` (group `mailedge-main` for the five the
  application uses, root only for `cert`). They cannot open a shell: each
  runs exactly one forced command.
- `/root/.ssh/authorized_keys` on the edges is ignored; keys come from
  `/etc/ssh/authorized_keys/root`, generated from the config.
- If the main server is unreachable, use the provider's console.

## Secrets

| Secret | Where | Never |
|---|---|---|
| Admin private keys | operator's PC | on any server |
| Purpose private keys | main: `/etc/mail-edge-main/keys/` | on the edges, in the repo |
| Cloudflare token | main: `/etc/mail-edge-main/secrets/cloudflare.ini` (root 0600) | on the edges, on a command line, in logs |
| Intake TLS private key | main: `/etc/mail-edge-main/letsencrypt/` (root); in1: `/var/lib/mail-edge/tls/current/privkey.pem` (0600 mailedge) | elsewhere |
| DKIM private key | out1: `/etc/mail-edge/secrets/dkim/<selector>.key` (root 0600) | off out1 (a rebuilt out1 gets a new key) |
| Licensed feed key | in1: the file named by `LICENSED_RBL_FILE` (root 0600) | in the config file |
| Preparation private key | the preparation stage (main server side) | on the edges |

The installers never print or log secret values. The config file holds no
secrets (public keys and addresses only) and can be kept in the operator's
password store or a private repository.

## Cloudflare token

One API token, used only by `mail-edge-main cert-renew` on the main server
for the DNS-01 challenge of `in1.b3ap.com`.

**Create**: Cloudflare dashboard → My Profile → API Tokens → Create Token →
template "Edit zone DNS". Permissions: Zone → DNS → Edit. Zone Resources:
Include → Specific zone → `b3ap.com`. Optional but recommended: Client IP
Address Filtering → Is in → the main server's address. Create, and copy the
token once (Cloudflare shows it only once).

**Store** (on the main server, as root):
```
mail-edge-main set-token
```
Paste the token at the hidden prompt. It is written to
`/etc/mail-edge-main/secrets/cloudflare.ini` (root, 0600), read from there
by certbot (`--dns-cloudflare-credentials`), and never appears on a command
line, in a log, or in output. Then:
```
mail-edge-main verify-token
```
checks that the token is active, sees zone `b3ap.com`, can read its DNS
records, and sees no other zone (a broader token is reported as an error).

**Rotate** (yearly, or when someone with access leaves):
1. Create a new token as above.
2. `mail-edge-main set-token` (replaces the file), `mail-edge-main verify-token`.
3. `mail-edge-main cert-renew --dry-run` runs a full DNS-01 challenge
   against the Let's Encrypt staging CA with the new token.
4. Delete the old token in the dashboard (My Profile → API Tokens → ⋯ → Delete).

**Revoke** (suspected leak): delete or roll the token in the dashboard at
once. The current certificate stays valid; renewal fails, and
`mail-edge-main cert-renew` mails an alert through out1 within 12 hours.
Create and store a new token before the certificate's remaining days drop
under 14 (in1 alerts then as well). Check the zone's audit log for DNS
changes made with the old token.

## External lookups

Policy: every external data feed must be free for commercial use at any
volume, with clear terms. Everything else is off. No paid feeds unless
licensed through `LICENSED_RBL_FILE`. One switch, `EXTERNAL_CHECKS`
(default `yes`), turns all remaining feeds off at once.

### Feeds in use (intake, `EXTERNAL_CHECKS=yes`)

| Feed | Query | Data that leaves the host | Effect |
|---|---|---|---|
| UCEPROTECT level 1 (`dnsbl-1.uceprotect.net`) | DNS A for `<reversed client IP>.dnsbl-1.uceprotect.net` | the connecting client's IPv4 address, sent from our resolver to UCEPROTECT's name servers | listed: +3.0 score (`RBL_UCEPROTECT_L1`) |
| PSBL (`psbl.surriel.com`) | DNS A for `<reversed client IP>.psbl.surriel.com` | the connecting client's IPv4 address, to PSBL's name servers | listed: +3.0 score (`RBL_PSBL`) |

Neither list rejects on its own; they add to the score that is compared
with `REJECT_SCORE`. Two rules hold this regardless of tuning: a message
whose only positive-scoring symbols are these lists is always accepted
(`edge_verdict.decide`), and `REJECT_SCORE` must be above 6, the two
weights together (checked by `edge-config check` and at container start).
A listed client can still be rejected when other evidence brings the score
to `REJECT_SCORE`. Only the SMTP client address is looked up (not
`Received:` hops, not URLs, not addresses).

Terms as checked on 2026-12-05 (paraphrased; read the source before
relying on it):

- **UCEPROTECT**: its usage policy states that querying the level 1 list
  is free of charge for private and for commercial use, with no volume
  limit stated. Source: https://www.uceprotect.net/en/index.php?m=6&s=0
- **PSBL**: its how-to page states that anybody may use the list free of
  charge. Source: http://psbl.org/howto/

### Off, and why (terms checked 2026-12-05)

| Feed | Reason |
|---|---|
| rspamd.com services (fuzzy feed, `*.rspamd.com` lists, maps updates) | free only for non-commercial use below a daily volume (https://docs.rspamd.com/other/usage_policy/) |
| Spamhaus public mirrors (ZEN, DBL and the other zones) | non-commercial use only; commercial use needs a licence such as DQS (see [Licensed feed](#licensed-feed)) |
| SURBL | free only below a user and volume threshold |
| URIBL | heavy or commercial users must pay |
| SpamRATS | non-commercial, volume-capped |
| 0spam | volume-capped |
| Abusix (free tier) | volume-capped |
| Hostkarma | free only for non-profits and small businesses |
| DNSWL (allow-list) | off by project decision |
| OpenPhish public feed, PhishTank | non-commercial terms / registration closed |
| NiX Spam, SORBS | discontinued |
| SpamCop, Barracuda, blocklist.de, Mailspike, SenderScore, InterServer, GBUdb, virusfree.cz | terms for commercial volume use unclear; left off |

### DNS lookups that are not feeds (always on)

These go from the container's validating resolver directly to the
authoritative name servers of the domains concerned; `EXTERNAL_CHECKS` does
not affect them because authentication depends on them.

| Lookup | Data that leaves |
|---|---|
| Postfix: reverse DNS of the client, A/MX of the MAIL FROM domain | the client address; the sender domain |
| SPF (`MAIL FROM` domain, HELO name, their includes) | those domain names |
| DKIM (`<selector>._domainkey.<domain>` of each signature) | the signing domains and selectors |
| DMARC (`_dmarc.<From domain>` and its organisational domain) | the From domain |
| ARC (sealer keys) | the sealing domains and selectors |
| rspamd hfilter (A/MX of HELO and client hostname) | those names |
| out1: MX, A, TLSA of recipient domains (DANE) | the recipient domains |
| unbound root trust anchor refresh (RFC 5011, `unbound-anchor`) | nothing but the request itself |

### Other outbound connections

- Image builds (install, weekly refresh): Ubuntu package mirrors,
  `rspamd.com/apt-stable` (packages only; the signing key must match the
  fingerprint pinned in the Containerfile), Docker Hub for `ubuntu:24.04`.
- out1 operator extras: the blocklist status of our own three addresses on
  the two lists above, and a port scan of our own hosts.
- Nothing else. rspamd's remote maps are served from a local mirror of
  empty maps in the image.

### The guard

`edge-feedcheck` runs at every container start and before any new image
is promoted. It reads rspamd's effective configuration and fails when an
enabled module is not on the reviewed list, a DNS list zone is not allowed,
a fuzzy, redis or resolver endpoint is not loopback, or a remote URL is
configured that the local map mirror does not serve. A future rspamd
release that turns on something new therefore never goes live silently:
the old image keeps running and the alert `image-update` is raised.

## Licensed feed

To add a paid feed (for example Spamhaus DQS) without rebuilding:

1. On in1, create the file (root only):
   ```
   install -m 0600 /dev/null /etc/mail-edge/secrets/licensed-rbl.conf
   editor /etc/mail-edge/secrets/licensed-rbl.conf
   ```
   Content: rspamd `rbl` module rule definitions, as the provider documents
   them for rspamd: the part that goes inside `rbls { }`. The licence key is
   part of the query zone names in this file; it stays in this file.
2. In the config: `LICENSED_RBL_FILE=/etc/mail-edge/secrets/licensed-rbl.conf`.
3. `./install.sh --role intake` (or `systemctl restart mail-edge`).
   The guard reads the zones from the file and allows exactly those. The
   container refuses to start if the file is configured but missing.

The licensed feed is independent of `EXTERNAL_CHECKS`. Remove it by
clearing `LICENSED_RBL_FILE` and restarting.

## Daily operation

```
mail-edge status            # role, container, spool/queue, certificate, alerts
mail-edge selftest          # live end-to-end test (intake: SMTP via port 25)
journalctl -u mail-edge -f  # Postfix, rspamd, capture proxy (no content, no subjects)
```

Timers (both hosts): `mail-edge-health` (1 min), `mail-edge-retention`
(hourly), `mail-edge-image-refresh` (weekly). out1 adds
`mail-edge-preflight` (hourly), `mail-edge-events` (1 min),
`mail-edge-watch` (5 min), `mail-edge-alert-mail` (2 min) and, with
`--operator-extras`, `mail-edge-extras` (nightly). Main server:
`mail-edge-poll` (5 min), `mail-edge-cert` (twice daily).

Self-healing:

- Every service in the container is supervised by runit; the container is
  restarted by systemd (`Restart=always`) and killed by Podman when its
  health check fails 3 times.
- `edge-health` restarts the container after 10 minutes of failure and
  reboots the host after 30 minutes (at most once in 6 hours).
- A hung kernel or systemd reboots the host through the watchdog
  (`RuntimeWatchdogSec=60s`, softdog where the VM has no hardware watchdog).
- Security updates install daily; a required reboot happens at
  `INTAKE_REBOOT_TIME` / `SENDER_REBOOT_TIME`.

Logs: Postfix logs envelope addresses and the remote server's replies;
rspamd logs scores and symbol names only; the capture proxy logs ids,
sizes and results. No component logs message content or subjects.

## Alerts

Alert path: intake has no outbound mail. The main server polls `status`
on both edges every 5 minutes and mails intake alerts through out1. out1
mails its own alerts (local injection, DKIM-signed) to `ALERT_EMAIL` and
watches the main server and in1, so a main-server outage is reported too.
If out1 is down, `mail-edge-main poll` logs a critical journal entry on the
main server; feed that into the main server's own monitoring.

| Key | Host | Meaning |
|---|---|---|
| `container` | both | container not running or unhealthy |
| `health-reboot` | both | host was rebooted by the health check |
| `disk-space` | both | less than 10 % or `SPOOL_MIN_FREE_BYTES` free |
| `image-update` | both | new image failed its check or self-test; previous image kept |
| `selftest` | both | self-test failed |
| `pull-stalled` | in1 | oldest unpulled item older than 2 h (critical after 24 h) |
| `spool-full` | in1 | spool above 80 % of `SPOOL_MAX_BYTES` (new mail tempfails at 100 %) |
| `spool-retention` | in1 | unpulled items deleted by the retention cap |
| `recipients-missing` | in1 | no recipient table pushed yet |
| `intake-cert` | in1 | no certificate, unreadable, or fewer than `CERT_WARN_DAYS` days left |
| `intake-cert-rejected` | in1 | `put-cert` refused a bundle; old certificate kept |
| `intake-processing` | in1 | capture proxy error (messages were tempfailed) |
| `preflight` | out1 | PTR/A/DKIM/SPF check failed; sending disabled |
| `stop-sending` | out1 | sending stopped by the operator |
| `queue-backlog` | out1 | more than 200 deferred messages |
| `main-silent` | out1 | no call from the main server for `MAIN_SILENCE_MINUTES` |
| `intake-unreachable`, `intake-smtp` | out1 | in1 port 25, banner, STARTTLS or certificate problem seen from outside |
| `extras` | out1 | nightly check found unexpected open ports, closed expected ports, or a blocklist entry |
| `cert-problem` (mail subject) | main | certificate renewal or push failed |

## Stop sending

Emergency stop, one command on out1:
```
mail-edge stop-sending --reason "suspected compromise"
```
It sets the stop flag (the gate refuses `submit`), blocks outbound port 25
in the firewall, and makes Postfix defer all delivery. Queued mail stays
queued. The stop survives reboots and image updates. Resume:
```
mail-edge resume-sending
```
which first runs the preflight and then flushes the queue.

## Configuration changes

Edit the config, copy it to every host, and run the installer again:
```
./install.sh --role intake --config /root/mail-edge.env     # in1
./install.sh --role sender --operator-extras --config ...   # out1
main/install.sh --config ...                                # main
```
The container renders Postfix, rspamd and unbound from the config at every
start, so a re-run applies everything. Running the installer with an
unchanged config changes nothing.

## Updates

- **Host**: unattended security updates, reboot in the night window.
- **Container image**: rebuilt weekly (`*_IMAGE_REFRESH`) from current
  packages. The new image must pass the offline check (config render,
  guard, `rspamadm configtest`, `postfix check`), start healthy, and pass
  the live self-test; otherwise the previous image is restored and
  `image-update` is raised. Manual: `edge-image refresh`; back out:
  `edge-image rollback`.
- **This tree**: copy the new tree to the host and run `install.sh`; a
  changed container directory produces a new image the same way.
- **rspamd signing key**: the Containerfile pins its fingerprint
  (`RSPAMD_KEY_FPR`). If rspamd rotates its key, the build fails. Verify
  the new fingerprint from rspamd's own announcement, then update the
  argument.

## Key rotation

**Intake TLS key (DANE)**. The main server renews with `--reuse-key`, so
the key and the TLSA record stay the same. To change the key (on the main
server):
1. `systemctl stop mail-edge-cert.timer` (so nothing pushes early).
2. Issue a certificate with a new key; this does not push:
   ```
   certbot renew --cert-name mail-edge-intake --force-renewal --new-key \
     --config-dir /etc/mail-edge-main/letsencrypt \
     --work-dir /var/lib/mail-edge-main/letsencrypt --logs-dir /var/log/mail-edge-main
   ```
3. `mail-edge-main tlsa` prints the record of the new key. Publish it **in
   addition** to the old TLSA record and wait at least two TTLs (2 hours
   with TTL 3600).
4. `mail-edge-main cert-push`, then check from outside (out1's watch
   reports no `intake-smtp` alert; a DANE tester passes).
5. Remove the old TLSA record; `systemctl start mail-edge-cert.timer`.
   Later renewals reuse the new key.

**DKIM** (yearly):
1. On out1: `mail-edge dkim-new <new-selector>` creates the key and prints
   its record; signing is unchanged.
2. Publish the record; wait until it resolves.
3. Set `DKIM_SELECTOR=<new-selector>` in the config and run `install.sh`.
   The preflight checks the new selector before sending resumes.
4. Keep the old record for 7 days (mail in transit), then delete it and
   the old key file in `/etc/mail-edge/secrets/dkim/`.

**Purpose keys**: on the main server move the key pair out of
`/etc/mail-edge-main/keys/`, run `main/install.sh` (it generates a new
pair and prints the public half), put it into the config, and run
`install.sh` on the edge concerned.

**Preparation key**: set the new `PREP_PUBLIC_KEY` and `PREP_KEY_ID` and run
`install.sh` on in1. New items carry the new `kid`; items already in the
spool keep the old one, so the preparation stage keeps the old private key
until they are pulled.

**Admin keys**: change `ADMIN_SSH_KEY_n`, run `install.sh` on both edges
from a session that uses a key that stays.

## Rebuild a host

From a fresh Ubuntu 24.04 with the same address: copy the tree and the
config, and run the installer (from the provider console or ProxyJump).
Nothing else is needed, with these consequences:

- **in1**: unpulled items on the lost disk are gone; the main server's
  pull normally keeps that to minutes. The new host key must be pinned on
  the main server (`INTAKE_SSH_HOSTKEY`, `main/install.sh`). Then
  `mail-edge-main cert-push` and a recipient push restore TLS and the table.
- **out1**: the DKIM key does not leave its host, so a rebuilt out1 has a
  new one. Set a new `DKIM_SELECTOR` before installing, publish the record
  printed at the end, and wait for the preflight. Queued outbound mail on
  the lost disk is gone; the main server sees no `sent` event for it and
  can resubmit (new `--id`). Pin the new host key on the main server.

## Self-test failures

`mail-edge selftest` on in1 sends real SMTP transactions through Postfix
to the capture proxy and compares digests.

- `capture ... DIGEST DIFFERS`: a component changed the bytes. Do not
  publish or keep the MX: stop accepting (`systemctl stop mail-edge`
  closes port 25; senders retry for days) and investigate. Check which
  case failed; compare `postconf -n` in the container with the template.
- `refuse bdat`: CHUNKING is advertised. Check
  `smtpd_discard_ehlo_keywords` in the rendered main.cf.
- `refuse bare-lf`, `mbox-from-line`, `leading-whitespace`: the reject
  path changed (Postfix update?). Same procedure as a digest difference.
- Connection errors: container down, firewall (port 25), or Postfix not
  listening on `INTAKE_IPV4`.

On out1 the self-test checks Postfix, the milter, the injection port and
that a test message gets a DKIM signature with the right domain and
selector (nothing is sent).

## Uninstall

```
./uninstall.sh            # remove services; keep data, keys, SSH and firewall settings
./uninstall.sh --purge    # remove everything mail-edge put on the host
```
Both refuse while intake has unpulled items or out1 has queued mail
(`--force` overrides). `--purge` copies the admin keys to
`/root/.ssh/authorized_keys` (still limited to the main server's address)
before removing the SSH settings, and destroys the DKIM key.
