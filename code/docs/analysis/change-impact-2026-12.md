# Change-impact review, December 2026

Analysis only. Every claim has file:line evidence. Anything not checked is marked **UNVERIFIED**.

## 0. Scope and method

- **Range:** `354a3a1a..4c635c6a`.
  - Base `354a3a1a` (2026-12-06 19:55) is the last commit before the crypto migration (`12bab2ca`, wr-crypto package).
  - Four parallel read-only reviews covered `354a3a1a..7c4c1847`: 98 commits, 577 files.
  - The three relay commits made after that (`1376add2` D-A, `4c635c6a` D-B, the schema changes inside D-A) are added in Part 1.7 and in the ranked list. They were reviewed by the author of those commits.
- **Areas reviewed:**
  - A: key material, peer keys, Host AI.
  - B: stored data, at-rest encryption, existing data.
  - C: wire formats, messaging and handshake features.
  - D: relay, IPC channels, configuration, deleted code, failing tests. D also covers `a736151c` (removal of `packages/relay-server`) and the own-relay mode that is left on the client side.
- **Paths** are relative to `code/`. Shorthand:
  - `EM` = `apps/electron-vite-project/electron/main`
  - `R` = `apps/electron-vite-project/src`
  - `EXT` = `apps/extension-chromium/src`
  - `CS` = `packages/coordination-service`
- **Line numbers** in app files refer to `7c4c1847`. D-B adds two lines to `EM/p2p/coordinationWs.ts` after line 839. D-A and D-B also move lines in `CS/src/server.ts`.
- **Verdicts:**
  - INTACT: traced end to end and working.
  - AT RISK: works today but can fail, or is not protected.
  - BROKEN: does not work.
  - UNVERIFIED: not traced or not run.
  - BROKEN and AT RISK verdicts are inferred from source unless a test is named. Nothing was run on two devices.

---

## Part 1: contracts that changed

### 1.1 Keys

| Key | Algorithms | Where stored, how protected | Change | Evidence |
|---|---|---|---|---|
| Handshake signing set, plus a pending next set | Ed25519 + ML-DSA-65 seeds | `handshake_key_store.sig_seeds` / `next_sig_seeds`, on both the ledger handle and the vault handle. The ledger is SQLCipher v4 with a random DEK wrapped by safeStorage. | added | `EM/handshake/hybridKeyStore.ts:5,83,100-127`; `EM/handshake/ledger.ts:29-36` |
| Handshake KEM set, plus a pending next set | X25519 + ML-KEM-768 seeds | `handshake_key_store.kem_seeds` / `next_kem_seeds` | added | `hybridKeyStore.ts`; readers `receiveBeapV3.ts:152`, `contextSyncSeal.ts:88`, `sealedServiceRpc.ts:476` |
| Peer pins and local kids | public key sets | `handshakes.peer_sig_kid, peer_sig_keys, peer_kem_kid, peer_kem_keys, local_sig_kid, local_kem_kid, initiate_core_hash`. The peer pin is written once. | added | `EM/handshake/peerKeyPins.ts:17-25,107-142` |
| Legacy handshake key columns | `counterparty_public_key`, `peer_x25519_public_key_b64`, `peer_mlkem768_public_key_b64`, `local_public_key`, `local_x25519_*` | still in the schema and in the type | **not removed** (the design said delete). **Always NULL on v4 rows.** | `EM/handshake/db.ts:555`; `EM/handshake/types.ts:398`; v4 forbids the fields: `packages/ingestion-core/src/handshakeV4.ts:164-176` |
| Device X25519 key (desktop) | X25519 | `orchestrator.db.device_keys` | not removed. Its only writer has no caller. | `EM/device-keys/deviceKeyMigration.ts:123`; reader `EM/beap/decryptQBeapPackage.ts:277` |
| Extension X25519 device key pair | X25519 | `chrome.storage.local['beap_x25519_device_keypair']` | getter stubbed to throw | `EXT/beap-messages/services/x25519KeyAgreement.ts:57-75` |
| Desktop DB keys | 32 bytes, SQLCipher v4 | `orchestrator.key`, `handshake-ledger.<account>.key`, `connect-offers.key`, all wrapped by safeStorage; passphrase export available | added | `EM/db/wrappedKey.ts:2-6,44-111`; `EM/db/keyBackup.ts:1-29` |
| Relay DB key | 32 bytes | `COORD_DB_KEY_FILE` (podman secret) | added | `CS/src/config.ts`; `CS/src/storageCrypto.ts:46` |
| Relay routing key (D-A) | HMAC-SHA-256, 32 bytes per version | `COORD_ROUTING_KEY_FILE` (podman secret `beap-coordination-routing-keys`) | added | `CS/src/emailRoute.ts`; `scripts/ops/deploy-podman.sh` |
| P2P bearer tokens | opaque | `handshakes.local_p2p_auth_token` / `counterparty_p2p_token`. The sender's token is in the signed cleartext v4 core, so the relay sees it. | moved into the signed core | `EM/handshake/canonicalRebuild.ts:193,665-675` |
| Sealed RPC replay state | — | table `service_rpc_replay` in the ledger | added; see finding R5 | `EM/serviceRpc/sealedServiceRpc.ts:232-245` |

### 1.2 Stored data and at-rest encryption (desktop)

- **Driver:** `better-sqlite3-multiple-ciphers`, SQLCipher v4, with one loader, `openEncrypted`. It refuses:
  - a plain file (`PLAINTEXT_FILE`);
  - a wrong key (`WRONG_KEY`);
  - a file that is still plain after keying (`NOT_ENCRYPTED`).

  Evidence: `EM/db/sqlite.ts:23-157`.
- **Encrypted now:** ledger, orchestrator, wrc-security, connect-offers and vault. Before the range all of them were plain on disk, because stock `better-sqlite3` ignores `PRAGMA key` (`apps/electron-vite-project/package.json`@354a3a1a:45).
- **Handshake columns added** on every open, not through a versioned migration (`EM/handshake/db.ts:1752-1758`):
  - the seeds;
  - the pins;
  - the privacy record with read-only triggers (`EM/handshake/privacyRecord.ts:33-90`).
- **Vault meta file:** gains `key_format:2`, `vault_kind`, `password{}` and `recovery{}`. Format 1 still opens (`EM/vault/service.ts:249-262,326-347`).
- **Refused now:**
  - a plain attachment key (`EM/email/attachmentBlobCrypto.ts:54-66,153`);
  - plain e-mail credentials (`EM/email/secure-storage.ts:56,117,174`).

### 1.3 Wire formats

