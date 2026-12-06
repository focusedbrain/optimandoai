# NIST ACVP test vectors (ML-KEM-768, ML-DSA-65)

Source: the official NIST ACVP server repository, https://github.com/usnistgov/ACVP-Server,
directory `gen-val/json-files`, pinned to commit `c719d09ba78c58c8a2083f0967c23fafb2e088bc`.
Fetched once on 2026-12-06T19:18:23Z (UTC), as agreed for this project. Only the test groups used by
this project are kept; `extract-acvp.cjs` reproduces the extracted files from the originals.

| Original file (URL) | Original SHA-256 | Bytes | Extracted file | Extracted SHA-256 | tgIds kept | Tests |
|---|---|---|---|---|---|---|
| https://raw.githubusercontent.com/usnistgov/ACVP-Server/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files/ML-KEM-keyGen-FIPS203/internalProjection.json | `1708c2d54d17a53577cd56694c002ef7a6687baaf05d567a077fee770a56d713` | 558841 | `ML-KEM-768-keyGen.json` | `188fc46d17f1558c9d4f041e6a32d7ccda06714427e647db69cad3f4a7304daa` | 2 | 25 |
| https://raw.githubusercontent.com/usnistgov/ACVP-Server/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files/ML-KEM-encapDecap-FIPS203/internalProjection.json | `42d4cf0816c9998fd43259ffd28773944be096a94dff2140346fa3f6de75f055` | 1466549 | `ML-KEM-768-encapDecap.json` | `279a9f0bd1b7262356280aa76d46edbb3ae4a68b96e7d9e3956cf716d8b919e8` | 2, 5, 9, 10 | 55 |
| https://raw.githubusercontent.com/usnistgov/ACVP-Server/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files/ML-DSA-keyGen-FIPS204/internalProjection.json | `d4f2771fcb883f8cb77503b6e10416b0e2d4f7c20f5cd4998fa387a3b8ac9c8c` | 882437 | `ML-DSA-65-keyGen.json` | `7febe0990474bbb0334dd6ce82762b02b1cd69700c0e28b43b37697174f8cd35` | 2 | 25 |
| https://raw.githubusercontent.com/usnistgov/ACVP-Server/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files/ML-DSA-sigGen-FIPS204/internalProjection.json | `ba88872cab864233a00a440bd8702fc6592ab28c46f556d608c82e36a6b0d3b6` | 8959562 | `ML-DSA-65-sigGen.json` | `f27967f2bc8e602a33773f453475d8be684614456e1f96122dbf2ef09cb12948` | 3, 10, 15, 22 | 60 |
| https://raw.githubusercontent.com/usnistgov/ACVP-Server/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files/ML-DSA-sigVer-FIPS204/internalProjection.json | `4854f7925098fab1a5d934ad9d18c7173588257fded326749977630d5fe9173a` | 4641144 | `ML-DSA-65-sigVer.json` | `dc86ee037c300c75ce3894920a85b6911bdd4c0b9e97a57295805af9b7034ca6` | 3, 10 | 30 |

The test `acvp.kat.test.ts` checks the SHA-256 of each extracted file against this table before
using it, so an edited vector file fails loudly instead of silently weakening the test.
