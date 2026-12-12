"""Everything relayctl does to or reads from the host goes through Host.

- run(): a command that only reads. It runs in dry-run mode too.
- change(), write_file(), download(): change the host. In dry-run mode they print what they would
  do and change nothing.
Commands run without a shell, with LC_ALL=C. relayctl reads no secret in steps 1 and 2; nothing
it prints comes from a secret file.
"""

from __future__ import annotations

import os
import shutil
import socket
import subprocess
import tempfile
from dataclasses import dataclass


@dataclass(frozen=True)
class Result:
    rc: int
    out: str = ""
    err: str = ""

    @property
    def ok(self) -> bool:
        return self.rc == 0


class HostError(Exception):
    pass


class Host:
    """Real host (Linux, root)."""

    def __init__(self, dry_run: bool = False, out=print):
        self.dry_run = dry_run
        self._out = out

    # --- output ---------------------------------------------------------------------------
    def say(self, line: str) -> None:
        self._out(line)

    # --- reads ----------------------------------------------------------------------------
    def run(self, argv: list[str], env: dict | None = None, timeout: int = 120) -> Result:
        e = dict(os.environ, LC_ALL="C", LANG="C")
        if env:
            e.update(env)
        try:
            p = subprocess.run(argv, capture_output=True, text=True, env=e, timeout=timeout, check=False)
        except FileNotFoundError:
            return Result(127, "", f"{argv[0]}: not found")
        except subprocess.TimeoutExpired:
            return Result(124, "", f"{argv[0]}: timed out after {timeout} s")
        return Result(p.returncode, p.stdout, p.stderr)

    def which(self, cmd: str) -> str | None:
        return shutil.which(cmd)

    def exists(self, path: str) -> bool:
        return os.path.lexists(path)

    def is_dir(self, path: str) -> bool:
        return os.path.isdir(path)

    def listdir(self, path: str) -> list[str]:
        return sorted(os.listdir(path))

    def read_text(self, path: str) -> str:
        with open(path, encoding="utf-8") as f:
            return f.read()

    def read_bytes(self, path: str) -> bytes:
        with open(path, "rb") as f:
            return f.read()

    def owner_and_mode(self, path: str) -> tuple[int, int]:
        st = os.stat(path)
        return st.st_uid, st.st_mode & 0o7777

    def free_bytes(self, path: str) -> int:
        st = os.statvfs(path)
        return st.f_bavail * st.f_frsize

    def euid(self) -> int:
        return os.geteuid()

    def hostnames(self) -> set[str]:
        names = {socket.gethostname().lower()}
        try:
            names.add(socket.getfqdn().lower())
        except OSError:
            pass
        return {n for n in names if n}

    # --- changes --------------------------------------------------------------------------
    def change(self, argv: list[str], what: str, env: dict | None = None, timeout: int = 1800) -> Result:
        if self.dry_run:
            self.say(f"[dry-run] would {what}: {' '.join(argv)}")
            return Result(0)
        self.say(f"[run] {what}")
        r = self.run(argv, env=env, timeout=timeout)
        if not r.ok:
            raise HostError(f"{what} failed (exit {r.rc}): {(r.err or r.out).strip()[-2000:]}")
        return r

    def write_file(self, path: str, content: bytes, mode: int, what: str) -> None:
        if self.dry_run:
            self.say(f"[dry-run] would write {path} (mode {mode:04o}): {what}")
            return
        self.say(f"[write] {path} (mode {mode:04o}): {what}")
        d = os.path.dirname(path)
        os.makedirs(d, mode=0o755, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=d, prefix=".relayctl-")
        try:
            os.fchmod(fd, mode)
            os.fchown(fd, 0, 0)
            with os.fdopen(fd, "wb") as f:
                f.write(content)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
        except BaseException:
            if os.path.exists(tmp):
                os.unlink(tmp)
            raise

    def make_dir(self, path: str, mode: int, what: str) -> None:
        if self.dry_run:
            self.say(f"[dry-run] would create directory {path} (mode {mode:04o}): {what}")
            return
        os.makedirs(path, mode=mode, exist_ok=True)
        os.chmod(path, mode)
        os.chown(path, 0, 0)

    def temp_dir(self) -> str:
        """A fresh directory readable by root only, for downloads. Caller removes it."""
        return tempfile.mkdtemp(prefix="relayctl-")

    def remove_tree(self, path: str) -> None:
        shutil.rmtree(path, ignore_errors=True)

    def download(self, url: str, dest: str, what: str) -> None:
        """HTTPS only, TLS 1.2 or later, redirects allowed only to HTTPS."""
        argv = ["curl", "-fsSL", "--proto", "=https", "--proto-redir", "=https", "--tlsv1.2",
                "--max-time", "600", "-o", dest, url]
        if self.dry_run:
            self.say(f"[dry-run] would download {what}: {url}")
            return
        self.say(f"[download] {what}: {url}")
        r = self.run(argv, timeout=660)
        if not r.ok:
            raise HostError(f"download of {url} failed (exit {r.rc}): {r.err.strip()[-500:]}")
