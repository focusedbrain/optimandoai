"""apply prints every change first and waits for the author's typed confirmation.

A change is one line (what), optionally a detail (a diff), and the services it restarts or
reloads. Nothing is changed before the confirmation; an empty plan changes nothing.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable

from .system import Host


@dataclass
class Change:
    what: str
    do: Callable[[], None]
    detail: str = ""
    restarts: tuple = field(default_factory=tuple)


def show(host: Host, changes: list[Change], commit_line: str) -> None:
    host.say("--- plan for this run")
    host.say(commit_line)
    if not changes:
        host.say("nothing to change: every setting of this host's roles is in place")
        return
    for n, c in enumerate(changes, 1):
        host.say(f"{n:2}. {c.what}")
        for line in c.detail.splitlines():
            host.say(f"      {line}")
    restarted = sorted({r for c in changes for r in c.restarts})
    host.say("restarted or reloaded on this run: " + (", ".join(restarted) if restarted else "nothing"))
    host.say("everything else keeps running as it is")


def confirm(host: Host, name: str) -> bool:
    answer = host.ask(f"Type the host name ({name}) to make these changes, anything else stops: ")
    if answer != name:
        host.say("stopped: nothing was changed")
        return False
    return True


def execute(host: Host, changes: list[Change]) -> None:
    for n, c in enumerate(changes, 1):
        host.say(f"--- {n}/{len(changes)}: {c.what}")
        c.do()
