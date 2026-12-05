"""Intake certificate: Let's Encrypt via DNS-01 at Cloudflare, --reuse-key,
pushed to intake with put-cert. Runs inside the container; certbot keeps its
state under /var/lib/mail-edge-main/letsencrypt. The Cloudflare token is
read from the root-only file /etc/mail-edge-main/secrets/cloudflare.ini.

During a TLS key rotation (RUNBOOK) the automatic renew-and-push is paused
with `mail-edge-main cert-pause` and resumed with `cert-resume`.
"""

from __future__ import annotations

import calendar
import hashlib
import os
import subprocess
import time

import link_common as C
import link_edges as E
from edge_alerts import clear_alert, raise_alert
from edge_config import Config

CERT_NAME = "mail-edge-intake"
CONFIG_DIR = f"{C.LE_DIR}/config"
WORK_DIR = f"{C.LE_DIR}/work"
LOGS_DIR = f"{C.LE_DIR}/logs"
PAUSE_FLAG = f"{C.STATE}/cert-paused"


def live(name: str) -> str:
    return f"{CONFIG_DIR}/live/{CERT_NAME}/{name}"


def _openssl(*args: str, data: bytes | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(["openssl", *args], input=data, capture_output=True, check=False)


def fingerprint() -> str | None:
    if not os.path.exists(live("cert.pem")):
        return None
    out = _openssl("x509", "-in", live("cert.pem"), "-noout", "-fingerprint", "-sha256").stdout.decode().strip()
    return out.partition("=")[2].replace(":", "").lower() or None


def days_left() -> int | None:
    if not os.path.exists(live("cert.pem")):
        return None
    end = _openssl("x509", "-in", live("cert.pem"), "-noout", "-enddate").stdout.decode().strip().partition("=")[2]
    try:
        return int((calendar.timegm(time.strptime(end, "%b %d %H:%M:%S %Y GMT")) - time.time()) // 86400)
    except ValueError:
        return None


def certbot(cfg: Config, dry_run: bool = False) -> tuple[bool, str]:
    C.read_secret(C.CLOUDFLARE_INI)  # ownership and mode check before certbot reads it
    for d in (CONFIG_DIR, WORK_DIR, LOGS_DIR):
        os.makedirs(d, mode=0o700, exist_ok=True)
    args = ["certbot", "certonly", "--non-interactive", "--agree-tos", "--no-eff-email",
            "--email", cfg.str("ACME_EMAIL"), "--cert-name", CERT_NAME, "-d", cfg.str("INTAKE_HOSTNAME"),
            "--authenticator", "dns-cloudflare", "--dns-cloudflare-credentials", C.CLOUDFLARE_INI,
            "--dns-cloudflare-propagation-seconds", str(cfg.int("CERT_DNS_PROPAGATION_SECONDS", 30)),
            "--key-type", "rsa", "--rsa-key-size", "3072", "--reuse-key", "--keep-until-expiring",
            "--config-dir", CONFIG_DIR, "--work-dir", WORK_DIR, "--logs-dir", LOGS_DIR]
    if dry_run:
        args.append("--dry-run")
    res = subprocess.run(args, capture_output=True, text=True, timeout=900, check=False)
    tail = (res.stderr.strip().splitlines() or res.stdout.strip().splitlines() or [""])[-1]
    return res.returncode == 0, tail[:200]


def push(cfg: Config, force: bool = False) -> tuple[bool, str]:
    fpr = fingerprint()
    if not fpr:
        return False, "no local certificate"
    if not force:
        status = E.status(cfg, "intake", "cert")
        if status and (status.get("tls") or {}).get("fingerprint") == fpr:
            return True, "intake already has it"
    with open(live("privkey.pem"), "rb") as fh:
        bundle = fh.read()
    with open(live("fullchain.pem"), "rb") as fh:
        bundle += fh.read()
    rc, line, _ = E.call(cfg, "intake", "cert", ["put-cert", hashlib.sha256(bundle).hexdigest()], data=bundle)
    return rc == 0, line


def renew(cfg: Config) -> bool:
    """Timer job: renew if due, push if intake lacks it. Alerts on failure."""
    if os.path.exists(PAUSE_FLAG):
        C.log("certificate: renew and push are paused (cert-pause)")
        return True
    if not os.path.exists(C.CLOUDFLARE_INI):
        raise_alert("cert-token", "no Cloudflare token; run 'mail-edge-main set-token' on the host", "warning", base=C.ALERTS)
        return False
    clear_alert("cert-token", base=C.ALERTS)
    ok, detail = certbot(cfg)
    days = days_left()
    problems = [] if ok else [f"renewal failed: {detail} (days left: {days})"]
    push_detail = ""
    if days is not None:
        pushed, push_detail = push(cfg)
        if not pushed:
            problems.append(f"push to intake failed: {push_detail}")
    C.write_json(f"{C.STATE}/cert.json", {"at": C.now(), "renew_ok": ok, "renew_detail": detail, "days_left": days,
                                          "push_detail": push_detail})
    if problems:
        raise_alert("cert", "intake certificate: " + "; ".join(problems), "critical", base=C.ALERTS)
        C.log("certificate: " + "; ".join(problems))
        return False
    clear_alert("cert", base=C.ALERTS)
    C.log(f"certificate ok, {days} days left; {push_detail}")
    return True


def tlsa(cfg: Config) -> str:
    pub = _openssl("x509", "-in", live("cert.pem"), "-noout", "-pubkey").stdout
    der = _openssl("pkey", "-pubin", "-outform", "DER", data=pub).stdout
    if not der:
        raise SystemExit("mail-edge-main: no certificate yet")
    return f"_25._tcp.{cfg.str('INTAKE_HOSTNAME')}. 3600 IN TLSA 3 1 1 {hashlib.sha256(der).hexdigest()}"
