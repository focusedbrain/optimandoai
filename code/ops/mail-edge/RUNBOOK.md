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

On the main server the edge traffic is handled by the mail link, one
Podman container (`mail-edge-main`) next to the coordination relay: see
[Main server](#main-server).

Contents: [Layout](#layout) · [First installation](#first-installation) ·
[Main server](#main-server) · [Admin access](#admin-access) · [Secrets](#secrets) ·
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
  main/                          main server: the mail link (Containerfile, lib/, bin/),
                                 install.sh, host command, reserved-name list
  tests/                         capture and seal tests (in1), link tests (main, against the gate)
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

Order: main server keys, out1, in1, the main server's link, DNS records,
MX last. Nothing receives mail before the MX records exist, and nothing
sends before out1's preflight passes.

0. **Addresses** (any time before step 3): A records for in1 and out1 and
   PTR at the provider (dns.md step 1); out1's preflight checks them.
1. **Main server keys**. Copy `config.example.env` to a private place (for
   example `/root/mail-edge.env`, root 0600) and fill in the site values and
   the operator's `ADMIN_SSH_KEY_1` (up to `_9`; the private keys stay on the
   operator's PC). On the main server, from a checkout of the repository:
   ```
   code/ops/mail-edge/main/install.sh --keys-only
   ```
   It generates the six purpose keys and the preparation key pair, installs
   the command `mail-edge-main`, and prints `PULL_SSH_KEY` ...
   `LOGDROP_SSH_KEY`, `PREP_KEY_ID` and `PREP_PUBLIC_KEY`. Put these lines
   into the config. Nothing else on the host changes yet.
2. **Keycloak client** (see [Keycloak](#keycloak)): create `mail-edge-main`,
   then store its secret on the main server: `mail-edge-main set-keycloak-secret`.
3. **out1**: copy this tree and the config to out1, write out1's
   `/etc/mail-edge/limits.env` (see [Private limits](#private-limits)),
   and install from a root
   session that comes **through the main server** (or the provider console):
   ```
   ssh -J root@<main> root@85.215.199.236
   ./install.sh --role sender --operator-extras --config /root/mail-edge.env
   ```
   The lockout guard refuses to run from any other SSH source, and refuses a
   session whose key is not an admin key. At the end the install runs the
   self-test and prints its SSH host key line.
4. **in1**, the same way (with in1's own `/etc/mail-edge/limits.env`):
   ```
   ssh -J root@<main> root@87.106.187.35
   ./install.sh --role intake --config /root/mail-edge.env
   ```
5. **The main server's link**. Put the two printed host key lines into the
   config (`SENDER_SSH_HOSTKEY`, `INTAKE_SSH_HOSTKEY`), copy the final config
   to both edges and re-run their installers (all hosts keep the same file),
   write the main server's `/etc/mail-edge-main/limits.env` (0600 root; see
   [Private limits](#private-limits)), then on the main server:
   ```
   code/ops/mail-edge/main/install.sh --config /root/mail-edge.env
   mail-edge-main keycloak-check
   mail-edge-main set-token          # Cloudflare, see "Cloudflare token"
   mail-edge-main verify-token
   mail-edge-main cert-renew         # certificate for in1, pushed; STARTTLS on
   mail-edge-main status
   ```
   The link starts polling both edges, pulls from in1, pushes the recipient
   table (postmaster, abuse and bounces only until the first address
   exists) and renews the certificate twice a day by itself.
6. **DNS records** (dns.md steps 2 and 3): SPF, DKIM (on out1:
   `mail-edge dkim-record`), DMARC. On out1 `mail-edge preflight` until it
   passes; sending is disabled until then.
7. **MX last**: work through dns.md step 4 (the checks), then publish the MX
   records. Later, when ready: TLS-RPT, MTA-STS (separate), and last DNSSEC
   plus TLSA (dns.md steps 5–7).

## Main server

The existing root server (Ubuntu 24.04, Plesk, Imunify360, Docker for
Keycloak, Podman for the coordination relay) gets one more Podman
container, deployed like the relay: built from the repository checkout,
tags `:src-<content hash>`, `:latest`, `:previous`, `--restart=always`, a
health check, rollback to `:previous` when the new container does not get
healthy.

### What `main/install.sh` adds

| Item | Detail |
|---|---|
| `/etc/mail-edge-main/` (root 0700) | `mail-edge.env` (0600), `limits.env` (0600, written by the operator, see [Private limits](#private-limits)), `keys/` (purpose keys, 0600), `known_hosts` (pinned edge host keys), `secrets/` (Cloudflare token, Keycloak client secret, contact hash key, 0600), `prep/` (preparation **public** keys), `reserved-localparts.txt`. Mounted read-only into the container. |
| `/etc/mail-edge-prep/` (root 0700) | preparation **private** keys (`<kid>.pem`, 0600). Not mounted into the container; read only by the conversion stage. |
| `/var/lib/mail-edge-main/` (root 0700) | `link.db`, `inbound/`, `outbound/`, `reports/`, `state/`, `log/`, `audit/` (append-only: `chattr +a`), `letsencrypt/`. Mounted read-write. |
| `/usr/local/sbin/mail-edge-main` | operator command (host-only key commands; everything else runs in the container) |
| Podman image and container `mail-edge-main` | `--network host` with no published port and nothing listening; `--read-only`, `--cap-drop=all`, `no-new-privileges`, `--init` |
| `podman-restart.service` | enabled, so containers with `--restart=always` come back after a reboot (the relay benefits too) |

It does not change Plesk, Imunify360, their mail or firewall settings, the
host's own Postfix, Docker, Keycloak or the relay, and it opens no port.
All connections go out: SSH to in1 and out1 (port `SSH_PORT`, source
address `MAIN_IPV4`), HTTPS to Cloudflare's API and Let's Encrypt, and to
Keycloak (`KEYCLOAK_URL`). If Imunify360 restricts outgoing connections on
this host, allow these; nothing else is needed. No systemd timers: the
link schedules its own jobs.

| Job | Every | Does |
|---|---|---|
| pull | 30 s | fetch sealed items from in1, check, store sealed, ack |
| inbound-care | 5 min | stall alerts, release and retention of held items |
| outbox | 30 s | take new outgoing mail, apply the account policy, submit to out1 |
| events | 1 min | delivery results from out1 |
| recipients | 1 min | push the recipient table when in1's version differs |
| keycloak-sync | `KEYCLOAK_SYNC_MINUTES` (15) | accounts enabled, disabled or deleted |
| poll | 5 min | status of both edges; alerts mailed through out1 |
| cert | 12 h | renew in1's certificate (`--reuse-key`) and push it |
| logcopy | 1 h | yesterday's link log and audit lines to out1 (`put-log`) |
| retention | 1 h | delete prefix hashes after `CONTACT_PREFIX_RETENTION_DAYS` (cohort numbers stay) |

### Keycloak

The link reads accounts from the realm through a confidential client with a
service account that can only read users. In the admin console of the realm
(`wrdesk`):

1. Clients → Create client: Client ID `mail-edge-main`, OpenID Connect.
   Client authentication **on**; Standard flow, Direct access grants,
   Implicit flow **off**; Service accounts roles **on**. Save.
2. Client `mail-edge-main` → Service accounts roles → Assign role → Filter
   by clients → `realm-management` → `view-users` (this includes
   `query-users`). Nothing else; remove any other role shown there except
   the realm's default roles.
3. Credentials tab → copy the client secret once, then on the main server:
   `mail-edge-main set-keycloak-secret` (hidden prompt; stored 0600, never
   printed).
4. `KEYCLOAK_URL`: the Keycloak container's local port
   (`http://127.0.0.1:<port>`, see `docker ps`) is preferred; the public
   `https://auth.optirando.com` works too. `KEYCLOAK_ISSUER` stays the
   public issuer (`https://auth.optirando.com/realms/wrdesk`), exactly as in
   the app's tokens.
5. Verify: `mail-edge-main keycloak-check` must print `service-account
   token: ok`, `read users: ok`, `realm signing keys (JWKS): ok` and `other
   admin areas: refused (403), as intended`. It fails if the service account
   can read clients (too many roles).

The sync reads only whether each account exists and is enabled. A disabled
account suspends its addresses at the next sync, enabled again resumes
them. A deleted account (missing for `KEYCLOAK_DELETE_CONFIRM_SECONDS`, 1 h)
is suspended the same way and raises the alert `account-deleted-<id>`:
nothing is retired or closed automatically, its mail waits sealed. The
operator closes it (see [Addresses](#addresses)). Any Keycloak error aborts
the sync without changes (alert `keycloak` after three failed runs in a
row).

**Second factor.** Two-factor authentication is enforced by the SSO account
only; the link adds no login of its own. It checks once, when an address is
assigned, that the account has a second factor on file (credential type in
`SECOND_FACTOR_TYPES`: `otp`, `webauthn`). Verify the realm requires one:
Authentication → Required actions: `Configure OTP` (and `Webauthn Register`
if used) **Enabled** and **Set as default action** on, so every new account
must set it up at its first login. For accounts that existed before: Users
→ the user → Required user actions → `Configure OTP`, or check Users → the
user → Credentials shows an OTP or WebAuthn credential.

### Step-up for address changes

Creating or retiring an address needs a fresh second-factor authentication:
an ID token for `STEPUP_AUDIENCE` (`wrdesk-orchestrator`) with `acr` in
`STEPUP_ACR_VALUES` (`2`) and `auth_time` at most `STEPUP_MAX_AGE_SECONDS`
(300) old. The link verifies the signature against the realm's keys
(`STEPUP_ALGORITHMS`), issuer, audience, type, expiry and these claims
itself, and accepts each token once.

Realm setup (Authentication):
1. Copy the `browser` flow; in the copy, build two conditional sub-flows:
   `Condition - Level Of Authentication` with Level 1 (username/password)
   and Level 2 (`OTP Form`, and/or the WebAuthn authenticator), Level 2
   with **Max Age 300**. Bind the copy as the browser flow.
2. Realm settings → General → ACR to LoA mapping: `2` → `2` (and `1` →
   `1`).
3. Client scopes: the `acr` scope (with the "acr loa level" mapper) must be
   a default scope of `wrdesk-orchestrator`.
4. Optional, stronger: give the Level 2 executions an Authentication
   Reference (for example `otp`, `hwk`), add the AMR mapper to the client's
   scopes, and list the values in `STEPUP_AMR_VALUES`; the link then also
   requires one of them in `amr`.

The app asks for the step-up with `acr_values=2` and `max_age=0` (a fresh
authentication, so `auth_time` is the time of that authentication) and
passes the new ID token. Verify once with a real token, piped on stdin
(never as an argument):
```
mail-edge-main stepup-check < token.txt && shred -u token.txt
```
It shows `acr`, `amr`, the age of the authentication and accepts or
refuses exactly as an address change would, without using the token up.
If `auth_age_seconds` is the age of the whole session rather than of the
step-up, the app did not request `max_age=0`.

### Addresses

- Assigned only through `assign()` in `link_addresses.py`, the one writer
  of the address table. The user picks the name in the app (the API is the
  next task); the operator command uses the same function and needs the
  user's step-up token on stdin:
  `mail-edge-main address assign LOCAL-PART [--client-ip IP] < token.txt`.
  The API passes the client's IP address. Its network prefix
  (`COHORT_PREFIX_V4`, `COHORT_PREFIX_V6`) and the
  `COHORT_WINDOW_HOURS` window select a cohort, and the account gets that
  cohort's opaque number at this moment, for good (until the account is
  closed; a later address does not change it). The prefix is kept only as a
  keyed hash in the cohort record, for `CONTACT_PREFIX_RETENTION_DAYS` (30);
  neither the IP address nor the prefix is stored. Without a client address
  (operator command) the address adds no cohort.
- Rules: lower case letters, digits, `.` and `-`, starting and ending with
  a letter or digit, `ADDRESS_MIN_LENGTH`–`ADDRESS_MAX_LENGTH` (3–32);
  names in `reserved-localparts.txt` refused (compared without dots and
  hyphens), plus `BOUNCE_LOCALPART`, `ALERT_FROM_LOCALPART`,
  `SELFTEST_LOCALPART`. Edit the list in the repository and re-run the
  installer.
- At assignment the account must exist, be enabled, have a verified e-mail
  and a second factor on file.
- Limits per account: `ADDRESS_MAX_ACTIVE_PER_ACCOUNT` not retired,
  `ADDRESS_MAX_TOTAL_PER_ACCOUNT` ever created,
  `ADDRESS_MAX_NEW_PER_ACCOUNT_PER_DAY` per day. Over all accounts:
  `ADDRESS_MAX_NEW_PER_DAY`; reaching it pauses all assignments with
  the critical alert `address-assignments-paused` until
  `mail-edge-main address unpause`.
- A user can retire an address (step-up token). Retired addresses leave the
  recipient table and are never assigned again, to anyone.
- States: `active`; `suspended` (account disabled or deleted in Keycloak:
  still in the recipient table, in1 keeps accepting, items wait sealed in
  `inbound/held/<address>/` for `SUSPENDED_RETENTION_DAYS` (60) with the
  alert `held-expiring` `SUSPENDED_ALERT_DAYS` (14) before; delivery to the
  user and sending stop); `retired`. A hold or block on sending never
  changes these states: intake is not affected.
- No account is closed automatically. Closing is an operator command per
  account: `mail-edge-main account close ADDRESS --yes REASON` retires every
  address of the account (they leave the recipient table, never to be
  assigned again), blocks its sending and refuses its unsent mail.
- Audit: every action and refusal is a line in
  `/var/lib/mail-edge-main/audit/address-audit.jsonl` (time, account,
  action, address, result, previous line's SHA-256), copied daily to out1.
  `mail-edge-main audit-verify` checks the chain.

### Outgoing mail

The link takes messages from the outbox (INTERFACE.md "Main server:
hand-over"). Every cap is counted per account, never per address, in
rolling windows. Mail to hosted addresses counts only against
`INTERNAL_PER_DAY`; only external recipients use the budgets below.

**Trust levels** are a lookup table of explicit conditions,
`TRUST_LEVEL1_RULES` (private, see [Private limits](#private-limits)):
rules separated by spaces, the conditions of one rule joined by `+`, and
any one rule that holds gives level 1:
- `paid`: the plan the app passes is in `TRUST_PAID_PLANS`;
- `attested`: a hardware-attested device counts for the account (a flag in
  the store set by the app task; one device counts for one account only);
- `delivered=N`: N messages to external recipients delivered without a
  bounce or complaint;
- `replies=N`: N external addresses replied (wrote to the account after it
  had written to them; authenticated mail only).

Account age alone never raises a level. `account level ADDRESS 0|1|auto`
pins or frees the level; `account show ADDRESS` lists the facts.

| Level | External recipients / hour | / day | First contacts / day |
|---|---|---|---|
| 0 | – | `TRUST_L0_PER_DAY` | `TRUST_L0_NEW_PER_DAY` |
| 1 | `TRUST_L1_PER_HOUR` | `TRUST_L1_PER_DAY` | `TRUST_L1_NEW_PER_DAY` |

At most `MAX_RCPTS_PER_MESSAGE` recipients per message; there is no
separate signup brake. A first contact is an external address the account
has neither written to nor received mail from.

**Replies** do not use the level's limits. A recipient that has written to
the account before (inbound report with DMARC pass) counts against the
account's own reply budget, `REPLY_RCPTS_PER_DAY` per rolling day, at
every level, and not against the external recipients per hour or day of the
table above; it is never a first contact. **No follow-up without a reply:** a level-0 account sends at
most `FOLLOWUP_WITHOUT_REPLY` messages to an external address that has never
written to it; further messages to that address wait until it replies.

Over a cap the message waits and is sent when the window frees; no
operator is involved. A single message with more external recipients or
first contacts than the account's current level allows in a day (or more
reply recipients than the reply budget) is rejected; the user sends it in smaller parts. At level 0 the reason text
names the two ways to lift the limits: a paid plan or a hardware-attested
device.

**Holds** use fixed thresholds only, a plain counter per account against a
config number; counters start again at the account's last release. A hold
raises the critical alert `account-hold-<id>`:
- bounce rate at or above `HOLD_BOUNCE_RATE` of at least
  `HOLD_BOUNCE_MIN_RCPTS` external recipients in
  `HOLD_BOUNCE_WINDOW_DAYS`;
- `HOLD_COMPLAINTS` complaints in `HOLD_COMPLAINT_WINDOW_DAYS`
  (abuse@ mail or a feedback report arriving at in1, matched to the
  sending account by the bounce token);
- more than `HOLD_OUTBOX_RCPTS_PER_DAY` external recipients put into
  the outbox within 24 h, sent or waiting (the config check requires at
  least `TRUST_L1_PER_DAY` + `REPLY_RCPTS_PER_DAY`, so an account within its
  limits is never held for volume);
- the same message to more than `HOLD_SAME_MESSAGE_RCPTS` external
  recipients in `HOLD_SAME_MESSAGE_WINDOW_HOURS`;
- out1's outbound scan held a message.

No learned profile, no comparison with the account's own history, no score.
A held account's mail stays in the main server's outbox; it is not sent
through any other server, a hold has no timer, and nothing is dropped. The
operator decides: `mail-edge-main account release ADDRESS`, or
`account block ADDRESS [REASON]` (until `account unblock`; its waiting mail
is rejected), or `account close` (see [Addresses](#addresses)).

**Cohorts and bursts.** A cohort is the accounts whose addresses were
created in the same `COHORT_WINDOW_HOURS` window from the same network
prefix. The rule applies to level-0 accounts only: when
`COHORT_BURST_ACCOUNTS` level-0 accounts of one cohort send for the
first time within `COHORT_BURST_MINUTES`, sending is held for the
cohort's level-0 accounts and the critical alert `cohort-<number>` is
raised. An account at level 1, or with the `paid` or the `attested`
condition, is never counted for a burst and never held by a cohort hold. No
forecast, no expected-versus-actual comparison.

Membership is the cohort number fixed on the account when its address was
created, not the prefix: the prefix hash is deleted after
`CONTACT_PREFIX_RETENTION_DAYS`, the number stays until the account is
closed. Accounts created together that start sending months later are
still counted together. Commands, logs, alerts and the audit log name a
cohort only by its number (the network prefix is not stored, so no command
shows it). Check and release:
```
mail-edge-main cohort list               # cohort number, state, held since, reason
mail-edge-main cohort show NUMBER        # accounts: hosted address, state, created, first send, send state
mail-edge-main cohort release NUMBER
```
`account show ADDRESS` names the account's cohort number. After a release
the burst count starts again.

**out1's own limits**, independent of the main server and from out1's own
config and its own `limits.env`: the outbound scan (`OUTBOUND_HOLD_SCORE`) and the server-wide
budget in two pools of external recipients, level 0
(`SEND_CAP_L0_PER_HOUR`, `SEND_CAP_L0_PER_DAY`) and all higher levels
(`SEND_CAP_HIGH_PER_HOUR`, `SEND_CAP_HIGH_PER_DAY`). The main server names
the level with each submission (none named: level 0). A full level-0 pool
never delays higher levels (the link stops level-0 submissions for that
round and goes on with the others). A compromised main server can at most
move mail into the other pool; it cannot raise either pool or skip the
scan, and both together never exceed the sum.
A message held by the scan:
1. Read it on the main server (`outbound/queue/<id>.eml`) and decide.
2. Legitimate: on out1 `mail-edge scan-release <id>`; on main
   `mail-edge-main outbox release <id>` and `account release ADDRESS`.
3. Not legitimate: on out1 `mail-edge scan-dismiss <id>`; on main
   `mail-edge-main outbox drop <id>`, and block the account if needed.

### Metadata on the main server

The link stores no plaintext list of anyone's contacts. External addresses
are kept only as keyed hashes (HMAC-SHA-256) with the installation's key,
`/etc/mail-edge-main/secrets/contact-hash.key` (root 0600, created once by
the installer, never printed). The account id is part of the input of a
contact hash, so the same address gives different values for different
accounts and the hashes of two accounts cannot be joined. Network prefixes
are hashed with the same key, without the account (accounts created from
the same prefix in one window share a cohort).

| What | Form | Kept |
|---|---|---|
| Hosted addresses, their account id (`iss`, `sub`), state, times | plaintext | for good (a retired name is never assigned again) |
| Account state: Keycloak state, send state and reason, plan, level pin, first send, closing time | plaintext | for good |
| Network prefix of the client that created an address | keyed hash in the cohort record, no account | `CONTACT_PREFIX_RETENTION_DAYS` (30) after the cohort window started |
| Cohort membership | opaque cohort number on the account; cohort window start | number: until the account is closed; cohort record (without the hash) for good |
| Cohort holds | cohort number, reason, times | for good |
| Recipients an account wrote to; senders that wrote to it (and when they replied) | keyed hash per account | until the account is closed (`account close`) |
| Recipients of each outgoing message, delivery results, bounce and complaint reports | keyed hash per account; status, DSN code, remote answer with every address replaced by `<address>` | hashes until the account is closed |
| Outgoing message records | id, account, hosted sender, recipient counts, keyed fingerprint of the body, size, times, state, reason (no external address) | for good |
| An unsent outgoing message | its files `outbound/queue/<id>.eml` and `.json`, plaintext (they carry the recipients) | until out1 takes it, the user's message is refused, or the operator drops it; a held message until the operator decides |
| Entries moved aside (`outbound/bad/`, `reports/bad/`) | plaintext files | until the operator reviews and deletes them |
| Inbound items | sealed (the link never decrypts); item id, digest, size, key id, times | until the conversion stage takes them; held items of a suspended address `SUSPENDED_RETENTION_DAYS` (60) |
| Hardware-attested devices | device id from the app, account | for good |
| Used step-up tokens | SHA-256 of the token | for good |
| Audit log | time, account, action, hosted address, result, reason (no external address, no prefix; cohorts by number) | for good, append-only; the copy on out1 `LOG_RETENTION_DAYS` (7) |
| Link log | metadata only: no content, no subjects, no external address | `LOG_KEEP_DAYS` (30) |

The key is part of `/etc/mail-edge-main/` and belongs in the server backup.
Never replace it: with a new key every stored hash is meaningless (all
contacts become first contacts again, follow-up and reply counting restart,
new addresses no longer join the cohort of their prefix). The edges are
listed in [Plaintext addresses per host](#plaintext-addresses-per-host).

### Plaintext addresses per host

Every place where an e-mail address can exist in plain text, and how long.
"Hosted" addresses are our own users' addresses at our domains; "external"
are everyone else's.

**in1 (intake)**

| Where | Addresses | Kept |
|---|---|---|
| Journal (`journalctl -u mail-edge`): Postfix lines (`from=`, `to=`, client) and rspamd module lines | external senders, hosted recipients | `LOG_RETENTION_DAYS` (7), at most one day longer (one journal file per day; `MaxRetentionSec`, `MaxFileSec=1day`). Not passed to a syslog daemon (`ForwardToSyslog=no`); the installer refuses a host whose rsyslog reads the journal itself (`imjournal`). The limit applies to the whole journal of this single-purpose host. |
| Recipient table (`/var/lib/mail-edge/recipients/`) | hosted, active and suspended | the current table only; replaced on each push |
| Message in transit | the SMTP session in the capture proxy's memory | the transaction; inbound mail never enters the Postfix queue |
| Spool (`spool/new`, `spool/tmp`, `selftest/`) | none readable: items are sealed to the preparation key before they are written | until pulled; `SPOOL_RETENTION_DAYS` (14) at most |
| rspamd scan history | none: `history_rows = 0` (nothing in memory, no `rspamd.history` file) | – |
| Ledger, alerts, status | none (item ids, digests, sizes, counts) | ledger 90 days |

**out1 (sender)**

| Where | Addresses | Kept |
|---|---|---|
| Postfix queue (`/var/lib/mail-edge-postfix`): messages, envelopes, bounce and defer logs | hosted senders, external recipients | until delivered or bounced; `SENDER_QUEUE_LIFETIME` (5d) at most |
| Delivery events (`state/events/<day>.jsonl`): recipient, remote answer, relay | external recipients | deleted once the main server has read past the file (`state/events.read`) and it is older than `EVENTS_RETENTION_DAYS` (7). An unread file is never deleted by age: critical alert `events-unread` |
| Journal: Postfix lines (`from=`, `to=`, relay) and rspamd module lines | hosted senders, external recipients | `LOG_RETENTION_DAYS` (7), at most one day longer, as on in1 |
| Log copies from the main server (`main-logs/`: link log, audit lines) | hosted addresses | `LOG_RETENTION_DAYS` (7) |
| rspamd scan history | none: `history_rows = 0` | – |
| Submission records, budget window, alerts | none (client id, queue id, counts) | submissions 30 days |

**Main server**: the table in [Metadata on the main server](#metadata-on-the-main-server).
Plaintext external addresses exist only in an unsent message's queue files
and in entries moved to `outbound/bad/` and `reports/bad/`. The link's
container log (`podman logs mail-edge-main`, the host's journal) and the
link log carry no external address. The host's own Postfix and Plesk mail
logs are not part of the link.

Existing logs from before this retention (an edge installed with an earlier
version): the journal shrinks to the limit at the next journald rotation;
syslog files that an earlier forwarding wrote (`/var/log/syslog*`,
`/var/log/mail.log*`) age out with logrotate or can be removed by the
operator.

### Operation

```
mail-edge-main status                 # queues, addresses, outbox, alerts, edges, jobs
mail-edge-main alerts                 # active alerts of the link
mail-edge-main address list|show
mail-edge-main account show ADDRESS
mail-edge-main cohort list
mail-edge-main outbox [--state held]
podman logs --since 1h mail-edge-main # the link's log (no content, no subjects)
```

The link's alerts are mailed through out1 together with in1's, prefixed
`main:`. If out1 is unreachable, the link logs a critical line; feed
`podman logs mail-edge-main` into the server's own monitoring.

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
  `/etc/mail-edge-main/keys/` (root 0600, used by the link's container).
  They cannot open a shell: each runs exactly one forced command.
- `/root/.ssh/authorized_keys` on the edges is ignored; keys come from
  `/etc/ssh/authorized_keys/root`, generated from the config.
- If the main server is unreachable, use the provider's console.

## Secrets

| Secret | Where | Never |
|---|---|---|
| Admin private keys | operator's PC | on any server |
| Purpose private keys | main: `/etc/mail-edge-main/keys/` | on the edges, in the repo |
| Cloudflare token | main: `/etc/mail-edge-main/secrets/cloudflare.ini` (root 0600) | on the edges, on a command line, in logs |
| Keycloak client secret | main: `/etc/mail-edge-main/secrets/keycloak-client-secret` (root 0600) | on a command line, in logs |
| Intake TLS private key | main: `/var/lib/mail-edge-main/letsencrypt/config/` (root); in1: `/var/lib/mail-edge/tls/current/privkey.pem` (0600 mailedge) | elsewhere |
| DKIM private key | out1: `/etc/mail-edge/secrets/dkim/<selector>.key` (root 0600) | off out1 (a rebuilt out1 gets a new key) |
| Licensed feed key | in1 and out1: the file named by `LICENSED_RBL_FILE` (root 0600) | in the config file |
| Preparation private key | main: `/etc/mail-edge-prep/<kid>.pem` (root 0600), read only by the conversion stage | on the edges, in the link's container |
| Contact hash key | main: `/etc/mail-edge-main/secrets/contact-hash.key` (root 0600), created by the installer | printed, logged, replaced (see [Metadata on the main server](#metadata-on-the-main-server)) |
| Users' step-up tokens | only on stdin of `mail-edge-main address ...` / `stepup-check` | on a command line, in logs (the link stores only their SHA-256, for single use) |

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

out1 uses the same two lists in its outbound scan of every message the
main server submits. The message is scored as it will leave, from out1's
own address, so the only address looked up there is out1's (`SENDER_IPV4`).
`OUTBOUND_HOLD_SCORE` must be above 6 as well: list hits alone never hold
a message. The local fuzzy storage exists on in1 only.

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

1. On in1 and on out1 (the outbound scan uses the same rules), create the
   file (root only):
   ```
   install -m 0600 /dev/null /etc/mail-edge/secrets/licensed-rbl.conf
   editor /etc/mail-edge/secrets/licensed-rbl.conf
   ```
   Content: rspamd `rbl` module rule definitions, as the provider documents
   them for rspamd: the part that goes inside `rbls { }`. The licence key is
   part of the query zone names in this file; it stays in this file.
2. In the config: `LICENSED_RBL_FILE=/etc/mail-edge/secrets/licensed-rbl.conf`.
3. `./install.sh --role intake` and `--role sender` (or `systemctl restart mail-edge`).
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
`--operator-extras`, `mail-edge-extras` (nightly). The main server has no
timers: the link container runs its jobs itself ([Main server](#main-server)).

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

Alerts about out1 must not depend on out1's own mail path. So the main
server also sends, over the **independent alert channel** (below):
- out1's alerts, read from out1's `status`. The gate answers over SSH even
  while out1's mail container is down;
- "out1 does not answer", when that status call fails. The link also logs a
  critical line (`podman logs mail-edge-main`).

Everything else keeps the path through out1. Texts on the independent
channel carry host state only: an alert's text is sent only for the keys in
`TEXT_KEYS` (`main/lib/link_alert_channel.py`), with any address replaced;
other keys, such as `scan-<message-id>`, are only counted. A failed send is
logged on the main server and retried at the next poll; it never holds up
the poll. Not covered: the main server itself being down (an outside check
of the relay's `/health` covers the relay).

### Independent alert channel

SMTP submission at a provider outside our servers. Two addresses, both
outside `PRIMARY_DOMAIN` and `ALIAS_DOMAINS` (the config check refuses ours):
- `ALERT_SMTP_FROM` / `ALERT_SMTP_USER`: one mailbox used for alerts only,
  never a personal mailbox;
- `ALERT_SMTP_TO`: the receiving address, also outside our servers, so an
  alert does not depend on in1, out1 or the main server's mail to arrive.

`ALERT_SMTP_HOST`, and port and TLS as 465 with `implicit` or 587 with
`starttls`. The certificate and host name are always verified, TLS 1.2 or
later, and the login happens only inside TLS.

**Set the password** (on the main server, as root):
```
mail-edge-main set-alert-password
mail-edge-main alert-test
```
The password is read at a hidden prompt, without spaces, and written to
`/etc/mail-edge-main/secrets/alert-smtp-password` (root, 0600). It never
appears on a command line, in a log, or in output. `alert-test` sends one
test mail and prints whether the provider took it.

**Rotate** the password at the provider, then run `set-alert-password` and
`alert-test` again. If the test fails, the link logs each failed send and
keeps retrying: nothing is lost, but out1 alerts wait until it works.

| Key | Host | Meaning |
|---|---|---|
| `container` | both | container not running or unhealthy |
| `health-reboot` | both | host was rebooted by the health check (the text names the reason) |
| `health-reboot-withheld` | out1 with the relay mark | a health reboot was due, but the key release on the main server does not answer through the tunnel; mail-edge restarts go on, the reboot is tried again at the next check |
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
| `send-budget-l0`, `send-budget-high` | out1 | hourly or daily budget of the level-0 pool or of the higher-level pool reached; that pool's submissions deferred |
| `scan-<message-id>` | out1 | outbound scan held a message (see [Outgoing mail](#outgoing-mail)) |
| `pull`, `pull-unknown-key`, `pull-item-<id>`, `inbound-disk` | main | pull failing; in1 seals with a key id the main server does not hold; one item not accepted; disk low (pulling paused) |
| `inbound-stalled`, `inbound-stuck` | main | the conversion stage is not taking items from `new/`, or an item stays in `cur/` |
| `held-expiring`, `held-expired` | main | items of suspended addresses near or past `SUSPENDED_RETENTION_DAYS` |
| `recipients-push` | main | recipient push failed or held (too many removals, empty list) |
| `keycloak` | main | no client secret, or the account sync fails |
| `address-assignments-paused` | main | global daily cap of new addresses reached |
| `account-hold-<id>` | main | an account's outgoing mail is on automatic hold |
| `cohort-<number>` | main | burst rule: sending held for a cohort's level-0 accounts (`mail-edge-main cohort show <number>`) |
| `events-unread` | out1 | delivery event files older than `EVENTS_RETENTION_DAYS` that the main server has not read; kept until it does (check the link's `events` job) |
| `account-deleted-<id>` | main | a Keycloak account was deleted; its addresses are suspended until the operator closes it |
| `outbox-bad`, `outbox-waiting`, `report-bad` | main | an outbox entry or report was not understood; a message out1 has not taken for `OUTBOUND_WAIT_ALERT_HOURS` |
| `cert`, `cert-token` | main | certificate renewal or push failed; Cloudflare token missing or refused |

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
unchanged config changes nothing. On the main server the link reads most
values at each job run; `main/install.sh` restarts the container when the
config or the image changed (job intervals apply only after that restart).
The private limits are edited in `limits.env` on each host itself, never
in the shared config (see [Private limits](#private-limits)); values that
limit out1 take effect only through out1's own file and installer. The
two budget pools replace the former `SEND_CAP_PER_HOUR` and
`SEND_CAP_PER_DAY`; the config check refuses the old keys, so an out1
installed before the change is re-installed with the four new ones.

## Private limits

The abuse and trust limits are not in the repository and have no built-in
values in the code: every `TRUST_*`, `HOLD_*`, `COHORT_*`, `FOLLOWUP_*` and
`REPLY_RCPTS_*` key, the address caps (`ADDRESS_MAX_ACTIVE_PER_ACCOUNT`,
`ADDRESS_MAX_TOTAL_PER_ACCOUNT`, `ADDRESS_MAX_NEW_PER_ACCOUNT_PER_DAY`,
`ADDRESS_MAX_NEW_PER_DAY`), `MAX_RCPTS_PER_MESSAGE`, `INTERNAL_PER_DAY`,
in1's `REJECT_SCORE`, and out1's `SEND_CAP_*` budget, `SUBMIT_MAX_RCPTS`,
`OUTBOUND_HOLD_SCORE` and `SCAN_MAX_RATE`.
`config.example.env` names each one with the value
`<REPLACE: set your own number>`.

They live in a second file, `limits.env`, next to the config file. It is
read after the config file and overrides it. Same format (`KEY=value`).

| Host | File | Mode | Keys |
|---|---|---|---|
| main | `/etc/mail-edge-main/limits.env` | 0600 root | `ADDRESS_MAX_*` caps, `TRUST_*`, `FOLLOWUP_*`, `REPLY_RCPTS_*`, `HOLD_*`, `COHORT_*`, `MAX_RCPTS_PER_MESSAGE`, `INTERNAL_PER_DAY`, `SUBMIT_MAX_RCPTS` (the same value as out1's, for the check that the link never sends more per message) |
| in1 | `/etc/mail-edge/limits.env` | 0640 root:mailedge | `REJECT_SCORE` |
| out1 | `/etc/mail-edge/limits.env` | 0640 root:mailedge | `SEND_CAP_*`, `SUBMIT_MAX_RCPTS`, `OUTBOUND_HOLD_SCORE`, `SCAN_MAX_RATE` |

The edges' files are readable by the group `mailedge` because the intake
filter (in1, in the container) and the gate (out1) run as that user; the
installer sets the mode on every run. out1's rspamd only signs DKIM, so
its rendered reject action uses `OUTBOUND_HOLD_SCORE`; out1 needs no
`REJECT_SCORE`. The file is never in the repository (`.gitignore` lists
`limits.env`), never copied between hosts by any tool here, and never
printed or logged: error messages name the key, never its value.

- `edge-config check` reports every limit that is missing, empty or still
  the placeholder (`TRUST_PAID_PLANS` may be empty), and the installers
  on the main server, in1 and out1 refuse to run without the file or with
  such a key. The main link refuses to start in the same case. The code
  checks only loose sanity bounds and the relations between limits (for
  example `HOLD_OUTBOX_RCPTS_PER_DAY` at least `TRUST_L1_PER_DAY` +
  `REPLY_RCPTS_PER_DAY`, a daily cap at least its hourly cap).
- To change a limit: edit `limits.env` on the host, then run the host's
  installer again; it checks the file, sets its mode and restarts the
  edge container (in1's reject score is read at container start). The main
  link and out1's gate read the file at each job run or submission.
- Keep a copy of each `limits.env` with the other root-only material of
  the host ([Secrets](#secrets)); a rebuilt host needs it before the
  installer runs.
- The git history of this repository still contains the example numbers
  of the earlier versions (it was not rewritten). Choose production values
  that differ from them, and from the test values in `tests/`.

## Updates

- **Host**: unattended security updates, reboot in the night window
  (`INTAKE_REBOOT_TIME`, default 03:10; `SENDER_REBOOT_TIME`, default 03:40,
  host time zone), only when an installed update needs a reboot (kernel,
  libc, systemd and the like). See [Relay host](#relay-host) for what this
  means for the relay on out1.
- **Container image**: rebuilt weekly (`*_IMAGE_REFRESH`) from current
  packages. The new image must pass the offline check (config render,
  guard, `rspamadm configtest`, `postfix check`), start healthy, and pass
  the live self-test; otherwise the previous image is restored and
  `image-update` is raised. Manual: `edge-image refresh`; back out:
  `edge-image rollback`.
- **This tree**: copy the new tree to the host and run `install.sh`; a
  changed container directory produces a new image the same way.
- **Main server**: update the checkout, run `main/install.sh`. A changed
  link produces a new image (`:src-<hash>`); the old one is kept as
  `:previous` and restored if the new container does not get healthy. The
  link image has no weekly refresh timer: run `main/install.sh --rebuild`
  (fresh base image and packages) monthly and after Ubuntu security
  notices for Python, OpenSSH, OpenSSL or certbot.
- **rspamd signing key**: the Containerfile pins its fingerprint
  (`RSPAMD_KEY_FPR`). If rspamd rotates its key, the build fails. Verify
  the new fingerprint from rspamd's own announcement, then update the
  argument.

## Relay host

out1 can also run the coordination relay (its own tool, `scripts/ops/relayctl`).
`install.sh --role sender --relay-host` marks the host
(`/etc/mail-edge/relay-host`, on the host, not in the shared config). The
mark stays across runs until `--no-relay-host`; install.sh refuses it on
intake, and in1 behaves exactly as without it. It needs
`RELAY_KEY_RELEASE_URL`: the key release (Tang) on the main server, at its
private tunnel address.

With the mark, the health check's reboot (container failing for 30 min, at
most once in 6 hours) first asks the key release whether it answers through
the tunnel. The relay's data volume is unlocked from there after a boot; a
reboot while it does not answer would leave the relay down. So the reboot
is then withheld (`health-reboot-withheld`, with the reason), the mail-edge
restarts go on, and the next check (every minute) tries again. A reboot that
happens raises `health-reboot` with its reason. Both reach the operator
over the independent alert channel too.

**Security-update reboots**: out1 reboots at `SENDER_REBOOT_TIME` (default
03:40) when an update needs it. The relay is away from shutdown until the
tunnel, the unlock, etcd, Patroni and the relay are back, and the apps
reconnect within 30 s after that. The measured time is entered here after
the relay's first installation on out1: **not measured yet**.

## Key rotation

**Intake TLS key (DANE)**. The main server renews with `--reuse-key`, so
the key and the TLSA record stay the same. To change the key (on the main
server):
1. `mail-edge-main cert-pause` (the link neither renews nor pushes).
2. Issue a certificate with a new key inside the container; this does not
   push:
   ```
   podman exec mail-edge-main certbot renew --cert-name mail-edge-intake --force-renewal --new-key \
     --config-dir /var/lib/mail-edge-main/letsencrypt/config \
     --work-dir /var/lib/mail-edge-main/letsencrypt/work \
     --logs-dir /var/lib/mail-edge-main/letsencrypt/logs
   ```
3. `mail-edge-main tlsa` prints the record of the new key. Publish it **in
   addition** to the old TLSA record and wait at least two TTLs (2 hours
   with TTL 3600).
4. `mail-edge-main cert-push`, then check from outside (out1's watch
   reports no `intake-smtp` alert; a DANE tester passes).
5. Remove the old TLSA record; `mail-edge-main cert-resume`. Later renewals
   reuse the new key.

**DKIM** (yearly):
1. On out1: `mail-edge dkim-new <new-selector>` creates the key and prints
   its record; signing is unchanged.
2. Publish the record; wait until it resolves.
3. Set `DKIM_SELECTOR=<new-selector>` in the config and run `install.sh`.
   The preflight checks the new selector before sending resumes.
4. Keep the old record for 7 days (mail in transit), then delete it and
   the old key file in `/etc/mail-edge/secrets/dkim/`.

**Purpose keys**: on the main server move the key pair out of
`/etc/mail-edge-main/keys/` (for example to `/root/old-keys/`), run
`main/install.sh --keys-only` (it generates a new pair and prints the
public halves), put the new line into the config, run `install.sh` on the
edge concerned, then `main/install.sh --config ...`. Until both ends have
the new key, calls of that purpose fail (`ssh` permission denied) and the
link retries; keep the window short. Delete the old pair afterwards.

**Preparation key** (on the main server):
1. `mail-edge-main prep-new` creates a new pair and prints the new
   `PREP_KEY_ID` and `PREP_PUBLIC_KEY`. The old pair stays.
2. Put both lines into the config; run `install.sh --role intake` on in1,
   then `main/install.sh --config ...` (it refuses a config that does not
   name the current key).
3. New items carry the new `kid`. Items sealed with the old key may still
   be in in1's spool or the main server's queues; the link accepts every
   `kid` that has a public key in `/etc/mail-edge-main/prep/`.
4. At least a day after step 2 (in1 seals only with the new key by then,
   and `mail-edge-main status` shows no pull alerts, so its spool holds no
   older items), when `mail-edge-main inbound-kids` no longer lists the old
   id and the conversion stage has finished every older item:
   `mail-edge-main prep-retire <old-kid> --yes` (it refuses the current key
   and keys still in use).

**Keycloak client secret** (yearly, or when someone with access leaves):
Keycloak → Clients → `mail-edge-main` → Credentials → Regenerate; then at
once `mail-edge-main set-keycloak-secret` and `mail-edge-main keycloak-check`.
The sync fails between the two steps and retries; nothing changes.

**Admin keys**: change `ADMIN_SSH_KEY_n`, run `install.sh` on both edges
from a session that uses a key that stays.

## Rebuild a host

From a fresh Ubuntu 24.04 with the same address: copy the tree and the
config, and run the installer (from the provider console or ProxyJump).
Nothing else is needed, with these consequences:

- **in1**: restore `/etc/mail-edge/limits.env` from the operator's copy
  first (the installer refuses to run without it). Unpulled items on the lost disk are gone; the main server's
  pull normally keeps that to minutes. The new host key must be pinned on
  the main server (`INTAKE_SSH_HOSTKEY`, `main/install.sh --config ...`).
  Then `mail-edge-main cert-push`; the link pushes the recipient table by
  itself within a minute (in1's version no longer matches).
- **out1**: restore `/etc/mail-edge/limits.env` from the operator's copy
  first (the installer refuses to run without it). The DKIM key does not
  leave its host, so a rebuilt out1 has a new one. Set a new `DKIM_SELECTOR` before installing, publish the record
  printed at the end, and wait for the preflight. Queued outbound mail on
  the lost disk is gone; the link shows those messages as `submitted`
  without delivery events (`mail-edge-main outbox`). Pin the new host key on
  the main server; the link keeps one event cursor per out1 host key, so
  the restarted event numbering is read from the start. out1's budget
  window starts empty.
- **Main server** (the link): restore `/etc/mail-edge-main/`,
  `/etc/mail-edge-prep/` and `/var/lib/mail-edge-main/` from the server
  backup and run `main/install.sh --config ...`. Without the backup:
  purpose keys, the preparation key and the contact hash key are new (re-run the edge installers
  with the new public values); items sealed to the lost preparation key
  cannot be opened; the address table, audit log and outbox state are
  gone. Include these three directories in the server's backup (the audit
  file is append-only: back it up by copy, do not move it).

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
