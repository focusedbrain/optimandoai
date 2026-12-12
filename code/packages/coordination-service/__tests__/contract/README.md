# Relay contract suite

A black-box suite for the BEAP coordination relay. It drives a real relay only from outside,
over HTTP and the `/beap/ws` WebSocket, the way the desktop app does. It never reads or writes
the relay's store.

The suite records what clients see today: status codes, error bodies and codes, frame shapes,
routing, delivery semantics, limits, and how the relay behaves around a restart. **The store
underneath may change; this suite may not.** If a test has to be edited so that it passes on a
new store, that is a change of client-visible behaviour. Stop and decide it explicitly.

## Running

```powershell
pnpm test:relay-contract
```

This is the required set. It runs:

- the suite in this folder, and
- the end-to-end paths through a real relay:
  - handshake round trip: `v4.twoParty.rig`, `pairingActivation.rig`, `pairingCodeRelayGap.rig`, `revokeRepair.rig`, `relayFailureMode.rig`;
  - message delivery: `qbeapTransports.rig`, `beapV3.receive.e2e`;
  - Host AI: `hostAiSealedRpc.e2e.rig`.

To run the suite alone:

```powershell
node scripts/vitest-electron.cjs run packages/coordination-service/__tests__/contract
```

The relay runs on PostgreSQL, its only store, so every run needs the test PostgreSQL (podman; the
pinned test container on 127.0.0.1:55432). The commands above start it through
`scripts/relay-pg-testdb.cjs`; to run a file by hand, wrap it the same way:

```powershell
node scripts/relay-pg-testdb.cjs run -- node scripts/vitest-electron.cjs run packages/coordination-service/__tests__/contract
```

Each relay gets a fresh database (set up by `db/bootstrap.sql` and the migrations, the relay
connected as `relay_app`). `pnpm test:relay` runs this suite, the rest of the relay's tests
(including the database tests in `../postgres`: rights per role and table, function transitions,
invariants under parallel attempts, migrations and start refusals, `/health`) and the rig tests of
the required set, whose relay is on PostgreSQL as well. Without a running podman the wrapper stops
with one line saying what to start.

## Files

| File | What it covers |
|------|----------------|
| `harness.ts` | Starts, stops and restarts a relay. HTTP and WebSocket helpers, test identities, capsule builders. |
| `storeBackend.ts` | The only store-aware file: the store configuration for one relay. |
| `health.contract.test.ts` | `/health`, unknown routes and methods, the 401 gate. |
| `handshake.contract.test.ts` | Handshake registration, health reports, health peer. |
| `pairing.contract.test.ts` | Pairing codes, including concurrent registration. |
| `capsule.contract.test.ts` | `POST /beap/capsule`: acceptance, refusals and their order, routing, entitlement, tier limits under concurrency. |
| `delivery.contract.test.ts` | WebSocket auth and limits, live push, drain on connect, ACK, flush, order, restart, races, `beap_ingest_ack`, system events. |
| `p2pSignal.contract.test.ts` | `POST /beap/p2p-signal`: delivery, refusals, metering. |
| `u0000Field.contract.test.ts` | Decision F6: U+0000 in a stored or looked-up field gives 400. |
| `wireContract.contract.test.ts` | S3.1: `wire_contract_version` in `/health`; `relay_hello` is the first frame of every WebSocket session. The harness keeps `relay_hello` apart from `frames`. |
| `monthlyQuota.contract.test.ts` | Decision F5: the monthly quota is kept in the store and survives a restart. |
| `emailRoute.contract.test.ts` | Decision D-A: a side named by its e-mail address is stored as a fingerprint, reached through a verified address, taken over only by the matching account; typed refusals. |
| `knownDefects.contract.test.ts` | Known defects of today's relay. They are recorded, not fixed. |

## Wire contract version

The version lives in `packages/ingestion-core/src/relayWireContract.ts`, shared by relay and app.
`relayWireContract.lock.json` next to it records the files that define the contract and a hash of
this suite; `node scripts/relay-wire-contract.cjs check` (run in the pre-commit set) fails when a
contract file changes without a version change, or the version changes without a change here.
When a contract file changed but the wire did not, record that decision with
`node scripts/relay-wire-contract.cjs accept --reason "..."`.

Versions: 1 when versioning was added; 2 for decision D-A (e-mail fingerprints, new typed
refusals on `/beap/register-handshake`); 3 for decision D-B (the WebSocket login token only in
the Authorization header; a token in the URL closes with 4400 `token_in_url_refused`); 4 for delete
on acknowledgement (a `beap_ingest_ack` whose capsule route is gone is answered with
`beap_ingest_ack_refused`, reason `ingest_ack_route_gone`).

## Delivery semantics pinned here

- A capsule is stored once. It is handed out on every connect, flush and handshake
  registration until the recipient acknowledges it. The id is the same every time.
- Within one delivery event a capsule is sent once. This holds even when a connect races
  with posts.
- Capsules queued one after another are delivered in the order they were accepted.
- An acknowledgement retires a capsule for good, including across a restart. Only the
  recipient account can acknowledge, from any of its devices.
- P2P signals and system events are never stored.

## Known defects

`KNOWN_DEFECTS` in `knownDefects.contract.test.ts` lists them all. A defect is marked
`test.fails` when it can be observed safely. In that case the test states the correct
expectation and stays green while the defect exists. It turns red if the behaviour changes.
