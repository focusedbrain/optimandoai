# mail-edge interface for the main server

The main server talks to the edges only over SSH, as user `mailedge`, with
one key per purpose. Each key is bound in the edge's `authorized_keys` to
one forced command and to the main server's address:

```
restrict,from="<MAIN_IPV4>",command="/usr/local/lib/mail-edge/bin/edge-gate <purpose>" ssh-ed25519 ...
```

The command the client asks for arrives in `SSH_ORIGINAL_COMMAND` and must
be one of that purpose's commands. The main server opens no inbound port:
it pulls from intake and pushes to the sender. Host keys are pinned
(`/etc/mail-edge-main/known_hosts`, from the config).

```
ssh -i /etc/mail-edge-main/keys/pull -o IdentitiesOnly=yes -o BatchMode=yes \
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/etc/mail-edge-main/known_hosts \
    mailedge@87.106.187.35 list
```

## Conventions

- Arguments are words; no shell runs on the edge (the gate splits the
  command with shell quoting rules and never evaluates it).
- Line 1 of the output is `ok ...` or `error <code> <text>`. Binary payloads
  follow line 1 where stated.
- Input data goes on stdin. Every upload carries its SHA-256 as an argument;
  a mismatch changes nothing.
- Exit codes:

| Code | Meaning | Main server action |
|---|---|---|
| 0 | ok | |
| 2 | usage, or command not allowed for this key | fix the call |
| 3 | not found | treat as done (item already gone) |
| 4 | digest mismatch | retry the transfer |
| 65 | invalid data | do not retry unchanged |
| 75 | temporary failure | retry later |
| 77 | held by out1's outbound scan (`submit` only) | hold the account, keep the message held, wait for the operator |
| 1 | internal error | retry later; check `status` alerts |

- Every call records its time in `state/last-contact-<purpose>`; out1 uses
  these to detect a silent main server.

## Purposes

| Host | Purpose | Commands |
|---|---|---|
| in1 | `pull` | `list`, `get`, `ack`, `status` |
| in1 | `recipients` | `put-recipients`, `status` |
| in1 | `learn` | `fuzzy-add`, `fuzzy-del`, `status` |
| in1 | `cert` | `put-cert`, `status` |
| out1 | `submit` | `submit`, `events`, `status` |
| out1 | `logdrop` | `put-log`, `status` |

---

## Intake: pull

### `list [--limit N]`

```
ok <count>
<item-id> <size> <sha256-of-sealed-file>
...
```

Oldest first (item ids are ULIDs: they sort by time). Default limit 1000,
maximum 10000.

### `get <item-id>`

```
ok <size>
<size bytes: the sealed file>
```

`error 3 gone` when the item no longer exists.

### `ack <item-id> <sha256-of-sealed-file>`

Deletes the item only if the stored file has exactly that digest; then
`ok deleted`. Idempotent: an unknown item gives `ok gone`. A wrong digest
gives `error 4` and the item stays.

The pull loop is: `list` → `get` → verify size and digest → check the
cleartext header (version, item id, a key id the main server holds) →
store the item, still sealed, durably on the main server → `ack`. The link
never decrypts; see "Main server: hand-over" below. An item stays on intake until it is
acknowledged, at most `SPOOL_RETENTION_DAYS` (default 14); after that it is
deleted and intake raises the critical alert `spool-retention`.

## Item format (`.b3mi`, version 1)

```
line 1   cleartext header: compact JSON, sorted keys, ASCII, ends with LF
rest     AES-256-GCM ciphertext followed by the 16-byte tag
```

Header fields: `v` = 1, `alg` = `X25519-HKDF-SHA256-AES-256-GCM`,
`info` = `b3-mail-intake-v1`, `kid` (= `PREP_KEY_ID`), `id` (item id),
`epk` (ephemeral X25519 public key, base64, 32 bytes), `salt` (base64,
16 bytes), `nonce` (base64, 12 bytes).

