# Host AI end-to-end chain (sandbox uses host GPU) — analysis 2026-12-12

Analysis only. No code, config, build or git change was made. This file is the only write; it is uncommitted.

Paths are relative to `C:\dev\optirando\code\` unless noted. Abbreviations:

- `EM` = `apps/electron-vite-project/electron/main`
- `EXT` = `apps/extension-chromium/src`
- `CS` = `packages/coordination-service/src`
- `IC` = `packages/ingestion-core/src`

Markers:

- **CONFIRMED BY CODE**: read in source at the line given.
- **UNVERIFIED**: could not be settled from the repository.

Method: I read the core claims (Parts C, D, G) myself. Three read-only sub-agents traced the per-surface chains, the relay, and the pairing state. Their key claims were re-checked at the cited lines before inclusion.

---

## Verdict (short)

**At HEAD (f9677ac7), Host AI from the sandbox cannot work over the relay on any handshake formed by build ≥ 2026-12-06. CONFIRMED BY CODE.**

The cause is a writer/reader split left by the post-quantum migration:

- The v4 handshake pins the peer's keys in new columns: `peer_kem_keys`, `peer_sig_keys`.
- It never writes `peer_x25519_public_key_b64`, and cannot: a v4 capsule carrying that field is refused.
- Host AI sealing (sealed service RPC v2) still reads only `peer_x25519_public_key_b64`, together with the device X25519 key.
- Its replacement, "sealed RPC v3", was planned as step 11. The work stopped after step 10.

The relay is not the blocker for inference. It never verifies signatures and carries the classical envelope unchanged. Relay deployment is a separate risk: the deploy script defaults to a pre-post-quantum branch.

---

## Part A — What happened yesterday

### A1. Repository state

| Item | Value |
|---|---|
| Git root | `C:\dev\optirando` (the order's `C:\dev\optirando\code` is a subfolder) |
| Branch | `main` |
| HEAD | `f9677ac7c8e0cbf422b70970529d70bb55c0efec` ("host-ai: the plain-HTTP direct LAN path between devices is always off") |
| `origin/main` | `adcdefc5` (local ref; `git fetch --dry-run` reported nothing new) |
| HEAD == origin tip? | **No.** main is 3 commits ahead and not pushed: `676fe4eb`, `5aeeeb40`, `f9677ac7` |
| Uncommitted | only untracked `docs/architecture/MAIL_PIVOT_ANALYSIS.md` (dated 2026-12-06; mail pivot, not Host AI). No modified tracked files. |

### A2. Commits since 2026-12-10

42 commits, all on 2026-12-11 / 12 (`git log --since=2026-12-10 --name-status`). Classification:

| Commit | Time (CET) | Subject (short) | Class |
|---|---|---|---|
| f9677ac7 | 12-12 00:07 | plain-HTTP direct LAN path always off (23 files: `inferenceEndpointPolicy.ts` new, `sandboxHostAiOllamaDirectCandidate.ts`, `hostAiOllamaDirectAdvertisement.ts`, `aiProviders.ts`, `EXT/lib/inferenceSubmitRouting.ts` …) | host AI |
| 5aeeeb40 | 12-11 23:56 | WR Chat: validate stored Host AI selection against active handshakes (`EXT/lib/wrChatStoredHostSelection.ts` new, `sidepanel.tsx`, `popup-chat.tsx`, `handshakeAvailableModelsCompute.ts`) | host AI / UI |
| 676fe4eb | 12-11 23:56 | a failed direct request disables only the direct lane (`listInferenceTargets.ts`) | host AI |
| adcdefc5 | 12-11 23:06 | relay image: copy `scripts/install-sqlite-ciphers.cjs` (`packages/coordination-service/Dockerfile`) | relay |
| 0b436f32, c4301219, 8417782f, f5bdc1ab, e7ed63c0, 450da6f4 | | build stamps 014–020 | other |
| 892b6311 | 12-11 09:14 | unpack the encrypted SQLite driver | other (build) |
| 1ad5564e | 12-11 22:45 | internal handshakes send through the relay, not as a file (`EXT/handshake/deliveryMode.ts`, `SendHandshakeDelivery.tsx`) | handshake / UI |
| c6686654 | 21:55 | repair double-encoded text in `background.ts` | other |
| fe8efaa3 | 21:54 | desktop approval state instead of failing silently | UI |
| f6f0617a | 21:50 | local API approval prompt | other (local API) |
| 66d41e91, ea5f46c9, 17480d8b, d04141b8, ee7bddef | 20:13–20:30 | handshake privacy block by kind, editor, UI | handshake / UI |
| da217a64 | 19:50 | G1: an established handshake never lapses by time (`enforcement.ts`, `ingressAdmission.ts`) | handshake |
| 92baecb5 | 19:49 | F: no handshake step ends in a console line only | handshake |
| 4b1d4f5b | 19:42 | E: "Waiting for vault unlock" | handshake / UI |
| b459d6e3 | 19:40 | D: pairing code registration status | handshake |
| 833e9437 | 19:36 | C: pairing-code resolution fails closed | handshake |
| 06ec7d07 | 19:34 | B: relay delivery result for internal sends | handshake |
| 13827642 | 19:32 | A: accept checks the pairing code itself | handshake |
| 370e8b7f | 19:56 | test alignment | other |
| a7c47724, 256d56be | 15:17–15:19 | park external mail | other |
| 272629a7, adc34fa6, b0308ced, 11b9b0d3, 75207ce6, fe7a40eb, 0b91f9b0, ec29981a, 3c20a116, 5a41d668 | 12:00–14:22 | vault UX, at-rest key handling, log redaction (`ec29981a` touches Host AI log lines only) | crypto (at rest) / vault / UI |
| b555ebc0, 8df91788 | 11:47–12:04 | branding / app id | other |

**No relay source change since 2026-12-06.** `git log -- code/packages/coordination-service` shows only adcdefc5, which changes the Dockerfile.

### A3. Uncommitted changes

None to tracked files. One untracked document, not Host AI related.

### A4. Did anything address the two error messages?

**"No Host is paired for this account": yes, one cause of it.** Commit `5aeeeb40`. Its message reads:

> "The sidebar WR Chat kept a stored Host AI id whose handshake was no longer active; sending with it ended in ledger_assert_NO_ACTIVE_INTERNAL_HOST_HANDSHAKE … A Host id whose handshake is not listed is re-bound to the active handshake of the same Host device … or cleared with the real reason shown".

Code: `EXT/lib/wrChatStoredHostSelection.ts:47-60` (`checkStoredHostSelection`: keep if the stored `handshakeId` is listed, otherwise re-bind or clear). It is wired in `EXT/sidepanel.tsx:1306-1330`.

Limits of that fix:

- It covers the **side panel only**. The popup does not call it (`EXT/popup-chat.tsx:539-544` only clears an id missing from the list).
- It does not address the other NO_ACTIVE causes (C1).

**"peer_x25519_public_key_b64 missing on handshake record — cannot seal": no.**

- No commit since 2026-12-06 touches `EM/serviceRpc/sealedServiceRpc.ts`, the `peer_x25519_public_key_b64` writers in `EM/handshake/enforcement.ts`, or adds a v4 → sealed RPC key bridge.
- f9677ac7 changes only the direct LAN lane.
- 676fe4eb changes only the direct-lane failure handling.

**Consequence.** Re-binding a stale selection (5aeeeb40) moves the user from error 1 to error 2. The re-bound handshake is a v4 handshake, and on that handshake the seal always fails (Part C3).

---

## Part B — Chain map per surface

### B0. The shared sealed core

Every Host AI surface that reaches the host ends here.

**Request on the sandbox:**

1. `EM/internalInference/sandboxHostChat.ts:35` `runSandboxHostInferenceChat`.
   - Gates: `assertRecordForServiceRpc` (:66), `assertSandboxRequestToHost` (:85), `peerCoordinationDeviceId` (:90).
   - `responseFormat` (:41) is never forwarded.
2. `EM/internalInference/hostAiSealedInferenceRelaySend.ts:44` `sendSealedHostAiInferenceRequest`.
   - Host device from `deriveInternalHostAiPeerRoles` (:68-76).
   - Inner wire `host_ai_inference_request_v1` (:87-100).
   - Size cap (:103).
3. **Seal**: `sealServiceRpcPayloadAuthenticatedResolvingLocalKey` (`EM/serviceRpc/sealedServiceRpc.ts:437-443`) → `sealServiceRpcPayloadAuthenticated` (:348-421).
   - Peer key: `resolvePeerX25519PubForSeal(record)` → `record.peer_x25519_public_key_b64` (:160-178). **This is where error 2 comes from.**
   - Local static key: `record.local_x25519_private_key_b64`, otherwise the device key store `getDeviceX25519KeyPair` (:424-434).
4. Pending entry: `registerInternalInferenceRequest` (`hostAiSealedInferenceRelaySend.ts:121`), registered **before** the POST.
5. `sendSealedServiceRpcViaCoordinationRelay` (`EM/email/ingestionPollTrigger/relaySend.ts:57-116`).
   - Capsule `capsule_type: sealed_service_rpc_v1` (:31-47).
   - → `sendCapsuleViaCoordination` (`EM/handshake/p2pTransport.ts:575`) → `POST {coordination_url}/beap/capsule` (:583) with a Bearer OIDC token.
   - 200 = pushed live, 202 = queued (:717-736).

**Relay:** `CS/server.ts:696` `POST /beap/capsule`.

- OIDC; `isSenderAuthorized` (:755).
- Sandbox egress allowlist (:768-826).
- Type allowlist contains `sealed_service_rpc_v1` (:846).
- Same-principal device routing (:954-1011).
- Validator: `IC/validator.ts:50-59` (required classical envelope fields).
- Store (:1089), then WS push on `/beap/ws` (:1118-1128, :1219).

**Host receive:**

1. `EM/p2p/coordinationWs.ts:1078-1093` → `sealedServiceRpcRelayDispatch.ts:38-55` → `EM/internalInference/hostAiSealedInferenceRelayHandler.ts:55`.
2. Gates: `isHostMode` (:58), receiver id (:64).
3. Open: `openServiceRpcPayloadResolvingLocalKey` with `requireAuthenticated:true` (:73). The authenticated open **also** needs `peer_x25519_public_key_b64` (`sealedServiceRpc.ts:584-589`).
4. Then: replay claim (:85), ack, policy (:94), wire (:100), expiry (:109-127), role (:129-132).
5. llama-server: `runHostInternalInference` (`EM/internalInference/hostInferenceExecute.ts:93`) → `runInternalHostLocalLlmInference` (`EM/llm/internalHostInferenceLocal.ts:107`) → `inferenceFetch('host_local.chat', …/v1/chat/completions, stream:false)` (:149, loopback only).

**Response:** `sealAndSendInferenceOutcome` (`hostAiSealedInferenceRelayHandler.ts:216-241`) uses the **same** seal (:224) and the same relay POST (:235). The sandbox side runs the same steps in reverse:

1. WS → result handler `hostAiSealedInferenceRelayResultHandler.ts:42-122` (open :63, claim :75, ack :82).
2. → `resolveInternalInferenceByRequestId` (:115).
3. → `sandboxHostChat.ts:147-176` returns `{ok, output, model, provenance}`.

### B1. WR Chat, extension side panel

| Hop | Evidence |
|---|---|
| Model list | `EXT/sidepanel.tsx:1335` `electronRpc('llm.status')` → `EXT/rpc/electronRpc.ts:109-113` → background `ELECTRON_RPC` (`EXT/background.ts:3222`) → localhost → `apps/electron-vite-project/electron/main.ts:9807-9817` → `augmentOllamaStatusWithWrChatModels` (`EM/llm/handshakeAvailableModelsCompute.ts:326-347`) → `listSandboxHostInternalInferenceTargets` (`EM/internalInference/listInferenceTargets.ts:1654`) |
| Selection | ids `host-internal:<hid>:<model>` (`listInferenceTargets.ts:1188-1194`); `EXT/lib/wrChatModelsFromLlmStatus.ts:22-47`; stale check `sidepanel.tsx:1309-1325` → `wrChatStoredHostSelection.ts` |
| Send | `handleSendMessage` Host branch `sidepanel.tsx:4265-4319` (trigger variant :3656-3697) → `runWrChatHostInferenceForExtensionSurface` (`EXT/lib/wrChatHostInferenceShared.ts:206`) |
| Extension → Electron | `POST http://127.0.0.1:51248/api/llm/host-internal-completion` (`wrChatHostInferenceShared.ts:151-204`) |
| Main | `electron/main.ts:10347-10478` → `runSandboxHostInferenceChat` (:10463); failure returns `{ok:false, error, code}` (:10472) |
| Code → text | `EXT/lib/inferenceSubmitRouting.ts:76` (`NO_ACTIVE_INTERNAL_HOST_HANDSHAKE` → "No Host is paired…"); seal errors fall through as their raw message (:88-91) |
| Render | `appendHostAiAttributionLine` (`wrChatHostInferenceShared.ts:293`) → `setChatMessages` (`sidepanel.tsx:4313`) |

