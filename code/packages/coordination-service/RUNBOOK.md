# Coordination relay: runbook

## The way back: the old relay on main

The old relay is the container `beap-coordination` on main, with its SQLite database in the volume
`beap-coordination-data`. It stays as it is when the relay moves to PostgreSQL on out1, and it is the
way back: pointing `relay.optirando.com` at main again needs no deploy.

**The last commit that still contains the SQLite store:**
`f97db6a978d171eefb629b6f660aaa5037735e57` (`f97db6a9`). The next commit, `d8d4c233`, removed it.
Every later commit builds a relay that runs on PostgreSQL only.

`scripts/ops/deploy-podman.sh` (the deploy script of the old relay) refuses, before it changes
anything:

- unless `relay.optirando.com` resolves to an address of main, and
- when the commit it is asked to deploy has no SQLite store.

So a deploy from `main` is always refused. An emergency fix of the old relay is deployed from a
branch of `f97db6a9`, as below.

### Emergency fix of the old relay

Use this only while main serves the relay: before the switch to out1, or after going back to main.

**1. On a development machine: the fix on a branch of the last commit with the store.**

```
git fetch origin
git switch -c relay-sqlite-fix f97db6a978d171eefb629b6f660aaa5037735e57
```

Make the fix under `code/packages/coordination-service/` only. At that commit the relay's tests run
on SQLite without a container:

```
cd code
pnpm install --frozen-lockfile
pnpm test:prepare
pnpm test:relay-contract
node scripts/vitest-electron.cjs run packages/coordination-service/__tests__
```

Commit the fix, then push the branch:

```
git push origin relay-sqlite-fix
```

The fix has to be made a second time for the PostgreSQL relay on `main`. It is a separate change
with its own commit, never a merge of this branch.

**2. On main, as root: check where the relay name points and what is running.**

```
getent ahosts relay.optirando.com
ip -o addr show
curl -s http://localhost:51249/health
```

The first command must list an address that the second shows on main. Otherwise stop: the relay
is on out1, and this procedure does not apply. Note the `build.commit` that `/health` reports. If it
is older than `f97db6a9`, the fix also brings every relay change between that commit and
`f97db6a9`. Read `git log <running commit>..f97db6a9 -- code/packages/coordination-service` before
going on.

**3. On main, as root: deploy the branch.**

Start from the current `main` checkout, so that the script with the DNS guard runs first:

```
cd /opt/beap/code
git fetch origin main
git checkout -B main origin/main
BRANCH=relay-sqlite-fix bash scripts/ops/deploy-podman.sh
```

What the script does:

1. It checks the name (the DNS guard).
2. It updates the checkout to `origin/relay-sqlite-fix`.
3. It runs that branch's own copy of the script, the old deploy without the guards. That copy then:
   - builds the image;
   - backs up the database while the container is stopped;
   - starts the new container;
   - requires `/health` 200 with the new commit;
   - rolls back to `beap-coordination:previous` if the new container does not become healthy.

It ends with a green "Success 200" or a red "Failed to Deploy" banner.

**4. Afterwards.**

- `curl -s http://localhost:51249/health` reports the fix commit and `"storage_encrypted":true`.
- Leave the branch on origin as the record of what runs on main.
- The previous image stays as `beap-coordination:previous` until the next deploy.

## The relay on out1 (hostctl)

out1 runs the relay as hostctl's relay role (`scripts/ops/hostctl/README.md`, "The relay role"): the
container `wrdesk-relay` as uid 51249, PostgreSQL under Patroni, its data on a LUKS2 volume that
main's key release unlocks. Nothing is carried over from the old relay: the new one starts empty,
and every device registers again.

### The switch

1. `hostctl apply` on out1 has run through, `curl -s http://127.0.0.1:51249/health` on out1 answers
   200, and `hostctl check` shows the certificate as waiting for the DNS switch.
2. At the DNS provider: the A record of `relay.optirando.com` to out1's IPv4, DNS only (not
   proxied), no AAAA record.
3. On out1: `hostctl apply` again. It sees the name pointing here, asks for the Let's Encrypt
   subscriber agreement, fetches the certificate and switches nginx to 443. The relay keeps running.
4. The two-device test on `relay.optirando.com`: both devices sign in, pair, send a capsule each way,
   the recipient acknowledges.

If a step fails: the A record goes back to main's address. The old relay on main has not been
touched and serves again as soon as the name points there (the TTL of the record, a few minutes).