Key schedule:

```
shared = X25519(preparation private key, epk)
key    = HKDF-SHA256(ikm = shared, salt = salt, info = "b3-mail-intake-v1", length = 32)
plain  = AES-256-GCM-Decrypt(key, nonce, ciphertext || tag, aad = header line including its LF)
```

Plaintext:

```
<sidecar JSON: compact, sorted keys, ASCII only, contains no LF> LF <original message bytes>
```

Split at the first LF. Intake holds only the public key (`PREP_PUBLIC_KEY`)
and cannot decrypt items. Reference implementation:
`container/lib/edge_seal.py` (`open_sealed`); test vectors:
`tests/test_intake.py` (`SealFormat`).

## Digest coverage (`smtp-data-v1`)

`original.sha256` in the sidecar is the SHA-256 of exactly these bytes:

> the SMTP `DATA` content as the client sent it, from the first byte after
> the `354` reply up to and including the CRLF that precedes the
> terminating `.`CRLF, with SMTP transparency removed (the leading `.` of
> every line that starts with `..` is dropped), and without the `Received:`
> header that the intake's Postfix prepends.

Consequences:

- Every line ends with CRLF, including the last one (DATA has no way to
  send content without a final line ending).
- Everything else is byte-identical to what the client sent: 8-bit and
  UTF-8 header bytes, NUL bytes, lines longer than 998 bytes, bare CR
  inside a line, header folding, trailing whitespace.
- Intake never stores an altered original. Where Postfix would alter the
  content in a way that cannot be undone, intake refuses the message
  instead:

| Input | Reply |
|---|---|
| bare LF (line end without CR) | `550 5.5.2` (Postfix, `smtpd_forbid_bare_newline`) |
| content starting with an mbox `From ` line | `550 5.6.0` |
| content starting with whitespace (Postfix would insert a blank line) | `550 5.6.0` |
| `BDAT` / CHUNKING | not offered; `BDAT` is refused with 5xx |
| the prepended `Received:` header cannot be identified exactly | `451 4.3.0` (tempfail; the client retries) |
| local storage problem, rspamd unavailable, spool full | `451`/`452` tempfail |

The removed Postfix header is kept, as received, in the sidecar
(`smtp.postfix_received_header`). `mail-edge selftest` checks all of the
above live through Postfix.

## Sidecar (`b3-mail-intake-sidecar/1`)

| Field | Content |
|---|---|
| `schema` | `b3-mail-intake-sidecar/1` |
| `item_id`, `received_at` (UTC, ms), `intake_host` | |
| `selftest` | true only for the self-test address (never in the spool) |
| `original` | `sha256`, `size`, `digest_coverage` = `smtp-data-v1` |
| `smtp` | `client_address`, `client_port`, `client_name` (verified reverse name or `unknown`), `client_helo`, `protocol` (`ESMTP`, `ESMTPS`, `UTF8SMTPS`, ...), `xforward`, `mail_from`, `mail_from_params`, `rcpt_to[]` (`address`, `params`, `canonical_address` at the primary domain, `domain_role`: `primary` / `alias`), `tls` (protocol, cipher, key exchange, signature, client certificate) or null, `postfix_received_header` (lines) |
| `auth.spf` | `result` (`pass`, `fail`, `softfail`, `neutral`, `none`, `temperror`, `permerror`), `symbol`, `options`, `mail_from_domain`, `helo` |
| `auth.dkim` | `result`, `symbol`, `options`, `signatures[]` (`domain`, `result`) |
| `auth.dmarc` | `result`, `symbol`, `options`, `policy_reject_failed`, `header_from_count` |
| `auth.arc` | `result`, `symbol`, `options`, `chain` (`seals[]` with `i`, `d`, `s`, `cv`, `a`; `message_signatures[]`; `authentication_results[]`), `trusted_sealer` (domain or null) |
| `auth.authserv_id`, `auth.authentication_results` | rspamd's Authentication-Results value |
| `spam` | `score`, `effective_score` (score without SPF/DMARC failure symbols when a trusted ARC sealer applies), `reject_score`, `rspamd_action`, `rspamd_required_score`, `decision`, `arc_override` (null, or what the trusted ARC chain lifted), `symbols[]` (`name`, `score`, `options`) |
| `kind` | `message`, `bounce`, `delay`, `feedback_report`, `bounce_address_other` |
| `bounce` | null for `message`; otherwise `bounce_recipients`, `verp_tokens`, `null_sender`, `report_type`, and for DSNs `dsn_recipients[]` (`final_recipient`, `original_recipient`, `action`, `status`, `diagnostic_code`, `remote_mta`), `original_message_id` |