Divergence inside the side panel:

- `processScreenshotWithTrigger` (`sidepanel.tsx:1539`) has **no Host branch**. It posts the `host-internal:` id to `/api/llm/chat` (:1794).
  - That route returns 503 in persisted sandbox mode (`main.ts:10533-10539`).
  - On a ledger-only sandbox it runs **local** llama (`main.ts:10551-10580`).

### B2. WR Chat popup

- Model list: `EXT/popup-chat.tsx:524-536` (same chain as B1).
- Host branch: `EXT/ui/components/PopupChatView.tsx:1363-1433` (trigger variants :1818-1862, :2223-2233) → same `runWrChatHostInferenceForExtensionSurface` and HTTP POST as B1.
- **Divergence:** no `validateStoredHostSelection` call (`popup-chat.tsx:539-544`).

### B3. Orchestrator search bar (`HybridSearch`)

- Entry: `apps/electron-vite-project/src/components/HybridSearch.tsx:1694-1926`, chat mode only.
- **Own host resolution:**
  - `parseAnyHostInferenceModelId` (:1705)
  - `findHostInferenceTargetRowForChatSelection` (:1712-1714)
  - lane (:1727-1732)
  - gates: `beapReady` (:1745), `directP2pAvailable` (:1752), policy (:1759)
  - The policy probe `probeHostPolicy` goes over WebRTC/HTTP, not the relay (`src/hooks/useSandboxHostInference.ts:442-473`).
- Transport: `getRequestHostCompletion` (`EXT/lib/inferenceSubmitRouting.ts:135-173`) → `preload.ts:635` → IPC `internal-inference:requestCompletion` (`EM/internalInference/ipc.ts:251-286`) → `runSandboxHostInferenceChat`.
- Render: :1885-1908. Generic catch text at :1909-1919.

### B4. Other callers

