"""Step 2: PostgreSQL, Patroni and pgBackRest from PGDG at the pinned versions; etcd from the
upstream release, checked by SHA-256.

What this changes on the host:
- /etc/apt/keyrings/wrdesk-relay-pgdg.asc: the PGDG signing key, after its primary fingerprint
  matched the pin;
- /etc/apt/sources.list.d/wrdesk-relay-pgdg.sources: the repository, signed by that key only;
- /etc/apt/preferences.d/wrdesk-relay-pgdg.pref: nothing from PGDG except the pinned packages and
  the dependencies listed in pins.PGDG_DEPENDENCIES;
- /etc/postgresql-common/createcluster.d/wrdesk-relay.conf: no default cluster (Patroni creates
  the database in step 4);
- the packages, held with apt-mark;
- /opt/etcd-v<version>/{etcd,etcdctl,etcdutl} and a system user etcd (no unit yet: step 4);
- /var/lib/wrdesk-relay/relayctl-state.json: what relayctl installed.
Before installing, apt simulates the install; any removal, or an upgrade of a package outside the
pinned set and its PGDG dependencies, stops the step.
"""

from __future__ import annotations

import fnmatch
import hashlib
import io
import json
import re
import tarfile

from . import pins
from .checks import PGDG_SOURCE_FILE, STATE_FILE, os_release, read_state
from .system import Host, HostError

KEY_FILE = "/etc/apt/keyrings/wrdesk-relay-pgdg.asc"
PREFERENCES_FILE = "/etc/apt/preferences.d/wrdesk-relay-pgdg.pref"
CREATECLUSTER_FILE = "/etc/postgresql-common/createcluster.d/wrdesk-relay.conf"
STATE_DIR = "/var/lib/wrdesk-relay"

# From Ubuntu, not PGDG: Patroni's etcd v3 store imports python-etcd (used from step 4).
UBUNTU_EXTRAS = ("python3-etcd",)

APT_ENV = {"DEBIAN_FRONTEND": "noninteractive"}
APT_DPKG_OPTS = ["-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"]


class StepError(Exception):
    pass


# --- file contents ---------------------------------------------------------------------------
def sources_text(codename: str, arch: str) -> str:
    return (
        "# Written by relayctl. The PostgreSQL apt repository (PGDG), signed by its key only.\n"
        "Types: deb\n"
        f"URIs: {pins.PGDG_URI}\n"
        f"Suites: {codename}-pgdg\n"
        "Components: main\n"
        f"Architectures: {arch}\n"
        f"Signed-By: {KEY_FILE}\n"
    )


def preferences_text(ubuntu_version: str) -> str:
    pat = pins.version_patterns(ubuntu_version)
    pg = pat[f"postgresql-{pins.POSTGRESQL_MAJOR}"]
    return (
        "# Written by relayctl.\n"
        "Explanation: nothing from the PostgreSQL apt repository unless named below\n"
        "Package: *\n"
        f'Pin: origin "{pins.PGDG_ORIGIN}"\n'
        "Pin-Priority: -1\n"
        "\n"
        "Explanation: pinned PostgreSQL and libpq (990: chosen over Ubuntu, never a downgrade)\n"
        f"Package: postgresql-{pins.POSTGRESQL_MAJOR} postgresql-client-{pins.POSTGRESQL_MAJOR} libpq5\n"
        f"Pin: version {pg}\n"
        "Pin-Priority: 990\n"
        "\n"
        "Explanation: pinned Patroni\n"
        "Package: patroni\n"
        f"Pin: version {pat['patroni']}\n"
        "Pin-Priority: 990\n"
        "\n"
        "Explanation: pinned pgBackRest\n"
        "Package: pgbackrest\n"
        f"Pin: version {pat['pgbackrest']}\n"
        "Pin-Priority: 990\n"
        "\n"
        "Explanation: dependencies the pinned packages need from PGDG\n"
        f"Package: {' '.join(d for d in pins.PGDG_DEPENDENCIES if d != 'libpq5')}\n"
        f'Pin: origin "{pins.PGDG_ORIGIN}"\n'
        "Pin-Priority: 600\n"
    )


