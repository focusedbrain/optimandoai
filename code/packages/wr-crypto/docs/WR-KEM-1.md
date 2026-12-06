# WR-KEM/1 — hybrid key establishment (specification)

Suite identifier: `WR-KEM-X25519-MLKEM768-HKDFSHA256-AES256GCM-v1`
Status: implemented in `packages/wr-crypto/src/kem.ts` (TypeScript) and
`ops/mail-edge/container/lib/wr_kem.py` (Python). Not yet reviewed by an outside party.

This document is self-contained. It defines how a sender derives symmetric keys for one
recipient from that recipient's long-term public key set, so that the keys stay secret as
long as **either** X25519 **or** ML-KEM-768 is unbroken.

## 1. Primitives and notation

| Name | Definition |
|---|---|
| X25519 | RFC 7748. An all-zero shared secret is rejected (low-order peer key). |
| ML-KEM-768 | FIPS 203. Key pairs are derived from a 64-byte seed `d ‖ z` (ML-KEM.KeyGen_internal). Only the seed is stored, so the expanded decapsulation key is always generated locally. |
| SHA-256 | FIPS 180-4. |
| HKDF | RFC 5869 with SHA-256 (`Extract(salt, IKM)`, `Expand(PRK, info, L)`). |
| AES-256-GCM | NIST SP 800-38D, 96-bit nonce, 128-bit tag. |
| `‖` | Byte concatenation. |
| `lp(x)` | `len(x)` as a 4-byte unsigned big-endian integer, followed by `x`. |
| `"…"` | The UTF-8 bytes of the string, without a terminator. |
| b64u | Base64url (RFC 4648 §5) **without padding**. Decoders reject padding, other alphabets, non-canonical trailing bits and wrong lengths. |

## 2. Keys

A recipient key set consists of an X25519 key pair `(sk_x, pk_x)` (32 + 32 bytes) and an
ML-KEM-768 key pair `(dk_m, pk_m)` (seed 64 bytes, public key 1184 bytes). The secret part
is stored as the two seeds. The public part is published as
`{"x25519": b64u(pk_x), "mlkem768": b64u(pk_m)}`; both members are required.

Recipient key id: `rkid = b64u(SHA-256("WR-KID/1|kem|" ‖ pk_x ‖ pk_m)[0..16])` (16 bytes,
22 characters).

## 3. Context

Every use supplies a **context** string (1 to 1024 characters) naming the format and the
binding of the exchange, for example the message type and the handshake id. Sender and
recipient must use the same context. It is bound into the key derivation, so a KEM block
lifted from one format or relationship into another produces unrelated keys.

## 4. Sender (encapsulation)

Input: recipient public keys `pk_x`, `pk_m`; context `C`.

1. Generate a fresh ephemeral X25519 key pair `(e, E)`.
2. `ss_x = X25519(e, pk_x)`; abort if all-zero.
3. `(ct, ss_m) = ML-KEM-768.Encaps(pk_m)`; `ct` is 1088 bytes, `ss_m` 32 bytes.
4. Transcript hash:
   `th = SHA-256("WR-KEM/1" ‖ lp(suite) ‖ lp(C) ‖ lp(ct) ‖ lp(E) ‖ lp(pk_x) ‖ lp(pk_m))`
5. `PRK = HKDF-Extract(salt = th, IKM = ss_m ‖ ss_x)`
6. For each key the format needs: `K_label = HKDF-Expand(PRK, "WR-KEM/1|" ‖ label, 32)`.
   Labels are fixed by the format (for example `capsule`, `inner`, `blob|<n>`), 1 to 200
   characters, and each label is used for exactly one purpose.
7. Wire block (JSON): `{"suite": suite, "rkid": rkid, "epk": b64u(E), "ct": b64u(ct)}`.

`e`, `ss_x`, `ss_m` and `PRK` should be erased after use. The current implementations leave this to the garbage collector.

## 5. Recipient (decapsulation)

Input: the block, the recipient's own seeds, context `C`. Reject (and derive nothing) if:
the block is not an object with **exactly** the members `suite`, `rkid`, `epk`, `ct`;
`suite` is not the identifier above (there is no other suite and no fallback); `rkid`
differs from the recipient's own key id; `epk` does not decode to 32 bytes or `ct` to 1088
bytes; or X25519 yields all zeros. Otherwise compute `ss_x = X25519(sk_x, E)`,
`ss_m = ML-KEM-768.Decaps(dk_m, ct)` and steps 4–6 with the recipient's **own** `pk_x`,
`pk_m` (never with keys taken from the message).

