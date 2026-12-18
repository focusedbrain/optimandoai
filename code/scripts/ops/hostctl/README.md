# hostctl

hostctl sets a host up from bare Ubuntu, by the roles the inventory gives it. One run per host,
attended by the author. It runs on the host, as root, from the host's own checkout of this
repository at a pinned commit. It needs Python 3 and `python3-yaml`, nothing from outside Ubuntu.

| Role | Hosts | State |
|---|---|---|
| `base` | every fresh host (Ubuntu 26.04): the host's only firewall owner, hardening, updates, reboots, health and alerts | built |
| `relay` | the relay host (out1): the coordination relay and its PostgreSQL | not built yet (its checks and package step exist, see below) |
| `main-link` | main (Ubuntu 24.04, Plesk): tunnel, key release, alerts; never the base role | not built yet |

A role is added to a host in the inventory and set up by another run. It never reopens or
closes what another role needs: the base role writes the firewall for all of them.

## Bootstrap: one line per host

As root on the fresh host, with `COMMIT` the full hash to run and `NAME` the host's name in the
inventory:

```sh
apt-get update && apt-get install -y git python3-yaml && { test -d /opt/hostctl/checkout/.git || git clone --filter=blob:none --no-checkout https://github.com/focusedbrain/optimandoai.git /opt/hostctl/checkout; } && git -C /opt/hostctl/checkout fetch --filter=blob:none origin main && git -C /opt/hostctl/checkout -c advice.detachedHead=false checkout --detach COMMIT && /opt/hostctl/checkout/code/scripts/ops/hostctl/hostctl apply --host NAME
```

The repository is public and fetched over HTTPS without credentials; the commit hash pins what
runs. The same line, with a new commit, is how a host moves to a new version. Nothing else is
done by hand on the host.

## Commands