CREATECLUSTER_TEXT = (
    "# Written by relayctl: the relay database is created by Patroni, never by package install.\n"
    "create_main_cluster = false\n"
)


# --- parsing -----------------------------------------------------------------------------------
def primary_fingerprints(colons: str) -> list[str]:
    """Primary-key fingerprints in `gpg --with-colons` output (the fpr line right after each pub)."""
    fprs, after_pub = [], False
    for line in colons.splitlines():
        f = line.split(":")
        if f[0] == "pub":
            after_pub = True
        elif f[0] == "fpr" and after_pub:
            fprs.append(f[9].upper())
            after_pub = False
        elif f[0] in ("sub", "uid"):
            after_pub = False
    return fprs


def candidates(policy: str) -> dict[str, str]:
    """Candidate version per package from `apt-cache policy <pkgs>`."""
    out, current = {}, None
    for line in policy.splitlines():
        m = re.match(r"^(\S+):$", line)
        if m:
            current = m.group(1)
            continue
        m = re.match(r"^\s+Candidate:\s+(\S+)", line)
        if m and current:
            out[current] = m.group(1)
    return out


def simulation(sim: str) -> tuple[list[tuple[str, str | None, str, str]], list[str]]:
    """(name, old version or None, new version, origin) of each Inst line; names of Remv lines."""
    inst, remv = [], []
    for line in sim.splitlines():
        m = re.match(r"^Inst (\S+)(?: \[([^\]]+)\])? \((\S+) (.*)\)\s*$", line)
        if m:
            inst.append((m.group(1), m.group(2), m.group(3), m.group(4)))
            continue
        m = re.match(r"^Remv (\S+)", line)
        if m:
            remv.append(m.group(1))
    return inst, remv


def review_plan(inst, remv) -> list[str]:
    """Problems that stop the install."""
    allowed_pgdg = set(pins.SERVER_PACKAGES) | set(pins.PGDG_DEPENDENCIES)
    problems = [f"apt would remove {n}" for n in remv]
    for name, old, new, origin in inst:
        if old is not None and name not in allowed_pgdg:
            problems.append(f"apt would upgrade {name} {old} -> {new}, which is outside the pinned set")
        if "pgdg" in origin.lower() and name not in allowed_pgdg:
            problems.append(f"apt would take {name} {new} from PGDG, which is not allowed")
    return problems


# --- the step ----------------------------------------------------------------------------------
def _fingerprints_of(host: Host, path: str, gnupg_home: str) -> list[str]:
    r = host.run(["gpg", "--batch", "--no-options", "--homedir", gnupg_home, "--with-colons",
                  "--fixed-list-mode", "--show-keys", path])
    if not r.ok:
        raise StepError(f"gpg cannot read {path}: {r.err.strip()[-300:]}")
    return primary_fingerprints(r.out)


def install_key(host: Host) -> None:
    tmp = host.temp_dir()
    try:
        if host.exists(KEY_FILE) and _fingerprints_of(host, KEY_FILE, tmp) == [pins.PGDG_KEY_FINGERPRINT]:
            host.say(f"[ok]   PGDG key in place ({KEY_FILE}, fingerprint {pins.PGDG_KEY_FINGERPRINT})")
            return
        dest = f"{tmp}/pgdg.asc"
        host.download(pins.PGDG_KEY_URL, dest, "PGDG signing key")
        if host.dry_run:
            host.say(f"[dry-run] would require the primary fingerprint {pins.PGDG_KEY_FINGERPRINT} and install it as {KEY_FILE}")
            return
        fprs = _fingerprints_of(host, dest, tmp)
        if fprs != [pins.PGDG_KEY_FINGERPRINT]:
            raise StepError(f"the downloaded PGDG key has primary fingerprint(s) {fprs or 'none'}, "
                            f"expected exactly {pins.PGDG_KEY_FINGERPRINT}; nothing installed")
        host.make_dir("/etc/apt/keyrings", 0o755, "apt keyrings")
        host.write_file(KEY_FILE, host.read_bytes(dest), 0o644, f"PGDG key {pins.PGDG_KEY_FINGERPRINT}")
    finally:
        host.remove_tree(tmp)


