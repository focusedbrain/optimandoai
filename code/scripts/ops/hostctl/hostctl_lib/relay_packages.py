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
- /var/lib/hostctl/relay-state.json: what the relay role installed.
Before installing, apt simulates the install; any removal, or an upgrade of a package outside the
pinned set and its PGDG dependencies, stops the step.
"""

from __future__ import annotations

import hashlib
import io
import json
import re
import tarfile

from . import pins
from .relay_checks import PGDG_SOURCE_FILE, STATE_FILE, os_release, read_state
from .system import Host, HostError

KEY_FILE = "/etc/apt/keyrings/wrdesk-relay-pgdg.asc"
PREFERENCES_FILE = "/etc/apt/preferences.d/wrdesk-relay-pgdg.pref"
CREATECLUSTER_FILE = "/etc/postgresql-common/createcluster.d/wrdesk-relay.conf"
STATE_DIR = "/var/lib/hostctl"

# From Ubuntu, not PGDG: Patroni's etcd v3 store imports python-etcd (used from step 4).
UBUNTU_EXTRAS = ("python3-etcd",)

APT_ENV = {"DEBIAN_FRONTEND": "noninteractive"}
APT_DPKG_OPTS = ["-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"]


class StepError(Exception):
    pass


# --- file contents ---------------------------------------------------------------------------
def sources_text(codename: str, arch: str) -> str:
    return (
        "# Written by hostctl. The PostgreSQL apt repository (PGDG), signed by its key only.\n"
        "Types: deb\n"
        f"URIs: {pins.PGDG_URI}\n"
        f"Suites: {codename}-pgdg\n"
        "Components: main\n"
        f"Architectures: {arch}\n"
        f"Signed-By: {KEY_FILE}\n"
    )


def preferences_text(ubuntu_version: str) -> str:
    pat = {n: f"/{r}/" for n, r in pins.version_patterns(ubuntu_version).items()}   # apt: /regex/
    pg = pat[f"postgresql-{pins.POSTGRESQL_MAJOR}"]
    return (
        "# Written by hostctl.\n"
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
    "# Written by hostctl: the relay database is created by Patroni, never by package install.\n"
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


def version_tables(policy: str) -> dict[str, list[tuple[str, int, list[str]]]]:
    """(version, priority, sources) of each version in `apt-cache policy <pkgs>`; a source is the
    URI of a repository line, or a path such as /var/lib/dpkg/status."""
    out: dict[str, list] = {}
    current = None
    for line in policy.splitlines():
        m = re.match(r"^(\S+):$", line)
        if m:
            current = out.setdefault(m.group(1), [])
            continue
        if current is None:
            continue
        m = re.match(r"^ {8,}(-?\d+) (\S+)", line)
        if m and current:
            current[-1][2].append(m.group(2))
            continue
        m = re.match(r"^ (?:\*\*\*| {3}) (\S+) (-?\d+)\s*$", line)
        if m:
            current.append((m.group(1), int(m.group(2)), []))
    return out


def _upstream(version: str) -> tuple:
    v = version.split(":", 1)[-1].rsplit("-", 1)[0]
    return tuple(int(p) if p.isdigit() else -1 for p in re.split(r"[.~+]", v))


def offer_problems(policy: str, ubuntu_version: str, codename: str) -> list[str]:
    """Why the pinned PGDG builds would not be installed, from `apt-cache policy` of the pinned
    packages; empty when apt's candidate is the pinned PGDG build for each. Three cases, each in
    its own words: the repository offers nothing for this release, it offers other (newer) builds
    than the pin, or it offers the pinned build and the pin file does not select it."""
    names = list(pins.SERVER_PACKAGES) + ["libpq5"]
    patterns = pins.version_patterns(ubuntu_version)
    tables, cand = version_tables(policy), candidates(policy)
    suite = f"{codename}-pgdg"
    nothing, problems = [], []
    for n in names:
        pgdg = [(v, prio) for v, prio, src in tables.get(n, []) if any(s.startswith(pins.PGDG_URI) for s in src)]
        if pins.matches(patterns[n], cand.get(n, "")) and any(v == cand[n] for v, _ in pgdg):
            continue
        if not pgdg:
            nothing.append(n)
            continue
        offered = ", ".join(v for v, _ in pgdg)
        pinned = [(v, prio) for v, prio in pgdg if pins.matches(patterns[n], v)]
        if pinned:
            v, prio = pinned[0]
            problems.append(f"{n}: the repository offers the pinned build {v}, but apt does not choose it "
                            f"(priority {prio}, candidate {cand.get(n, '(none)')}): the pin file does not select "
                            "it, an error in hostctl, not in the repository")
        elif any(_upstream(v) > _upstream(pins.PINNED_UPSTREAM[n]) for v, _ in pgdg):
            problems.append(f"{n}: the repository offers a newer build than the pin ({offered}; pinned "
                            f"{pins.shown(n, ubuntu_version)}). PGDG keeps only the newest builds in its index; "
                            "a newer version needs its own pin commit")
        else:
            problems.append(f"{n}: the repository offers other builds than the pin ({offered}; pinned "
                            f"{pins.shown(n, ubuntu_version)})")
    if nothing and len(nothing) == len(names):
        return [f"the repository offers nothing for this release: {suite} (Ubuntu {ubuntu_version}) has none of "
                f"{', '.join(names)}"] + problems
    return [f"{n}: the repository offers nothing for this release ({suite} has no {n})" for n in nothing] + problems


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


# --- what PGDG offers, asked before apply writes anything ------------------------------------------
def isolated_apt_options(d: str) -> list[str]:
    """apt with its own sources, pins, lists and cache in the directory d: the host's apt setup is
    neither read nor changed. Downloads run as root (the firewall lets root reach port 443)."""
    return ["-o", "Dir::Etc::sourcelist=/dev/null", "-o", f"Dir::Etc::sourceparts={d}/sources.list.d",
            "-o", f"Dir::Etc::preferences={d}/preferences", "-o", f"Dir::Etc::preferencesparts={d}/preferences.d",
            "-o", f"Dir::State::lists={d}/lists", "-o", f"Dir::Cache={d}/cache",
            "-o", "Dir::State::status=/dev/null", "-o", "APT::Sandbox::User=root"]


def _apt_errors(r) -> list[str]:
    lines = [l.strip() for l in (r.out + "\n" + r.err).splitlines()]
    warn = ("Failed to fetch", "GPG error", "The repository")      # apt 3 may say Error:/Warning: in full
    return [l for l in lines if l.startswith(("Err:", "E:", "Error:"))
            or any(l.startswith(p + w) for p in ("W: ", "Warning: ") for w in warn)]


def offer(host: Host, ubuntu_version: str, codename: str, arch: str) -> tuple[list[str], dict[str, str]]:
    """(problems, the pinned build apt would take per package): asks PGDG with exactly the sources
    and pin file step 2 writes, in an apt setup of its own in a temporary directory, removed after.
    Nothing on the host changes, in dry-run mode neither."""
    names = list(pins.SERVER_PACKAGES) + ["libpq5"]
    tmp = host.temp_dir()
    try:
        key = KEY_FILE
        if not (host.exists(KEY_FILE) and _fingerprints_of(host, KEY_FILE, tmp) == [pins.PGDG_KEY_FINGERPRINT]):
            key = f"{tmp}/pgdg.asc"
            r = host.run(["curl", "-fsSL", "--proto", "=https", "--proto-redir", "=https", "--tlsv1.2",
                          "--max-time", "60", "-o", key, pins.PGDG_KEY_URL], timeout=90)
            if not r.ok:
                return [f"the PGDG key cannot be fetched from {pins.PGDG_KEY_URL}: {r.err.strip()[-300:]}"], {}
            fprs = _fingerprints_of(host, key, tmp)
            if fprs != [pins.PGDG_KEY_FINGERPRINT]:
                return [f"the PGDG key has primary fingerprint(s) {fprs or 'none'}, expected exactly "
                        f"{pins.PGDG_KEY_FINGERPRINT}"], {}
        for d in ("sources.list.d", "preferences.d", "lists/partial", "cache/archives/partial"):
            host.write_scratch(f"{tmp}/{d}", None)
        host.write_scratch(f"{tmp}/sources.list.d/pgdg.sources",
                           sources_text(codename, arch).replace(KEY_FILE, key).encode())
        host.write_scratch(f"{tmp}/preferences", preferences_text(ubuntu_version).encode())
        opts = isolated_apt_options(tmp)
        r = host.run(["apt-get", *opts, "update"], env=APT_ENV, timeout=300)
        errors = _apt_errors(r)
        suite = f"{codename}-pgdg"
        if any("404" in e or "does not have a Release file" in e for e in errors):
            return [f"the repository offers nothing for this release: the suite {suite} (Ubuntu {ubuntu_version}) "
                    f"does not exist at {pins.PGDG_URI} (apt: {errors[0]})"], {}
        if not r.ok or errors:
            return [f"apt cannot read the repository {pins.PGDG_URI} {suite}: "
                    + ("; ".join(errors[:3]) or f"exit {r.rc}")], {}
        policy = host.run(["apt-cache", *opts, "policy", *names]).out
        problems = offer_problems(policy, ubuntu_version, codename)
        return problems, ({} if problems else {n: v for n, v in candidates(policy).items() if n in names})
    except StepError as e:
        return [str(e)], {}
    finally:
        host.remove_tree(tmp)


def ubuntu_offer_problems(host: Host, names: list[str]) -> list[str]:
    """Packages hostctl takes from Ubuntu (unpinned) that this host's package lists do not offer."""
    if not names:
        return []
    cand = candidates(host.run(["apt-cache", "policy", *names]).out)
    return [n for n in names if cand.get(n, "(none)") == "(none)"]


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
    policy = host.run(["apt-cache", "policy", *names]).out
    problems = offer_problems(policy, ubuntu_version, codename)
    if problems:
        raise StepError("the pinned PGDG builds cannot be installed: " + "; ".join(problems))
    cand = candidates(policy)
    patterns = pins.version_patterns(ubuntu_version)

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
    off = [f"{n} {got.get(n, 'missing')}" for n in names if not pins.matches(patterns[n], got.get(n, ""))]
    if off:
        raise StepError("installed versions are not the pinned ones: " + ", ".join(off))
    clusters = [l for l in host.run(["pg_lsclusters", "--no-header"]).out.splitlines() if l.strip()]
    if clusters:
        raise StepError("a PostgreSQL cluster was created despite create_main_cluster = false: "
                        + "; ".join(clusters) + ". It is empty; remove it with pg_dropcluster --stop "
                        "<version> <name> and run apply again")
    if host.run(["systemctl", "is-active", "--quiet", "patroni.service"]).ok:
        raise StepError("patroni.service is running; hostctl starts Patroni itself in step 4")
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
    host.make_dir(STATE_DIR, 0o700, "hostctl state")
    host.write_file(STATE_FILE, (json.dumps(state, indent=2, sort_keys=True) + "\n").encode(), 0o600, "what hostctl installed")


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
