# Relay store on PostgreSQL

The relay keeps its state in PostgreSQL 18, its only store. It refuses to start without its
PostgreSQL settings (`COORD_PG_*`, at least `COORD_PG_PASSWORD_FILE`), and it refuses the settings of
the removed SQLite store (`COORD_STORE=sqlite`, `COORD_DB_PATH`, `COORD_DB_KEY_FILE`) instead of
ignoring them. The old relay on main (container `beap-coordination`, built from an older commit)
keeps its SQLite database: it is the way back, and nothing here changes it. An emergency fix of
that relay: `RUNBOOK.md`.

## Database setup (done by the provisioning tool)

1. As superuser, connected to the relay database: `db/bootstrap.sql`. Creates the roles, without
   passwords, and the database-level rights. The tool then gives each role that logs in its
   password from a root-only secret file (`ALTER ROLE … LOGIN PASSWORD …`).
2. As `relay_owner`: the migration command, a deployment step of its own:

   ```sh
   node dist/pgMigrateCli.js status
   node dist/pgMigrateCli.js apply            # refuses migrations marked @blocking
   node dist/pgMigrateCli.js apply --allow-blocking
   ```

   Settings: `COORD_PG_MIGRATE_USER` (default `relay_owner`), `COORD_PG_MIGRATE_PASSWORD_FILE`,
   and host, port, database and TLS taken from `COORD_PG_MIGRATE_*` or else `COORD_PG_*`.

The relay never migrates. At start it checks the schema and refuses to start when the database
cannot be reached, the role is a superuser, TLS is not as configured, the node is a replica, or
the schema does not fit the build.

| Role | Rights |
|------|--------|
| `relay_owner` | Owns schema `relay` and `relay_meta`; runs migrations only. Not a superuser. |
| `relay_app` | Owns nothing. SELECT on the relay tables except `removal_log`; EXECUTE on the relay functions. |
| `relay_monitor` | `pg_monitor`; SELECT on `relay.ops_status` and the schema version. |
| `relay_backup` | EXECUTE on `relay.record_backup` only. |

Replication belongs to the cluster manager and is not set up here.

## Relay settings

| Variable | Meaning |
|----------|---------|
| `COORD_STORE` | Optional; only `postgres` is accepted. |
| `COORD_PG_HOST`, `COORD_PG_PORT`, `COORD_PG_DATABASE` | The one connection target (defaults `127.0.0.1`, `5432`, `relay`). |
| `COORD_PG_USER` | Default `relay_app`. |
| `COORD_PG_PASSWORD_FILE` | Password file, readable by its owner only. `COORD_PG_PASSWORD` and URLs are refused. |
| `COORD_PG_SSLMODE` | `verify-full` (default) or `disable`. `disable` only for a database on this host. |
| `COORD_PG_SSL_ROOT_CERT_FILE`, `COORD_PG_SSL_SERVERNAME` | CA file and, if different from the host, the certificate name. |
| `COORD_PG_POOL_MAX` | Pool size, 1–50, default 10. |
| `COORD_PG_CONNECT_TIMEOUT_MS`, `COORD_PG_STATEMENT_TIMEOUT_MS` | Defaults 5 s and 15 s. |
| `COORD_PG_REPLICAS_EXPECTED` | Replicas in the inventory, for `/health`. |
| `COORD_BACKUP_REPOSITORY_CONFIGURED` | `1` when the inventory has a backup repository, for `/health`. |
| `COORD_ROUTING_KEY_FILE` | Routing key file (both stores), readable by its owner only; the relay does not start without it. See below. |

`COORD_HANDSHAKE_TTL_SECONDS` is no longer read: handshake registrations are not removed by
inactivity. If it is still set, the relay logs a warning at start.

A statement that is safe to repeat (reads, acknowledgements, idempotent writes) is retried up to
three times after a connection loss or failover (100 ms, 400 ms, 1.2 s). Storing a capsule,
counting the monthly quota and registering a pairing code are never repeated; they fail at once
and the route answers 503.

