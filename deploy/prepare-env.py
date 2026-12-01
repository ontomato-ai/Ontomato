#!/usr/bin/env python3
"""Prepare new runtime credentials for both fresh installs and upgrades; preserve existing secrets."""
import argparse
import os
from pathlib import Path
import re
import secrets

KEYS = (
    "AGENT_RUNTIME_SERVICE_TOKEN",
    "AGENT_RUNTIME_ONTOLOGY_TOKEN",
    "ONTOMATO_QUERY_SERVICE_TOKEN",
    "ONTOMATO_QUERY_SIGNING_KEY",
    "PRAXIS_ADMIN_TOKEN",
    "PRAXIS_SECRET_KEY",
    "SA_TOKEN_JWT_SECRET",
    "ONTOMATO_AUTH_SALT",
)

AUTH_PRINTABLE_KEYS = frozenset({
    "SA_TOKEN_JWT_SECRET",
    "ONTOMATO_AUTH_SALT",
})


def read_auth_salt_file(salt_file):
    """Read ONTOMATO_AUTH_SALT from a private env file (KEY=VALUE) or single-line raw file."""
    raw = Path(salt_file).read_text(encoding="utf-8")
    lines = [line.strip() for line in raw.splitlines() if line.strip() and not line.strip().startswith("#")]
    if not lines:
        raise ValueError("Auth salt file is empty")
    key_matches = []
    for line in lines:
        match = re.match(r"^(?:export\s+)?ONTOMATO_AUTH_SALT\s*=\s*(.+)$", line)
        if match:
            key_matches.append(match.group(1).strip().strip("\"'"))
    if len(key_matches) > 1:
        raise ValueError("Duplicate ONTOMATO_AUTH_SALT in auth salt file")
    if len(key_matches) == 1:
        value = key_matches[0]
    elif len(lines) == 1 and "=" not in lines[0]:
        value = lines[0].strip("\"'")
    else:
        raise ValueError("Auth salt file must contain either ONTOMATO_AUTH_SALT=<value> or a single raw salt line")
    if not value or not re.fullmatch(r"[\x21-\x7e]+", value):
        raise ValueError("Auth salt file contains an empty or invalid ONTOMATO_AUTH_SALT")
    return value


def _set_or_verify_key(text, key, expected):
    matches = list(re.finditer(r"^" + key + r"=(.*)$", text, re.MULTILINE))
    if len(matches) > 1:
        raise ValueError("Duplicate " + key)
    existing = matches[0][1].strip().strip("\"'") if matches else ""
    if existing:
        if existing != expected:
            raise ValueError("Existing " + key + " does not match --auth-salt-file")
        return text
    line = key + "=" + expected
    return text[:matches[0].start()] + line + text[matches[0].end():] if matches else text.rstrip("\n") + "\n" + line + "\n"


def prepare(path, auth_salt_file=None):
    path = Path(path)
    text = path.read_text(encoding="utf-8")
    updated = text
    if auth_salt_file is not None:
        imported_salt = read_auth_salt_file(auth_salt_file)
        updated = _set_or_verify_key(updated, "ONTOMATO_AUTH_SALT", imported_salt)
    for key in KEYS:
        matches = list(re.finditer(r"^" + key + r"=(.*)$", updated, re.MULTILINE))
        if len(matches) > 1:
            raise ValueError("Duplicate " + key)
        value = matches[0][1].strip().strip("\"'") if matches else ""
        if value:
            pattern = r"[\x21-\x7e]+" if key in AUTH_PRINTABLE_KEYS else r"[A-Za-z0-9_-]+"
            if not re.fullmatch(pattern, value):
                raise ValueError(
                    key + (" must contain only printable non-whitespace ASCII characters"
                           if key in AUTH_PRINTABLE_KEYS
                           else " must contain only URL-safe characters")
                )
            continue
        line = key + "=" + secrets.token_urlsafe(32)
        updated = updated[:matches[0].start()] + line + updated[matches[0].end():] if matches else updated.rstrip("\n") + "\n" + line + "\n"
    if updated == text:
        path.chmod(0o600)
        return
    temporary = path.with_name(path.name + ".runtime.tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(updated)
        temporary.replace(path)
    finally:
        if temporary.exists():
            temporary.unlink()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("env_file", nargs="?", default=".env")
    parser.add_argument("--sandbox-preflight", action="store_true")
    parser.add_argument("--auth-salt-file", help="Import ONTOMATO_AUTH_SALT from a private file before preparing secrets")
    args = parser.parse_args()
    try:
        if args.sandbox_preflight:
            from runtime_policy import run_preflight
            run_preflight(args.env_file)
        else:
            prepare(args.env_file, auth_salt_file=args.auth_salt_file)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, "prepare-env: " + str(error) + "\n")