| Caller | Path | Reaches host? |
|---|---|---|
| Dashboard WR Chat | `src/components/WRChatDashboardView.tsx:813` → `PopupChatView` dashboard branch (:1218) → IPC as B3 | yes (sealed core) |
| Custom modes / mode runs | `EXT/stores/activeCustomModeRuntime.ts:51-54` (model id only); `EXT/services/modeRunExecution.ts:168-284` (IPC, or HTTP `host-internal-completion` :271) | yes |
| Inbox AI (summarize, draft reply, analyze; Scam Watchdog is part of this prompt, `EM/email/scamWatchdog.ts:1-9`) | `EM/email/ipc.ts:4840-4985` → `resolveAiExecutionContextForLlm` (`EM/llm/resolveAiExecutionContext.ts:271-326`) → `inboxOllamaChatStreamSandbox.ts:380-419` or `inboxLlmChat.ts:317-351` | yes (sealed), but has its own handshake choice (`resolveAiExecutionContext.ts:69-232`, can switch to `beap[0]` of another handshake :298-299) |
| Handshake RAG / draft refine / non-host HybridSearch | `main.ts:4363+` → `EM/internalInference/chatWithContextRagOllamaGeneration.ts:118-196` → `resolveSandboxInferenceTarget` (:156) | **no.** The resolver can never return `cross_device` because the candidate gate always returns `undefined` (`EM/internalInference/sandboxHostAiOllamaDirectCandidate.ts:70-72`). The sealed call at :178-187 is unreachable, so it runs **local sandbox llama** (`resolveSandboxInferenceTarget.ts:297-311`) or reports unavailable |
| `chatDirect` (letter composer, template fill) | `main.ts:5067-5101` → `OllamaProvider` (`EM/handshake/aiProviders.ts:813-835`) | **no.** Local only; a stored `ollama_direct` LAN URL now throws `PlainHttpInferenceRefusedError` (`EM/llm/inferenceEndpointPolicy.ts:45-79`) |
| Embeddings | `chatWithContextRagOllamaGeneration.ts:213-256`; `orchestratorSandboxEmbedding.ts:20-28` | no (local, cross-device fails closed :250-255) |
| Extension `BEAP_GENERATE_DRAFT` | `EXT/background.ts:4614-4620` → `/api/llm/chat` | no (503 in sandbox mode) |

### B5. Shared vs divergent

**Shared:**

- One sink: `runSandboxHostInferenceChat`.
- One seal/open implementation for request and response. **No surface has its own sealing copy.**
- One relay sender and one WS dispatch.

**Separate copies of host resolution (flagged):**

1. `listInferenceTargets.ts` sealed rows (`:2194-2290`)
2. `resolveSandboxInferenceTarget.ts:120-133` ("first ACTIVE row" plus the always-off gate)
3. `resolveAiExecutionContext.ts:69-232`
4. `EXT/lib/wrChatStoredHostSelection.ts` / `wrChatSelectionHygiene.ts` (side panel only)
5. `HybridSearch.tsx:1705-1765`
6. `main.ts:10364-10428` (`isEffectiveSandboxSideForAiExecution`)
7. `EM/internalInference/sandboxHostUi.ts:147-175` (only when `listTargets` is absent)

**Non-relay paths that still exist** (none carries a prompt to the host in production):

- **WebRTC DataChannel inference handler on the host:** `p2pDcCapabilities.ts:1157/1165` → `p2pDcInference.ts:350-358`. It is DTLS, not a sealed capsule. The sandbox sender `sendHostInferenceRequestOverP2pDataChannel` has no production caller.
- **Plaintext `internal_inference_request` handler:** `p2pServiceDispatch.ts:98-248`. `tryHandleInternalServiceP2P` has no production caller (tests only).
- **Plain-HTTP control plane:** capabilities POST `transport/internalInferenceTransport.ts:1149` and policy GET `sandboxHostUi.ts:1279`. Both use raw `fetch`, not `inferenceFetch`. They carry no prompt and are used only when the decider does not choose `sealed_relay`. **UNVERIFIED** whether the host still answers them.
- **Former `ollama_direct` LAN lane:** closed (`sandboxHostAiOllamaDirectCandidate.ts:70-72`; `inferenceEndpointPolicy.ts`).

These are not a plaintext fallback for prompts, but they contradict the "sealed relay only" decision for control traffic.

---

## Part C — "Host is paired" and the missing peer key

### C1. Origin of both error strings

**"No Host is paired for this account"**

- Text: `EXT/lib/inferenceSubmitRouting.ts:76`, mapping `NO_ACTIVE_INTERNAL_HOST_HANDSHAKE`. The code is produced in Electron main. Conditions:
  1. **No ledger DB handle.** `getHandshakeDbForInternalInference()` returns null; both `catch {}` are silent (`EM/internalInference/dbAccess.ts:11-36`). A closed or locked ledger, or no SSO session, gives this. → `sandboxHostChat.ts:45-47`, `hostAiSealedInferenceRelaySend.ts:56-58`, `resolveSandboxInferenceTarget.ts:177-179`, `p2pInferenceSessionManager.ts:1050-1057`.
  2. **No row for that `handshake_id`.** `assertRecordForServiceRpc` `if (!r)` (`EM/internalInference/policy.ts:296-298`). This is the stale stored-selection case fixed in 5aeeeb40 for the side panel.
  3. **`internal_coordination_repair_needed` is true** (`policy.ts:299-301`). It is set by `finalizeInternalHandshakePersistence` whenever the identity is incomplete in ACCEPTED/ACTIVE, and is sticky (`EM/handshake/internalPersistence.ts:64-75`; agent finding, not re-read line by line).
  4. Empty handshake id (`hostAiPeerLivePresence.ts:271-272`, `resolveSandboxInferenceTarget.ts:174-175`).
  5. The host replied with that code over the HTTP control plane (`transport/internalInferenceTransport.ts:1164-1181`). This also writes a **persisted** `ledger_asymmetric` state (`listInferenceTargets.ts:2705-2706`; see C4).
- Every other ineligibility (REVOKED, not ACTIVE, roles) returns `POLICY_FORBIDDEN` instead (`policy.ts:302-304`).

**"peer_x25519_public_key_b64 missing on handshake record — cannot seal (no plaintext fallback)"**

- Source: `EM/serviceRpc/sealedServiceRpc.ts:160-170` (`E_SEALED_RPC_MISSING_PEER_X25519`). The single condition is that `record.peer_x25519_public_key_b64` is empty after trim.
- Callers: `sealServiceRpcPayload` (:288), `sealServiceRpcPayloadAuthenticated` (:357), `openAuthenticated` (:586-589, "needed to authenticate the sender"). It therefore fails:
  - the sandbox request seal (`hostAiSealedInferenceRelaySend.ts:107-115`, surfaced to UI via `sandboxHostChat.ts:131-140`);
  - the host open (`hostAiSealedInferenceRelayHandler.ts:73-77`, silent drop);
  - the host reply seal (:224-232, silent);
  - the sandbox result open (`hostAiSealedInferenceRelayResultHandler.ts:63-67`, silent);
  - the unified relay (`hostAiUnifiedServiceRpcRelay.ts:104`);
  - all email sandbox-delivery and ingestion-poll flows (`relaySend.ts:54`, `relayCapsuleHandler.ts:147/235`, `relayResultCapsuleHandler.ts:148`, `relayDeliveryHostHandler.ts:88/115`, `relayDelivery.ts:292`).

### C2. How the sandbox decides a host is paired and Host AI is available

**Pairing comes from the ledger only.** `isHostSandboxPairEligible` (`EM/internalInference/hostAiInternalPairingLedger.ts:15-30`) requires:

- ACTIVE
- `same_principal`
- both coordination device ids
- a host/sandbox role pair
- `internal_coordination_identity_complete`

Roles come from `deriveInternalHostAiPeerRoles` (`policy.ts:65-112`), matching `getInstanceId()` against the `*_coordination_device_id` and `*_device_role` columns. `peerCoordinationDeviceId` (`policy.ts:138-144`) still uses `local_role`, which is inconsistent.

**None of these checks looks at key material.** A v4 row passes pairing and listing, then fails at seal time (C3).

**Host advertisement:**

- *Publish:* `hostAiDirectBeapAdPublish.ts:287-419` → `postHostAiDirectBeapAdToCoordination` (`p2pSignalRelayPost.ts:801-910`).
  - It is plaintext JSON `POST /beap/p2p-signal` (:851), signal type `p2p_host_ai_direct_beap_ad`.
  - The sealed variant applies only with `WRDESK_UNIFIED_SERVICE_RPC_RELAY=1`, default off (`unifiedServiceRpcRelayFlags.ts:1-37`).
  - Backoff 2.8 s→30 s, at most 64 attempts (`hostAiDirectBeapAdPublish.ts:41-83`); TTL 300 s.