def _show(host: Host, path: str, text: str) -> None:
    if host.dry_run:
        for line in text.rstrip("\n").splitlines():
            host.say(f"[dry-run]   {path}: {line}")


def install_packages(host: Host, ubuntu_version: str, codename: str, arch: str) -> dict:
    install_key(host)
    for path, text, mode, what in (
        (CREATECLUSTER_FILE, CREATECLUSTER_TEXT, 0o644, "no default PostgreSQL cluster"),
        (PGDG_SOURCE_FILE, sources_text(codename, arch), 0o644, f"PGDG repository {codename}-pgdg"),
        (PREFERENCES_FILE, preferences_text(ubuntu_version), 0o644, "PGDG pins"),
    ):
        current = host.read_text(path) if host.exists(path) else None
        if current == text:
            host.say(f"[ok]   {path} up to date")
            continue
        _show(host, path, text)
        host.write_file(path, text.encode(), mode, what)

    host.change(["apt-get", "update"], "refresh the package lists", env=APT_ENV)
    if host.dry_run:
        host.say("[dry-run] would check the candidates against the pins, simulate the install, refuse any "
                 "removal or unlisted upgrade, install, hold and verify")
        return {}

    names = list(pins.SERVER_PACKAGES) + ["libpq5"]
    cand = candidates(host.run(["apt-cache", "policy", *names]).out)
    patterns = pins.version_patterns(ubuntu_version)
    wrong = [f"{n}: candidate {cand.get(n, 'none')}, pinned {patterns[n]}" for n in names
             if not fnmatch.fnmatchcase(cand.get(n, ""), patterns[n])]
    if wrong:
        raise StepError("the repository does not offer the pinned versions (" + "; ".join(wrong) + "). "
                        "PGDG keeps only the newest build of each version in its index; a newer release "
                        "needs its own pin commit")

    want = [f"{n}={cand[n]}" for n in pins.SERVER_PACKAGES] + list(UBUNTU_EXTRAS)
    sim = host.run(["apt-get", "install", "-s", "--no-install-recommends", *want], env=APT_ENV)
    if not sim.ok:
        raise StepError(f"apt cannot install the pinned set: {(sim.err or sim.out).strip()[-1500:]}")
    inst, remv = simulation(sim.out)
    for name, old, new, origin in inst:
        host.say(f"[plan] {name} {old + ' -> ' if old else ''}{new} ({origin})")
    problems = review_plan(inst, remv)
    if problems:
        raise StepError("install refused: " + "; ".join(problems))

    host.change(["apt-get", "install", "-y", "--no-install-recommends", *APT_DPKG_OPTS, *want],
                "install the pinned packages", env=APT_ENV)
    host.change(["apt-mark", "hold", *pins.SERVER_PACKAGES], "hold the pinned packages")

    # verify
    r = host.run(["dpkg-query", "-W", "-f", "${Package}\t${Version}\n", *names])
    got = dict(l.split("\t", 1) for l in r.out.splitlines() if "\t" in l)
    off = [f"{n} {got.get(n, 'missing')}" for n in names if not fnmatch.fnmatchcase(got.get(n, ""), patterns[n])]
    if off:
        raise StepError("installed versions are not the pinned ones: " + ", ".join(off))
    clusters = [l for l in host.run(["pg_lsclusters", "--no-header"]).out.splitlines() if l.strip()]
    if clusters:
        raise StepError("a PostgreSQL cluster was created despite create_main_cluster = false: "
                        + "; ".join(clusters) + ". It is empty; remove it with pg_dropcluster --stop "
                        "<version> <name> and run apply again")
    if host.run(["systemctl", "is-active", "--quiet", "patroni.service"]).ok:
        raise StepError("patroni.service is running; relayctl starts Patroni itself in step 4")
    for n in names:
        host.say(f"[ok]   {n} {got[n]}")
    return {"packages": {n: got[n] for n in names}, "held": list(pins.SERVER_PACKAGES)}


