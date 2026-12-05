# DNS for mail-edge

All zones are at Cloudflare. Every record below is **DNS only** (grey cloud):
a proxied record hides the real address and breaks mail. Values in angle
brackets come from the config file or from the commands named.

Current state assumed: A records for `in1` and `out1` exist, SPF is
`v=spf1 -all`, DMARC is `p=reject`, there is no MX. IPv4 only: no AAAA
records unless the config lists IPv6 addresses (then add AAAA and PTR for
them the same way).

The steps are in order. Do not skip ahead: the MX goes in only after intake
passes its checks (step 4), and DANE comes last because it needs DNSSEC
(step 7).

| Host | Address | Role |
|---|---|---|
| `in1.b3ap.com` | 87.106.187.35 | intake (MX target) |
| `out1.b3ap.com` | 85.215.199.236 | sender |

## 1. Addresses and reverse DNS (before install)

| Zone | Name | Type | Value |
|---|---|---|---|
| b3ap.com | `in1` | A | `87.106.187.35` |
| b3ap.com | `out1` | A | `85.215.199.236` |

Reverse DNS is set at the hosting provider, not at Cloudflare:

| Address | PTR |
|---|---|
| 87.106.187.35 | `in1.b3ap.com` |
| 85.215.199.236 | `out1.b3ap.com` |

The sender's preflight (`mail-edge preflight`) requires PTR = hostname and
A(hostname) = address. Sending stays disabled until both hold.

## 2. Sender authentication: SPF and DKIM (before the sender sends)

SPF for the primary domain authorises out1 only. The alias domains never
send. The two host names get their own records (HELO identity).

| Zone | Name | Type | Value |
|---|---|---|---|
| b3ap.com | `@` | TXT | `v=spf1 ip4:85.215.199.236 -all` |
| b3ap.com | `out1` | TXT | `v=spf1 ip4:85.215.199.236 -all` |
| b3ap.com | `in1` | TXT | `v=spf1 -all` |
| b3apmail.com | `@` | TXT | `v=spf1 -all` (unchanged) |
| beapmail.com | `@` | TXT | `v=spf1 -all` (unchanged) |

If other services send mail as `@b3ap.com` (newsletters, ticketing), add
their mechanisms to the first record before you change it; otherwise their
mail fails DMARC `p=reject`.

DKIM: run `mail-edge dkim-record` on out1. It prints the record for the
selector in `DKIM_SELECTOR`; the key was generated on out1 and never leaves
it.

| Zone | Name | Type | Value |
|---|---|---|---|
| b3ap.com | `<DKIM_SELECTOR>._domainkey` | TXT | `v=DKIM1; k=rsa; p=<from dkim-record>` |

Cloudflare splits long TXT values itself; paste the value as one string.

Then on out1: `mail-edge preflight` must pass (PTR, A, DKIM, SPF).

## 3. DMARC

DMARC already rejects. Keep `p=reject`, add the subdomain policy and strict
alignment (out1 signs with `d=b3ap.com` and uses envelope senders at
`b3ap.com`, so both align strictly). Aggregate reports are optional; if you
add `rua`, the address must be in the recipient table.

| Zone | Name | Type | Value |
|---|---|---|---|
| b3ap.com | `_dmarc` | TXT | `v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s` |
| b3apmail.com | `_dmarc` | TXT | `v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s` |
| beapmail.com | `_dmarc` | TXT | `v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s` |

With reports: append `; rua=mailto:dmarc-reports@b3ap.com` to the first
record and push `dmarc-reports@b3ap.com` in the recipient table.

## 4. MX (only after intake passes its checks)

Set the MX records only when all of these hold:

1. `install.sh --role intake` finished and `mail-edge selftest` on in1
   passes (capture digests identical, BDAT, bare LF, `From ` line and
   leading whitespace refused, unknown recipients refused).
2. The main server's link pushed the recipient table: `mail-edge status` on
   in1 shows the same `recipients` `version` and `applied`, and no
   `recipients-missing` alert.
3. The main server pushed the certificate (`mail-edge-main cert-renew`),
   and out1's watch reports no `intake-smtp` alert (STARTTLS offered,
   certificate valid for `in1.b3ap.com`).