- *Relay:* `CS/server.ts:583-694`. Not stored: an offline recipient gets 202 and the signal is dropped (:688-693). Schema: `CS/p2pSignal.ts`.
- *Receipt and storage:* `p2pEndpointRepair.ts:861-997` → in-memory map `hostAdvertisedMvpDirectByHandshake` (:66, :953-958).
  - Live presence TTL 300 s (`hostAiPeerLivePresence.ts:17`).
  - Hydrated once per process from the ledger (`p2pEndpointRepair.ts:161-244`).
  - The GPU flag comes from `peekHostGpuInferenceAvailableFromRelay` (:144-149).
  - The ad can also rewrite `p2p_endpoint` through a full-row `updateHandshakeRecord` (:975-976).
- **The ad (Host GPU, model roster) needs no peer key; chat does.** That is why "Host GPU shown" can appear while every inference fails.

**`ensureHostAiP2pSession`** (`p2pSession/p2pInferenceSessionManager.ts:923-995`): WebRTC session manager. The sealed chat never uses it: "sealed path — no WebRTC session ensure" (`hostAiSealedInferenceRelaySend.ts:131-133`).

**Cached state:**

- Main, memory: ad map, seq map, presence, `webrtcListHostCapsCache` (`listInferenceTargets.ts:2674-2690`).
- Main, disk: `host-ai-pairing-state.json` (`hostAiPairingStateStore.ts:12`).
- Extension `localStorage`: `optimando-wr-chat-active-model` (`EXT/lib/wrChatExtensionModelPersistence.ts:48-71`).
- Extension module memory: `knownRows` / `staleReason` (`wrChatStoredHostSelection.ts:107-108`).

### C3. Where `peer_x25519_public_key_b64` is written — and why v4 leaves it empty

**Writers (all of them):**

- `EM/handshake/db.ts:2247-2283` INSERT, and `:2349-2392` full-row UPDATE (`:2372`). Both copy the value of the in-memory record.
- `EM/handshake/enforcement.ts`:
  - `:903` `buildInitiateRecord` → `peer_x25519_public_key_b64: senderX25519`
  - `:1014-1016` `buildAcceptRecord` (initiator row only; otherwise it keeps the existing value)
  - `:113-125` `forcePeerKeysFromAcceptCapsule` (UPDATE only if non-null)

**The source value** `senderX25519` is read only from a capsule field `sender_x25519_public_key_b64`: top level, `.capsule`, or `.payload` (`enforcement.ts:91-107`, `:429-451`).

**Why it is always null on v4. CONFIRMED BY CODE.**

1. Only v4 is accepted: `enforcement.ts:268-302` (non-v4 → `UNSUPPORTED_SCHEMA`, step `v4_required`).
2. `verifyInboundV4` requires every field of the validated view to equal the rebuild of the signed core (`EM/handshake/inboundV4.ts:61-73`).
3. The rebuild is "from the wire's core ONLY" (`EM/handshake/canonicalRebuild.ts:524-547`).
4. The core excludes `sender_x25519_public_key_b64` and `sender_mlkem768_public_key_b64` (`EM/handshake/coreV4.ts:44-55`, applied in `buildWireV4` :121).
5. The relay/ingestion validator refuses a core that contains them (`IC/handshakeV4.ts:164-176`: "core.${f} is not part of v4").
6. So `senderX25519` is always `null` and the column stays NULL.

**This applies to every completion path.** File import, "Send to my device" over the relay (1ad5564e only changes extension delivery UI), pairing code and accept all go through `processHandshakeCapsule`. **No path can fill it.** The question "which path can leave it empty" has the answer: all of them, since 2026-12-06.

**Commit bb7b4dc4** (Step 8b, 2026-12-06 22:31) removed the last sources: `ensureKeyAgreementKeys`, the accept X25519 preflight, `sender_x25519_public_key_b64` in the builder, and `safeKeyAgreement`. Its message says "local_x25519_* / local_mlkem768_* stay NULL on new records".

**Where v4 keeps the peer keys:** `peer_sig_kid`, `peer_sig_keys`, `peer_kem_kid`, `peer_kem_keys` on the `handshakes` row (`EM/handshake/peerKeyPins.ts:17-25`). They are pinned at `enforcement.ts:470` (initiate) and `:500` (accept). `peer_kem_keys` is JSON `{x25519, mlkem768}`, base64url (`packages/wr-crypto/src/kem.ts:54-57, 80-82`).

**Old rows:** 53f90c02 (2026-12-06) "a plain ledger file is set aside" and gave each account a new random ledger key. Rows from before v4 that still had `peer_x25519` are therefore most likely no longer in the open ledger. **UNVERIFIED** on the two machines.

A diagnostic already exists. When context_sync makes a v4 row ACTIVE, main logs `[HANDSHAKE] CRITICAL: Handshake ACTIVE but missing peer BEAP keys!` and continues (`enforcement.ts:1156-1164`).

### C4. What can overwrite or clear pairing state after a successful handshake

**Statements on `handshakes`:**

- Full-row `updateHandshakeRecord` (`db.ts:2349`). Callers: refresh, context_sync and revoke builders (`enforcement.ts:509-563`), `revocation.ts:56-62`, and the ad-driven endpoint repair (`p2pEndpointRepair.ts:975-976`). A stale in-memory snapshot rewrites every column, `peer_x25519` included. That is harmless now, because the column is NULL anyway.
- Pin updates: `peerKeyPins.ts:93, 113, 132, 140`. Rotation (5acfcc11) re-pins sig/KEM only.
- `ipc.ts:2367-2385` (acceptor device fields).
- `contextSyncEnqueue.ts:406` (`state='ACTIVE'`).
- `ledgerHygiene.ts:113` (nulls local private-key columns).
- DELETE `db.ts:2788`, only for REVOKED/EXPIRED/own PENDING.
- No auto-supersede on re-pair was found. **UNVERIFIED** for every possible path.

**Sticky state that matches "worked briefly, then broke":**

1. **Ad-driven availability.** "Host GPU shown" comes from the plaintext ad (C2), which works on a v4 row. The first real chat then fails at the seal with error 2. In code this is the most direct explanation: "worked" was the list or badge, not a completed inference. If a completed reply was really seen, it ran on a row with a legacy `peer_x25519` value (see G6).
2. **Persisted `ledger_asymmetric`.** One NO_ACTIVE reply from the host writes it (`hostAiPairingStateStore.ts:111-124`). It then blocks listing, probes and host publishing (`listInferenceTargets.ts:1843-1875`; `hostAiDirectBeapAdPublish.ts:302`). `clearHostAiPairingStateForHandshake` (`hostAiPairingStateStore.ts:162`) **has no caller** (grep over app and extension). Only a changed host device id clears it (:83-94).
3. **Sticky `internal_coordination_repair_needed`** (C1 item 3).
4. **Stale stored selection** after a re-pair (C1 item 2): a new handshake id makes the stored id stale.
5. **Ledger closed or locked, or SSO lost** → `dbAccess` returns null → NO_ACTIVE or an empty list (C1 item 1).

### C5. Did the post-quantum migration move the field so one writer and one reader disagree?

**Yes. CONFIRMED BY CODE.**

| Role | Code | Shape |
|---|---|---|
| Writer (new) | v4 pins `peer_kem_keys` (`peerKeyPins.ts:113`) | new |
| Readers moved to new | context_sync seal (`EM/handshake/contextSyncSeal.ts:29,133` `getHandshakePins`); BEAP v3 (`EM/beap/composeAndSend.ts:162-171`) | new |
| Reader left on old | sealed service RPC (`sealedServiceRpc.ts:161`); local side uses the **device** X25519 key (`:424-434`), not the per-handshake KEM seed (`hybridKeyStore.ts`) | old |
| Other old readers | `EM/handshake/internalSandboxesApi.ts:186-200` (sandbox "keying complete" also needs `local_x25519_public_key_b64`, NULL since bb7b4dc4); quarantine encryption `EM/email/messageRouter.ts:318, 857, 1240`; `beapEmailIngestion.ts:916`; `mergeExtensionDepackaged.ts:164`; `depackaging-microvm/legacyRepair.ts:52`; extension `EXT/handshake/rpcTypes.ts:137-164` (`hasHandshakeKeyMaterial`) | old |

