# relayctl

Provisioning tool of the BEAP coordination relay with its PostgreSQL store. It runs on the relay
host (the mail-out host), as root, from a root-owned checkout of this repository. It needs
Python 3 and `python3-yaml`, nothing else from outside Ubuntu.

The relay host runs the relay application and the database primary. The main host only releases
the data-volume key over the tunnel; relayctl refuses to run there. relayctl assumes a host
without Plesk; on a Plesk host its checks say what collides.

## Inventory

The relay commit must be written in quotes: YAML reads an unquoted hash made of digits (or digits
and one `e`) as a number, and relayctl refuses it.

`/etc/wrdesk-relay/inventory.yaml`, owned by root, not writable by others. It holds no secret.
Start from `inventory.example.yaml`. Unknown settings are refused. `replicas` must be empty and
`backup_repository` null in this version.

## Commands

| Command | What it does |
|---------|--------------|
| `relayctl check` | Read-only preflight. Prints one line per finding (`[ok]`, `[info]`, `[WARN]`, `[FAIL]`) and ends with `check passed` or `check failed: N problem(s)`. Exit code 0 or 1. |
| `relayctl apply --dry-run` | Runs `check`, then prints every change `apply` would make (with the apt files' contents) and changes nothing. |
| `relayctl apply` | Runs `check`; on any `[FAIL]` it stops and changes nothing. Then installs what this version builds (step 2) and names the steps not built yet. Safe to run again. |

`check` stops on:

- not root; the inventory or the relayctl checkout not owned by root or writable by others;
- a host that is not `relay_host`, or that is `key_release_host`;
- an operating system other than Ubuntu 24.04 (noble) or 26.04 (resolute), an architecture other
  than amd64;
- a container, or virtualization other than KVM (bare metal is accepted);
- no device-mapper, dm-crypt or loop support in the kernel;
- less free space than the data volume plus 2 GiB;
- a used port of the inventory (PostgreSQL, etcd client and peer, Patroni REST, relay);
- another PostgreSQL server package, a postgresql-common cluster, a `postgres` user of unknown
  origin, a pinned package at another version;
- an etcd package, binary, user or unit that relayctl did not install;
- the PostgreSQL apt repository configured outside relayctl;
- rootless podman;
- the relay commit missing from the checkout, or lacking the Dockerfile, migration or role setup.

It prints both pins in full (the PGDG key fingerprint and the etcd SHA-256) with the commands to
confirm them on the host. Confirm them before the first `apply`.

It always warns that no backup repository is configured. It reports Plesk, the users of
`libpq5` and the use of ports 80/443.

## Step 2: packages and etcd

- The PGDG signing key is downloaded over HTTPS and installed only if it holds exactly one primary
  key with the pinned fingerprint (`/etc/apt/keyrings/wrdesk-relay-pgdg.asc`).
- `/etc/apt/sources.list.d/wrdesk-relay-pgdg.sources`: `<codename>-pgdg`, signed by that key only.
- `/etc/apt/preferences.d/wrdesk-relay-pgdg.pref`: every PGDG package at -1, except the pinned
  versions of `postgresql-18`, `postgresql-client-18`, `libpq5`, `patroni`, `pgbackrest` (990:
  chosen over Ubuntu, never a downgrade) and `postgresql-common`, `postgresql-client-common`,
  `postgresql-common-dev` (600).
- `/etc/postgresql-common/createcluster.d/wrdesk-relay.conf`: `create_main_cluster = false`.
- The candidates must match the pins. PGDG keeps only the newest build of each release in its
  index: once it publishes a newer PostgreSQL, Patroni or pgBackRest, the old one is no longer
  offered and `apply` stops; the new version needs its own pin commit.
- apt simulates the install first. A removal, an upgrade of a package outside the pinned set and
  its PGDG dependencies, or any other package from PGDG stops the step. The plan is printed.
- Install with `--no-install-recommends`, plus `python3-etcd` from Ubuntu (Patroni's etcd v3
  store), then `apt-mark hold` on the four packages. Afterwards the versions are verified, no
  PostgreSQL cluster may exist and `patroni.service` must not run.
- etcd: the release tarball is downloaded, its SHA-256 compared with the pin, and only the three
  regular files `etcd`, `etcdctl`, `etcdutl` are written to `/opt/etcd-v3.6.17/` (root, 0755).
  A system user `etcd` is created (no login, no home). No unit yet (step 4).
- `/var/lib/wrdesk-relay/relayctl-state.json` (root, 0600) records what relayctl installed;
  `check` reads it to tell relayctl's etcd from a foreign one.

`libpq5` becomes PGDG's 18.7 build for every program on the host; `check` lists its users.

## Pins

`relayctl_lib/pins.py`: PostgreSQL 18.7, Patroni 4.1.5, pgBackRest 2.60.1 from the PostgreSQL
apt repository; etcd 3.6.17 with its SHA-256. A pin changes only in its own commit.

## Tests

```sh
python3 -I -m unittest discover -s scripts/ops/relayctl/tests -t scripts/ops/relayctl/tests
```

The tests run against a fake host and change nothing. The inventory example test needs PyYAML
and is skipped without it.
