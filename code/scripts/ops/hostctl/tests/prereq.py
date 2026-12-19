"""What a real Ubuntu refuses, for the relay tests: a command that needs something no earlier step
has made fails here as it fails on the host.

The fake host otherwise answers every systemctl call with success. That is how a plan that enabled
wrdesk-relay-patroni.service before writing it passed the tests, and stopped on out1 with
"Failed to enable unit: Unit wrdesk-relay-patroni.service does not exist". Here:
  - systemctl enable/start/restart/reload of a unit fails unless its file exists (hostctl wrote it
    to /etc/systemd/system) or an installed package ships it; a template unit (name@.service)
    covers its instances;
  - a start or restart also needs what the unit names: User/Group, EnvironmentFile, the program
    and the /etc files on its Exec lines, ReadWritePaths, Required units, and for podman run the
    image and the secrets; and systemd's copy of the unit must be current (daemon-reload after
    the last write), or the old definition would run;
  - chown and install -o need the user, chown its path; podman secret create its file; podman run
    its image and secrets; mount its mount point and device; a command as another user that user.
"""

from __future__ import annotations

import re
import shlex

from hostctl_lib import paths, pins, relay
from hostctl_lib.system import Result

# units and programs that packages ship (only those the roles use)
PACKAGE_UNITS = {
    "nginx": {"nginx.service"}, "wireguard-tools": {"wg-quick@.service"}, "certbot": {"certbot.timer", "certbot.service"},
    "tang": {"tangd.socket", "tangd@.service"}, "systemd": {"systemd-journald.service"},
}
PACKAGE_FILES = {
    "patroni": {"/usr/bin/patroni"}, "podman": {"/usr/bin/podman"}, "pgbackrest": {"/usr/bin/pgbackrest"},
    "nginx": {"/usr/sbin/nginx"}, "postgresql-18": {f"{relay.PG_BIN}/postgres", f"{relay.PG_BIN}/initdb"},
    "coreutils": {"/bin/kill", "/bin/true", "/usr/bin/kill", "/usr/bin/true"},
}
START_VERBS = {"start", "restart", "reload", "reload-or-restart", "try-reload-or-restart"}
EXEC_KEYS = ("ExecStart", "ExecStartPre", "ExecStartPost", "ExecReload", "ExecStop")