## E-mail routing without addresses (decision D-A)

The relay never stores an e-mail address. When a handshake names the other company's party by its
address (its account id is not known yet), the relay stores `efp<version>:<hex>`, the
HMAC-SHA-256 of the normalised address (Unicode NFC, surrounding whitespace removed, lower case)
under a relay key. The recipient's login reaches that side through the fingerprints of the address
its identity provider reports as **verified** (`email_verified: true`); an unverified address
routes nothing. When that account registers the handshake with its own id, the fingerprint is
replaced by the account id; another account, or one without a verified matching address, is
refused with `403 email_route_mismatch` or `403 email_not_verified`. An account id is never
replaced by a fingerprint. The address is not written to any log.

A side named by a fingerprint is an invitation. It is open for 30 days
(`invitation_expires_at`, also returned by the registration). After that it is closed: the
registration stays, taking the invited side is refused with `403 invitation_expired`, and capsules on it are
refused the same way. Only the initiator renews it (`renew_invitation: true`: open for 30 days
from then). A closed invitation is removed 365 days after it closed, and its id is then closed.

## Who may change a handshake registration (wire contract 5)

`relay.register_handshake` (the same rule as the pure function `decideRegistration`, which the tests
check it against):

- A new registration is created as given; the caller must be named on one side.
- An existing registration is changed only by a party, an account already on one side, and only on
  its own side (device id, role and name; the issuer once). An account id on a side is never
  replaced. Anyone else gets `403 handshake_not_party`, except the invited account taking its
  side as above.
- What a party sends for the other side is not applied; the response lists it in
  `ignored_fields`, and the relay logs the field names (no account, no address).
- A revoke from a party (`/beap/capsule`, `capsule_type: revoke`) is stored for the other party
  and, in the same transaction, removes the registration and its health reports and records the
  id as closed. The revoke is still delivered; delivery and the ACK do not need the registration.
- A closed id (revoked, or a removed closed invitation) is refused for 730 days with
  `403 handshake_closed` and `reason` (`revoked` or `invitation_expired`), on registration and
  on capsules. `relay.handshake_closed` keeps `relay.closed_key(id)` (SHA-256 of the id under a
  fixed label), not the id; handshake ids carry a random UUID, so no key is needed.

The key file is JSON: `{"active": 2, "keys": {"1": "<base64, 32 bytes>", "2": "..."}}`. New
fingerprints use the active version; lookups try every version in the file. The address is not
kept, so a fingerprint cannot be computed again under a new key. To rotate, add a version and make
it active; keep the old version while an invitation registered under it can still be taken (open
30 days, renewable) or is still kept closed (365 days after it closed). Removing it earlier closes
those invitations for good. Losing the file stops delivery only to parties not yet matched by
account. Closed ids do not depend on the key file.

## Retention

| Data | Removed |
|------|---------|
| capsule (content and metadata) | at its ACK, in the same transaction; otherwise at expiry (7 days) |
| ingest-ack stub (`relay.ingest_ack_route`) | when the receiver's `beap_ingest_ack` has been forwarded, at the latest one hour after the ACK; none is kept if the ingest ack was forwarded before the ACK |
| handshake registration | not by inactivity. Removed by a revoke from a party, or as a closed invitation (next row) |
| handshake registration whose side is still an e-mail fingerprint | 365 days after the invitation closed (open 30 days, renewable by the initiator) |
| closed handshake id (`relay.handshake_closed`) | 730 days after it was closed |
| health report | with its handshake registration |
| monthly quota | rows of months before last month |
| removal_log | 90 days |
| validated tokens | not stored: cached in the relay's memory only, at most 5 minutes and never past the token's expiry |

The stub holds only what forwarding the ingest ack needs: capsule id, handshake id, sender
account, sender device id, recipient account, and the time of the ACK. An ingest ack whose route
is gone is answered with `beap_ingest_ack_refused`, reason `ingest_ack_route_gone`.

### How long an acknowledged capsule can still exist

