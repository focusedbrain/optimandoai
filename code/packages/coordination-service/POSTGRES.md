# Relay store on PostgreSQL

The relay keeps its state in PostgreSQL 18 (`COORD_STORE=postgres`). Until SQLite is removed
(next step of the move), `COORD_STORE=sqlite` remains selectable; there is no fallback from one
store to the other.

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
| `COORD_STORE` | `postgres` |
| `COORD_PG_HOST`, `COORD_PG_PORT`, `COORD_PG_DATABASE` | The one connection target (defaults `127.0.0.1`, `5432`, `relay`). |
| `COORD_PG_USER` | Default `relay_app`. |
| `COORD_PG_PASSWORD_FILE` | Password file, readable by its owner only. `COORD_PG_PASSWORD` and URLs are refused. |
| `COORD_PG_SSLMODE` | `verify-full` (default) or `disable`. `disable` only for a database on this host. |
| `COORD_PG_SSL_ROOT_CERT_FILE`, `COORD_PG_SSL_SERVERNAME` | CA file and, if different from the host, the certificate name. |
| `COORD_PG_POOL_MAX` | Pool size, 1–50, default 10. |
| `COORD_PG_CONNECT_TIMEOUT_MS`, `COORD_PG_STATEMENT_TIMEOUT_MS` | Defaults 5 s and 15 s. |
| `COORD_PG_REPLICAS_EXPECTED` | Replicas in the inventory, for `/health`. |
| `COORD_BACKUP_REPOSITORY_CONFIGURED` | `1` when the inventory has a backup repository, for `/health`. |

A statement that is safe to repeat (reads, acknowledgements, idempotent writes) is retried up to
three times after a connection loss or failover (100 ms, 400 ms, 1.2 s). Storing a capsule,
counting the monthly quota and registering a pairing code are never repeated; they fail at once
and the route answers 503.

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
| `relay.capsule` | written once | `store_capsule` (insert); removal functions |
| `relay.removal_log` | written once | removal functions and pairing replacement (insert only) |
| `relay.capsule_state` | changed | `mark_pushed` (pushed_at forward), `acknowledge_capsules` (acknowledged_at set or forward) |
| `relay.handshake` | changed | `register_handshake` (issuer never replaced), `remove_stale_handshakes` |
| `relay.pairing_code` | changed | `register_pairing_code` (one code per device, one device per code) |
| `relay.health_report` | changed | `upsert_health_report` |
| `relay.token_cache` | changed | `cache_identity` |
| `relay.monthly_quota` | changed | `consume_monthly_quota` (+1 while below the limit, never down) |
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