The design document names this gap explicitly. `C:\dev\optirando-internal\crypto-design-2026-12-06.md` §3.5 plans "Sealed service RPC v1 and v2 → v3", listing the Host AI files, as **step 11**. The memory and plan say work "stops after step 10". The source still says "(Sealed RPC v3 replaces this in step 11.)" (`sealedServiceRpc.ts:642`). Step 8b removed the X25519 inputs **before** step 11 replaced the consumer.

---

## Part D — Crypto consistency matrix

| Message | (a) Electron main | (b) Extension | (c) Relay (coordination-service + ingestion-core) |
|---|---|---|---|
| Handshake capsule (initiate / accept / refresh / revoke) | v4 wire `{capsule_type, core, sig[, sig_next]}`. Signature WR-SIG/1 = Ed25519 + ML-DSA-65 over `signingInput("wr.handshake.core", 4, core)` (`coreV4.ts:105-142`, `hybridVerifyBody` :180). Core members: `sig_suite`, `sig_kid`, `sig_keys{ed25519,mldsa65}`, `kem_keys{x25519,mlkem768}`, `prev_core_hash`, `initiate_core_hash`, `next_sig_keys`. Verified and pinned (`inboundV4.ts`, `peerKeyPins.ts`). No KEM on the handshake itself | Builds/verifies nothing; RPC to main. `rpcTypes.ts:150-164` still maps legacy `peer_x25519_*` / `peer_mlkem768_*` | Structure and lengths only, **no signature check** (`IC/handshakeV4.ts:88-90, 117-179`). `sig_suite === 'WR-SIG-ED25519-MLDSA65-v1'` (:19). Fixed base64url lengths: sig 86 / 4412, `sig_keys` 43 / 2603, `kem_keys` 43 / 1579 (:68-70). These match ML-DSA-65 sig 3309 B, pk 1952 B and ML-KEM-768 pk 1184 B. Legacy fields forbidden in core |
| context_sync | v4 wire; `core.context_blocks_sealed{kem,nonce,ct}`: WR-KEM/1 (X25519 + ML-KEM-768) to `peer_kem_keys`, context `context-sync/1\|hid\|seq`, AES-256-GCM (`contextSyncSeal.ts`). Receiver caps the view at 64 KiB (`canonicalRebuild.ts:32, 849`) | n/a | v4 structure; cap 1 MiB (`IC/validator.ts:1008-1009`) |
| **Host AI inference request / result / error** | `capsule_type: sealed_service_rpc_v1`, `envelope.schema_version: 2`. Key agreement X25519 ephemeral-static plus static-static against **`peer_x25519_public_key_b64`** and the device key. KDF HKDF-SHA256, info `wrdesk-service-rpc-v2-auth`, salt 16 B. AEAD AES-256-GCM, nonce 12 B. AAD `v2\|hid\|sender\|receiver\|expires_at\|message_id` (`sealedServiceRpc.ts:30-44, 117-138, 348-421, 569-634`). Fields: `envelope_type, schema_version, handshake_id, sender_device_id, receiver_device_id, sender_ephemeral_x25519_pub_b64, salt_b64, nonce_b64, ciphertext_b64, expires_at, message_id`. Inner `host_ai_inference_{request,result,error}_v1`. **No PQ, no signature** | n/a (through main) | Requires exactly the classical field names (`IC/validator.ts:50-59`); flat `schema_version` ∈ [1,2] (:840-845). No length checks. A future v3 envelope would get 422 here |
| Host AI ad (`p2p_host_ai_direct_beap_ad`) and ad request | Plaintext JSON on `/beap/p2p-signal`, **unsigned, unencrypted**. `schema_version 1`, `ad_seq`, `owner_role`, `endpoint_url` (placeholder `https://wrdesk.invalid/host-ai/sealed-relay`, `hostAiDirectBeapAdWire.ts:8-14`), `host_ai_route{…}` (`p2pSignalRelayPost.ts:755-793, 920-938`) | n/a | `CS/p2pSignal.ts:75-236`: schema 1 only, type allowlist, forbidden keys (`prompt, messages, completion, document, capsule`), TTL 60–600 s for ads, 16 KiB body |
| WebRTC offer / answer / ICE | Plaintext SDP/ICE, unsigned (`p2pSignalRelayPost.ts:282-305`); data channel DTLS only | n/a | as above |
| BEAP v3 (for comparison) | WR-KEM/1 to `peer_kem_keys`, WR-SIG/1 (`composeAndSend.ts:162-171`) | thin client; legacy `beapDecrypt.ts` / `x25519KeyAgreement.ts` still in tree | structure check `IC/beapV3Wire.ts` |

### Mismatches

1. **Sealed RPC reads a column v4 never writes.** See C3 and C5. Every Host AI relay call on a v4 handshake fails in both directions.
2. **The peer's hybrid keys are never read on the Host AI path.** Copying `peer_kem_keys.x25519` into `peer_x25519_public_key_b64` is **not** a fix:
   - it is base64url, while the reader decodes standard base64 (`sealedServiceRpc.ts:87-103`);
   - its private half is the per-handshake KEM seed in `handshake_key_store`, but the opener uses the device X25519 key (`sealedServiceRpc.ts:424-434`). The open would fail with `E_SEALED_RPC_DECRYPT_FAILED`.
3. **Legacy key gates elsewhere:**
   - `internalSandboxesApi.ts:186-200` (host-side sandbox list shows keying incomplete);
   - extension `hasHandshakeKeyMaterial` (`EXT/handshake/rpcTypes.ts:137-141`), which makes v4 rows unselectable in `RecipientHandshakeSelect.tsx` and blocks `useBulkSend.ts:135` and `useReplyComposer.ts:487` (agent finding);
   - quarantine encryption (`messageRouter.ts:318` etc.), so sandbox mail delivery is also broken on v4 rows.
4. **Hard-coded classical lengths** on the sealed RPC path: 32-byte X25519 (`sealedServiceRpc.ts:87-103`). The relay validator knows only the classical envelope fields (`IC/validator.ts:50-59`), so sealed RPC v3 also needs a relay change and redeploy.
5. **context_sync caps differ:** relay 1 MiB, receiver 64 KiB (`IC/validator.ts:1009` vs `canonicalRebuild.ts:32, 849`).
6. **Relay allowlist drift:** `inference:chat` and `inference:response` are in `RELAY_ALLOWED_TYPES` (`CS/server.ts:846`) but not valid capsule types, so they always get 422.
7. **No WR-SIG on any Host AI message.** The ad and SDP rely only on relay OIDC and the handshake registry (design §3.5 expected the signature in v3).

---

## Part E — Relay

### E1. Source and routes

Coordination service: `packages/coordination-service/src/server.ts` (port 51249, `config.ts:24`). Validator in `packages/ingestion-core`. `packages/relay-server` is the separate self-hosted relay (`/beap/ingest`, `/beap/pull`, `/beap/ack`, …) and is not behind production nginx.

