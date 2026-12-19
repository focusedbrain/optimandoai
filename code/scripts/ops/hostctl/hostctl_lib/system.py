"""Everything hostctl does to or reads from the host goes through Host.

- run(): a command that only reads. It runs in dry-run mode too. A command that writes only into a
  directory from temp_dir() (apt with its Dir:: options there, curl -o there) counts as a read.
- change(), write_file(), remove_file(), download(): change the host. In dry-run mode they print
  what they would do and change nothing.
- ask(), ask_secret(): the author's answers at the terminal; ask_secret() never echoes.
Commands run without a shell, with LC_ALL=C. Nothing hostctl prints comes from a secret file.
"""

from __future__ import annotations

import getpass
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request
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

    def run_input(self, argv: list[str], data: str, timeout: int = 120) -> Result:
        """A command with data on stdin (a key, a passphrase): never on the command line, never printed."""
        e = dict(os.environ, LC_ALL="C", LANG="C")
        try:
            p = subprocess.run(argv, input=data.encode(), capture_output=True, env=e, timeout=timeout, check=False)
        except FileNotFoundError:
            return Result(127, "", f"{argv[0]}: not found")
        except subprocess.TimeoutExpired:
            return Result(124, "", f"{argv[0]}: timed out after {timeout} s")
        return Result(p.returncode, p.stdout.decode(errors="replace"), p.stderr.decode(errors="replace"))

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

    def disk_usage(self, path: str) -> tuple[int, int]:
        """(total, free for root) in bytes."""
        u = shutil.disk_usage(path)
        return u.total, u.free

    def mtime(self, path: str) -> float:
        return os.stat(path).st_mtime

    def readlink(self, path: str) -> str | None:
        try:
            return os.readlink(path)
        except OSError:
            return None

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

    def change_input(self, argv: list[str], data: str, what: str, timeout: int = 1800) -> Result:
        """change() with data on stdin; the data is never printed."""
        if self.dry_run:
            self.say(f"[dry-run] would {what}: {' '.join(argv)}")
            return Result(0)
        self.say(f"[run] {what}")
        r = self.run_input(argv, data, timeout=timeout)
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
        fd, tmp = tempfile.mkstemp(dir=d, prefix=".hostctl-")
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
        return tempfile.mkdtemp(prefix="hostctl-")

    def write_scratch(self, path: str, content: bytes | None) -> None:
        """A file (content None: a directory) inside a directory from temp_dir(), in dry-run mode too:
        nothing outside that directory changes, and the caller removes the directory."""
        root = os.path.join(tempfile.gettempdir(), "hostctl-")
        if not os.path.realpath(path).startswith(root):
            raise HostError(f"write_scratch outside a hostctl temporary directory: {path}")
        if content is None:
            os.makedirs(path, mode=0o700, exist_ok=True)
            return
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        with open(path, "wb") as f:
            f.write(content)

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

    def remove_file(self, path: str, what: str) -> None:
        if self.dry_run:
            self.say(f"[dry-run] would remove {path}: {what}")
            return
        self.say(f"[remove] {path}: {what}")
        if os.path.lexists(path):
            os.unlink(path)

    # --- the author at the terminal ---------------------------------------------------------
    def interactive(self) -> bool:
        return sys.stdin.isatty() and sys.stdout.isatty()

    def ask(self, prompt: str) -> str:
        try:
            return input(prompt).strip()
        except EOFError:
            return ""

    def ask_secret(self, prompt: str) -> str:
        try:
            return getpass.getpass(prompt)
        except EOFError:
            return ""

    # --- time, environment, network ----------------------------------------------------------
    def now(self) -> float:
        return time.time()

    def sleep(self, seconds: float) -> None:
        time.sleep(seconds)

    def env(self, name: str) -> str:
        return os.environ.get(name, "")

    def session_started(self) -> float | None:
        """When the SSH session this process runs in was opened (epoch seconds): the start time of
        the nearest sshd process above this one (sshd-session since OpenSSH 9.8, sshd before).
        None when there is none or /proc cannot be read."""
        try:
            with open("/proc/stat") as f:
                btime = next(int(l.split()[1]) for l in f if l.startswith("btime "))
            ticks = os.sysconf("SC_CLK_TCK")
            pid = os.getppid()
            for _ in range(32):
                if pid <= 1:
                    return None
                with open(f"/proc/{pid}/stat") as f:
                    stat = f.read()
                comm = stat[stat.index("(") + 1:stat.rindex(")")]
                fields = stat[stat.rindex(")") + 2:].split()
                if comm.startswith("sshd"):
                    return btime + int(fields[19]) / ticks     # field 22 of stat: starttime
                pid = int(fields[1])                           # field 4: ppid
        except (OSError, ValueError, StopIteration, IndexError):
            return None
        return None

    def run_as(self, user: str, argv: list[str], stdin: str, timeout: int = 120) -> Result:
        """A command as another (system) user and its primary group, data on stdin. Used by the
        alert sender and by preflight's probes (as hostctl-alert, _apt or root)."""
        import pwd   # Linux only; imported here so the tests run anywhere
        try:
            group = pwd.getpwnam(user).pw_gid
        except KeyError:
            return Result(127, "", f"no user {user}")
        try:
            p = subprocess.run(argv, input=stdin, capture_output=True, text=True, timeout=timeout, check=False,
                               user=user, group=group, extra_groups=[], cwd="/",
                               env={"LC_ALL": "C", "LANG": "C", "PATH": "/usr/sbin:/usr/bin:/sbin:/bin"})
        except FileNotFoundError:
            return Result(127, "", f"{argv[0]}: not found")
        except subprocess.TimeoutExpired:
            return Result(124, "", f"{argv[0]}: timed out after {timeout} s")
        return Result(p.returncode, p.stdout, p.stderr)

    def dns_exchange(self, server: str, query: bytes, tcp: bool, timeout: float) -> bytes:
        """One DNS query to one resolver, port 53, without the system resolver. Raises OSError."""
        family = socket.AF_INET6 if ":" in server else socket.AF_INET
        if not tcp:
            with socket.socket(family, socket.SOCK_DGRAM) as s:
                s.settimeout(timeout)
                s.connect((server, 53))      # replies from any other address are not delivered
                s.send(query)
                return s.recv(4096)
        with socket.create_connection((server, 53), timeout=timeout) as s:
            s.sendall(struct.pack("!H", len(query)) + query)
            buf = b""
            while len(buf) < 2 or len(buf) < 2 + struct.unpack("!H", buf[:2])[0]:
                chunk = s.recv(65537)
                if not chunk:
                    raise OSError("connection closed")
                buf += chunk
            return buf[2:2 + struct.unpack("!H", buf[:2])[0]]

    def http_get_json(self, url: str, timeout: int = 10) -> tuple[int, object]:
        """GET without any proxy. Raises OSError or ValueError on failure."""
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        req = urllib.request.Request(url, headers={"User-Agent": "hostctl", "Accept": "application/json"})
        with opener.open(req, timeout=timeout) as resp:
            return resp.status, json.load(resp)