def _etcd_members(data: bytes, arch: str) -> dict[str, bytes]:
    """The three binaries from the release tarball; anything unexpected stops the step."""
    prefix = f"etcd-v{pins.ETCD_VERSION}-linux-{arch}/"
    wanted = {prefix + b: b for b in pins.ETCD_BINARIES}
    out: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tf:
        for m in tf.getmembers():
            if m.name not in wanted:
                continue
            if not m.isreg() or m.size <= 0:
                raise StepError(f"etcd tarball: {m.name} is not a regular file")
            f = tf.extractfile(m)
            out[wanted[m.name]] = f.read() if f else b""
    missing = [b for b in pins.ETCD_BINARIES if b not in out]
    if missing:
        raise StepError(f"etcd tarball lacks {', '.join(missing)}")
    return out


def install_etcd(host: Host, arch: str, state: dict) -> dict:
    sha = pins.ETCD_SHA256[arch]
    d = pins.ETCD_INSTALL_DIR
    prev = state.get("etcd", {})
    have = prev.get("sha256") == sha and all(host.exists(f"{d}/{b}") for b in pins.ETCD_BINARIES)
    if have:
        host.say(f"[ok]   etcd {pins.ETCD_VERSION} in {d}")
    else:
        tmp = host.temp_dir()
        try:
            dest = f"{tmp}/{pins.etcd_tarball_name(arch)}"
            host.download(pins.etcd_url(arch), dest, f"etcd {pins.ETCD_VERSION}")
            if host.dry_run:
                host.say(f"[dry-run] would require SHA-256 {sha}, install {', '.join(pins.ETCD_BINARIES)} into {d}")
            else:
                data = host.read_bytes(dest)
                got = hashlib.sha256(data).hexdigest()
                if got != sha:
                    raise StepError(f"etcd tarball SHA-256 {got} does not match the pin {sha}; nothing installed")
                bins = _etcd_members(data, arch)
                host.make_dir(d, 0o755, f"etcd {pins.ETCD_VERSION}")
                for b in pins.ETCD_BINARIES:
                    host.write_file(f"{d}/{b}", bins[b], 0o755, f"etcd {pins.ETCD_VERSION} {b}")
        finally:
            host.remove_tree(tmp)
    if not host.dry_run:
        v = host.run([f"{d}/etcd", "--version"])
        if f"etcd Version: {pins.ETCD_VERSION}" not in v.out:
            raise StepError(f"{d}/etcd does not report version {pins.ETCD_VERSION}: {v.out.strip()[:200]}")
    user_created = bool(prev.get("user_created"))
    if not host.run(["getent", "passwd", "etcd"]).ok:
        host.change(["useradd", "--system", "--user-group", "--home-dir", "/nonexistent", "--no-create-home",
                     "--shell", "/usr/sbin/nologin", "etcd"], "create the system user etcd")
        user_created = True
    return {"version": pins.ETCD_VERSION, "sha256": sha, "dir": d, "user_created": user_created}


def write_state(host: Host, state: dict) -> None:
    host.make_dir(STATE_DIR, 0o700, "relayctl state")
    host.write_file(STATE_FILE, (json.dumps(state, indent=2, sort_keys=True) + "\n").encode(), 0o600, "what relayctl installed")


def apply_step2(host: Host) -> None:
    osr = os_release(host)
    ver, codename = osr.get("VERSION_ID", ""), osr.get("VERSION_CODENAME", "")
    arch = host.run(["dpkg", "--print-architecture"]).out.strip()
    if pins.UBUNTU_CODENAMES.get(ver) != codename or arch not in pins.ETCD_SHA256:
        raise StepError(f"unsupported platform Ubuntu {ver} {codename} {arch}")
    state = read_state(host)
    if state.get("unreadable"):
        raise StepError(f"{STATE_FILE} cannot be read; fix or remove it by hand")
    pk = install_packages(host, ver, codename, arch)
    if pk:
        state.update(pk)
    state["etcd"] = install_etcd(host, arch, state)
    if not host.dry_run:
        write_state(host, state)
