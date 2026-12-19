# hostctl

hostctl sets a host up from bare Ubuntu, by the roles the inventory gives it. One run per host,
attended by the author. It runs on the host, as root, from the host's own checkout of this
repository at a pinned commit. It needs Python 3 and `python3-yaml`, nothing from outside Ubuntu.

| Role | Hosts | State |
|---|---|---|
| `base` | every fresh host (Ubuntu 26.04): the host's only firewall owner, hardening, updates, reboots, health and alerts | built |
| `relay` | the relay host (out1): the coordination relay, its PostgreSQL on an encrypted volume, nginx, the certificate, the backup | built |
| `main-link` | main (Ubuntu 24.04, Plesk): tunnel, key release, alerts; never the base role | built |
| `mail-in`, `mail-out` | the incoming (in1) and outgoing (out1) mail hosts; need the base role | not built yet; `preflight` already shows what they need |

A role is added to a host in the inventory and set up by another run. It never reopens or
closes what another role needs: the base role writes the firewall for all of them.

## Before you start

Most of what can hold up a new host is outside it, at the server provider and at the DNS
provider. `hostctl preflight` lists all of it in one go; it changes nothing, and `apply` runs it
first as well. To run it on a fresh host before anything else, use the bootstrap line below with
`preflight` in place of `apply`. You can prepare everything without it, too:

1. **Ask the server provider first, because their answer is the slowest part (often days).**
   Many providers block the mail ports 25, 465, 587 and 2525 for new servers until you ask them
   to unlock them. Every host needs outbound 587 (or 465) for its own alerts; the outgoing mail
   host also needs outbound 25, the incoming mail host inbound 25. One request usually covers
   all servers of your account. For mail hosts, ask in the same request about reverse DNS if
   setting it in their panel does not work: when the provider's reverse zone does not answer at
   all, only their support can fix it (`preflight` names the zone to give them).
2. **Reverse DNS, for mail hosts**, in the server provider's panel: every public address of the
   host points to the host's full name (for example `37.114.32.42` → `out1.b3ap.com`). Mail
   servers distrust mail from an address without it. A host without a mail role does not need it:
   SSH, updates, time and its own alerts (sent with a login to the alert mailbox provider) work
   without it. An entry for an IPv6 address whose name has no AAAA record is fine.
3. **DNS records**, at your DNS provider: the host's name points to its public address (an A
   record, and an AAAA record only if it is the host's IPv6 address). For mail hosts also: SPF of
   the domain lists the outgoing mail host's addresses (`ip4:`, `ip6:`), a DMARC record
   (`_dmarc.DOMAIN`), and, only once the incoming mail host accepts mail, the MX record pointing
   to it. DKIM comes with the mail role, which prints the record to enter.
4. **The alert mailbox** (see "The alert mailbox" below): a new mailbox used only for alerts, its
   password, and the address where you read mail every day.

