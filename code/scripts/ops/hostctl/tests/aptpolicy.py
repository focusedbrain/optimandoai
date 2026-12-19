"""apt-cache policy output in apt's own format (as on out1, Ubuntu 26.04), for the fakes."""

from hostctl_lib import pins

PGDG = pins.PGDG_URI
UBUNTU = "http://archive.ubuntu.com/ubuntu"
CODENAMES = {"26.04": "resolute", "24.04": "noble"}


def table(name: str, candidate: str, versions: list, installed: str = "(none)") -> str:
    """versions: (version, priority, [source lines]); a source "status" is the dpkg status file."""
    lines = [f"{name}:", f"  Installed: {installed}", f"  Candidate: {candidate}", "  Version table:"]
    for v, prio, sources in versions:
        lines.append(f" {'***' if v == installed else '   '} {v} {prio}")
        for src in sources:
            lines.append("        100 /var/lib/dpkg/status" if src == "status" else f"        {prio} {src}")
    return "\n".join(lines) + "\n"


def pgdg_source(ubuntu: str) -> str:
    return f"{PGDG} {CODENAMES[ubuntu]}-pgdg/main amd64 Packages"


def ubuntu_source(ubuntu: str, pocket: str = "", component: str = "main") -> str:
    return f"{UBUNTU} {CODENAMES[ubuntu]}{pocket}/{component} amd64 Packages"


def offered_pgdg(ubuntu: str) -> dict:
    """What PGDG offered on out1 on 2026-12-19 (apt-cache policy there)."""
    r = f"pgdg{ubuntu}"
    pg = [f"18.7-1.{r}+5", f"18.7-1.{r}+2", f"18.6-1.{r}+2"]
    return {"postgresql-18": pg, "postgresql-client-18": pg, "libpq5": [f"18.7-1.{r}+2"],
            "patroni": [f"4.1.6-2.{r}+1", f"4.1.5-3.{r}+1", f"4.1.5-2.{r}+1"],
            "pgbackrest": [f"2.60.1-1.{r}+1", f"2.60.0-1.{r}+1", f"2.59.3-1.{r}+1"]}


UBUNTU_BUILDS = {"postgresql-18": "18.7-0ubuntu0.{v}.1", "postgresql-client-18": "18.7-0ubuntu0.{v}.1",
                 "libpq5": "18.1-1", "patroni": "4.1.0-2", "pgbackrest": "2.58.0-1"}


def pgdg_policy(ubuntu: str = "26.04", offered: dict | None = None, pin_works: bool = True) -> str:
    """apt-cache policy of the pinned packages. pin_works=False: every PGDG build at -1, as the glob pin
    file left it on out1."""
    offered = offered_pgdg(ubuntu) if offered is None else offered
    pats = pins.version_patterns(ubuntu)
    out = []
    for name in list(pins.SERVER_PACKAGES) + ["libpq5"]:
        ub = UBUNTU_BUILDS[name].format(v=ubuntu)
        installed = "18.1-1" if name == "libpq5" else "(none)"
        versions = [(v, 990 if pin_works and pins.matches(pats[name], v) else -1, [pgdg_source(ubuntu)])
                    for v in offered.get(name, [])]
        versions.append((ub, 500, [ubuntu_source(ubuntu, "-updates")] + (["status"] if ub == installed else [])))
        best = max(versions, key=lambda x: x[1])
        out.append(table(name, best[0], sorted(versions, key=lambda x: x[0], reverse=True), installed))
    return "".join(out)


def ubuntu_policy(names, ubuntu: str = "26.04", missing=()) -> str:
    return "".join(table(n, "(none)", []) if n in missing else
                   table(n, "1.0-1", [("1.0-1", 500, [ubuntu_source(ubuntu, "", "universe")])]) for n in names)
