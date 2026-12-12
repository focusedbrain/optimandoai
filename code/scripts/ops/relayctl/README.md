# relayctl

Provisioning tool of the BEAP coordination relay with its PostgreSQL store. It runs on the relay
host (the mail-out host), as root, from a root-owned checkout of this repository. It needs
Python 3 and `python3-yaml`, nothing else from outside Ubuntu.

The relay host runs the relay application and the database primary. The main host only releases
the data-volume key over the tunnel; relayctl refuses to run there. relayctl assumes a host
without Plesk; on a Plesk host its checks say what collides.

## Inventory

`/etc/wrdesk-relay/inventory.yaml`, owned by root, not writable by others. It holds no secret.
Start from `inventory.example.yaml`. Unknown settings are refused. `replicas` must be empty and
`backup_repository` null in this version.

## Commands

| Command | What it does |
|---------|--------------|
| `relayctl check` | Read-only preflight. Prints one line per finding (`[ok]`, `[info]`, `[WARN]`, `[FAIL]`) and ends with `check passed` or `check failed: N problem(s)`. Exit code 0 or 1. |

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

It always warns that no backup repository is configured. It reports Plesk, the users of
`libpq5` and the use of ports 80/443.

## Pins

`relayctl_lib/pins.py`: PostgreSQL 18.7, Patroni 4.1.5, pgBackRest 2.60.1 from the PostgreSQL
apt repository; etcd 3.6.17 with its SHA-256. A pin changes only in its own commit.

## Tests

```sh
python3 -I -m unittest discover -s scripts/ops/relayctl/tests -t scripts/ops/relayctl/tests
```

The tests run against a fake host and change nothing. The inventory example test needs PyYAML
and is skipped without it.
