"""Findings of a check: one line each. [FAIL] and [QUESTION] stop apply before anything changes.

A QUESTION is what check cannot decide by itself: it names the fact it found and what the author
has to do or decide. They are printed last, so they are not lost in the list.
"""

from __future__ import annotations

from dataclasses import dataclass

from .system import Host


@dataclass(frozen=True)
class Finding:
    level: str  # ok | info | warn | FAIL | QUESTION
    text: str


class Report:
    def __init__(self) -> None:
        self.findings: list[Finding] = []

    def ok(self, t: str) -> None:
        self.findings.append(Finding("ok", t))

    def info(self, t: str) -> None:
        self.findings.append(Finding("info", t))

    def warn(self, t: str) -> None:
        self.findings.append(Finding("warn", t))

    def fail(self, t: str) -> None:
        self.findings.append(Finding("FAIL", t))

    def question(self, t: str) -> None:
        self.findings.append(Finding("QUESTION", t))

    def extend(self, other: "Report") -> None:
        self.findings.extend(other.findings)

    @property
    def failures(self) -> list[Finding]:
        return [f for f in self.findings if f.level in ("FAIL", "QUESTION")]


TAGS = {"ok": "[ok]      ", "info": "[info]    ", "warn": "[WARN]    ", "FAIL": "[FAIL]    ", "QUESTION": "[QUESTION]"}


def print_report(host: Host, rep: Report) -> None:
    for f in rep.findings:
        if f.level != "QUESTION":
            host.say(f"{TAGS[f.level]} {f.text}")
    for f in rep.findings:
        if f.level == "QUESTION":
            host.say(f"{TAGS[f.level]} {f.text}")
    fails = [f for f in rep.findings if f.level == "FAIL"]
    questions = [f for f in rep.findings if f.level == "QUESTION"]
    if fails or questions:
        host.say(f"check stopped: {len(fails)} problem(s), {len(questions)} question(s)")
    else:
        host.say("check passed")
