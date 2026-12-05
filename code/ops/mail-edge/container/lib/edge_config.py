"""Read the mail-edge config file (/etc/mail-edge/mail-edge.env).

The file is also sourced by the shell installer, so it is restricted to
lines of the form KEY=value, KEY="value" or KEY='value', blank lines and
comments. No variable expansion, no command substitution.
"""

from __future__ import annotations

import re

DEFAULT_PATH = "/etc/mail-edge/mail-edge.env"
_LINE = re.compile(r'^([A-Z][A-Z0-9_]*)=(.*)$')


class ConfigError(Exception):
    pass


def _unquote(raw: str, lineno: int) -> str:
    raw = raw.strip()
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in "\"'":
        inner = raw[1:-1]
        if raw[0] == '"' and any(c in inner for c in '$`\\'):
            raise ConfigError(f"line {lineno}: $, ` and \\ are not allowed in values")
        return inner
    if any(c in raw for c in " \t\"'$`\\;&|<>()"):
        raise ConfigError(f"line {lineno}: unquoted value contains special characters")
    return raw


def load(path: str = DEFAULT_PATH) -> dict[str, str]:
    values: dict[str, str] = {}
    with open(path, encoding="utf-8") as fh:
        for lineno, line in enumerate(fh, 1):
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            match = _LINE.match(line)
            if not match:
                raise ConfigError(f"line {lineno}: expected KEY=value")
            values[match.group(1)] = _unquote(match.group(2), lineno)
    return values


class Config:
    """Typed accessors over the raw values."""

    def __init__(self, values: dict[str, str]):
        self.values = values

    @classmethod
    def from_file(cls, path: str = DEFAULT_PATH) -> "Config":
        return cls(load(path))

    def str(self, key: str, default: str | None = None) -> str:
        value = self.values.get(key, "")
        if value == "":
            if default is None:
                raise ConfigError(f"{key} is required")
            return default
        return value

    def int(self, key: str, default: int | None = None) -> int:
        raw = self.values.get(key, "")
        if raw == "":
            if default is None:
                raise ConfigError(f"{key} is required")
            return default
        try:
            return int(raw)
        except ValueError as exc:
            raise ConfigError(f"{key} must be an integer") from exc

    def float(self, key: str, default: float | None = None) -> float:
        raw = self.values.get(key, "")
        if raw == "":
            if default is None:
                raise ConfigError(f"{key} is required")
            return default
        try:
            return float(raw)
        except ValueError as exc:
            raise ConfigError(f"{key} must be a number") from exc

    def bool(self, key: str, default: bool) -> bool:
        raw = self.values.get(key, "").lower()
        if raw == "":
            return default
        if raw in ("yes", "true", "1", "on"):
            return True
        if raw in ("no", "false", "0", "off"):
            return False
        raise ConfigError(f"{key} must be yes or no")

    def list(self, key: str) -> list[str]:
        return [item for item in re.split(r"[\s,]+", self.values.get(key, "")) if item]

    def domains(self) -> list[str]:
        """Primary domain first, then the alias domains, all lowercase."""
        primary = self.str("PRIMARY_DOMAIN").lower()
        aliases = [d.lower() for d in self.list("ALIAS_DOMAINS") if d.lower() != primary]
        return [primary] + aliases