Accept and reject at SMTP time:

- Refused at RCPT: unknown recipients (not in the pushed table), foreign
  domains, protocol violations (Postfix restrictions, postscreen).
- Refused at end of DATA: size over `MESSAGE_SIZE_LIMIT` (`552`), DMARC
  `p=reject` failure (`550 5.7.1`), rspamd score at or above `REJECT_SCORE`
  (default 15) (`550 5.7.1`).
- Exception: a valid ARC chain whose newest seal is from a domain in
  `TRUSTED_ARC_SEALERS` lifts SPF and DMARC failures. The message is
  accepted and the lifted failure is recorded in `spam.arc_override` and in
  `auth`.

Bounces: out1 sends with envelope senders `bounces+<token>@b3ap.com`
(`BOUNCE_LOCALPART`, `RECIPIENT_DELIMITER`). Mail to such an address is
stored like any other item with `kind` and `bounce` filled in; the token is
the main server's own reference (letters, digits, `.`, `_`, `-`).

## Intake: recipients

### `put-recipients <sha256-of-input> [--allow-empty]`

stdin: UTF-8 text, one address per line, all at the primary domain.
Blank lines and lines starting with `#` are ignored; addresses are
lowercased. Example: `alice@b3ap.com`.

The edge always adds `postmaster`, `abuse` and the bounce local part, and
accepts every local part at the alias domains too (`alice@b3apmail.com`,
`alice@beapmail.com`; the bounce local part only at the primary domain).
Plus-addressing: `alice+anything@b3ap.com` is accepted when `alice` is in
the table.

Reply after Postfix uses the new table: `ok applied <count> <version>`
(`version` = SHA-256 of the normalised list). `error 75` means stored but
not applied within 45 s; check `status`. An empty table is refused unless
`--allow-empty`.

## Intake: learn

### `fuzzy-add <sha256>` / `fuzzy-del <sha256>`

stdin: the original message bytes of a message the operator confirmed as
spam (or, for `fuzzy-del`, a false positive). The edge's local fuzzy
storage learns its hashes; later messages that match score
`FUZZY_SPAM_SCORE` (symbol `LOCAL_FUZZY_DENIED`). Nothing leaves the edge.
Reply: `ok learned` / `ok removed`.

## Intake: certificate

### `put-cert <sha256-of-bundle>`

stdin: the PEM private key followed by the PEM full chain (leaf first), as
`mail-edge-main cert-push` sends it. Before the swap intake checks:

1. exactly one private key and at least one certificate;
2. the key matches the leaf certificate;
3. the leaf is valid for `INTAKE_HOSTNAME`;
4. it is valid now, and the chain verifies against the system CA store
   for TLS server use.

Then it stores a new release, switches `tls/current` atomically, reloads
Postfix, and answers `ok installed <fingerprint> not_after=<iso>` (or
`ok unchanged <fingerprint>`). On any failed check it keeps the current
certificate, raises the alert `intake-cert-rejected`, and answers
`error 65 ...`. Intake also alerts when its certificate has fewer than
`CERT_WARN_DAYS` (14) days left.

## Sender: submit

