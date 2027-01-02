"""The commit that the live server runs. Render sets RENDER_GIT_COMMIT."""

import os
import re


def parse_version(raw: str | None) -> str:
    """Return the first 7 characters of a hexadecimal commit, or "local"."""
    if raw and re.fullmatch(r"[0-9a-fA-F]+", raw):
        return raw[:7]
    return "local"


# Read one time at start.
APP_VERSION = parse_version(os.environ.get("RENDER_GIT_COMMIT"))