class Prerequisites:
    """Mixed into a fake host that has files, dirs, links, installed, answers and run()."""

    def _loaded(self) -> dict:
        return self.__dict__.setdefault("_loaded_units", {})

    @staticmethod
    def _full(unit: str) -> str:
        return unit if re.search(r"\.(service|socket|timer|target|mount|path)$", unit) else unit + ".service"

    def _unit_path(self, unit: str) -> str | None:
        unit = self._full(unit)
        for name in (unit, re.sub(r"@[^.]+\.", "@.", unit)):
            p = f"{paths.UNIT_DIR}/{name}"
            if p in self.files:
                return p
        return None

    def _unit_known(self, unit: str) -> bool:
        unit = self._full(unit)
        if unit.endswith(".target"):
            return True
        names = {unit, re.sub(r"@[^.]+\.", "@.", unit)}
        shipped = set().union(*(PACKAGE_UNITS.get(p, set()) for p in self.installed | {"systemd"}))
        return self._unit_path(unit) is not None or bool(names & shipped)

    def _file_known(self, path: str) -> bool:
        shipped = set().union(*(PACKAGE_FILES.get(p, set()) for p in self.installed | {"coreutils"}))
        return path in self.files or path in self.dirs or path in shipped or path in self.links

    def _user_known(self, user: str) -> bool:
        return user == "root" or self.run(["getent", "passwd", user]).ok

    def need_daemon_reload(self, unit: str) -> bool:
        p = self._unit_path(unit)
        return p is not None and self._loaded().get(p) not in (None, self.files[p])

    def _unit_needs(self, unit: str) -> str | None:
        p = self._unit_path(unit)
        if p is None:
            return None                              # a package's unit: its package has what it needs
        if self.need_daemon_reload(unit):
            return f"{unit} changed on disk and systemd was not reloaded: the old definition would run"
        for line in self.files[p].decode().splitlines():
            key, _, val = line.partition("=")
            val = val.strip()
            if key in ("User", "Group") and not self._user_known(val):
                return f"{unit}: {key}={val}: no such user"
            if key == "EnvironmentFile" and not val.startswith("-") and not self._file_known(val):
                return f"{unit}: EnvironmentFile {val} does not exist"
            if key == "ReadWritePaths" and not self._file_known(val):
                return f"{unit}: ReadWritePaths {val} does not exist (status=226/NAMESPACE)"
            if key == "Requires":
                for r in val.split():
                    if not self._unit_known(r):
                        return f"{unit}: Requires={r}: no such unit"
            if key in EXEC_KEYS:
                argv = shlex.split(val.lstrip("-+!@:"))
                if not self._file_known(argv[0]):
                    return f"{unit}: {key}: {argv[0]} does not exist"
                for a in argv[1:]:
                    if a.startswith("/etc/") and not self._file_known(a):
                        return f"{unit}: {key}: {a} does not exist"
                if argv[:2] == ["/usr/bin/podman", "run"]:
                    why = self._podman_run_needs(argv[2:])
                    if why:
                        return f"{unit}: {why}"
        return None

    def _podman_run_needs(self, args: list[str]) -> str | None:
        flags_with_value = {"--name", "--network", "--user", "--secret", "--env", "--memory", "--log-driver",
                            "--pids-limit", "--security-opt"}
        image, i = None, 0
        while i < len(args):
            a = args[i]
            if a == "--secret":
                name = args[i + 1].split(",")[0]
                if not self.run(["podman", "secret", "inspect", name]).ok:
                    return f"podman run: no secret {name}"
            if a in flags_with_value:
                i += 2
                continue
            if a.startswith("-"):
                i += 1
                continue
            image = a
            break
        if image and not self.run(["podman", "image", "exists", image]).ok:
            return f"podman run: no image {image}"
        return None

    def prerequisite_error(self, a: tuple) -> Result | None:
        """The failure the host would give for this change, or None."""
        if a[0] == "systemctl" and len(a) > 2 and a[1] in START_VERBS | {"enable"}:
            verb, units = a[1], [u for u in a[2:] if u != "--now"]
            starts = verb in START_VERBS or "--now" in a
            for u in units:
                if not self._unit_known(u):
                    return Result(1, "", f"Failed to {verb} unit: Unit {u} does not exist")
                if starts:
                    why = self._unit_needs(u)
                    if why:
                        return Result(1, "", f"Job for {u} failed: {why}")
        if a[:2] == ("systemctl", "daemon-reload"):
            for p in [p for p in self.files if p.startswith(paths.UNIT_DIR + "/")]:
                self._loaded()[p] = self.files[p]
        if a[0] == "chown":
            owner = a[-2].split(":")[0] if not a[-2].startswith("--") else None
            if owner and not self._user_known(owner):
                return Result(1, "", f"chown: invalid user: '{a[-2]}'")
            if not a[-1].startswith("-") and not self._file_known(a[-1]) and "-R" not in a:
                return Result(1, "", f"chown: cannot access '{a[-1]}': No such file or directory")
        if a[:2] == ("install", "-d") and "-o" in a and not self._user_known(a[a.index("-o") + 1]):
            return Result(1, "", f"install: invalid user '{a[a.index('-o') + 1]}'")
        if a[:3] == ("podman", "secret", "create") and not self._file_known(a[4]):
            return Result(125, "", f"Error: {a[4]}: no such file or directory")
        if a[:2] == ("podman", "run"):
            why = self._podman_run_needs(list(a[2:]))
            if why:
                return Result(125, "", f"Error: {why}")
        if a[0] == "mount" and not (self._file_known(a[-1]) and self._file_known(a[-2])):
            return Result(32, "", f"mount: {a[-1]}: special device {a[-2]} does not exist")
        return None

    def installed_files(self) -> None:
        """The etcd binaries step 2 put in place, when the fixture says step 2 has run."""
        for b in pins.ETCD_BINARIES:
            self.files[f"{pins.ETCD_INSTALL_DIR}/{b}"] = b"\x7fELF"
