"""Tests for wr_kem.py against the shared WR-KEM/1 vectors.

tests/vectors/wr-kem-v1.json must be byte-identical to
packages/wr-crypto/__tests__/vectors/wr-kem-v1.json (the TypeScript test
checks this from its side; this test checks it when the repository is present).

Run (any Python 3.10+ with pyca/cryptography 48 or later):
    python3 -m unittest discover -s tests -p "test_wr_kem.py" -v
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "container", "lib"))

import wr_kem  # noqa: E402
from wr_kem import KemPublicKeys, KemSeeds, WrKemError  # noqa: E402

VECTORS = os.path.join(HERE, "vectors", "wr-kem-v1.json")
TS_COPY = os.path.join(HERE, "..", "..", "..", "packages", "wr-crypto", "__tests__", "vectors", "wr-kem-v1.json")


def load() -> dict:
    with open(VECTORS, "rb") as f:
        return json.loads(f.read().decode("utf-8"))


def h(x: str) -> bytes:
    return bytes.fromhex(x)


class GoldenVectors(unittest.TestCase):
    def setUp(self) -> None:
        self.v = load()
        self.seeds = KemSeeds(h(self.v["recipient"]["x25519_seed"]), h(self.v["recipient"]["mlkem768_seed_d_z"]))

    def test_copy_is_identical_to_typescript_vectors(self) -> None:
        if not os.path.exists(TS_COPY):
            self.skipTest("repository copy not present (edge image)")
        with open(VECTORS, "rb") as a, open(TS_COPY, "rb") as b:
            self.assertEqual(a.read(), b.read())

    def test_recipient_public_keys_and_kid(self) -> None:
        r = self.v["recipient"]
        pub = self.seeds.public_keys()
        self.assertEqual(pub.x25519.hex(), r["x25519_public"])
        self.assertEqual(hashlib.sha256(pub.mlkem768).hexdigest(), r["mlkem768_public_sha256"])
        self.assertEqual(pub.to_json(), r["public_keys_b64u"])
        self.assertEqual(pub.kid(), r["rkid"])
        self.assertEqual(KemPublicKeys.from_json(r["public_keys_b64u"]).kid(), r["rkid"])

    def test_intermediates(self) -> None:
        v, i = self.v, self.v["intermediate"]
        pub = self.seeds.public_keys()
        ct = wr_kem.b64u_decode(v["block"]["ct"], wr_kem.MLKEM_CT_LEN)
        epk = wr_kem.b64u_decode(v["block"]["epk"], 32)
        self.assertEqual(epk.hex(), i["epk"])
        self.assertEqual(hashlib.sha256(ct).hexdigest(), i["ct_sha256"])
        # sender-side X25519 from the fixed ephemeral seed equals the recipient side
        self.assertEqual(wr_kem._x25519(h(v["sender"]["ephemeral_x25519_seed"]), pub.x25519).hex(), i["ss_x"])
        self.assertEqual(wr_kem._x25519(self.seeds.x25519, epk).hex(), i["ss_x"])
        from cryptography.hazmat.primitives.asymmetric.mlkem import MLKEM768PrivateKey

        self.assertEqual(MLKEM768PrivateKey.from_seed_bytes(self.seeds.mlkem768).decapsulate(ct).hex(), i["ss_m"])
        th = wr_kem.transcript_hash(v["context"], ct, epk, pub)
        self.assertEqual(th.hex(), i["th"])
        self.assertEqual(wr_kem.hkdf_extract(th, h(i["ss_m"]) + h(i["ss_x"])).hex(), i["prk"])

    def test_decapsulate_derives_the_vector_keys(self) -> None:
        schedule = wr_kem.decapsulate(self.v["block"], self.seeds, self.v["context"])
        for label, hexkey in self.v["keys"].items():
            self.assertEqual(schedule.key(label).hex(), hexkey)

    def test_aead_and_canonical_header(self) -> None:
        a = self.v["aead"]
        self.assertEqual(wr_kem.canonical_json(a["header"]).decode("utf-8"), a["aad_utf8"])
        key = h(self.v["keys"][a["label"]])
        box = wr_kem.aead_seal(key, a["plaintext_utf8"].encode("utf-8"), a["aad_utf8"].encode("utf-8"), h(a["nonce"]))
        self.assertEqual(wr_kem.b64u_decode(box["ct"]).hex(), a["ciphertext_and_tag"])
        sealed = {"header": a["header"], "nonce": box["nonce"], "ct": box["ct"]}
        header, pt = wr_kem.open_item(sealed, self.seeds, self.v["context"], a["label"])
        self.assertEqual(pt.decode("utf-8"), a["plaintext_utf8"])
        self.assertEqual(header, a["header"])


class RoundTrip(unittest.TestCase):
    def test_round_trip_and_labels(self) -> None:
        seeds = KemSeeds.generate()
        pub = seeds.public_keys()
        block, schedule = wr_kem.encapsulate(pub, "ctx-a")
        r = wr_kem.decapsulate(json.loads(json.dumps(block)), seeds, "ctx-a")
        self.assertEqual(r.key("inner"), schedule.key("inner"))
        self.assertNotEqual(r.key("inner"), r.key("capsule"))

    def test_seal_open_item(self) -> None:
        seeds = KemSeeds.generate()
        sealed = wr_kem.seal_item(seeds.public_keys(), "wr.item|x", "item", {"v": 1, "id": "abc"}, b"hello")
        header, pt = wr_kem.open_item(json.loads(json.dumps(sealed)), seeds, "wr.item|x", "item")
        self.assertEqual(pt, b"hello")
        self.assertEqual(header["id"], "abc")

    def test_repr_hides_secrets(self) -> None:
        seeds = KemSeeds.generate()
        self.assertNotIn(seeds.x25519.hex(), repr(seeds))
        self.assertEqual(repr(seeds), "KemSeeds(<redacted>)")


class Negative(unittest.TestCase):
    def setUp(self) -> None:
        self.seeds = KemSeeds.generate()
        self.pub = self.seeds.public_keys()
        self.ctx = "wr.neg|1"
        self.block, _ = wr_kem.encapsulate(self.pub, self.ctx)

    def rejects(self, block, seeds=None, code="KEM") -> None:
        with self.assertRaises(WrKemError) as cm:
            wr_kem.decapsulate(block, seeds or self.seeds, self.ctx)
        self.assertEqual(cm.exception.code, code)

    def test_suite_members_and_missing_parts(self) -> None:
        b = self.block
        self.rejects(dict(b, suite="WR-KEM-X25519-v1"))
        self.rejects({k: v for k, v in b.items() if k != "ct"})
        self.rejects({k: v for k, v in b.items() if k != "epk"})
        self.rejects(dict(b, extra=1))
        self.rejects(None)
        self.rejects([b])

    def test_lengths_and_encodings(self) -> None:
        b = self.block
        self.rejects(dict(b, ct=b["ct"][:-4]))
        self.rejects(dict(b, epk=b["epk"] + "AA"))
        self.rejects(dict(b, epk=b["epk"] + "="))

    def test_other_recipient_and_substituted_rkid(self) -> None:
        other = KemSeeds.generate()
        self.rejects(self.block, other)
        self.rejects(dict(self.block, rkid=other.public_keys().kid()))

    def test_all_zero_ephemeral_key(self) -> None:
        self.rejects(dict(self.block, epk=wr_kem.b64u_encode(bytes(32))))

    def test_context_and_swapped_parts_change_keys(self) -> None:
        good = wr_kem.decapsulate(self.block, self.seeds, self.ctx).key("k")
        b2, _ = wr_kem.encapsulate(self.pub, self.ctx)
        self.assertNotEqual(wr_kem.decapsulate(self.block, self.seeds, "wr.neg|2").key("k"), good)
        self.assertNotEqual(wr_kem.decapsulate(dict(self.block, epk=b2["epk"]), self.seeds, self.ctx).key("k"), good)
        self.assertNotEqual(wr_kem.decapsulate(dict(self.block, ct=b2["ct"]), self.seeds, self.ctx).key("k"), good)

    def test_open_item_rejects_tampering(self) -> None:
        sealed = wr_kem.seal_item(self.pub, self.ctx, "item", {"v": 1, "id": "abc"}, b"secret")

        def code_of(s, label="item", ctx=None) -> str:
            with self.assertRaises(WrKemError) as cm:
                wr_kem.open_item(s, self.seeds, ctx or self.ctx, label)
            return cm.exception.code

        self.assertEqual(code_of(dict(sealed, header=dict(sealed["header"], id="abd"))), "DECRYPT")
        self.assertEqual(code_of(dict(sealed, header=dict(sealed["header"], extra=1))), "DECRYPT")
        self.assertEqual(code_of(sealed, label="other"), "DECRYPT")
        self.assertEqual(code_of(sealed, ctx="wr.neg|2"), "DECRYPT")
        self.assertEqual(code_of(dict(sealed, extra=1)), "FORMAT")
        no_kem = {k: v for k, v in sealed["header"].items() if k != "kem"}
        self.assertEqual(code_of(dict(sealed, header=no_kem)), "KEM")
        ct = bytearray(wr_kem.b64u_decode(sealed["ct"]))
        ct[0] ^= 1
        self.assertEqual(code_of(dict(sealed, ct=wr_kem.b64u_encode(bytes(ct)))), "DECRYPT")
        with self.assertRaises(WrKemError):
            wr_kem.seal_item(self.pub, self.ctx, "item", {"kem": 1}, b"x")

    def test_context_and_label_limits(self) -> None:
        with self.assertRaises(WrKemError):
            wr_kem.encapsulate(self.pub, "")
        with self.assertRaises(WrKemError):
            wr_kem.encapsulate(self.pub, "x" * 1025)
        with self.assertRaises(WrKemError):
            wr_kem.decapsulate(self.block, self.seeds, self.ctx).key("")


class CanonicalJson(unittest.TestCase):
    def test_matches_the_typescript_rules(self) -> None:
        cj = wr_kem.canonical_json
        self.assertEqual(cj({"b": 2, "a": [1, {"d": 1, "c": "x"}]}), b'{"a":[1,{"c":"x","d":1}],"b":2}')
        self.assertEqual(cj({"s": 'a"b\\\n\x01ü'}), '{"s":"a\\"b\\\\\\n\\u0001ü"}'.encode("utf-8"))
        # UTF-16 code unit order: U+1F600 (lead surrogate D83D) sorts before U+FF5E,
        # although its code point is larger.
        self.assertEqual(cj({"～": 1, "\U0001f600": 2}), '{"\U0001f600":2,"～":1}'.encode("utf-8"))
        for bad in (1.5, 2**53, {1: 2}, b"x", "\ud800"):
            with self.assertRaises(WrKemError):
                cj(bad)


if __name__ == "__main__":
    unittest.main()