Deleting the row at the ACK removes it from the live tables. Copies remain elsewhere:

| Where | Until |
|-------|-------|
| live data files | the dead row stays in its page until vacuum reclaims the space and the page is written over; it is not visible to any query |
| `pg_wal` on the database host | the segment is recycled after the next checkpoint once it is archived and no replica needs it (`wal_keep_size`, replication slots) |
| WAL archive | the capsule was written to the WAL when it was stored. That segment is kept as long as the oldest backup that needs it: up to `repo1-retention-full` × the full-backup interval, plus the interval until the next full |
| backups | a backup taken while the capsule was stored keeps it until that backup expires: the same span |
| locked object store | the later of the backup's expiry and the Object Lock period |

hostctl's relay role writes the pgBackRest configuration (`scripts/ops/hostctl`, `relay.backup_repository`
in its inventory: weekly full, differential on the other days, `retention_full` fulls kept, the
repository encrypted with AES-256). With weekly full backups and two fulls kept, an acknowledged capsule can exist in the archive and in
backups for up to about 21 days; with four fulls, about 35 days. The capsule is end-to-end
encrypted to the recipient, so these copies are ciphertext plus the routing metadata of the row.
`removal_log` keeps the capsule id and the rule (`acknowledged`) for 90 days, not the content.

## /health

The status code means only "can serve": 200 when the database answers on the primary, the JWKS
are fine and the event loop is fine; otherwise 503 (decision F4). The body adds `database`:
reachable, role, schema version (and the version the build expects), TLS, replication, archive
age and failures, backup age (or `"note": "no backup repository configured"`).
`storage_encrypted` is the data-volume encryption that the provisioning tool verified and
recorded (`relay.record_volume_status`); it does not change the status code.

## Tables

| Table | Class | Changes through |
|-------|-------|-----------------|
| `relay.capsule` | written once | `store_capsule` (insert); `acknowledge_capsules` (delete at the ACK); removal functions |
| `relay.removal_log` | written once | removal functions and pairing replacement (insert only) |
| `relay.handshake_closed` | written once | `close_handshake` (from `store_capsule` for a revoke) and `remove_closed_invitations` (insert); `remove_old_closed_handshakes` |
| `relay.capsule_state` | changed | `mark_pushed` (pushed_at forward), `mark_ingest_ack_forwarded` (false to true); deleted with its capsule |
| `relay.ingest_ack_route` | changed | `acknowledge_capsules` (insert when the ingest ack was not forwarded), `mark_ingest_ack_forwarded` and `remove_ingest_ack_routes` (delete) |
| `relay.handshake` | changed | `register_handshake` (only a party changes a row, only its own side; issuer never replaced; e-mail fingerprint replaced only by the matching verified account while the invitation is open), `close_handshake` (revoke), `remove_closed_invitations` |
| `relay.pairing_code` | changed | `register_pairing_code` (one code per device, one device per code) |
| `relay.health_report` | changed | `upsert_health_report` |
| `relay.monthly_quota` | changed | `consume_monthly_quota` (+1 while below the limit, never down), `remove_past_quota_months` |
| `relay.ops_status` | changed | `record_volume_status` (owner), `record_backup` (backup role; time forward) |

The written-once tables refuse UPDATE, DELETE and TRUNCATE by trigger for every role except
their owner.

## One relay instance

Exactly one relay instance runs against the database (decision F5). What a second instance
would still need:

- **P2P signals.** They are relayed from memory to the recipient's socket on the same instance and
  never stored. The signal path is behind one interface (`wsManager.pushP2pSignal`); a second
  instance needs a signal table (or a notification channel) behind that interface. This is the
  one open item for a second instance.
- Delivery events of one recipient are serialized in process (`wsManager.withRecipientLock`) and
  stores for one recipient in the database (`store_capsule`, advisory lock). Live push across
  instances would need a database notification, with the pending drain as fallback.
- The per-minute rate window is in memory (it restarts with the process); the monthly quota is in
  the database and survives a restart.