### Restore test

Proves that the backup in the repository can be read back with the encryption key on paper and
gives the same database. It runs on out1, as root, next to the running relay, which it does not
touch. It needs the backup switched on (`relay.backup_repository`, one apply) and at least one full
backup (`pgbackrest --stanza=relay info`, as user postgres). Run it after switching the backup on,
and then every quarter.

**1. Room and an empty directory on the volume** (the restore must stay on the encrypted volume):

```
df -h /var/lib/wrdesk-relay/pgdata
sudo -u postgres du -sh /var/lib/wrdesk-relay/pgdata/data
install -d -o postgres -g postgres -m 0700 /var/lib/wrdesk-relay/pgdata/restore-test
install -d -o postgres -g postgres -m 0700 /run/wrdesk-restore-test
```

Free space must be larger than the database.

**2. Restore the newest backup into it**, without archiving (a restored copy must never write into
the repository):

```
sudo -u postgres pgbackrest --stanza=relay --pg1-path=/var/lib/wrdesk-relay/pgdata/restore-test \
  --archive-mode=off --type=immediate --target-action=promote restore
```

**3. Start it on a socket only**, no TCP port, no archiving, no Patroni:

```
sudo -u postgres /usr/lib/postgresql/18/bin/pg_ctl -D /var/lib/wrdesk-relay/pgdata/restore-test -w -t 600 \
  -o "-c listen_addresses='' -c port=55432 -c unix_socket_directories=/run/wrdesk-restore-test -c archive_mode=off -c hba_file=/var/lib/wrdesk-relay/pgdata/restore-test/pg_hba.conf" start
```

If `pg_hba.conf` is not in the restored directory (Patroni can keep it elsewhere), write one line
into it first: `local all postgres peer`.

**4. Compare.** The same query against the live database and against the copy:

```
Q="SELECT version, name, checksum FROM relay_meta.schema_migrations ORDER BY version;
SELECT n.nspname || '.' || c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname IN ('relay', 'relay_meta') AND c.relkind IN ('r','v','S','f','p') ORDER BY 1;
SELECT 'capsule', count(*) FROM relay.capsule UNION ALL SELECT 'handshake', count(*) FROM relay.handshake
 UNION ALL SELECT 'handshake_closed', count(*) FROM relay.handshake_closed
 UNION ALL SELECT 'pairing_code', count(*) FROM relay.pairing_code
 UNION ALL SELECT 'removal_log', count(*) FROM relay.removal_log;"
sudo -u postgres psql -X -At -h /var/run/postgresql -p 5432 -d relay -c "$Q" > /run/wrdesk-restore-test/live.txt
sudo -u postgres psql -X -At -h /run/wrdesk-restore-test -p 55432 -d relay -c "$Q" > /run/wrdesk-restore-test/copy.txt
diff /run/wrdesk-restore-test/live.txt /run/wrdesk-restore-test/copy.txt && echo "restore test: same"
```

The migrations and the list of tables must be the same. Row counts may differ by what changed since
the backup (capsules come and go within minutes); a count of 0 in the copy where the live database
has many, or a missing table, is a failed test. Note the result and the date in the operations log.

**5. Remove the copy**:

```
sudo -u postgres /usr/lib/postgresql/18/bin/pg_ctl -D /var/lib/wrdesk-relay/pgdata/restore-test -m fast stop
rm -rf /var/lib/wrdesk-relay/pgdata/restore-test /run/wrdesk-restore-test
```

A failed restore (step 2 or 3) means the backup cannot be relied on: find out why before anything
else changes on the relay, and keep the encryption key from the first run on paper.

### Restore after losing out1's data

On a host set up again by hostctl with the same inventory: run apply until the backup is switched
on, with the same bucket, the access key and the encryption key from paper (in
`/etc/pgbackrest/conf.d/hostctl-secrets.conf`, `repo1-cipher-pass=`). Stop the relay and Patroni
(`systemctl stop wrdesk-relay wrdesk-relay-patroni`), empty `/var/lib/wrdesk-relay/pgdata/data`, run
step 2 above with `--pg1-path=/var/lib/wrdesk-relay/pgdata/data` and without `--archive-mode=off`,
remove the cluster's keys from etcd (`ETCDCTL_API=3 etcdctl --endpoints=127.0.0.1:2379 del --prefix
/service/wrdesk-relay/`), start Patroni, then the relay. Devices keep what they had at the backup.