### `submit --id <client-id> --level <n> --env-from <address> --rcpt <address> [--rcpt ...]`

stdin: the complete message (headers and body). Line ends are normalised
to CRLF. Rules:

- `client-id`: 1–64 of `A-Z a-z 0-9 _ -`, starting with a letter or digit
  (no dots), unique per message. A repeated
  id is not sent again: `ok queued <id> <queue-id> duplicate`.
- `level`: the sending account's trust level, one digit. 0 uses the
  level-0 pool of the budget, anything higher the higher-level pool; no
  `--level` means 0.
- The envelope sender is an address at the primary domain (use
  `bounces+<token>@b3ap.com` to get bounces back as `kind: bounce`).
- Exactly one `From:` header, with an address at the primary domain.
- At most `SUBMIT_MAX_RCPTS` (20) distinct recipients (compared without
  case); size after the CRLF conversion at most `MESSAGE_SIZE_LIMIT` minus
  64 KiB (room for the headers added on out1). Otherwise `error 65`.
- A permanent refusal (5xx) from out1's own Postfix is `error 65`; the
  main server rejects that message instead of retrying it.
- Outbound scan: out1 scores the message with its rspamd (the same list
  rules as intake, presented as coming from out1's own address and name).
  At or above `OUTBOUND_HOLD_SCORE` (10) the message is not queued: alert
  `scan-<client-id>` on out1 and `error 77 held by the outbound scan
  (score N)`. The operator either runs `mail-edge scan-release <client-id>`
  on out1 (the next submission of that id skips the scan once, within 7
  days) or `mail-edge scan-dismiss <client-id>`.
- Server-wide budget in two pools, counted in external recipients (not at
  `PRIMARY_DOMAIN` or `ALIAS_DOMAINS`): level 0 (`SEND_CAP_L0_PER_HOUR`,
  `SEND_CAP_L0_PER_DAY`) and higher levels (`SEND_CAP_HIGH_PER_HOUR`,
  `SEND_CAP_HIGH_PER_DAY`), read from out1's own private `limits.env`
  (RUNBOOK.md "Private limits") and counted in
  out1's own state; the main server only names the level, it cannot change
  a pool. When a pool is full: `error 76 <level-0|higher-level> sending
  budget reached per <hour|day> (used/cap)` and the critical alert
  `send-budget-l0` or `send-budget-high`. Submissions to the other pool go
  on.
- Refused with `error 75` while sending is stopped or while the preflight
  has not passed.

Reply: `ok queued <client-id> <postfix-queue-id>`. out1 signs with DKIM
(`d=b3ap.com`, selector `DKIM_SELECTOR`) and delivers over port 25 (DANE
where published, opportunistic TLS elsewhere).

### `events [--since <seq>] [--limit N]`

```
ok <count>
{"delay": 1.2, "dsn": "2.0.0", "id": "<client-id>", "queue_id": "...", "rcpt": "x@example.net",
 "relay": "mx.example.net[192.0.2.1]:25", "reply": "250 2.0.0 OK ...", "seq": 42, "status": "sent", "time": 1796482006}
...
```

One line per recipient outcome, ascending `seq`. `status`: `sent`,
`deferred` (repeats on every retry), `bounced`, `expired` (gave up after
`SENDER_QUEUE_LIFETIME`; `rcpt` is `null`: it applies to every recipient of
the message without a final result). Keep the highest `seq` and pass it as
`--since` next time; `seq` restarts when out1 is rebuilt, so the main
server keeps one cursor per out1 host key. `--since` is also the read
mark: out1 stores it and deletes a day file only when every event in it is
at or below the mark and the file is older than `EVENTS_RETENTION_DAYS`
(7). An unread file is never deleted by age; out1 raises `events-unread`.

## Sender: log drop

### `put-log <name> <sha256>`

stdin: a log file from the main server (at most 64 MB). `name`: lowercase
letters, digits, `.`, `_`, `-`. Stored under
`/var/lib/mail-edge/main-logs/<UTC day>/<name>-<HHMMSS>-<sha prefix>`, kept
`LOG_RETENTION_DAYS` (7, the same limit as the edges' journal). Reply: `ok stored <file>`. Logs must not contain
message content or subjects.

## Status (every purpose)

### `status`

```
ok {"alerts": [...], "container": {...}, "disk": {...}, ...}
```

One JSON object on line 1. Common: `host`, `role`, `at`, `container`
(`running`, `healthy`), `disk`, `alerts[]` (`key`, `severity`: `info` /
`warning` / `critical`, `text`, `first_seen`, `last_seen`, `count`),
`selftest`, `image_source`. Intake adds `spool` (`items`, `bytes`,
`oldest_age_seconds`), `recipients` (`version`, `applied`), `tls`
(`fingerprint`, `spki_sha256`, `not_after`, ...), `tls_applied`. The sender
adds `stop_sending`, `preflight_ok`, `queue`, `sending` (`last_hour`,
`last_day` in external recipients, caps).

The main server polls `status` on both edges every 5 minutes (the link's
`poll` job) and mails intake alerts and its own alerts through out1. out1
mails its own alerts.

---

## Main server: hand-over

The link (container `mail-edge-main`) owns the edge traffic. The stages that
follow it (conversion in the micro-VM, the user API) meet it only through
the files and the database below, all under `/var/lib/mail-edge-main`
(root, 0700). Nothing here is decrypted by the link.

### Inbound queue (`inbound/`)

| Path | Written by | Meaning |
|---|---|---|
| `tmp/` | link | being written by the pull |
| `new/<item-id>.b3mi` | link | pulled, digest and header checked, fsynced, acknowledged on intake; still sealed |
| `cur/<item-id>.b3mi` | conversion stage | claimed: the stage renames from `new/` (atomic) before it decrypts |
| `held/<address>/<item-id>.b3mi` | conversion stage | for an address that is `suspended` (account disabled): kept sealed |
| `released/<address>/<item-id>.b3mi` | link | held items of an address that is `active` again; deliver to that address only |

The conversion stage deletes an item from `cur/` (or `released/`) only after
the converted result is durable. The link alerts when `new/` is not drained
(`inbound-stalled`, `INBOUND_STALL_MINUTES`) or an item stays in `cur/`
(`inbound-stuck`, `INBOUND_STUCK_MINUTES`). Held items are deleted after
`SUSPENDED_RETENTION_DAYS` (60), with the alert `held-expiring`
`SUSPENDED_ALERT_DAYS` (14) before. The preparation private key is in
`/etc/mail-edge-prep/<kid>.pem` on the host (root 0600); the header's `kid`
names it. Only the conversion stage reads it; it is never mounted into the
link's container.

### Database (`link.db`, SQLite, WAL)

The link is the only writer. Readers open it read-only
(`file:/var/lib/mail-edge-main/link.db?mode=ro`). Useful tables:
`addresses` (`address`, `iss`, `sub`, `status`: `active`, `suspended`,
`retired`), `accounts`, `outbound_messages` (`state`, `reason`,
`wait_kind`: `limit`, `followup`, `hold`, `cohort`, `suspended`),
`outbound_recipients`, `delivery_events`. External addresses appear in
no table: recipients and senders are stored as keyed hashes per account
(`rcpt_hash`, `sender_hash`; `link_common.contact_hash(iss, sub, address)`,
key in `secrets/contact-hash.key`). An account's cohort is an opaque
number (`accounts.cohort`), fixed when its address is created; the network
prefix exists only as a keyed hash in `cohorts.prefix_hash`, deleted after
`CONTACT_PREFIX_RETENTION_DAYS`. A reader that needs to know whether an
address is a contact of an account computes the hash; it cannot list the
contacts. Addresses are written only by
`link_addresses.py`: `assign(token, local_part, client_ip)` and
`retire(token, address)` (each needs the user's step-up token), the
Keycloak sync (status only: active and suspended) and the operator's
`account close`. The user API of the next task calls these functions and
passes the client's IP address to `assign`; it does not write the table.

The app task records a hardware-attested device with
`link_outbound.record_attestation(conn, iss, sub, device)` (`device`: a
stable id of the attested device key, e.g. its SHA-256). One device counts
for one account: the call returns false, and records nothing, when the
device already counts for another account.

### Outbox (`outbound/new/`)

A sending stage writes two files, the commit marker last:

1. `<id>.eml`: the complete message, CRLF or LF line ends.
2. `<id>.json`:

```json
{"schema": "b3-mail-outbound/1", "id": "<id>", "iss": "<token issuer>", "sub": "<account id>",
 "from": "anna@b3ap.com", "rcpt": ["x@example.net"], "plan": "free"}
```

- `id`: 1–56 of `a-z 0-9 _ -`, unique, never reused. It is also the bounce
  token: the envelope sender is `bounces+<id>@<PRIMARY_DOMAIN>`.
- `from` must be an address of that account (`active` or `suspended`), and
  the message must have exactly one `From:` with exactly that address.
- 1 to `MAX_RCPTS_PER_MESSAGE` (20) recipients.
- `plan` is optional; a plan in `TRUST_PAID_PLANS` meets the `paid`
  condition of the trust table (RUNBOOK.md "Outgoing mail").

The link moves the pair to `outbound/queue/` and records it; invalid
metadata goes to `outbound/bad/` (alert `outbox-bad`). Message states in
`outbound_messages.state`: `queued`, `waiting` (`wait_kind`: a cap, a
missing reply, an account or cohort hold, a suspended account; decided
again every round, sent as soon as the cause is gone), `held` (out1's
outbound scan; only the operator moves it on), `submitted`, `rejected`
(with `reason`, for the user). A limit reason at level 0 ends with the two
ways to lift it: a paid plan or a hardware-attested device. Reasons never
name an external address (a recipient is named by its place in the
message, "recipient 2 of this message").
Per-recipient results come from out1's `events` into `outbound_recipients`
and `delivery_events` (by recipient hash; the remote answer is stored with
every address replaced by `<address>`). The recipients in plain text stay
only in `outbound/queue/<id>.json` and the message, until the message leaves
or is refused.

### Reports (`reports/new/`)

The conversion stage, which can read bounces and complaints, writes one
file per report (`.json`, written to `reports/tmp/` and renamed):

```json
{"schema": "b3-mail-report/1", "report_id": "<unique>", "type": "bounce",
 "message_id": "<id from bounces+<id>@...>", "rcpt": "x@example.net", "source": "dsn"}
```

`type`: `bounce` (marks the recipient bounced; feeds the bounce-rate hold)
or `complaint` (mail to abuse@, or a feedback report; counts against
`HOLD_COMPLAINTS`, which puts the sending account on hold with an operator
alert). `message_id` is the bounce token of the envelope recipient
(`bounces+<id>@`), or, for a complaint, the token found in the reported
message.

`type` `inbound`: one report per delivered message from an external
address, so the link knows who has written to an account (replies are not
first contacts, use the reply budget `REPLY_RCPTS_PER_DAY` instead of the
level's limits, and lift the follow-up rule). The link stores only a keyed
hash of `from` and deletes the file:

```json
{"schema": "b3-mail-report/1", "report_id": "<unique>", "type": "inbound",
 "to": "anna@b3ap.com", "from": "x@example.net", "authenticated": true, "time": 1796482006}
```

`from` is the RFC5322.From address. Set `authenticated` to `true` only when
the message passed DMARC for that address's domain (aligned SPF or DKIM, as
recorded in the sidecar); anything else is recorded but does not count, so
a forged sender cannot turn an address into a contact. No subject or
content goes into a report.