| Route | Auth / validation | Path |
|---|---|---|
| GET `/health` `:154` | none | — |
| POST `/beap/system-event` `:162-190` | OIDC only, 64 KiB; any user can target any `target_user_id`; no caller in repo | — |
| POST `/beap/register-handshake` `:195-377` | OIDC; `sub` must be initiator/acceptor `:260`; same-principal distinct devices `:272-300`; issuer binding `:313-335` | handshake |
| POST `/beap/handshake-health-report` `:379-441`, GET `/beap/handshake-health-peer` `:443-489` | OIDC + `isSenderAuthorized` + reporter device | handshake |
| POST `/beap/flush-queued` `:491-500` | OIDC | both |
| POST `/api/coordination/register-pairing-code` `:512-548`, GET `/api/coordination/resolve-pairing-code` `:555-580` | OIDC, `sub == user_id` | handshake |
| POST `/beap/p2p-signal` `:583-694` | OIDC, `isSenderAuthorized` `:606`, recipient route `:615`, receiver device `:626-640`; `tryParseP2pSignalRequest` | **Host AI** (ad, ad request, WebRTC signalling) |
| POST `/beap/capsule` `:696-1170` | OIDC, `isSenderAuthorized` `:755`; v4 wire check `:725`; sandbox egress `:768-826`; type allowlist `:846`; same-principal device checks `:945-1011`; rate limit `:1027` (same-principal exempt); `validateInput` → 422 `:1080-1085` | **handshake** (v4 wires), **Host AI** (`sealed_service_rpc_v1`), BEAP |
| WS `/beap/ws` `:1219-1342` | token in `?token=` or Bearer, `device_id` query | push for everything |

### E2. Relay history compared with the post-quantum commits

The relay was migrated together with the app:

- `dcfee474` (v4 capsules carried unchanged)
- `3dfd45bf` (relays accept handshake capsules only as v4 wires)
- `0160ddbd` (BEAP v3 routing)
- ingestion-core: `cc8954d2`, `f7fced57`, `5acfcc11`, `9f8e4645`

There was no relay change for WR-SIG/WR-KEM (`12bab2ca`, `8f8a2cc0`, `21ad13cf`), context_sync sealing (`1d9997d0`) or Step 8b (`bb7b4dc4`). None is needed: **the relay verifies no signature and opens no KEM** (`IC/handshakeV4.ts:88-90`). It knows the v4 handshake wire and the BEAP v3 wire. For sealed RPC it knows only the classical v1/v2 envelope, which is what the app still sends. **(i) "relay not migrated" does not explain the Host AI failure.**

### E3. Size limits

| Limit | Value | Where |
|---|---|---|
| `/beap/capsule`, register-handshake body | 15 MiB | `CS/server.ts:45` |
| `/beap/p2p-signal` body | 16,384 B | `CS/p2pSignal.ts:25` |
| Validator payload / raw | 10 MiB / 15 MiB | `IC/types.ts:270-271` |
| JSON depth / fields / string | 50 / 500 / 5 MiB | `IC/types.ts:272-274` |
| v4 handshake / v4 context_sync | 64 KiB / 1 MiB | `IC/validator.ts:1008-1009` |
| Sandbox context_sync | 1 MiB, 30 / 60 s per device | `sandboxEgressClassification.ts:59-72` |
| WS frame | no `maxPayload` set (`CS/server.ts:1219`); library default **UNVERIFIED** for the installed `ws` version | |
| DB | `capsule_json TEXT`, no limit | `store.ts:16` |
| Retention | capsules 7 d, hourly cleanup; handshake registry 7 d on `created_at`, and upserts do not refresh it (`handshakeRegistry.ts:174-186`) | `config.ts:33,35` |
| Host AI inference payload | up to 10 MiB plaintext (`hostAiSealedInferenceRelayWire.ts:159`), +⅓ base64 | |

PQ fit: a v4 initiate/accept carries about 9 KB of key and signature material, far below every cap. Sealed RPC and p2p signals carry no PQ material today.

**nginx `client_max_body_size`: unknown.** There is no nginx config in the repository (no `client_max_body_size` in `git grep`). If it is unset, nginx defaults to 1 MiB. That would give 413 for large Host AI prompts, context_sync near 1 MiB and large BEAP packages. **Question for the author.**

### E4. Routing against the nginx prefixes `/beap/`, `/health`, `/api/coordination/`

Base URL `https://relay.optirando.com`, WS `wss://relay.optirando.com/beap/ws` (`EM/config/deploymentEndpoints.ts:43-44`, override `WRDESK_COORDINATION_URL` :50).

Paths the clients call on the coordination relay:

- `/beap/capsule` (`p2pTransport.ts:571-583`; `ipc.ts:1531, 2506`)
- `/beap/p2p-signal` (`p2pSignalRelayPost.ts:411, 851`; `sandboxHostAiDirectBeapAdRequest.ts:246`)
- `/beap/ws` (`coordinationWs.ts:831`)
- `/beap/register-handshake` (`relaySync.ts:94`; `relayIdentity.ts:49`)
- `/beap/handshake-health-report`, `/beap/handshake-health-peer` (`handshakeHealthRemoteCheck.ts:87, 113`)
- `/beap/flush-queued` (`coordinationFlushQueued.ts:15`)
- `/api/coordination/register-pairing-code` (`electron/main.ts:11937`), `/api/coordination/resolve-pairing-code` (`resolvePairingCode.ts:77`)
- `/health` (`hostAiRelayCapability.ts:40-42`)

**No client path falls outside the three prefixes. (iii) "nginx route missing" is REFUTED for the routes in code.**

- The extension makes no relay calls; everything goes through Electron main.
- `/beap/pull` and `/beap/device-register` are for the self-hosted relay-server only.
- WebSocket `Upgrade` handling for `/beap/ws` in nginx is **UNVERIFIED**.
- The WS token travels in the query string, so it may appear in nginx access logs (**UNVERIFIED**).

### E5. Deployment

**Dockerfile** (`packages/coordination-service/Dockerfile`):

- Node 22.
- Copies the root manifests, `scripts/install-sqlite-ciphers.cjs` (line 17, added by adcdefc5), `packages/ingestion-core`, `packages/coordination-service`.
- The script is present at `scripts/install-sqlite-ciphers.cjs`.
- `wr-crypto` is not copied, and the relay does not need it.
- Before adcdefc5, building **main** failed at `pnpm install`. The root postinstall has called that script since b851e074 (2026-12-06 21:00), so no relay image from main could be built between 2026-12-06 21:00 and 2026-12-11 23:06.

**`scripts/ops/deploy-podman.sh`:**

- **Default `BRANCH="${BRANCH:-integration/consolidated-current}"` (:30).**
- It runs `git fetch`, `checkout -B` and `reset --hard origin/$BRANCH` (:276-278) and tags the image `beap-coordination:<short sha>` (:279-281).
- The local `origin/integration/consolidated-current` is `cda3e9c1` (2026-12-05). It does **not** contain 3dfd45bf (`git merge-base --is-ancestor` exit 1). Its `/beap/capsule` takes `handshake_id` from the body's top level (`cda3e9c1:…/server.ts:709-710`), so a v4 wire would fail routing.
- This contradicts the memory rule "main is the working branch since 2026-12-05; never commit to integration/consolidated-current".

**`GET https://relay.optirando.com/health`** (2026-12-12 07:37:05 GMT), body verbatim:

```
{"status":"ok","connected_clients":0,"pending_capsules":0,"uptime":34012,"storage_ok":true,"jwks_ok":true,"event_loop_ok":true,"host_ai_p2p_signaling":{"supported":true,"schema_version":1,"ws_path":"/beap/ws","signal_path":"/beap/p2p-signal"}}
```

Headers show `Server: cloudflare`, `x-powered-by: PleskLin`.

- **The deployed commit cannot be identified from outside.** `/health` carries no version (`CS/health.ts:74-90`). Only `podman ps` / `podman images` on the server shows the `beap-coordination:<sha>` tag.
- Inference: uptime 34012 s puts the last start at about **2026-12-11 23:10 CET**, four minutes after adcdefc5 was committed and pushed (`origin/main` = adcdefc5).
- A v4 handshake was delivered over the relay that evening. The pre-v4 `cda3e9c1` relay could not have routed it.
- Together these make it **PLAUSIBLE** that production was redeployed from main at adcdefc5 with a `BRANCH` override. **UNVERIFIED.**
- `connected_clients: 0` at the time of the GET: neither device was connected to the relay WS then.

---

## Part F — Silent failures on this chain

Each item: where an error is dropped, replaced by a generic text, or turned into "no host" or a timeout.

