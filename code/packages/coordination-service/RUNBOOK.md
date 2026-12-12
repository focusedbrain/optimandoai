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
