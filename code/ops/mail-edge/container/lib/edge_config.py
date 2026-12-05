"""Read the mail-edge config file (/etc/mail-edge/mail-edge.env) and the
private limits file next to it (limits.env).

The file is also sourced by the shell installer, so it is restricted to
lines of the form KEY=value, KEY="value" or KEY='value', blank lines and
comments. No variable expansion, no command substitution.

limits.env holds the abuse and trust limits. It is never in the
repository: the code has no built-in value for these keys, and the config
check refuses a config where one is missing or still has the placeholder
of config.example.env. It is read after the config file and overrides it.
It must belong to root and must not be readable by others (main server:
0600 root; in1 and out1: 0640 root:mailedge, because the intake filter and
the gate run as mailedge).
"""

from __future__ import annotations

import os
import re

DEFAULT_PATH = "/etc/mail-edge/mail-edge.env"
_LINE = re.compile(r'^([A-Z][A-Z0-9_]*)=(.*)$')


LIMITS_NAME = "limits.env"
PLACEHOLDER = "<REPLACE"

# Keys without any built-in value, per role that uses them.
LIMIT_KEYS = {
    "main": (
        "ADDRESS_MAX_ACTIVE_PER_ACCOUNT", "ADDRESS_MAX_TOTAL_PER_ACCOUNT", "ADDRESS_MAX_NEW_PER_ACCOUNT_PER_DAY",
        "ADDRESS_MAX_NEW_PER_DAY",
        "TRUST_LEVEL1_RULES", "TRUST_PAID_PLANS", "TRUST_L0_PER_DAY", "TRUST_L0_NEW_PER_DAY",
        "TRUST_L1_PER_HOUR", "TRUST_L1_PER_DAY", "TRUST_L1_NEW_PER_DAY",
        "FOLLOWUP_WITHOUT_REPLY", "REPLY_RCPTS_PER_DAY",
        "HOLD_BOUNCE_WINDOW_DAYS", "HOLD_BOUNCE_MIN_RCPTS", "HOLD_BOUNCE_RATE", "HOLD_COMPLAINTS",
        "HOLD_COMPLAINT_WINDOW_DAYS", "HOLD_OUTBOX_RCPTS_PER_DAY", "HOLD_SAME_MESSAGE_RCPTS",
        "HOLD_SAME_MESSAGE_WINDOW_HOURS",
        "COHORT_PREFIX_V4", "COHORT_PREFIX_V6", "COHORT_WINDOW_HOURS", "COHORT_BURST_ACCOUNTS",
        "COHORT_BURST_MINUTES",
        "MAX_RCPTS_PER_MESSAGE", "INTERNAL_PER_DAY",
        # out1's value, for the check that the link never sends more per message.
        "SUBMIT_MAX_RCPTS",
    ),
    "intake": ("REJECT_SCORE",),
    "sender": ("SEND_CAP_L0_PER_HOUR", "SEND_CAP_L0_PER_DAY", "SEND_CAP_HIGH_PER_HOUR", "SEND_CAP_HIGH_PER_DAY",
               "SUBMIT_MAX_RCPTS", "OUTBOUND_HOLD_SCORE", "SCAN_MAX_RATE"),
}
MAY_BE_EMPTY = {"TRUST_PAID_PLANS"}  # empty: no plan counts as paid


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


def limits_path(config_path: str) -> str:
    """limits.env in the directory of the config file."""
    return os.path.join(os.path.dirname(os.path.abspath(config_path)), LIMITS_NAME)


def load_limits(path: str) -> dict[str, str]:
    """The private limits file, or {} when there is none (the config check
    then reports every missing limit)."""
    try:
        st = os.stat(path)
    except FileNotFoundError:
        return {}
    if st.st_uid != 0 or st.st_mode & 0o007:
        raise ConfigError(f"{path} must belong to root and must not be readable by others")
    try:
        return load(path)
    except PermissionError:
        # A process that does not need the limits (the edge container's
        # services see /etc/mail-edge too). Whoever needs one fails closed:
        # the limit then counts as missing.
        return {}


def missing_limits(values: dict[str, str], role: str) -> list[str]:
    """One message per limit of this role that is missing, empty or still
    the placeholder. Values are never echoed."""
    errors = []
    for key in LIMIT_KEYS.get(role, ()):
        if key not in values:
            errors.append(f"{key} is missing: set it in {LIMITS_NAME}")
        elif values[key].startswith(PLACEHOLDER):
            errors.append(f"{key} still has the placeholder: set it in {LIMITS_NAME}")
        elif values[key] == "" and key not in MAY_BE_EMPTY:
            errors.append(f"{key} is empty: set it in {LIMITS_NAME}")
    return errors


class Config:
    """Typed accessors over the raw values."""

    def __init__(self, values: dict[str, str]):
        self.values = values

    @classmethod
    def from_file(cls, path: str = DEFAULT_PATH, limits: str | None = None) -> "Config":
        """The config file, then limits.env (next to it unless given), which
        overrides it."""
        values = load(path)
        values.update(load_limits(limits or limits_path(path)))
        return cls(values)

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