ML-KEM decapsulation uses implicit rejection: a manipulated `ct` gives a pseudorandom
`ss_m`, hence unrelated keys, and the AEAD below fails. Implementations report only
"cannot decrypt" and do not distinguish the cause.

## 6. Payload encryption

`AES-256-GCM(K_label, nonce, plaintext, AAD)` with a fresh random 96-bit nonce per
encryption. The AAD is the canonical JSON (sorted keys by UTF-16 code units, no
whitespace, integers only, UTF-8) of the format's cleartext header, **including the KEM
block**. A single-item container is `{"header": {…, "kem": block}, "nonce": b64u,
"ct": b64u(ciphertext ‖ tag)}`. Every key is fresh per exchange, so a key encrypts only
the few objects of one message.

## 7. Design rationale

* **Both secrets enter one extraction.** `IKM = ss_m ‖ ss_x` is a dual-PRF combiner in
  HKDF-Extract: PRK is pseudorandom if either input secret is.
* **Ciphertext and keys are bound.** ML-KEM alone is IND-CCA2, but X25519 is not a KEM
  with that property; binding `E`, `pk_x`, `ct` and `pk_m` in `th` (the HKDF salt) prevents
  re-use of one component against another recipient or in another exchange, as in the
  X-Wing and HPKE combiners. `lp()` makes the encoding unambiguous.
* **Domain separation.** The leading tag, the suite string, the context and the per-label
  `info` separate this KEM from other uses of the same keys and the keys from each other.
* **No negotiation.** The suite string is fixed; a block without both parts, or with any
  other suite, is rejected. A downgrade to X25519 alone is not possible.
* **Not provided:** sender authentication (formats sign the sealed object with the hybrid
  signature suite WR-SIG/1 and verify against the sender key bound in the handshake), and
  forward secrecy against later compromise of the recipient's long-term keys.

## 8. Test vector (excerpt; full file `__tests__/vectors/wr-kem-v1.json`)

All inputs are fixed test values (hex). The ML-KEM encapsulation uses the fixed message `m`
(ML-KEM.Encaps_internal); real senders use fresh randomness.

```
x25519_seed (recipient)   2121…21 (32 bytes of 0x21)
mlkem768_seed d‖z         2222…22 (64 bytes of 0x22)
pk_x                      7d34a4815fa6b982535e60af3bd9b49556816080f1641ff81d2b7c8ae8268a44
SHA-256(pk_m)             35818cf22b7ec19f99e196636a482c55a7b33aa58764d0fdf00d5b456876d23f
rkid                      kBX1Uu5_-SjuLEqNz98Mrw
context C                 "WR-KEM/1 test vector|example"
e (ephemeral seed)        3131…31 (32 bytes of 0x31)
m (ML-KEM message)        3232…32 (32 bytes of 0x32)
E                         04f5f29162c31a8defa18e6e742224ee806fc1718a278be859ba5620402b8f3a
ss_x                      6327406f0f94d6a5515b99b1e7c0966d05f37fd7e5f1e0acfcd79c647355711b
ss_m                      04cf5d3ec1fa51d6a4670cc44773430552516d48608f4b71bc2548f81ba6f9ee
SHA-256(ct)               605765881376b99cf0a34da6d1755f51657ad91f2f559b3fa90db887e373c1df
th                        9a56390a3b9c2db99f28162d72cec9fd6b6f84674f719d7b874c6ce921fcd237
PRK                       f12b7814b8d17bd79918b82b39e250eaee30b96d9fcd2fac6fd0637acd244187
K_capsule                 460a6b4e0111adbdabd99f1528e893c3be9210694c7c31a5706838eb1a374196
K_inner                   2e75a82c385f05ce1dd58ef755797ea0debbeadc85a18fe30d0658abe4fb5134
K_blob|0                  08cfe92f257f3ee52cd2a359fccd75be2203f484bf2ab29709718806359a93f9
AEAD: key K_capsule, nonce 4141…41 (12 bytes), plaintext "WR-KEM/1 test plaintext ü",
      AAD = canonical JSON of {"v":1,"type":"wr.test.sealed","kem":<block>}
ciphertext ‖ tag          feaf42474f8af33680723c2366792bdab01f764861606a0a0a5a80a18574461074d886ba5cd2f247ad59
```

The full file also has `pk_m`, `ct` and the AAD in full. Both implementations check every
value. The TypeScript side also opens an item that the Python side sealed with random
ML-KEM encapsulation (`wr-kem-v1-python-sealed.json`). The ML-KEM-768 and X25519
primitives are separately checked against NIST ACVP and RFC 7748 vectors
(`__tests__/kat/`).