| Format | New shape | How the old shape is refused |
|---|---|---|
| Handshake (initiate, accept, refresh, revoke, context_sync) | **v4**: `{capsule_type, core, sig[, sig_next]}` (`packages/ingestion-core/src/handshakeV4.ts:17-179`) | Relay: 400 `handshake_v4_required` (`CS/src/server.ts:800-805`). Desktop: `SCHEMA_VERSION_UNSUPPORTED` (`validator.ts:860-861`). File import: `UNSUPPORTED_CAPSULE_VERSION` (`EM/handshake/ipc.ts:948-954`). Staged old offer: `HANDSHAKE_V4_REQUIRED` (`ipc.ts:1928-1929`). |
| context_sync content | sealed with WR-KEM/1 to the pinned peer KEM (`EM/handshake/contextSyncSeal.ts`) | plaintext refused (`EM/p2p/relayPull.ts:314-320`) |
| BEAP qBEAP and pBEAP | **v3** (`packages/ingestion-core/src/beapV3Wire.ts:13-89`), built only in main | **Not refused** (finding R9) |
| Sealed service RPC | **v3**, `capsule_type = "sealed_service_rpc"` (`EM/serviceRpc/sealedServiceRpc.ts:1-85`) | Relay: 422 for schema v1/v2; 400 `capsule_type_not_allowed` for `sealed_service_rpc_v1` (`server.ts:927-935,1163-1168`) |
| P2P signals (WebRTC SDP/ICE) | unchanged, plain `POST /beap/p2p-signal` | n/a |
| Pairing code | unchanged wire; resolution fails closed | n/a |
| Internal handshake `.beap` file | the signed v4 initiate itself | as for handshakes |

**Deployment consequence:**
- A pre-range peer cannot form a handshake with a post-range peer.
- A pre-range client that sends sealed RPC v1/v2 gets 400 or 422 from the relay.

### 1.4 Relay routes and start conditions (to `7c4c1847`)

| Route or condition | Change | Commits |
|---|---|---|
| `POST /beap/capsule` | v4 handshakes only; routing read from the signed core; BEAP v3 routing; `sealed_service_rpc` allowed; store and push under a per-recipient lock; 429 for `recipient_full` and `monthly_quota`; 503 when the quota read fails | 3dfd45bf, 0160ddbd, 7c47ef05, 044172fc, 7d126ba9 |
| All routes that store or look up a field | 400 on U+0000 | e2c1bf6d |
| `/beap/ws` | first frame is `relay_hello {wire_contract_version, commit}`; the ingest ack is checked against the handshake id | df9b79f9 |
| `GET /health` | adds `storage_encrypted`, `build`, `wire_contract_version` and `database` | 5629275e, 820e55b5, df9b79f9 |
| Start | needs `COORD_DB_KEY_FILE` and refuses a plaintext DB; new `COORD_STORE=sqlite\|postgres` | 5629275e, 7d126ba9 |

### 1.5 IPC, RPC and local HTTP channels

- **Removed** (`3565f570`, `f72ca0b6`, `19fca163`); no client call is left:
  - ipc `beap:deriveSharedSecret`, `beap:getDevicePublicKey`, `beap:sendCapsuleReply`, `handshake:importBeapMessage`;
  - RPC `beap.getMlkemSecret`, `handshake.sendBeapViaP2P`;
  - HTTP `/api/crypto/pq/*`.
- **Added:**
  - ipc `beap:composeAndSend`, `beap:importPackage`, `vault:openStandard`;
  - RPC `handshake.privacySettings.get/save`, `vault.changeKind`, `vault.createRecoveryKey`, `vault.openStandard`, `vault.unlockWithRecoveryKey`;
  - HTTP `/api/vault/{kind,open-standard,recovery/create,unlock-recovery}`.
- **`relay:*` (9 handlers) and the `window.relay` bridge:** unchanged, but their only UI was already gone. See Part 3.3.

### 1.6 Deleted code (55 files)

| Deleted | Callers left? |
|---|---|
| `packages/relay-server/**` (`a736151c`) | **Client code still targets its API** (`EM/p2p/relaySync.ts:166-223`, `EM/p2p/relayPull.ts`). See Part 3.3. |
| `critical-jobs/remote/*`, `remoteHandshakeExecutor.ts` (D12) | `remote-handshake` rows fail closed with `E_NO_EXECUTOR` (`resolution.ts:120-134`) |
| `EM/policy/*` (D13) | none |
| Legacy v1–v3 handshake hash, signature and repair modules | none |
| Extension `pendingP2PBeapQueue.ts` | none |

### 1.7 After the reviewed tip: D-A, schema, D-B (`1376add2`, `4c635c6a`)

