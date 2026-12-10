"""Directory listings of the two servers that publish one file per field and no index (MSC Datamart for GEM, DWD
open data for ICON): both serve plain Apache-style HTML index pages.

`parse_listing` keeps only entries that are children of the page (no sort links, no parent link, no absolute links),
so a changed page layout shows up as an empty or odd list that the callers report, not as made-up names.
"""

from __future__ import annotations

import re
from urllib.parse import unquote

from engine import HttpLike

_HREF = re.compile(r"""href\s*=\s*["']([^"'#?]+)["']""", re.IGNORECASE)


def parse_listing(html: str) -> list[str]:
    """Names of the files and sub-directories (sub-directories end with '/') linked from an index page, in page order."""
    out: list[str] = []
    for raw in _HREF.findall(html):
        name = unquote(raw)
        if name.startswith(("/", "../", "./")) or "://" in name or name in ("", "."):
            continue
        # "x/y" (a link into a sub-directory) is not a child of this page
        if "/" in name.rstrip("/"):
            continue
        if name not in out:
            out.append(name)
    return out


def as_dir(url: str) -> str:
    return url if url.endswith("/") else url + "/"


def list_dir(http: HttpLike, url: str) -> list[str]:
    """Entries of one directory. Raises net.NotFound for a missing directory."""
    return parse_listing(http.get_text(as_dir(url)))


def files_only(names: list[str]) -> list[str]:
    return [n for n in names if not n.endswith("/")]


def dirs_only(names: list[str]) -> list[str]:
    return [n.rstrip("/") for n in names if n.endswith("/")]