**Host, sealed request handler** (`EM/internalInference/hostAiSealedInferenceRelayHandler.ts`). Each case ends with **no reply to the sandbox**, so the sandbox waits for its timeout and shows "request timed out":

- :66-70 no handshake → warn + **ack**
- :73-77 open failed (this is where a v4 row ends up with `E_SEALED_RPC_MISSING_PEER_X25519`) → warn + **ack**, capsule consumed
- :94-98 policy
- :100-103 wire invalid
- :129-132 role mismatch
- :230-232 reply seal failed → `return`
- :238-240 relay send failed → warn only

**Sandbox, result handler** (`hostAiSealedInferenceRelayResultHandler.ts`):

- :57-60 no handshake
- :63-68 open failed → ack + consume
- :84-88 policy
- :90-94 wire invalid
- :117-119 no pending entry

**WS dispatch:**

- `coordinationWs.ts:1086-1092`: a handler exception is acked and dropped.
- `sealedServiceRpcRelayDispatch.ts:66-67`: an unhandled capsule is acked.

**Send path:**

- `hostAiSealedInferenceRelaySend.ts:121-129`: the pending promise is registered before the POST and not cleared on POST failure. Its timeout later fires as an unhandled rejection.
- `relaySend.ts:71-112`: inference failures surface as `E_INGESTION_POLL_*` codes with "sealed poll trigger" texts.
- `sealedServiceRpc.ts:427-433`: a device-key-store error (for example a locked store) is swallowed to `''` and becomes `E_SEALED_RPC_MISSING_LOCAL_X25519`. The real cause is lost.

**Ledger access:** `EM/internalInference/dbAccess.ts:20-33`, two `catch {}`. A locked or closed ledger becomes `null`, then **NO_ACTIVE ("No Host is paired")** or an empty list (`listInferenceTargets.ts:1685-1696`). **A locked vault or ledger shows up as "no host".**

**Model list:**

- `handshakeAvailableModelsCompute.ts:193-195` warns and drops host rows.
- `:334, :343-346`: a merge failure makes the extension fall back to local models.
- The extension then treats the empty host list as authoritative and **clears the stored Host selection** (`EXT/sidepanel.tsx:1322-1329, 1345-1347`).
- Also: `listInferenceTargets.ts:1720` `.catch(() => {})`, `modeRunExecution.ts:144-146`, `useSandboxHostInference.ts:233-236, 284-286`.

**Pairing state:** `ledger_asymmetric` is persisted and never cleared (C4.2). `hostAiDirectBeapAdPublish.ts:291-293` skips ineligible rows without a log. `hostAiInternalPairingLedger.ts:93-95` `catch {}` returns false. `enforcement.ts:484` best-effort `catch {}`.

**Handshake:** `enforcement.ts:1156-1164` logs "CRITICAL … missing peer BEAP keys" and still moves to ACTIVE. Nothing reaches the UI.

**Host execution:**

- `hostInferenceExecute.ts:150-154`: any error becomes `HOST_NO_ACTIVE_LOCAL_LLM`.
- `:74-77`: becomes "inference failed".
- `internalHostInferenceLocal.ts:197-201`: any HTTP status, including a 400 context overflow, becomes `LOCAL_LLM_UNAVAILABLE`.

**Extension and UI:**

- `wrChatHostInferenceShared.ts:186-188`: any fetch error becomes `BRIDGE_UNAVAILABLE`.
- `inferenceRoutingIpcPayload.ts:14-25`: generic "Connection to host AI is incomplete" / "No AI available".
- `HybridSearch.tsx:1909-1919`: generic "This Host model couldn't complete…".
- Dead availability gate: `WrChatSelectorRow` has no `hostAvailable` (`EXT/lib/wrChatModelsFromLlmStatus.ts:6-20`), so the checks at `sidepanel.tsx:3660, 4269`, `PopupChatView.tsx:1376` and `wrChatHostInferenceShared.ts:256` never fire. Placeholder ids `host-internal:<hid>:unavailable` stay selectable (`listInferenceTargets.ts:2302`); end to end is **UNVERIFIED**.

**Quiet local fallback instead of Host:** RAG and draft refine, chatDirect, `/api/llm/chat` on a ledger-only sandbox, and `resolveAiExecutionContext.ts:317-323`. These run on the sandbox's own llama-server with a Host model selected (B4). They are not errors, but the user does not get Host AI.

---

## Part G — Verdict

### G1. Is Host AI from the sandbox expected to work at HEAD?

**No.** Every Host AI surface that reaches the host ends in `runSandboxHostInferenceChat` → `sealServiceRpcPayloadAuthenticated`, and that seal requires `peer_x25519_public_key_b64` (`sealedServiceRpc.ts:160-170`). Every handshake formed by a build from 2026-12-06 on is a v4 handshake. Its receive path refuses any capsule that carries `sender_x25519_public_key_b64` (`coreV4.ts:44-55`, `inboundV4.ts:61-73`, `IC/handshakeV4.ts:164-176`), so the column is always NULL (`enforcement.ts:429-451, 903, 1014-1016`). The seal therefore fails on the sandbox with exactly the reported error, before anything reaches the relay. The host's authenticated open would fail for the same reason. The model list and "Host GPU" can still look healthy, because the host ad is plaintext and needs no key. The relay and nginx routing are not what blocks inference.

### G2. Ranked root-cause candidates

| # | Candidate | Status | Evidence |
|---|---|---|---|
| 1 | **(iv) The handshake record lacks the peer key — on *every* path, not one** | **CONFIRMED BY CODE** | C3, C5; bb7b4dc4; design §3.5 step 11 not done; `sealedServiceRpc.ts:642` |
| 2 | (v) Pairing state overwritten later | **PLAUSIBLE, secondary.** It explains the "No Host is paired" variants: stale stored selection (fixed for the side panel in 5aeeeb40, not the popup), sticky `internal_coordination_repair_needed`, never-cleared `ledger_asymmetric`, and a locked or closed ledger becoming NO_ACTIVE. No code path clears `peer_x25519` after success, but none needs to, since it is never set on v4 | C1, C4; `policy.ts:296-301`; `hostAiPairingStateStore.ts:162` (no callers); `dbAccess.ts:20-33` |
| 3 | (ii) Relay deployment stale | **PLAUSIBLE as a recurring risk, not the cause last night.** The deploy script defaults to `integration/consolidated-current` (pre-v4, rejects v4 handshakes). Main could not build a relay image from 2026-12-06 21:00 until adcdefc5. That explains earlier handshake breakage after the migration. Last night a v4 handshake went through, and the restart time fits a main@adcdefc5 deploy | E5; `deploy-podman.sh:30`; adcdefc5 message |
| 4 | (i) Relay not migrated | **REFUTED** for this failure. The relay was migrated (3dfd45bf, 0160ddbd) and checks no signatures or KEM. Sealed RPC is still classical v2 on both clients and relay. Caveat: sealed RPC v3 will need a relay validator change (`IC/validator.ts:50-59`) | E2 |
| 5 | (iii) nginx route missing | **REFUTED** for the URLs in code: all under `/beap/`, `/health`, `/api/coordination/`. nginx body size and WS upgrade remain UNVERIFIED | E4 |

### G3. Runtime evidence to settle what code cannot

**Sandbox (Electron main log):**