| Command | What it does |
|---|---|
| `hostctl check [--host NAME]` | Read-only. One line per finding (`[ok]`, `[info]`, `[WARN]`, `[FAIL]`, `[QUESTION]`); questions come last. Exit 0 or 1. |
| `hostctl apply [--host NAME]` | `check`; then the alert mailbox explanation and questions (first run, see "The alert mailbox"); then **the plan**: every change, the tool commit (and the previous run's), what is restarted or reloaded. Nothing changes until you type the host's name. Then the changes, the firewall rule set as loaded, and the outside check of port 22. |
| `hostctl apply --dry-run` | `check` and the plan; changes nothing. |
| `hostctl confirm-ssh CODE` | Run from a second SSH session during `apply` (see below). |
| `hostctl alert-setup`, `hostctl alert-test` | Ask the alert mailbox again (a new password); send one test alert. |
| `hostctl health` | Every minute (`hostctl-health.timer`). |
| `hostctl reboot-if-required` | In the reboot window (`hostctl-reboot.timer`). |
| `hostctl reboot-gate` | Exit 0 when this host may reboot now, else 1 with the reason. mail-edge's health check asks it. |

`check` stops (`[FAIL]`) on: not root; not running from `/opt/hostctl/checkout`; a checkout not
owned by root, writable by others, or with local changes; a host name whose public A record is
missing or not one of this host's global addresses, or whose AAAA record (none is fine) is not
(the wrong server, or its DNS record not corrected yet); no public resolver answering; an
inventory address that is not on this host; an operating system other than Ubuntu 26.04 for the
base role; not amd64; a container or virtualization other than KVM; root without any
authorized key.

What it cannot decide is a `[QUESTION]`, printed last: which inventory host this is (when the
host does not call itself by an inventory name: run again with `--host`); an nftables table that
is neither hostctl's nor fail2ban's; ufw active; `nftables.service` enabled (its config starts
with `flush ruleset`); sshd not on port 22; an inventory setting only the author knows
(`alerts.smtp_host`).

It warns when less than 25 % of memory is available, or less than 20 % or 5 GiB of disk is free,
and when `/etc/hosts` sends the host's name to an address that is not on this host.

**The name check asks public DNS, never `/etc/hosts`.** The system resolver (`getent`, and the
local stub systemd-resolved) answers the host's own name from `/etc/hosts`, where Ubuntu and the
provider image map it to `127.0.1.1`. hostctl asks, directly over UDP port 53 (TCP for a truncated
answer), Quad9 `9.9.9.9`, Cloudflare `1.1.1.1`, then `2620:fe::fe` and `2606:4700:4700::1111`
(`hostctl_lib/dns.py`), and uses the first that answers both A and AAAA (NOERROR or NXDOMAIN);
a timeout, REFUSED or SERVFAIL moves to the next. When none answers, check stops and lists what
each one said. A loopback line for the name in `/etc/hosts` is reported as `[info]`.

## Inventory (version 2)

`inventory.yaml` next to this file, read from the host's checkout. No secret and no personal
address belongs in it. The whole format, with the relay sections, is in
`inventory.example.yaml`. Unknown settings are refused.

- `hosts`: full name -> `roles`, optional `ipv4`/`ipv6` (checked to be this host's),
  `reboot_window` (`"HH:MM"` UTC, every host with the base role).
- `alerts`: `smtp_host`, `smtp_port` and `tls` of the alert mailbox provider (465 implicit or
  587 starttls). Mailbox login, sender, receiving address and password are asked on each host.
- `tunnel`, `key_release`, `relay`: only with a relay host, and then all three. One relay host
  only (F5); the relay role needs the base role; main-link never has it.

## The base role

In this order, each item only where the host differs from it (a second run plans nothing):

1. Host name and `/etc/hosts` (`127.0.1.1 NAME SHORT`, replacing any other `127.0.1.1` line;
   other lines are left as they are); cloud-init keeps them
   (`/etc/cloud/cloud.cfg.d/99-hostctl.cfg`). On the host itself the name stays loopback: no
   role may rely on its own name resolving to its public address there (listen and advertise
   addresses are given as addresses).
2. Time sync on.
3. Packages: `nftables`, `unattended-upgrades`, `git`, `python3-yaml` where missing, nothing
   removed. On the first run, the pending security updates.
4. The alert sender's system user `hostctl-alert`; the alert mailbox (`/etc/hostctl/alert.json`,
   and the password in `/etc/hostctl/alert-smtp-password`, root, 0600).
5. journald: kept on disk, at most 500 MB.
6. Updates: security updates unattended, daily; apt never reboots by itself
   (`/etc/apt/apt.conf.d/52hostctl-updates`).
7. SSH, one form only: port 22 from any address, keys only, passwords off. hostctl reads what
   sshd uses (`sshd -T`) and writes `/etc/ssh/sshd_config.d/00-hostctl.conf` only where a
   setting has drifted, tests it with `sshd -t` (and takes it back if sshd refuses it), then
   reloads sshd: open sessions stay. **It never touches any `authorized_keys`**: the author's
   keys are neither removed, replaced nor reordered. fail2ban stays as it is.
8. `/usr/local/sbin/hostctl` and the units: `hostctl-firewall.service`, `hostctl-health.timer`
   (every minute), `hostctl-reboot.timer` (the reboot window).
9. The firewall (below).

## Firewall: one table, one owner

The base role writes `table inet hostctl` and nothing else; fail2ban's table is left alone.
Inbound: policy drop; loopback, replies to this host's own connections, the ICMP and ICMPv6 a
network needs (neighbour discovery included), DHCPv6 replies, and **TCP 22 from any address from
the first rule set on**. Each role's own rules are added here when the role is built. Outbound:
open; the alert user's submission port is accepted first, so a role that later blocks outgoing
submission never blocks this host's alerts. No forward chain. The rule set replaces the table in
one transaction (`nft -f`).

A run never cuts the session it runs in: replies and port 22 are accepted before anything is
dropped. A changed rule set is loaded live with a revert armed in systemd
(`hostctl-firewall-revert`, 12 minutes). Every run then prints the rule set as loaded and waits
for the outside check: from your own computer, a second SSH session runs

```sh
ssh root@NAME /usr/local/sbin/hostctl confirm-ssh CODE
```

with the code the first session printed. It counts only from an address that is not this host's,
in a session other than the one running `apply`. Confirmed: the rule set becomes the boot rule
set (`/etc/hostctl/firewall.nft`, `hostctl-firewall.service`) and the revert is disarmed. Not
confirmed within 10 minutes (or the run was cut off): the previous rule set is loaded again.

## The alert mailbox

Each host sends its own alerts to you by e-mail: a failed update, a reboot that is not possible,
a full disk. It sends them from an alert mailbox, through the submission host named in the
inventory (`alerts.smtp_host`). The first `hostctl apply` on a host explains this and then asks
for the mailbox; `hostctl alert-setup` asks again later.

**What it exposes.** The mailbox password is stored on the host, in
`/etc/hostctl/alert-smtp-password`, readable by root only (file 0600, folder `/etc/hostctl` 0700).
Whoever takes over the host can send mail from this mailbox and read what is in it.

**So create a new mailbox, used for nothing else.** Never a personal or business mailbox, never
one that receives password resets for other accounts. Give it a neutral address: no personal
name, no company name, no host name. One mailbox can serve all your hosts.

**What the mailbox needs at your provider:**
- sending from an outside program allowed (SMTP; at some providers the switch is named POP3/IMAP);
- login and sender the same address;
- no two-factor login on it, or an app password instead (where the provider offers app
  passwords, one per host lets you withdraw a single host).

**The questions.** Login: the full address of the alert mailbox. Then hostctl asks once whether
this is a mailbox created only for alerts; anything but `yes` stops before any change. Sender:
preset with the login, Enter takes it over. Receiving address: where you read mail every day;
this one may be a personal or business address, and no password is asked for it. Password: of
the alert mailbox, typed twice, not shown. Ctrl+C at any question stops; nothing on the host has
changed until you confirm the plan.

**If the test alert fails**, the usual causes are: sending from an outside program not switched
on at the provider, a wrong password, a sender that differs from the login, or two-factor login
on the mailbox. Fix it at the provider or with `hostctl alert-setup`, then `hostctl alert-test`.

## Alerts

Every host sends its own alerts directly, over SMTP submission at the provider in the
inventory, as the user `hostctl-alert` (TLS always, certificate and host name verified, login
only inside TLS). No host depends on another to report its own state. The password is asked on
the host, kept only there, and never copied between hosts. Sender and receiving address may not
be in our own domains.

On change, not every minute: a new or worse condition is sent at once; while it lasts it is
repeated at most every 6 hours; when it is over one "recovered" message follows. An information
alert is sent once. A failed send is logged and tried again at most every 5 minutes.

The base role's conditions: disk (below 20 % or 5 GiB: warning; below 5 % or 1 GiB: critical),
memory (below 25 % available: warning; below 10 %: critical), failed units, the firewall table
not loaded, the clock not synchronized, a reboot pending past its window, a withheld reboot, and
once a week (below) newer builds of held packages.

## Reboots

apt never reboots. `hostctl-reboot.timer` runs in the host's `reboot_window` (UTC): when an
update needs a reboot, an alert names the reason and the packages, and the host reboots, at most
once in 6 hours. On the relay host the reboot also needs the key release on main (Tang) to answer
through the tunnel, because the relay's data volume is unlocked from there after a boot.
Otherwise it is withheld with a critical alert naming the reason, and the health check tries
again every 30 minutes. This rule was mail-edge's relay mark (`f97db6a9`); mail-edge's own
health reboot asks it through `hostctl reboot-gate`.

## Held packages

The database packages never update unattended (`apt-mark hold`). Once a week the health check
compares every held package with the newest build in the configured repositories, and an etcd
installed by hostctl with etcd's latest release; each newer one is one information alert. A
failed lookup is tried again the next day.

## Files

| Path | What |
|---|---|
| `/opt/hostctl/checkout` | the repository at the pinned commit (root, not writable by others, no local changes) |
| `/etc/hostctl/` | the alert mailbox and its password, the boot firewall rule set (root, 0700/0600) |
| `/var/lib/hostctl/state.json` | the host's name, the commit of the last run, reboot and weekly-check state; no secret |
| `/var/lib/hostctl/alerts.json` | which alerts were sent when |

## The relay role (not run yet)

The relay role is the next step. Its read-only checks (`relay_checks.py`) and its package step
(`relay_packages.py`, PGDG packages and etcd) were built earlier as the tool's steps 1 and 2 and
are kept unchanged; `hostctl apply` does not run them yet. Pins (`hostctl_lib/pins.py`):
PostgreSQL 18.7, Patroni 4.1.5, pgBackRest 2.60.1 from the PostgreSQL apt repository; etcd
3.6.17 with its SHA-256. A pin changes only in its own commit.

## Tests

```sh
python3 -I -m unittest discover -s scripts/ops/hostctl/tests -t scripts/ops/hostctl/tests
```

They run against a fake host and change nothing. They need PyYAML (`python3-yaml`); with PyYAML
only in the user's site-packages, run them without `-I`.