`preflight` prints one line per item, `[ok]`, `[missing]`, `[cannot check]` (it cannot be
checked from the host, for example inbound port 25 or the alert mailbox), `[later]` (needed
only when a role that is not built yet goes live, such as the MX record) or `[info]` (not needed
by the host's roles, such as reverse DNS on a host without a mail role), and under every item
that is not ok what it means, who fixes it and what to enter. Its summary says "ready to run
apply", or lists what to do first, longest first. Missing items do not stop `apply`; `check`
still stops where the host itself cannot be set up (for example a name that does not point to
it).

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
| `hostctl preflight [--host NAME]` | Read-only, root. What has to be in place outside the host (see "Before you start"): its name and reverse DNS in public DNS (reverse DNS is needed only with a mail role; a reverse zone that keeps the resolvers waiting, up to 8 s per lookup, or answers SERVFAIL, is reported as the provider's to repair), outbound to the alert port, the package mirrors, time and the public resolvers, what to have ready for the alert mailbox, and for mail hosts port 25, SPF, DMARC, DKIM and MX. Reachability is tested as the user the firewall lets through (`hostctl-alert`, `_apt`, root). Exit 0 when nothing is missing. |
| `hostctl check [--host NAME]` | Read-only. One line per finding (`[ok]`, `[info]`, `[WARN]`, `[FAIL]`, `[QUESTION]`); questions come last; then what to allow in the provider's firewall (see "Firewall"). Exit 0 or 1. |
| `hostctl apply [--host NAME]` | `preflight` (shown, does not stop), `check`; then the alert mailbox explanation and questions (first run, see "The alert mailbox"); then **the plan**: every change, the tool commit (and the previous run's), what is restarted or reloaded. Nothing changes until you type the host's name. Then the changes, the firewall rule set as loaded, the outside check of port 22, the test alert (first run), and what to allow in the provider's firewall. |
| `hostctl apply --dry-run` | `check` and the plan; changes nothing. |
| `hostctl confirm-ssh CODE` | Run in a new SSH session from your own computer during `apply` (see "Firewall"). |
| `hostctl alert-setup`, `hostctl alert-test` | Ask the alert mailbox again (a new password); send one test alert. |
| `hostctl health` | Every minute (`hostctl-health.timer`): the conditions under "Alerts", and refused outbound traffic (see "Refused outbound traffic"). |
| `hostctl reboot-if-required` | In the reboot window (`hostctl-reboot.timer`). |
| `hostctl reboot-gate` | Exit 0 when this host may reboot now, else 1 with the reason. mail-edge's health check asks it. |
| `hostctl relay-volume open [--passphrase]`, `hostctl relay-volume close` | The relay's data volume (`wrdesk-relay-volume.service` runs `open` at boot). `open` unlocks through main's key release and retries every 30 s; `--passphrase` asks for the recovery passphrase instead (main unreachable). |
| `hostctl relay-backup-recorded` | After each backup (`wrdesk-relay-backup@.service`): records the newest backup's time for the relay's `/health`. |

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
  `reboot_window` (`"HH:MM"` UTC, every host with the base role). Roles: `base`, `relay`,
  `main-link`, `mail-in`, `mail-out`. The mail roles need the base role; their mail domain is the
  host name's domain (`out1.b3ap.com`: `b3ap.com`). A host that must not be published (main,
  behind Cloudflare) is named `<something>.invalid` with `ipv4: asked`; only main-link may be.
- `alerts`: `smtp_host`, `smtp_port` and `tls` of the alert mailbox provider (465 implicit or
  587 starttls). Mailbox login, sender, receiving address and password are asked on each host.
- `tunnel`, `key_release`, `relay`: only with a relay host, and then all three. One relay host
  only (F5); the relay role needs the base role; main-link never has it.
- `known_drops` (optional): refused outbound traffic that is known and harmless, see "Refused
  outbound traffic" below.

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
9. The firewall (below). In the same step, after nft has accepted the new rule set and before it
   is loaded, the image's units that only fetch from the internet are switched off (masked, so
   no package update starts them again): `fwupd-refresh` (firmware metadata), `motd-news` (news
   in the login message), `pollinate` (a random seed from the network). Units the image does not
   have are left alone.

## Firewall: one table, one owner

The base role writes `table inet hostctl` and nothing else; fail2ban's table is left alone.
Inbound: policy drop; loopback, replies to this host's own connections, the ICMP and ICMPv6 a
network needs (neighbour discovery included), DHCPv6 replies, and **TCP 22 from any address from
the first rule set on**. No forward chain. The rule set replaces the table in one transaction
(`nft -f`). Each role's own rules are added here when the role is built.

**Outbound: policy drop.** A host sends only what is listed, mostly matched by the user that
sends it. Matching on the user keeps a service account that is taken over from sending anything
else; root could change the table, so the rules do not limit root beyond what is listed for it.

- Traffic inside the host (loopback, also to its own addresses), and replies to connections the
  host accepted (SSH) or opened under the rules below.
- **Late replies, dropped without a log line**: a server on the host answering a connection the
  firewall no longer tracks, typically sshd answering a scanner that has gone (`ACK FIN`,
  `ACK PSH` from port 22). The match: `tcp sport { listening ports } tcp flags & (fin|syn|rst|ack)
  != syn ct state { new, invalid } drop`. `ct state invalid` alone is not enough: conntrack takes
  up a lone ACK as a new connection (its default loose pickup), so the `ACK PSH` kind is "new".
  The rule never swallows a connection the host opens: that always starts with a SYN alone, and
  goes on to the log, from any user and any port. The listening ports come from the inbound rules,
  so a role that listens (25 on the incoming mail host, 443 on the relay) gets the same rule for
  its port.
- The alert sender (user `hostctl-alert`) to the inventory's submission port (587 or 465).
  **No other mail port is open, for no user**: TCP 25 outbound comes only with the mail role on
  the outgoing mail host.
- IPv6 router solicitations, neighbour discovery and multicast listener reports; ping.
- systemd-networkd (user `systemd-network`): DHCP (UDP 67) and DHCPv6 (UDP 547) renewals.
- The local resolver (user `systemd-resolve`) to DNS servers, UDP and TCP 53. Every program's
  name lookups go through it.
- root to the public resolvers of the name check (`9.9.9.9`, `1.1.1.1`, `2620:fe::fe`,
  `2606:4700:4700::1111`), UDP and TCP 53.
- Time sync: UDP 123 (NTP) and TCP 4460 (NTS key exchange), any user, because the time daemon's
  user differs between Ubuntu releases.
- apt and unattended-upgrades (downloads run as user `_apt`): TCP 80 and 443.
- root: TCP 443 (git fetch in the bootstrap line, Ubuntu Pro and ESM).
- With cloud-init installed: root to the provider's metadata service `169.254.169.254`, TCP 80.
- Everything else is refused at once (reject, so programs fail fast instead of waiting), counted
  (counter `out_dropped`, every packet), and logged with the sending user, at most 6 lines a
  minute: `journalctl -k -g hostctl-out-drop`. The health check alerts on it (below).

`check` stops when `_apt`, `systemd-resolve` or `systemd-network` is missing: nft refuses a rule
set that names a missing user. The plan of a run that changes the firewall lists every outbound
rule in one sentence.

A run never cuts the session it runs in: replies and port 22 are accepted before anything is
dropped. A changed rule set is loaded live with a revert armed in systemd
(`hostctl-firewall-revert`, 12 minutes). Every run then prints the rule set as loaded and waits
for the outside check, a **new** SSH connection from your own computer, in one of two forms:

```sh
# in a terminal on your own computer (not logged in to the host):
ssh root@NAME /usr/local/sbin/hostctl confirm-ssh CODE
# in a second SSH session to the host that you open from your own computer after the code appeared:
/usr/local/sbin/hostctl confirm-ssh CODE
```

with the code the first session printed. The first form does not work when pasted into a
session on the host: it would connect from the host to itself (and the host has no key to do
that). It counts only from an address that is not this host's, in a session other than the one
running `apply`, **opened after the code was printed**: hostctl reads when that session's sshd
process started. A session that was already open shows only that an open connection survived
the new rules, not that a new one gets in. Confirmed: the rule set becomes the boot rule set
(`/etc/hostctl/firewall.nft`, `hostctl-firewall.service`) and the revert is disarmed. Not
confirmed within 10 minutes (or the run was cut off): the previous rule set is loaded again.

**The provider's firewall is a second layer, and hostctl never sets it.** `check` and the end of
`apply` print what to allow there for this host, by port only, from the same rules: inbound TCP
22 and ICMP; outbound UDP/TCP 53, UDP 67 and 547 (if it filters DHCP), TCP 80, UDP 123, TCP 443,
TCP 4460, the alert port, and ICMP. Everything else blocked, in particular outbound TCP 25, 465
and 2525 (and 587 when alerts use 465). The provider's firewall cannot tell users apart, and
target addresses (the submission host, mirrors) change without notice, so it filters by port
only; which user may use a port is decided by hostctl's table.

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

**If the test alert fails**, hostctl says at which step, with the address and port, and the
usual cause in plain words:

| Step | Usual cause |
|---|---|
| name lookup | no DNS from the host, or a typo in `alerts.smtp_host` |
| connect, no answer | **the server provider blocks the port** (many block 25, 465, 587 and 2525 for new servers until you ask them to unlock it), less often a wrong host or port in the inventory |
| connect, refused or unreachable | a wrong port, a firewall on the way, or IPv6 without a route |
| greeting | something on the way intercepts mail ports, or the port is wrong |
| TLS, STARTTLS, certificate | port and `tls` do not match (465: implicit, 587: starttls); a certificate that does not match; a wrong clock |
| login | a wrong password; sending from outside programs not switched on; two-factor login on the mailbox |
| sender, recipient, message | the sender differs from the login; the receiving address refused; a sending limit or spam filter |

Every address of the submission host is tried in the order the system gives, at most four, 10
seconds each: IPv6 first when the host has IPv6 and the name has an IPv6 address. Fix the cause,
then `hostctl alert-test` (or `hostctl alert-setup` to give the answers again).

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
not loaded, the drop sensor unable to read the journal or its counter (refused traffic itself has
its own mail, see "Refused outbound traffic"), the clock not synchronized, a reboot pending past its window, a withheld reboot,
**unattended security updates that have not run successfully for 3 days** (warning; the package
lists not refreshed, or unattended-upgrade not finished, as apt's daily jobs record it in
`/var/lib/apt/periodic/update-stamp` and `upgrade-stamp`; counted from the first run until the
first success), and once a week (below) newer builds of held packages.

## Refused outbound traffic

On a healthy host nothing tries to reach anywhere the outbound rules do not allow, so the drop
log stays empty. A program that suddenly does is the clearest cheap sign that someone is on the
host, or that a unit of the image was missed. The health check reads the lines since its last
run (by journal cursor; its first run reads back 7 days), groups them by user and destination
(protocol, address, port), and mails:

- a new user or a new destination **at once**;
- the same user and destination again at most **once an hour**, with the count, first and last
  time since the last alert;
- one mail per run, at most 4 in a row, then one an hour, so that a scan of many destinations
  does not use up the alert mailbox's daily limit; a new user always goes out, with everything
  that waited. Nothing is dropped while it waits.

Late replies from a listening port without SYN (above) are never alerted, also when they were
logged before the rule set dropped them.

The first such alert after a rule set was loaded says so: a unit of the image that the outbound
rules do not allow (a daily or weekly timer) shows up there.

**Known and harmless**: do not open the port. Add the line to the inventory:

```yaml
known_drops:
  - user: root            # as the alert names it: a user name, or the uid
    proto: udp            # tcp, udp, icmp, icmpv6
    port: 443             # optional: any port
    to: "192.0.2.0/24"    # optional: an address or network; any
    hosts: [pack1.b3ap.com]   # optional: every host
    why: what sends it and why it is harmless, in one sentence
```

The traffic stays refused; only its alert stops. `apply` writes the list to
`/etc/hostctl/known-drops.json` as a step of its plan, which shows every entry in one line; the
health check reads only that file, so a new commit alone changes nothing until a plan was
confirmed. If the program is not needed, switch it off instead.

**The log limit, and what it can hide.** The log keeps at most 6 lines a minute (burst 10), so
a flood cannot fill the journal. Someone who knows that can first send 10 refused packets
anywhere, then the one that matters: its line is not written. The noise itself still alerts, so
the cover is not silent, but the destination behind it is not named. Therefore the rule set also
counts every refused packet (`out_dropped`), and the health check compares that count with the
lines it read: the difference is reported as "not in the log: N more refused packets", without
user or destination (`nft list counter inet hostctl out_dropped`). A noisy known line is cover of
the same kind; better switch its program off than mark it known.

What the sensor does not see: traffic the rules allow (root to TCP 443, DNS to the public
resolvers, time on UDP 123 for every user, `_apt` on TCP 80 and 443) is neither refused nor
logged, and an intruder who is root can change the table or delete the journal. It catches a
service account that is taken over, and a careless or automated intruder; against a careful one
the logs have to leave the host.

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
| `/etc/hostctl/known-drops.json` | refused outbound traffic marked known (from the inventory, written by apply) |
| `/var/lib/hostctl/drops.json` | the drop sensor: journal cursor, counter, destinations seen and when they were alerted |
| `/etc/hostctl/link.json` | relay host and main: the other side's public block; on the relay host also main's IPv4 (root, 0600) |
| `/etc/wireguard/wg-relay.key`, `wg-relay.conf` | the tunnel: this host's private key (0600, never leaves the host) and the interface (no secret) |
| `/etc/wrdesk-relay/secrets/` | relay host: database passwords, routing key (root, 0700/0600; generated there, never printed) |
| `/var/lib/wrdesk-relay/pgdata.luks` | relay host: the data volume (LUKS2), mounted at `/var/lib/wrdesk-relay/pgdata` |
| `/var/lib/hostctl/relay-state.json` | relay host: what the relay role did (pins, volume, database, backup, measured reboot); no secret |
| `/var/lib/hostctl/pending-restarts.json` | services a stopped run left to restart or reload (empty after a complete run) |
| `/etc/pgbackrest/pgbackrest.conf`, `conf.d/hostctl-secrets.conf` | relay host: the backup; the second holds the access key and encryption key (postgres, 0600) |
| `/var/lib/tang`, `/etc/systemd/system/tangd.socket.d/50-hostctl.conf` | main: the key release's keys (never leave main) and its socket on the tunnel address |

## The relay role

The relay (`packages/coordination-service`) on the relay host (out1), with its database on a volume
that only main's key release (or the recovery passphrase on paper) opens. The details of each step
are in `hostctl_lib/relay.py`; the plan shows each one before anything changes.

**Before anything is written**, `check` (and so `apply` and `apply --dry-run`) asks the PostgreSQL
repository whether it offers the pinned builds for this Ubuntu release: with exactly the sources and
pin file step 2 would write, in an apt setup of its own in a temporary directory (removed after;
the host's apt setup is neither read nor changed). It stops with one of three reasons: the
repository offers nothing for this release, it offers a newer build than the pin (a pin commit is
needed), or it offers the pinned build and the pin file does not select it (an error in hostctl).
It also asks the host's package lists for the packages taken from Ubuntu. Pins are anchored
regular expressions (`Pin: version /^18\.7-[0-9]+\.pgdg26\.04\+[0-9]+$/`): apt does not read a
glob with a `*` inside as a glob, and matched nothing with the earlier `18.7-*.pgdg26.04+*`.

**Run in four sittings, all by hand:**

1. **out1, `apply`.** Asks once for main's public IPv4 (kept on out1 only, in
   `/etc/hostctl/link.json`; the plan, the rules shown and every message print `<main's IPv4>`
   instead), and for main's public block (Enter: not yet). Installs the pinned server packages and
   the Ubuntu ones, creates the user `wrdesk-relay` (uid and gid 51249), makes the tunnel key and
   loads the firewall. After port 22 is confirmed it prints out1's block:
   `hostctl-link out1 wg=<public key>`. Everything that needs the tunnel waits (`[later]`).
2. **main, the bootstrap line with `--host main.invalid`** (main-link, below). Asks for out1's
   block and prints main's: `hostctl-link main wg=<public key> tang=<thumbprint>`.
3. **main, Plesk's firewall, by hand:** the one rule `check` on main prints.
4. **out1, `apply` again**, with main's block pasted. Then, after the outside check: secrets, the
   data volume (the run asks `create a new volume` first; the recovery passphrase is shown once; the
   run waits for `written down` and for it typed back from paper, then clears the screen), etcd,
   Patroni, the database, the login keys,
   nginx on port 80, the image, the migration, the relay, and a reboot that measures how long the
   relay is down. `health` reports the seconds once the relay answers again.

The certificate follows the DNS switch (RUNBOOK of the relay, "The switch"): once
`relay.optirando.com` points to out1's address, `apply` asks for the Let's Encrypt subscriber
agreement, fetches the certificate and opens 443. Before that, `check` and `apply` show it as
waiting. A second run with nothing new plans nothing; a hostctl commit that leaves the relay's
sources alone keeps the relay running (the image's tag is a hash of their git objects).

**The relay process sends nothing off the host.** It runs in a rootful podman container on the
host's network as uid 51249 (`--user 51249:51249 --read-only --cap-drop=all
--security-opt=no-new-privileges`), listening on 127.0.0.1 only. The firewall's second outbound
rule, right after loopback and before every other rule, refuses and logs every packet of uid 51249:
it cannot use root's HTTPS rule, the time rules or DNS. What it needs from outside is brought to
it: the login keys of `relay.oidc` are fetched by hostctl (root) every 5 minutes and served to it by
nginx on `127.0.0.1:51250`; the database is on loopback. nginx terminates TLS and passes `/beap/`,
`/beap/ws`, `/api/coordination/` and `/health` to it; everything else is 404, and its access log
holds no query strings.

**The image is built on out1 as root** (`podman build --network=host`), from `git archive` of the
checkout's commit, never the work tree. Its traffic leaves as root through root's HTTPS rule and
fetches only pinned things: the base image by digest (Dockerfile), pnpm by version and SHA-512
(`packageManager` in `package.json`, checked by corepack), the npm packages by `pnpm-lock.yaml`
(`--frozen-lockfile`, integrity hashes, no install scripts). No apt in the image.

**The data volume** is a 20 GiB LUKS2 file, unlocked at boot by `wrdesk-relay-volume.service`
through Clevis and main's Tang (pinned by thumbprint), retried every 30 s and never blocking the
boot; Patroni waits for it. The second key slot is the recovery passphrase, shown once and stored
nowhere: with main gone, `hostctl relay-volume open --passphrase` opens it.

A volume is made only after the question, as `pgdata.luks.partial`, and renamed once it is complete
and main's key release has opened it; `relay-state.json` records it. A recorded volume is never made
again: when its file is missing, `check` fails and `apply` stops before any change (put the file
back; only to start the relay empty on purpose, remove the entry `volume` from `relay-state.json`).
An unfinished `.partial` of a stopped run is removed by the next run, after the question.

**A stopped run is finished by the next one.** Every service of the relay and main-link roles is
one step in the same order (`hostctl_lib/services.py`): its unit file, then its settings, then one
change that reloads systemd, enables the unit at boot and starts it (or restarts / reloads it).
Nothing is enabled or started before its unit file exists. The restart or reload a write needs is
recorded in `/var/lib/hostctl/pending-restarts.json` before the write and cleared once done, so a
run that stops in between leaves the record, and the next run restarts the service although its
files are in place. The tests stop sitting 4 at each of its commands in turn and check that the
next run ends where an uninterrupted run ends; the relay test host refuses what Ubuntu refuses
(`tests/prereq.py`: a unit that does not exist, its user, `EnvironmentFile`, program,
`ReadWritePaths`, image and secrets, a unit changed without `daemon-reload`).

**Relay backup.** Off until the inventory has `relay.backup_repository` (format in
`inventory.example.yaml`). Switching it on is that entry and one `apply` on out1: it asks for the
bucket's access key (hidden, twice), makes the repository's encryption key and shows it once (the
run waits for `written down` again), opens TCP 443 for user postgres, writes
`/etc/pgbackrest/pgbackrest.conf` (S3, AES-256-CBC, `retention_full` full backups kept, zstd),
creates the stanza, switches Patroni's `archive_command` to pgBackRest (a reload; `archive_mode`
is on from the start, so no restart), checks the archive, takes the first full backup and enables
the timers: full on `full_day`, differential on the other days, at `time` UTC. `health` alerts when
the newest backup is older than 26 h (critical at 50 h) or WAL archiving fails. The restore test
is in the relay's RUNBOOK.

Pins (`hostctl_lib/pins.py`): PostgreSQL 18.7, Patroni 4.1.5, pgBackRest 2.60.1 from the
PostgreSQL apt repository; etcd 3.6.17 with its SHA-256. A pin changes only in its own commit.

## The main-link role

On main only, never with the base role: Plesk owns main's firewall, SSH and updates, and none of
them is touched; neither are Keycloak and the old relay. The bootstrap line is the same, with
`--host main.invalid` (main is not named in the repository; hostctl does not check its public
name). `apply` on main: Tang's socket is set to `10.77.0.2:7500` before the package is installed
(it never takes port 80); the packages `wireguard-tools` and `tang`; main's alert mailbox; the
tunnel key and `wg-relay` (connects to out1, keepalive 25 s); Tang's keys; a health check every
minute. No outside check (no firewall change), no reboot. It ends with main's block and the Plesk
firewall rule to add by hand: incoming TCP 7500 and ICMP from 10.77.0.1, and, if Plesk filters
outgoing traffic, outgoing UDP to out1 port 51820.

On main, `health` alerts when the tunnel, once seen, has had no handshake for 3 minutes, when the
key release does not answer, and when the disk runs low.

## Tests

```sh
python3 -I -m unittest discover -s scripts/ops/hostctl/tests -t scripts/ops/hostctl/tests
```

They run against a fake host and change nothing. They need PyYAML (`python3-yaml`); with PyYAML
only in the user's site-packages, run them without `-I`.