- `[PHASE3_SEALED_BOUNDARY] sandbox_send_failed handshake=<hid> code=E_SEALED_RPC_MISSING_PEER_X25519` (`sandboxHostChat.ts:132-134`), followed by `[AI_REQUEST_ERROR] … "origin":"sandbox_host_chat"`. This confirms G1 for that `<hid>`.
- `[PHASE3_SEALED_BOUNDARY] sandbox_seal_ok` / `sandbox_relay_post_ok` (`hostAiSealedInferenceRelaySend.ts:117-133`). If one of these exists for some `<hid>`, that row had a legacy key. Note the `<hid>`.
- `[HOST_AI_SEALED_INFERENCE_RESULT_RELAY] resolved request_id=…` (`hostAiSealedInferenceRelayResultHandler.ts:116`). This proves a real completed Host AI reply ("worked briefly").
- `[HOST_AI_CHAT_BLOCKED]` (`sandboxHostChat.ts:68-87`). This is the NO_ACTIVE branch; compare its `handshake=` with the active row.
- `[HANDSHAKE] CRITICAL: Handshake ACTIVE but missing peer BEAP keys!` (`enforcement.ts:1158`) at pairing time.
- `[HANDSHAKE-ACCEPT-RECV] Keys extracted from accept capsule: { x25519: 'NULL', mlkem: 'NULL', … }` (`enforcement.ts:435`) on the initiator.

**Host (Electron main log):**

- `[HOST_AI_SEALED_INFERENCE_RELAY] drop reason=open_failed code=E_SEALED_RPC_MISSING_PEER_X25519` (`hostAiSealedInferenceRelayHandler.ts:75`).
- `request_received` / `response_sent` (:135, :209). A successful round trip leaves both.
- The same `CRITICAL … missing peer BEAP keys` line.

**Relay (podman logs) and server:**

- `podman ps --format '{{.Image}}'` / `podman images beap-coordination` → the deployed short SHA (compare with `adcdefc5`).
- `POST /beap/capsule` responses: 422 means a validator rejection; 413 means nginx or the body cap.
- nginx: `client_max_body_size`, the `Upgrade`/`Connection` headers for `/beap/ws`, access-log format (WS token in the query string).

**DB check on either device** (read-only; the encrypted ledger needs the app). For the active internal handshake: `peer_x25519_public_key_b64 IS NULL` and `peer_kem_keys IS NOT NULL` confirms C3 directly.

**Shortest manual test:** on the sandbox, select the Host model in the side-panel WR Chat, send "hi", and read the sandbox main log for `sandbox_send_failed … E_SEALED_RPC_MISSING_PEER_X25519`. If it appears, the root cause is confirmed and no relay or host-side test is needed.

### G4. Proposed fixes, smallest first (not implemented)

1. **Surface the cause instead of hiding it** (no crypto change; does not touch the handshake path).
   - Files: `EXT/lib/inferenceSubmitRouting.ts` (a text for `E_SEALED_RPC_MISSING_PEER_X25519`: "This pairing was made with the new key format; Host AI over it is not built yet"); `EM/internalInference/dbAccess.ts` (log why the ledger is unavailable and return a distinct code such as `LEDGER_LOCKED` instead of null → NO_ACTIVE); host and sandbox relay handlers (send an error reply instead of a silent drop where a reply can be sealed).
   - Risk to the handshake: none.
2. **Fix relay deployment drift.**
   - Files: `scripts/ops/deploy-podman.sh:30` (default `BRANCH=main`, or require `BRANCH` explicitly); `CS/health.ts` (add the build SHA, through a build arg in `Dockerfile`).
   - Risk: none to app code. A redeploy restarts the relay, so in-flight WS sessions reconnect.
3. **Make the pairing state recoverable.** Give `clearHostAiPairingStateForHandshake` a caller (on a new ACTIVE handshake for the same host device, or a user "retry"); clear `internal_coordination_repair_needed` when the identity becomes complete; apply the 5aeeeb40 validation to the popup (`popup-chat.tsx`).
   - Files: `hostAiPairingStateStore.ts`, `internalPersistence.ts`, `popup-chat.tsx`.
   - Risk: low. Read-mostly; it touches handshake persistence only for the flag.
4. **The actual fix: sealed service RPC v3 (design §3.5, step 11).**
   - Change: WR-KEM/1 to `peer_kem_keys`, local KEM seed from `handshake_key_store`, WR-SIG/1 under the pinned `peer_sig_kid`, a persistent replay table.
   - Files: `EM/serviceRpc/sealedServiceRpc.ts` (rewrite), the Host AI send, handler and result handler, `relaySend.ts`, the unified relay, the email sandbox-delivery and ingestion-poll handlers, `IC/sealedServiceRpcConstants.ts`, `IC/validator.ts:50-59`. **A relay redeploy is required.**
   - Risk to the handshake: low if it only **reads** the existing pins and key store. It must not change v4 capsule building or pinning.
   - Both devices and the relay must update together: there are no users, and the design allows no compatibility layer.
5. **Not recommended:**
   - Re-adding `sender_x25519_public_key_b64` to v4: forbidden by the v4 validators, and it would reopen the step 7e/8b design decisions.
   - Copying `peer_kem_keys.x25519` into the legacy column: wrong encoding and wrong private key (Part D mismatch 2).
6. **Follow-ups found on the way (separate):**
   - Other legacy-key readers: quarantine encryption, `internalSandboxesApi.ts`, the extension's `hasHandshakeKeyMaterial`.
   - The plain-HTTP control-plane `fetch` calls (`internalInferenceTransport.ts:1149`, `sandboxHostUi.ts:1279`).
   - The surfaces that silently run local llama with a Host model selected (B4).
   - The context_sync cap mismatch.

### G5. Automated end-to-end coverage

**None for the real chain.**

- `hostAiE2eSandboxToHostSuccess.integration.test.ts` mocks the handshake DB, sessions and `fetch`, and exercises the old HTTP capability path.
- The sealed-RPC tests (`serviceRpc/__tests__/sealedServiceRpc*.test.ts`, `internalInference/__tests__/hostAiUnifiedServiceRpcRelay.test.ts`, `hostAiSealedInferenceRelayResultHandler.test.ts`) build fixture records with `peer_x25519_public_key_b64` set by hand.
- No test both forms a v4 handshake and runs a sealed Host AI call. Grep: no test file references both `sealServiceRpc` / `sendSealedHostAiInferenceRequest` / `runSandboxHostInferenceChat` and `buildWireV4` / `wire_v4` / `processHandshakeCapsule` / `pinPeerKeys`.

**Minimal test.** Two in-memory ledgers (host and sandbox):

1. Run the real v4 initiate → accept → context_sync through `processHandshakeCapsule`, until both rows are ACTIVE.
2. Call `runSandboxHostInferenceChat` on the sandbox, with the relay POST stubbed to hand the capsule to the host's `tryHandleSealedServiceRpcRelayCapsule`, and the host's llama `inferenceFetch` stubbed to return `"ok"`.
3. Assert:
   - (a) the sandbox seal succeeds;
   - (b) the host logs `request_received` and opens with the pinned keys;
   - (c) the sandbox receives `{ok:true, output:"ok"}`;
   - (d) neither row needs `peer_x25519_public_key_b64`.

At HEAD this test fails at (a), which is the regression guard that was missing. A second test should point the same flow at the real coordination-service validator (`IC/validator.ts`), so that a sealed RPC envelope change that needs a relay update is caught.

### G6. Open questions for the author

1. Which branch and commit is production running? (`podman images beap-coordination`.) Was `BRANCH=main` passed to `deploy-podman.sh` at about 23:10 on 2026-12-11?
2. nginx: what is `client_max_body_size`, is WebSocket upgrade configured for `/beap/ws`, and are query strings (WS token) logged?
3. "Host AI worked briefly": was a **completed answer** from the host seen, or only the model list and "Host GPU" badge? A completed answer needs a row with a legacy `peer_x25519` value. Is any pre-2026-12-06 ledger still open on either machine (53f90c02 set plain ledgers aside)?
4. Step 11 (sealed RPC v3) was planned right after the stop at step 10. Should it be the next step, together with a relay redeploy? Until then, Host AI and sandbox mail delivery over the relay cannot work on new pairings.
5. Should the plain-HTTP control-plane calls (capabilities POST, policy GET) and the WebRTC DataChannel inference handler be removed as well, in line with the "sealed relay only" decision?
6. Is a quiet local-llama fallback acceptable for RAG, draft refine, chatDirect and the screenshot butler when a Host model is selected, or should those fail visibly or go to the host?
