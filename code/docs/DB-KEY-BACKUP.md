# Database encryption at rest and key backup

## What is encrypted

Every desktop database is a SQLite file encrypted with SQLite3 Multiple Ciphers (SQLCipher v4
scheme, raw 256-bit key, no plaintext in the database, `-wal` or `-shm` file). The driver is
`better-sqlite3-multiple-ciphers`; see `apps/electron-vite-project/electron/main/db/sqlite.ts`.

| Database | Key | Key file (under `~/.opengiraffe`) |
|---|---|---|
| `electron-data/orchestrator.db` | orchestrator DEK | `electron-data/orchestrator.key` |
| `wrc-security.db` | orchestrator DEK | same |
| `electron-data/handshake-ledger.db` | ledger DEK, one per account | `electron-data/handshake-ledger.<account>.key` |
| `connect-offers.db` | connect-offer DEK | `connect-offers.key` |
| vault files | derived from the vault password | none (password) |

Each key file holds the key wrapped by the operating system account (Electron `safeStorage`:
DPAPI on Windows, Keychain on macOS, libsecret or KWallet on Linux). On Linux the app refuses to
run its databases with the `basic_text` backend (no keyring). A key file copied to another PC, or
kept across a reinstall of the operating system, cannot be unwrapped there.

When a database file is plain SQLite (written before encryption) or its key file is missing, the
app does not convert it: it renames it to `<file>.plaintext-<time>.bak` or
`<file>.nokey-<time>.bak` and starts a new encrypted database. A key file that exists but cannot be
unwrapped stops the database from opening; nothing is renamed or deleted.

## Backing up the keys

The app exports the keys into one file protected by a passphrase (scrypt N=2^17, r=8, p=1;
AES-256-GCM; every header field is authenticated). Close WR Desk first; the command opens no
window and no database.

```powershell
$env:WRDESK_DB_KEYS_PASSPHRASE = 'at least twelve characters'
& "C:\path\to\WRDeskT.exe" --export-db-keys=D:\backup\wrdesk-db-keys.json
Remove-Item Env:WRDESK_DB_KEYS_PASSPHRASE
```

Instead of the environment variable, `--passphrase-file=<file>` reads the first line of a file
(delete it afterwards). The result is shown in a message box and appended to
`~/.opengiraffe/logs/db-keys.log`; the passphrase is never logged. The command refuses to overwrite
an existing backup file.

Keep the backup file and the passphrase in different places. Anyone with both can decrypt the
databases.

## Restoring on a new PC or after a reinstall

1. Install WR Desk. Do not start it yet if you will copy database files.
2. Copy the database files (and the vault files) from the old machine into `~/.opengiraffe`.
3. Restore the keys, with WR Desk closed:

   ```powershell
   $env:WRDESK_DB_KEYS_PASSPHRASE = '<the passphrase>'
   & "C:\path\to\WRDeskT.exe" --restore-db-keys=D:\backup\wrdesk-db-keys.json
   Remove-Item Env:WRDESK_DB_KEYS_PASSPHRASE
   ```

4. Start WR Desk normally. Log in; the vault opens with its password.

Restore checks every key before it writes any:

- no key file: it is created;
- the same key is already there: unchanged;
- a key file that this account cannot unwrap (copied from the old machine): replaced, the old file
  kept as `<file>.replaced-<time>.bak`;
- a different key that this account can unwrap (WR Desk was started here and made new keys):
  the restore stops with `CONFLICT` and writes nothing. Add `--replace` only if you copied the old
  database files over the new ones; the replaced key files are kept as `.bak`.

If WR Desk was started before the keys were restored, it may have set the copied databases aside
as `<file>.nokey-<time>.bak`. Close WR Desk, rename them back to their original names (also
`-wal`/`-shm`), restore with `--replace`, and start WR Desk.

## Restore test (documented procedure)

Automated: `electron/main/db/__tests__/keyBackup.test.ts` simulates two OS accounts: export on A,
copy an encrypted database and its unreadable key file to B, restore, and open the database on B;
also wrong passphrase, changed header, conflict, crafted key names, and the command mode.

Manual, with the real secure storage, without touching your own keys: run the app with a
temporary home directory (`USERPROFILE` and `HOME` pointing to an empty folder), restore a test
backup, restore it again (all keys `unchanged`, which also proves the wrapped keys survive a
restart), export, and check that the exported keys equal the ones restored.

## File format

```
{ "format": "wr-db-key-backup", "v": 1, "created_at": "<ISO time>",
  "kdf": { "name": "scrypt", "N": 131072, "r": 8, "p": 1, "salt": "<16 bytes b64url>" },
  "aead": "AES-256-GCM", "nonce": "<12 bytes b64url>", "ciphertext": "<b64url, tag appended>" }

key       = scrypt(NFC(passphrase), salt, N, r, p, 32 bytes)
AAD       = UTF-8 of JSON.stringify([format, v, created_at, "scrypt", N, r, p, salt, aead])
plaintext = {"keys":[{"name":"electron-data/orchestrator.key","key":"<64 hex>"}, ...]}
```

Restore accepts only the key names listed in the table above, N between 2^14 and 2^20 (a power
of two), r=8 and p=1.

## Known limit

On Windows, Chromium keeps the key that `safeStorage` uses in `electron-data/Local State` and
writes that file on a normal shutdown (or shortly after it changes). If the app is killed within
seconds of creating a new database key on a fresh profile, that key file may not be readable at
the next start; the database then does not open (nothing is deleted). The backup command itself
always shuts down normally after a successful run.