| Contract | Change | Who depends on it |
|---|---|---|
| `POST /beap/register-handshake` | An e-mail address sent as a user id is stored as a fingerprint `efp<version>:<hex>`. New refusals:<br>• 400 `invalid_email_route` (malformed address)<br>• 403 `email_route_mismatch` (taking over a side that holds another address)<br>• 403 `email_not_verified` (the caller's address is not verified)<br>`initiator_email` / `acceptor_email` are accepted and ignored. | App `EM/p2p/relaySync.ts` (sends both fields and reads the status code only, `relaySync.ts:134-135`); contract suite |
| Token validation | Only `email_verified: true` produces routes. The fallback to `preferred_username` / `sub` is gone. | Every WebSocket and HTTP caller that receives capsules addressed by e-mail |
| Relay start | `COORD_ROUTING_KEY_FILE` is required | `deploy-podman.sh`, `Dockerfile`, `scripts/session/lib.cjs` (all updated) |
| Stored relay data | E-mail columns and the token cache table are gone. Retention now counts from the last use of a handshake (default 30 days, `COORD_HANDSHAKE_TTL_SECONDS`). New cleanups:<br>• unmatched fingerprints after 7 days<br>• past quota months<br>• orphaned health reports<br>• removal log after 90 days | Operators (`POSTGRES.md`); existing dev PostgreSQL volumes must be recreated, because migration 0001 was amended |
| `/beap/ws` login (D-B) | Token only in `Authorization: Bearer`. `?token=` or `?access_token=` closes the socket with **4400** `token_in_url_refused`, even next to a valid header. | App `EM/p2p/coordinationWs.ts` (changed in the same commit); every other WebSocket client |
| Wire contract | Version 3 (2 = D-A, 3 = D-B); the app supports 1, 2 and 3 | `relayWireContractState`, `hostAiRelayCapability.ts`, `P2PStatusBadge.tsx` |

---

## Part 2: dependents

Status key:
- **M**: migrated to the new shape.
- **OLD**: still on the old shape.
- **DEAD**: old shape, but not reachable for v4.
- **INERT**: writes or copies NULL, harmless.

### 2.1 Readers and writers of the legacy key columns and device keys

| Site | Status |
|---|---|
| `EM/serviceRpc/sealedServiceRpc.ts:347-497` (pins and seeds only, guarded by `sealedServiceRpc.chainGuard.test.ts:51`) | M |
| `EM/beap/composeAndSend.ts:162-171`, `EM/beap/receiveBeapV3.ts:133,152`, `EM/handshake/contextSyncSeal.ts:88,133`, `enforcement.ts:470-518`, `inboundV4.ts:91`, `outboundV4.ts:58,135-142` | M |
| `EM/handshake/enforcement.ts:91-125,903,1014-1019` (writes peer X25519 / ML-KEM from capsule fields that v4 never carries) | INERT |
| `EM/handshake/enforcement.ts:1156-1164` ("CRITICAL … missing peer BEAP keys!" on every v4 ACTIVE row) | OLD (misleading log) |
| `EM/handshake/db.ts:1810-1885` + `EM/vault/rpc.ts:117-128` ("must be re-established" for every v4 row) | OLD (misleading log) |
| `EM/handshake/ipc.ts:1171-1194` (`handshake.checkSendReady` returns NULL) | OLD, effectively unused |
| `EM/handshake/internalSandboxesApi.ts:186-201` (`sandbox_keying_complete`) | **OLD → BROKEN** (R2) |
| `EM/email/beapInboxClonePrepare.ts:606,624-631,659,666-671` | **OLD → BROKEN** (R2) |
| `EM/email/messageRouter.ts:306-320,857,1153,1240`, `beapEmailIngestion.ts:916,1047`, `mergeExtensionDepackaged.ts:158-164`, `sandboxIngestionProduction.ts:63-69`, `sandboxIngestion.ts:374`, `quarantine-encrypt/`, `depackaging-microvm/legacyRepair.ts:19-53` | OLD, waiting for design step 12; reachable only from parked mail, except `/api/inbox/merge-depackaged` (`main.ts:7261,7316`), which is live |
| `EM/beap/decryptQBeapPackage.ts:268-379` + `EM/device-keys/deviceKeyStore.ts` | DEAD for v4; reachable for non-v3 packages (R9) |
| `R/components/BeapInlineComposer.tsx:646`, `R/components/EmailInboxView.tsx:152-159,1509`, `R/components/BeapRedirectDialog.tsx:132-134,151` | **OLD → BROKEN** (R1) |
| `R/lib/beapInboxCloneToSandbox.ts:154` | **OLD → BROKEN** (R2) |
| `EXT/handshake/rpcTypes.ts:137-141,150-164,234`, `EXT/beap-messages/components/RecipientHandshakeSelect.tsx:80,84,280`, `useBulkSend.ts:135`, `useReplyComposer.ts:487` | **OLD → BROKEN** (R1) |
| `EXT/handshake/components/HandshakeManagementPanel.tsx:362` ("Incomplete — delete and re-establish" on every ACTIVE v4 row) | OLD (wrong UI text) |
| `EXT/handshake/handshakeService.ts:88-95` → `x25519KeyAgreement.ts:57-58` (always throws) ← `sidepanel.tsx:597`, `popup-chat.tsx:496` | OLD (identity and fingerprint empty; error at every mount) |
| `EXT` `beapDecrypt.ts:753`, `depackagingPipeline.ts:872`, `beapCrypto.ts:623-625` (call the removed ECDH oracle through a stub that throws) | DEAD (reachability UNVERIFIED) |
| `packages/ingestion-core/src/handshakeV4.ts:70,164-176` | M (refuses legacy fields) |
| `CS/src` | N/A (reads no key fields) |

**Tests that hide the breakage.** These fixtures set `peer_x25519_public_key_b64` by hand:
- `EM/email/__tests__/beapInboxClonePrepare.test.ts`, `beapInboxClonePrepareSealGate.test.ts`;
- `b5ExtensionMerge.test.ts`, `b51ExtensionMergeBypass.test.ts`;
- `a2SandboxIngestion.test.ts`, `b2LiveIngestion.rig.test.ts`;
- `EM/handshake/__tests__/internalSandboxesApi.canonicalRoles.regression.test.ts:52`;
- `EXT/handshake/__tests__/handshakeRpc.test.ts:141-182`.

**Root cause.** The legacy fields are still in `HandshakeRecord` (`types.ts:398`), so every stale reader still compiles and silently reads NULL.

### 2.2 Wire producers and consumers

| Format | Status |
|---|---|
| Handshake v4: producer `EM/handshake/outboundV4.ts`, consumers relay, validator, enforcement, `coordinationWs`, `relayPull`, import, staging | M |
| BEAP v3: producer main `composeAndSend` (`EM/beap/composeAndSend.ts`); 9 UI callers (`sidepanel.tsx:919`, `popup-chat.tsx:972`, `useBeapDraftActions.ts:212`, `useReplyComposer.ts:527`, `useBulkSend.ts:161`, `BeapInlineComposer.tsx:805`, `BeapRedirectDialog.tsx:184`, `EmailInboxView.tsx:1569`, `beapInboxCloneToSandbox.ts:215`) | M in main; the UI is gated off by R1 |
| Old BEAP receivers in the desktop (`decryptQBeapPackage.ts`, reachable from `beapEmailIngestion.ts:1312,1024,1698` and `messageRouter.ts:739`) | OLD, reachable (R9) |
| Sealed RPC v3: `sealServiceRpc` → `openServiceRpc` via `coordinationWs.ts:1100` | M; the pull path has no dispatch (R15) |
| Client relay allow list `EM/handshake/p2pTransport.ts:41,56` vs `CS/src/server.ts:928` | in sync |
| `packages/beap-pod/src/beapStructuralValidator.ts:29` (accepts only 1.0/2.0) | DEAD (no importer) |

### 2.3 Features that depend on design steps not built

| Step or decision | Status | Dependent feature |
|---|---|---|
| 11 sealed RPC v3 | done after the progress log (7c47ef05, 0a9c1404, 111de45b); `crypto-impl-progress.md` still ends at step 10 | Host AI over the relay, ingestion poll, sandbox mail transport |
| D12 follow-up: remote jobs on v3 | not built | `remote-handshake` critical jobs fail closed (`critical-jobs/dispatcher.ts:63,90`) |
| 12 quarantine `/2`, artefact blobs with a job KEM | not built | sandbox quarantine and depackage custody; sandbox mail ingestion holds |
| 13 WRC objects v2, publisher keys | not built | pBEAP from the UI (R3); WRC (UNVERIFIED) |
| 14 release manifest hybrid signing | not built | release verification is still minisign |
| 15 `.b3mi` v2 | not built | mail edge → main transport |
| 16 dead code removal | not built | the OLD and DEAD rows in 2.1 |
| 17 final negative-test pass | not built | — |
| **D8** fingerprint and SAS in the UI | **not built**: no `sig_kid` in any UI | Host↔Sandbox trust rests on relay OIDC plus a 6-digit code (R13) |
| §4.2 delete the legacy columns | **not done** | root cause of R1 and R2 |

---

## Part 3: features

### 3.1 Feature verdicts

| Feature | Verdict | Evidence | Real-key test after a real v4 handshake? |
|---|---|---|---|
| Handshake between two companies (file plus relay) | INTACT | `EM/handshake/ipc.ts:2505-2530`; `inboundV4.ts` | yes: `EM/handshake/__tests__/v4.twoParty.rig.test.ts:239`, `pairingActivation.rig.test.ts:68`, `revokeRepair.rig.test.ts:64` |
| Internal handshake, "send to my device" (relay) | INTACT by code | `EM/handshake/ipc.ts` ~1349-1534; relay initiate guard `CS/src/server.ts:938-1005` | **no** (same-principal needs two OS processes, `pairingActivation.rig.test.ts:15-17`) |
| Internal handshake by `.beap` file | INTACT by code; UNVERIFIED end to end | `ipc.ts:928-1007` | partial: `externalMailParked.handshake.test.ts:64` |
| Pairing code | INTACT | `CS/src/server.ts:560-623`; fail-closed resolver | `pairingCodeRelayGap.rig.test.ts:152-181` (real relay, no keys) |
| Public offering, receive side | INTACT | `EM/handshake/formationPipeline.ts:228-238` | single instance only |
| Public offering, create side | UNVERIFIED | no production caller sets `offering_kind` (only `capsuleBuilder.ts:265,318,564`) | no |
| **qBEAP send from any UI** | **BROKEN** (R1) | 2.1 | `beapV3.receive.e2e.test.ts` calls main directly, so it does not see the UI gate |
| **pBEAP send from any UI** | **BROKEN** (R3) | `BeapPackageBuilder.ts:1178-1184` | no |
| **Reply and bulk send (extension)** | **BROKEN** (R1, R4) | `useReplyComposer.ts:498`, `useBulkSend.ts:149` | mocked keys only |
| BEAP receive (relay push and pull, import) | INTACT; old formats still accepted (R9) | `EM/email/beapEmailIngestion.ts:1261-1309` | `beapV3.receive.e2e.test.ts:272-352` |
| **Clone to sandbox** | **BROKEN** (R2); entitlement AT RISK (R6) | 2.1 | legacy fixtures hide it |
| Context sync | INTACT | `contextSyncSeal.ts`; `relayPull.ts:314-380` | `v4.twoParty.rig.test.ts:239,372` |
| Refresh and key rotation | INTACT by test; AT RISK when a refresh is lost (R16) | `ipc.ts:2716-2804` | `v4.twoParty.rig.test.ts:265,298` |
| Signed revoke | INTACT | 5acfcc11 | `v4.twoParty.rig.test.ts:336` |
| Inbox analysis, "Run Automation", scam watchdog | INTACT (no key dependency) | `email/ipc.ts:4708`; `runBeapSessionAutomation.ts:36` | gap |
| Host AI over the relay | INTACT; AT RISK (R5) | chain traced from `sandboxHostChat.ts:35` to `hostAiSealedInferenceRelayHandler.ts:181-192`; no legacy key reader on it | `hostAiSealedRpc.e2e.rig.test.ts:241,275` (cross-principal; internal columns set afterwards) |
| Sandbox mail delivery / ingestion | transport INTACT; feature AT RISK (parked; custody key reads a legacy column) | `sandboxIngestionProduction.ts:64-68` | `relayDelivery.test.ts` (no real handshake) |
| Extension "View original" | BROKEN (already before the range, now permanent) | writer lost its last caller in 19fca163 (`useViewOriginalArtefact.ts:51-56`) | gap |
| Vault lock / unlock | INTACT for keys; AT RISK for the work after opening (R11) | `EM/main.ts:462-474` | `vaultKinds.test.ts` (no v4 handshake) |
| Key backup and restore | AT RISK (doc and coverage) | `EM/db/keyBackup.ts:13-17`; `docs/DB-KEY-BACKUP.md:59` | orchestrator only |
| Relay restart with pending capsules | INTACT at the relay; UNVERIFIED at the receiver with real keys | `CS/__tests__/contract/delivery.contract.test.ts:372-410` (both stores) | throwaway keys only (`relayFailureMode.rig.test.ts:17-19`) |
| No silent failures: sealed RPC, handshake steps, desktop approval, internal relay result, registration status | INTACT (unit and rig) | `hostAiSealedRpc.e2e.rig.test.ts:275`; `handshakeStepIssues.test.ts` | partly |
| Wire-contract refusal in the app | UNVERIFIED (no test drives it; R18) | `p2pTransport.ts`, `relaySync.ts:59-60`, `ipc.ts:1497-1499` | no |
| Relay registration refusals of D-A shown to the user | AT RISK (R10) | `relaySync.ts:134-135` maps the status code only | contract tests on the relay side only |

### 3.2 Host AI per surface

The shared sink is `runSandboxHostInferenceChat` (`EM/internalInference/sandboxHostChat.ts:35`).

| Surface | Verdict | Notes |
|---|---|---|
| Desktop chat (IPC `internal-inference:requestCompletion`, `EM/internalInference/ipc.ts:252-279`) | INTACT (keys) | entry point not tested |
| Extension (`POST /api/llm/host-internal-completion`, `main.ts:10347-10463`) | INTACT (keys) | not in the rig |
| Sandbox → host | INTACT | covered from `sendSealedHostAiInferenceRequest` onwards |
| Internal relay (sealed RPC) | INTACT; AT RISK | R5; nginx `client_max_body_size` for ~8 MiB capsules UNVERIFIED; KEM rotation overwrites old seeds (`hybridKeyStore.ts:18-21,295-310`) |
| Direct LAN | off by design | f9677ac7 |
| WebRTC P2P | UNVERIFIED (functional); does not depend on the changed keys | signalling unsigned and plain; the unified sealed signal sits behind a flag that is off by default (`unifiedServiceRpcRelayFlags.ts:3,30`) |

Not verified: whether the handshake pipeline ever runs on the vault handle (`main.ts:3340-3360`). If it did, seeds and pins would sit where Host AI, which reads the ledger only (`dbAccess.ts`), cannot see them.

### 3.3 `a736151c` and the remaining own-relay mode (finding R8)

**Can anything still reach `relay_mode='remote'`?**

| Path | Reaches it? | Evidence |
|---|---|---|
| Desktop UI | no: there is no `window.relay` caller in `apps/*/src`, and the wizard had no importer even at 354a3a1a | grep |
| Extension | no | grep |
| Local HTTP API | no route writes `p2p_config` | route diff |
| Dev session tooling | no: it always writes `local` | `EM/p2p/pendingP2pConfig.ts:38-44` |
| Renderer devtools, or any page with the preload | **yes**, via `window.relay.activate(...)` | `EM/preload.ts:1197-1203` → `main.ts:5413` |
| **A stored row from an older build** | **yes**: `readStoredP2PConfig` keeps `remote` and `coordination_enabled=0` as stored, and nothing resets them | `EM/p2p/p2pConfig.ts:83-87` |

Whether any real account has such a row is UNVERIFIED.

**What happens when the mode is active.** `use_coordination` is false (`p2pConfig.ts:87`). Then:

1. **Inbound delivery stops.** The coordination WebSocket never starts (`main.ts:12115`; `coordinationWs.ts:763-764`).
2. **Every outbound capsule fails** permanently with `CONFIG_PERMANENT`. The message, "direct-LAN P2P ingest is retired", names the wrong cause (`outboundQueue.ts:1006-1013,410-447`).
3. **Pull, ack and device registration run once per start** against an API that no server serves since `a736151c`. The result is a 404 or a network error (`relayPull.ts:135-139`; `main.ts:12092-12100`).
4. **Silent case.** If the pull URL or the secret is missing, `pullFromRelay` returns without any health update (`relayPull.ts:101-105`). The badge then shows a green "Relay active" (`P2PStatusBadge.tsx:166-189`), and the handshake detail shows "Active — last sync OK" (`HandshakeWorkspace.tsx:545-552`), while nothing is delivered.
5. **Registration posts to the own relay and fails.** An external initiate's failure goes to the console only (`relaySync.ts:170-223`; `ipc.ts:1493-1501`).
6. **Internal initiate fails visibly** with `coordination_not_configured` (`resolvePairingCode.ts:58-60`).
7. **Accept tells the user to "turn on coordination in Settings"**, but no UI writes that setting (`ipc.ts:2636-2641`). The user has no way out.
8. **Sealed RPC and Host AI are off** (`E_INGESTION_POLL_RELAY_UNAVAILABLE`, `relaySend.ts:48-53`).
9. **New offerings declare `storage_place: 'own_relay'`** (`privacyOffering.ts:158`).

**Attack surface (R8b).**
- `relay:getSecret` returns the plaintext `relay_auth_secret` to the renderer (`main.ts:5448-5457`).
- `relay:activate` lets any page with the preload turn coordination off (`main.ts:5413`).
- `relay:acceptCertFingerprint` stores a value that nothing reads (`main.ts:5518-5525`; `handshake/db.ts:261`).

Not changed, as instructed.

---

## Part 4: existing data

Before the range, every desktop database was plain on disk (Part 1.2). The design chose "no users, no migration": a plain file is set aside, not converted (`EM/db/sqlite.ts:5-10,92-104`).

| Record | Outcome | User told? | Evidence |
|---|---|---|---|
| Ledger, orchestrator, wrc-security, connect-offers (plain) | renamed `*.plaintext-<ts>.bak`, kept with no time limit; a new empty DB is created | **log line only** (R20) | `sqlite.ts:92-104`; `ledger.ts:185,194`; `orchestrator-db/db.ts:80-81` |
| Old plain connect-offers.db | renamed `.nokey-*.bak` (wrong label) | log only | `formationPipeline.ts:112-115` |
| Vault (plain) | refused and left in place (`ERR_VAULT_PLAIN_FILE`) | yes | `vault/db.ts:102-121`; `vaultKindsUI.ts:38,271,300` |
| Pre-v4 handshakes | gone with the ledger. In an encrypted dev DB they are listed, but every operation fails closed (`NO_V4_KEYS`, `PEER_KEYS_NOT_PINNED`, `HANDSHAKE_V4_REQUIRED`) | accept: yes; others: error code only, no "re-pair" banner (R14) | `ipc.ts:609,1928`; `receiveBeapV3.ts:137` |
| p2p_config, audit log, evidence chain | set aside with the ledger; relay settings fall back to defaults | log only | `ledger.ts:178-195` |
| Stored Host AI selection | cleared with the real reason | yes | `wrChatStoredHostSelection.ts:93-107` |
| Queued outbound capsules | in the set-aside ledger; in a dev DB they fail as `PAYLOAD_PERMANENT` | queue status (UI UNVERIFIED) | `outboundQueue.ts:226-227,412-424` |
| Old inbox rows and packages | sealed rows stay readable; legacy qBEAP retries fail (keys gone) | quarantine or held | `beapEmailIngestion.ts:1621-1830` |
| Old attachment keys / credentials | plain refused | error / "connect again" | `attachmentBlobCrypto.ts:54-66`; `secure-storage.ts:56-60` |
| Key-format-1 vaults | still open | n/a | `vault/service.ts:335-347` |
| Extension `beap_x25519_device_keypair`, `beap_mlkem768_secret_v1::*` | never deleted (plain private key in `chrome.storage.local`) | no (R21) | `x25519KeyAgreement.ts:62-85`; `mlkemHandshakeStorage.ts:10-30` |
| **Relay** SQLite (D-A migration) | e-mail columns dropped; registry rows and capsules holding a raw address deleted; token cache dropped | ops output | `CS/src/store.ts` migrations |
| **Relay** dev PostgreSQL volumes | must be recreated (0001 amended; the checksum check refuses the old one) | refused at start | `CS/src/pgMigrations.ts` |

---

## Part 5: tests

### 5.1 Features in the range with no test through a real relay, real keys and a real v4 handshake

Tests that do run that way, and pass:
- `v4.twoParty.rig` (5), `pairingActivation.rig` (2), `qbeapTransports.rig` (2), `revokeRepair.rig` (1);
- `hostAiSealedRpc.e2e.rig` (2), `beapV3.receive.e2e` (6).

Features with no such test:
- the internal (same-principal) handshake initiate → accept over the relay;
- UI send gates (R1, R3) and clone to sandbox (R2);
- receiver verification after a relay restart;
- the PostgreSQL store with the app (the app rig harness is SQLite only, `rig/coordinationRelayHarness.ts:59-60`);
- wire-contract mismatch handling in the app (R18);
- sealed RPC for the ingestion poll trigger and sandbox mail delivery;
- replay protection across a ledger reopen (R5);
- the real encrypted ledger (`openLedger`, frozen at v74) (R22);
- privacy block verification on receipt (no rig test mentions privacy).

### 5.2 The failing tests

| Run | Failing | Against the pre-change baseline |
|---|---|---|
| Clean checkout of `7c4c1847` (`C:\dev\wrv`) | 135 | new 0, gone 3, unchanged 135 |
| Working tree at `4c635c6a` (D-A, D-B) | 128 failing tests, 92 failed suites (baseline 131 / 95) | new 1, gone 4 |

- **The one new entry is a load timeout, not a regression:** `EM/email/__tests__/b4P2PRelayMigration.test.ts › §1.1 valid pBEAP … (outcome: inbox)`. It timed out at 5.8 s in the full run. Run alone it passes, twice: 11/11.
- **Gone:**
  - the two `packages/relay-server` sandboxEgressGuard tests (package removed);
  - `userDataBootstrapPersistence › deleteAccount …`;
  - `hardware-capability › Intel generation`.

  The last two are timing tests.
- **The baseline is not committed.** The comparison uses a measurement taken before the first relay change (`scratchpad/baseline/workspace.json`). A run taken one minute before `354a3a1a` shows that all 135 entries already failed then: 128 with an identical message, and 7 with an explained difference.

Failing tests grouped by cause:

| Group | Cause | Count | Hides changed code? |
|---|---|---|---|
| G1 | import cycle `listInferenceTargets` ↔ `p2pEndpointRepair` | 5 suites (~50 tests not run) | **yes**: decider matrix; the `wire_contract_mismatch` branch has no test |
| G2 | `crypto` mock lacks `createHash` | 1 suite (10) | **yes**: Host AI routing regression (edited in 904aa24a, never ran) |
| G3 | `p2pConfig` mock lacks `isP2pPublishedHostLoopback` | 16 | **yes**: `p2pSignalRelayPost.ts` (ec29981a log redaction) has no running test |
| G4 | `handshake/db` mock drift | 1 | no |
| G5 | sandbox egress cap and rate set only in the package vitest config | 2 | **yes**: the context_sync 429 throttle after the v4 rewrite |
| G6a/b/c | retired direct LAN, legacy HTTP lane, plain-HTTP service POST | 36 | partly |
| G7 | pair-eligibility fixtures lack device ids | 6 | no |
| G8 | `gateway` mock lacks `getAccountConfig` | 7 | no |
| G9 | sealed-storage harness drift | 12 | partly (`messageRouter.ts` b75bc862) |
| G10 | `process.resourcesPath` is read-only under Electron | 12 | no |
| G11 | backoff tests drive the retired direct peer HTTP path | 9 | partly (retry and wire refusal) |
| G12 | copy and branding drift | 10 | no |
| G13 | extension session-import path | 7 | no |
| G14 | API drift | 9 | no |
| G15 | 5 s timeouts | 2 | partly |

---

## Part 6: result

### 6.1 Ranked findings

| # | Verdict | Finding | Evidence | Smallest fix | Fix risk |
|---|---|---|---|---|---|
| R1 | **BROKEN** | No UI can send a qBEAP to a v4 handshake: compose, reply, bulk, redirect, inline composer, inbox reply. The UI gate reads legacy peer keys that v4 never writes. | `EXT/handshake/rpcTypes.ts:137-141,150-164`; `RecipientHandshakeSelect.tsx:79-84`; `R/components/BeapInlineComposer.tsx:643-652`; `BeapRedirectDialog.tsx:132-136,151`; `EmailInboxView.tsx:1509`; main checks pins only (`composeAndSend.ts:161-164`) | A non-secret `beap_send_ready` flag (local hybrid keys plus `peer_kem_kid` pinned) in `toHandshakeView` (`handshakeView.ts:43`); the UI gate reads it | Low: main still fails closed |
| R2 | **BROKEN** | Clone to sandbox: no v4 sandbox is ever "keyed". | `EM/handshake/internalSandboxesApi.ts:197-201`; `beapInboxClonePrepare.ts:606,628,659,669`; `R/lib/beapInboxCloneToSandbox.ts:154`; `useInternalSandboxesList.ts:155` | Base `sandbox_keying_complete` on the v4 pins; drop the `local_x25519` check | Low to medium |
| R3 | **BROKEN** | pBEAP cannot be sent from any UI (`PBEAP_SIGNER_UNAVAILABLE`). A stale private selection can sign a public message with a handshake key. | `BeapPackageBuilder.ts:1178-1184`; `useBeapDraftActions.ts:171-173` | Hide public mode until publisher keys exist (step 13), or add an explicit signer picker | Low |
| R4 | **BROKEN** (while mail is parked) | Extension reply and bulk send are hard-wired to e-mail delivery. | `useReplyComposer.ts:498`; `useBulkSend.ts:149`; `main.ts:5766-5770` | Use `p2p` when the handshake has an endpoint | Low |
| R5 | AT RISK (security) | The sealed RPC v3 replay table is dropped on every ledger open. Replay protection lasts one session, not "persistent". | `EM/handshake/ledgerHygiene.ts:33-41,125-167`; `ledger.ts:234`; `sealedServiceRpc.ts:55-59,232-245` | Add `'service_rpc_replay'` to `LEDGER_NATIVE_TABLES` | Very low |
| R6 | AT RISK (paid gate) | Clone entitlement bypass: the receiver treats `inner.inbox_response_path.sandbox_clone` as a clone, while the relay gates only on the signed `header.purpose`. | `beapEmailIngestion.ts:1283-1284`; `CS/src/server.ts:1142-1146`; `composeAndSend.ts:175,178` | The receiver trusts `purpose` only | Low |
| R7 | AT RISK (pre-existing, relay) | Any authenticated caller who knows a handshake id can overwrite a side that holds an account id with its own sub ("new value wins"; only the issuer is checked). D-A protects fingerprint sides only. | `CS/src/handshakeRegistry.ts` `resolveRegisteredSide`; `CS/src/server.ts` `/beap/register-handshake` | Refuse replacing an account-id side unless the caller is that account | Medium: an internal re-pair path may rely on it (UNVERIFIED) |
| R8 | AT RISK (BROKEN for any account with the row) | Own-relay mode is a dead end: inbound stops, outbound fails with a misleading message, a green badge in one silent case, and an accept hint pointing at a setting that does not exist. | Part 3.3 | Read `remote` as `local` in `p2pConfig.ts:83`, then delete the `relay:*` handlers, `window.relay`, `relayPull.ts` and the remote branch of `relaySync.ts` | Low |
| R8b | AT RISK (attack surface) | `window.relay` stays exposed: `relay:getSecret` returns a plaintext secret; `relay:activate` turns coordination off from any preload page. | `EM/main.ts:5413,5448-5457`; `EM/preload.ts:1188-1213` | Same change as R8 | Low |
| R9 | AT RISK | Pre-v3 BEAP is still accepted by the relay and the desktop. Old pBEAP is stored as `unverified_public`. A flat legacy handshake capsule imported for a known handshake becomes an inbox row without verification. | `packages/ingestion-core/src/validator.ts:827-829`; `beapEmailIngestion.ts:1310-1365`; `importPackage.ts:25-28` | Quarantine everything that is not v3 (`BEAP_V3_REQUIRED`) | Legacy in-flight packages go to quarantine |
| R10 | AT RISK (D-A) | A relay registration refusal is shown only as "HTTP 403". The typed `email_route_mismatch` / `email_not_verified` are not named. Since D-A, an acceptor whose verified address differs from the address the initiator typed (an alias, or a forwarded file) is refused when taking over the side. | `EM/p2p/relaySync.ts:134-135`; `EM/handshake/ipc.ts:2466-2477` | Read `error` from the 403 body and map the two reasons to text | Low |
| R11 | AT RISK | A vault opened without a password (standard vault at sign-in, `vault.openStandard`, `vault.unlockWithRecoveryKey`) skips `completePendingContextSyncs`, `processOutboundQueue` and `retryPendingInboxPlaceholders`. | `EM/main.ts:462-474,3447,5206-5216,6180` | Call the same after-open routine from those paths | Low |
| R12 | AT RISK | An unversioned relay counts as contract v1, but a pre-range relay is not v1: it allows `sealed_service_rpc_v1` and routes by the flat `handshake_id`. A new app against an old relay gets 400/403 instead of "relay must be updated". | `packages/ingestion-core/src/relayWireContract.ts` (`undefined` → supported) | Treat "no version" as unsupported once production `/health` reports a version | Medium: refuses every relay older than df9b79f9 |
| R13 | AT RISK | D8 is not built: no fingerprint or SAS in any UI. Host↔Sandbox pins rest on the relay and a 6-digit code. | `grep sig_kid R/ EXT/` is empty | Show the `sig_kid` fingerprint, then SAS | None (additive) |
| R14 | AT RISK | Legacy (pre-v4) ACTIVE handshakes are half dead, and nothing tells the user to re-pair. The panel flags v4 rows, not legacy rows. | `composeAndSend.ts:132-135`; `HandshakeManagementPanel.tsx:362` | A "needs re-pairing" flag for rows without `peer_sig_kid` | Low |
| R15 | AT RISK (pre-existing) | Relay pull never dispatches `sealed_service_rpc`; only the WebSocket push does. | `EM/p2p/coordinationWs.ts:1100-1101`; `EM/p2p/relayPull.ts` | Route it to `tryHandleSealedServiceRpcRelayCapsule` | Low |
| R16 | AT RISK | A key-rotation refresh is committed when it is queued. If it is lost, the peers fall out of step for good. | `EM/handshake/ipc.ts:2779-2792` | Commit only on relay 2xx | Medium |
| R17 | AT RISK | A lost or foreign ledger key is reported as "vault locked", and new handshakes land on the vault handle. | `ledger.ts:174-209`; `dbAccess.ts:13-17`; `main.ts:3340-3359` | Typed `LEDGER_KEY_UNAVAILABLE` | Low |
| R18 | test gap | The wire-contract refusal paths in the app have no test (`p2pTransport.ts`, `relaySync.ts:59-60`, `ipc.ts:1497-1499`, decider `wire_contract_mismatch`). | `p2p/__tests__/relayWireContractState.test.ts` only | One test per refusal site | None |
| R19 | test gap | G3: `p2pSignalRelayPost.ts` (log redaction, security-relevant) has no running test. G1/G2: 6 Host AI suites never load. G5: the context_sync throttle is untested. | Part 5.2 | Mock export; leaf module for the invalidator registry; size from the exported constants | None / low |
| R20 | AT RISK | Plain copies of old DBs are kept forever with a log line only; connect-offers is labelled "nokey"; wrc-security is not set aside when `orchestrator.key` is regenerated. | `sqlite.ts:92-104`; `formationPipeline.ts:112-115`; `wrcSecurityDb.ts:227-235` | One-time notice; check plain before `nokey`; set aside together | Low |
| R21 | AT RISK (minor) | Extension keeps a plain X25519 private key and ML-KEM secrets in `chrome.storage.local`. | `x25519KeyAgreement.ts:62-85`; `mlkemHandshakeStorage.ts:10-30` | Remove both prefixes in the existing one-time cleanup (`background.ts:428-436`) | Trivial |
| R22 | test gap | No test opens the real encrypted ledger frozen at v74; no same-principal v4 test; legacy fixtures hide R2. | `v4RigHelpers.ts:13,32-34`; no `openLedger(` in tests | One rig on `openEncrypted` with `freezeAtVersion:74` | None |
| R23 | AT RISK (docs, ops) | Local relay docs omit `COORD_DB_KEY_FILE`; `DB-KEY-BACKUP.md` step 4 is wrong for standard vaults; relay Dockerfile not digest-pinned and installs with `--no-frozen-lockfile`. | `docs/TESTS_AND_LOCAL_SERVERS.md:44,51,69`; `docs/DB-KEY-BACKUP.md:59`; `CS/Dockerfile` | Doc lines; pin the base image | None |
| R24 | noise | Misleading legacy logs on every v4 row; step issues kept in memory only; import UI says "imported" for a quarantined package; extension calls a removed ECDH stub. | `enforcement.ts:1156-1164`; `vault/rpc.ts:117-128`; `handshakeStepIssues.ts:31-37`; `BeapMessageImportZone.tsx:80-84`; `x25519KeyAgreement.ts:92-98` | Delete or switch to pins; persist issues; check `quarantined` | Very low |
| R25 | root cause | The legacy key fields were not removed from `HandshakeRecord`, so stale readers still compile. | `EM/handshake/types.ts:398` | Remove them; tsc then lists every reader (~25 files) | Compile-time only |

### 6.2 Manual two-device checklist

Regenerated on 2026-12-12 for the decided layout. It replaces the earlier checklist (relay
`4c635c6a`, wire contract 3, a relay chosen by `WRDESK_RELAY_STORE`).

Setup:
- The relay runs on the mail-out host and is installed by `scripts/ops/hostctl` (relay role). The database
  primary is on the same host. The relay is built from commit
  `3f2689ec07e3bcd6e84055c37bfc6a8dd5b54da7` (wire contract 5) and reached at
  `https://relay.optirando.com`. There is no LAN relay, sandbox relay or test environment.
- **The checklist can only run once the relay role of hostctl is built and the switch is done.**
  Built so far: step 1 (check) and step 2 (packages, etcd). Not built: the data volume, the
  database, the relay unit, and switch/way back.
- Two machines, A and B. Both are built from `3f2689ec` or a later commit that changes nothing
  under `apps/`. For the internal steps both are signed in to the same account; for the
  cross-company steps B uses a second account.
- On each device, check that the relay setting is `https://relay.optirando.com`. An address
  left behind by `session:configure-remote` is the wrong relay.
- Logs to watch: the app main log on both devices, and the relay unit's journal on mail-out.
- At `3f2689ec`, no surface can send a qBEAP or pBEAP message (R1, R3). The steps below use what
  does send over the relay: pairing, accept, context sync, Host AI, revoke.

| # | Step | Expected | Log markers |
|---|---|---|---|
| 0 | Before the switch, against the old relay: keep A and B online until the old relay's `/health` shows `pending_capsules: 0`. | Nothing is pending when the store changes | — |
| 1 | `curl -sS https://relay.optirando.com/health` | 200. `build.commit` is `3f2689ec07e3…`, `wire_contract_version` is 5. `database.role` is `primary` and `schema_version` equals `schema_expected`. `database.backup.note` reads "no backup repository configured". `storage_encrypted` is true. | — |
| 2 | Restart the app on A and on B. | WebSocket open; the pairing code shows as registered in Settings | `[RELAY_WS_LIFECYCLE] connect_begin`; `[RELAY-WIRE] relay wire_contract_version=5 … supported=true`; no close with 4400 |
| 3 | Open `wss://relay.optirando.com/beap/ws?token=x` with any client. | Closed with 4400 `token_in_url_refused` | the token appears in no relay log line |
| 4 | Internal pairing (new handshake): A shows its pairing code; B initiates "send to my device" with it. | ACTIVE on both within a minute; context sync done | `[HANDSHAKE] Internal initiate relay push`; `[HANDSHAKE] Relay registration succeeded`; relay `[RELAY_IDENTITY] register_handshake`, `[RELAY-QUEUE] push_live` |
| 5 | Same as 4, with a wrong pairing code. | Refused before sending, with a visible reason | `PAIRING_CODE_UNRESOLVED` |
| 6 | Host AI on the handshake from step 4: sandbox B asks host A. | The answer arrives | `[HOST_AI_ROUTE_SELECT]`, `[SEALED_RPC_OUT]` |
| 7 | Host AI on an internal handshake made before the switch, with llama.cpp running on host A and at least one model installed. Restart A first. | A's capability advertisement gets 403, A registers the handshake again, and B's request is answered. Without a model on A nothing registers again: B's request fails with `E_INGESTION_POLL_AUTH`. Pair again in that case. | `[HOST_AI_HOST_BEAP_AD_PUBLISH]`; relay `[P2P_SIGNAL] rejected … sender_unauthorized`, then `[RELAY_IDENTITY] register_handshake` |
| 8 | Cross-company (new handshake): A exports a handshake file to B's verified address; B imports it and accepts. | ACTIVE; B's side holds B's account id | relay `[RELAY_IDENTITY] register_handshake` shows `efp…` or a redacted address, never the address |
| 9 | Same as 8, with B signed in under a different verified address. | Accept refused; the UI says only "HTTP 403" (R10) | relay 403 `email_route_mismatch` |
| 10 | Offline delivery: B creates an invitation file for A and quits the app. A imports it and accepts. Then B starts. | The accept and the context sync are delivered once to B after it starts, then acknowledged; ACTIVE on B | relay `[RELAY-QUEUE] stored_offline`, then `delivered_queued`; B `relay_ack_sent` |
| 11 | As 10, but restart the relay on mail-out (`systemctl restart` of the relay unit) while the capsule is pending; then start B. | Delivered after the restart, verified by B | as 10 |
| 12 | Revoke on A, on the handshake from step 8. | B shows revoked. The relay removes the registration when the revoke is stored; any later send or registration on that handshake gets 403 `handshake_closed`, reason `revoked` | `[INGESTION] Handshake rejected` for later capsules; relay 403 `handshake_closed` |
| 13 | Stop the relay unit on mail-out for 2 minutes (an outage for everyone on the relay). | Relay badge red, outbound queue holds, drains once after the start | `[RELAY_WS_LIFECYCLE] close`; the queue drains |
| 14 | Known broken at `3f2689ec`; confirm they are unchanged: qBEAP send (R1), clone to sandbox (R2), pBEAP (R3), sealed-RPC replay after a host restart (R5), refresh with key rotation under network loss (R16), deferred context sync after a vault reopen (R11). | As described in 6.1 | — |
| 15 | Way back, once it is built and decided (hostctl, relay role): switch back, restart A and B, repeat step 2 against the old relay. | Both apps report the old relay's version with `supported=true`. Registrations come back as in step 7, or by pairing again. | `[RELAY-WIRE] relay wire_contract_version=<old>` |

Not in a manual session: invitations closing after 30 days, renewal by the initiator, a party's
values for the other side being ignored, and closed ids kept for 730 days. These are covered by
`packages/coordination-service/__tests__/contract/handshakeRegistration.contract.test.ts` on both
stores. The app has no renew action yet.

### 6.3 Proposed minimal end-to-end tests for pre-commit

All of these use a real relay (the rig harness), real hybrid keys and a real v4 handshake. Each one is a single file.

1. **`beapUiGate.v4.rig.test.ts`:** after a real v4 handshake, the view-level send flag is true, and `prepareComposeParams` → `beap.composeAndSend` delivers. This closes R1 and its regression.
2. **`cloneToSandbox.v4.rig.test.ts`:** an internal Host/Sandbox v4 pair; `sandbox_keying_complete` is true; the clone arrives with `purpose: sandbox_clone`. A clone sent with `purpose: message` is not treated as a clone (R2, R6).
3. **`sealedRpcReplay.ledger.test.ts`:** open the real ledger, receive an envelope, close and reopen the ledger, replay the same envelope: refused (R5).
4. **`relayPg.app.rig.test.ts`:** the existing `v4.twoParty` rig run against `COORD_STORE=postgres` (R22, 5.1).
5. **`wireContractRefusal.test.ts`:** set `recordRelayWireContract(4, …)` and assert the typed refusal at each site: send, register and Host AI decider (R18).
6. **`registrationRefusal.rig.test.ts`:** a real relay answers 403 `email_route_mismatch`; the app records a step issue that names the reason (R10).
7. **`wsTokenHeader.rig.test.ts`:** `coordinationWs` connects with the header, and the URL it opens contains no token (guard for D-B).

### 6.4 Open questions for the author

1. **Delete on acknowledgement (schema decision):** not built.
   - The contract pins `beap_ingest_ack` after the ACK, and that path needs the capsule's route (`forwardIngestAck` → `getCapsuleRelayRoute`).
   - Options:
     - (a) keep a content-free route stub for one hour;
     - (b) accept the change and edit the contract test (the app already sends the ingest ack before the ACK);
     - (c) keep today's removal one hour after the ACK.
2. **R7:** should a side that holds an account id ever be replaceable, for example on re-pairing a reinstalled device?
3. **R12:** which relay build runs in production today? This decides whether "unversioned" can be refused.
4. **R8:** is there any account with `relay_mode='remote'` stored? If not, the code can be deleted without a migration.
5. **R9:** may pre-v3 BEAP be quarantined now, or are legacy handshakes still in use anywhere?
6. **R10:** the alias case. Should an acceptor be able to accept with a different verified address of the same account?
7. **Q4 and Q7 of the metadata proposal** (pairing-code retention; the period for connections between companies, now 30 days after last use) are still open.
8. **Not verified:**
   - whether the handshake pipeline can run on the vault handle;
   - the nginx body size for ~8 MiB sealed RPC capsules;
   - where public offerings are created.