4. The pull works end to end: `mail-edge selftest` items or a test message
   to `postmaster@` leave in1's spool and arrive, still sealed, in
   `/var/lib/mail-edge-main/inbound/new/` on the main server; the
   conversion stage opens them with the preparation key.
5. `mail-edge status` on in1 and `mail-edge-main status` on the main server
   show no alerts.

| Zone | Name | Type | Priority | Value |
|---|---|---|---|---|
| b3ap.com | `@` | MX | 10 | `in1.b3ap.com` |
| b3apmail.com | `@` | MX | 10 | `in1.b3ap.com` |
| beapmail.com | `@` | MX | 10 | `in1.b3ap.com` |
| b3ap.com | `out1` | MX | 0 | `.` (null MX, RFC 7505: out1 accepts no mail) |

Test from outside afterwards (for example a message from an external
mailbox to a pushed address), then confirm on the main server that it was
pulled.

## 5. TLS reporting (TLS-RPT)

Only when `TLSRPT_EMAIL` is set in the config. Receivers that support it
then send daily reports about TLS failures when they deliver to us.

| Zone | Name | Type | Value |
|---|---|---|---|
| b3ap.com | `_smtp._tls` | TXT | `v=TLSRPTv1; rua=mailto:<TLSRPT_EMAIL>` |

If `TLSRPT_EMAIL` is at one of our domains, it must be in the recipient
table. Add the same record to the alias zones if you want reports for them.

## 6. MTA-STS (separate item, not on the edges)

MTA-STS needs an HTTPS policy host. It is not served by the edges (they
have no web server and in1 opens only port 25). Host it on the main
server's web stack or as a static Cloudflare page:

1. HTTPS host `mta-sts.b3ap.com` with a publicly trusted certificate,
   serving `https://mta-sts.b3ap.com/.well-known/mta-sts.txt`:
   ```
   version: STSv1
   mode: testing
   mx: in1.b3ap.com
   max_age: 86400
   ```
2. TXT record:

   | Zone | Name | Type | Value |
   |---|---|---|---|
   | b3ap.com | `_mta-sts` | TXT | `v=STSv1; id=<YYYYMMDDnn>` |

3. With TLS-RPT reports clean for two weeks, switch to `mode: enforce`,
   `max_age: 604800`, and change the `id`. Change the `id` on every policy
   edit. Repeat per alias domain if wanted (`mta-sts.b3apmail.com`, ...).

## 7. DNSSEC, then DANE TLSA (last)

DANE protects inbound TLS to in1 for senders that validate DNSSEC. It needs
signed zones, and it must come after the certificate is stable.

1. Enable DNSSEC in Cloudflare for **b3ap.com** and for both alias zones
   (DNS → Settings → DNSSEC), then add the DS records at the registrar.
   The alias zones need it too: senders only use DANE when the MX lookup
   itself is signed.
2. Wait until the DS records are visible and validation passes (for
   example `delv @1.1.1.1 b3ap.com SOA` reports "fully validated", or
   dnsviz.net shows no errors) for all three zones.
3. Get the record from in1 (`mail-edge tlsa-record`) or from the main server
   (`mail-edge-main tlsa`); both print the same line:

   | Zone | Name | Type | Usage | Selector | Matching | Value |
   |---|---|---|---|---|---|---|
   | b3ap.com | `_25._tcp.in1` | TLSA | 3 | 1 | 1 | `<sha256 of the public key>` |

4. Check with an external DANE tester (for example the SMTP check at
   internet.nl) that in1 is reported as DANE-valid.

The record pins the public key (3 1 1). The main server renews with
`--reuse-key`, so the record stays valid across renewals. To change the
key, see RUNBOOK.md, section "Key rotation", item "Intake TLS key (DANE)":
publish the new TLSA next to the old one first, wait two TTLs, then switch.

## Optional: CAA

Restrict certificate issuance for the domain to Let's Encrypt:

| Zone | Name | Type | Value |
|---|---|---|---|
| b3ap.com | `@` | CAA | `0 issue "letsencrypt.org"` |

Add other CAs here if other services of the domain use them.
