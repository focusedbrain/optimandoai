"""Pinned versions and their sources.

A pin changes only in its own commit. Versions are the author's decisions:
PostgreSQL 18.7, Patroni 4.1.5, pgBackRest 2.60.1 from the PostgreSQL apt repository (PGDG);
etcd 3.6.17 from the upstream release, checked by SHA-256 (upstream publishes no signature for
the tarballs; deviation C10, accepted).
"""

from __future__ import annotations

import re

# Ubuntu releases the tool supports, and their codenames (the PGDG suite is "<codename>-pgdg").
UBUNTU_CODENAMES = {"24.04": "noble", "26.04": "resolute"}

# Architectures the pins below were checked for.
SUPPORTED_ARCHITECTURES = ("amd64",)

POSTGRESQL_MAJOR = "18"
POSTGRESQL_VERSION = "18.7"
PATRONI_VERSION = "4.1.5"
PGBACKREST_VERSION = "2.60.1"

PGDG_URI = "https://apt.postgresql.org/pub/repos/apt"
PGDG_ORIGIN = "apt.postgresql.org"
PGDG_KEY_URL = "https://www.postgresql.org/media/keys/ACCC4CF8.asc"
# Primary key fingerprint of the PGDG repository signing key (key id ACCC4CF8). The downloaded key
# must carry exactly this primary key, or nothing is installed.
PGDG_KEY_FINGERPRINT = "B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8"

# The packages hostctl installs (and holds), and the PGDG packages they may pull in.
SERVER_PACKAGES = (f"postgresql-{POSTGRESQL_MAJOR}", f"postgresql-client-{POSTGRESQL_MAJOR}", "patroni", "pgbackrest")
# Dependencies that only PGDG provides in the versions the packages above need. Nothing else is
# taken from PGDG (every other PGDG package is pinned to -1).
PGDG_DEPENDENCIES = ("postgresql-common", "postgresql-client-common", "postgresql-common-dev", "libpq5")

ETCD_VERSION = "3.6.17"
ETCD_SHA256 = {
    # https://github.com/etcd-io/etcd/releases/download/v3.6.17/SHA256SUMS
    "amd64": "5c6365e03d0c81f605458f3f9a115f6daaebca08d1fb42d3ab0f1a38fd30909c",
}
ETCD_BINARIES = ("etcd", "etcdctl", "etcdutl")


def etcd_tarball_name(arch: str) -> str:
    return f"etcd-v{ETCD_VERSION}-linux-{arch}.tar.gz"


def etcd_url(arch: str) -> str:
    return f"https://github.com/etcd-io/etcd/releases/download/v{ETCD_VERSION}/{etcd_tarball_name(arch)}"


ETCD_INSTALL_DIR = f"/opt/etcd-v{ETCD_VERSION}"


# What each pinned package's version is, upstream (PGDG adds "-<n>.pgdg<release>+<m>").
PINNED_UPSTREAM = {
    f"postgresql-{POSTGRESQL_MAJOR}": POSTGRESQL_VERSION,
    f"postgresql-client-{POSTGRESQL_MAJOR}": POSTGRESQL_VERSION,
    "libpq5": POSTGRESQL_VERSION,
    "patroni": PATRONI_VERSION,
    "pgbackrest": PGBACKREST_VERSION,
}


def _ere(text: str) -> str:
    return text.replace(".", r"\.").replace("+", r"\+")


def version_patterns(ubuntu_version: str) -> dict[str, str]:
    """Anchored regular expressions (POSIX ERE, the same in Python's re) of the pinned PGDG builds
    for one Ubuntu release. apt reads them as "Pin: version /<regex>/". A glob does not work there:
    apt takes a trailing "*" as a prefix match and then compares the rest literally, so
    "2.60.1-*.pgdg26.04+*" matches no version at all."""
    if ubuntu_version not in UBUNTU_CODENAMES:
        raise ValueError(f"unsupported Ubuntu release {ubuntu_version}")
    build = rf"-[0-9]+\.pgdg{_ere(ubuntu_version)}\+[0-9]+"
    return {name: f"^{_ere(upstream)}{build}$" for name, upstream in PINNED_UPSTREAM.items()}


def matches(pattern: str, version: str) -> bool:
    return re.fullmatch(pattern, version or "") is not None


def shown(name: str, ubuntu_version: str) -> str:
    """The pin as a person reads it: 18.7-<n>.pgdg26.04+<m>."""
    return f"{PINNED_UPSTREAM[name]}-<n>.pgdg{ubuntu_version}+<m>"
