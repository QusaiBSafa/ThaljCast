"""HTTP access for the fetcher: text files, HEAD, single byte ranges and (for servers without index files: GEM,
ICON) whole files with a size cap. Retries transient errors, fails closed on anything unexpected (a server that
ignores `Range:` would otherwise make us download whole 500 MB files)."""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from email.utils import parsedate_to_datetime
from datetime import datetime, timezone
from typing import Callable, Mapping

import requests

from errors import PipelineError

USER_AGENT = "thaljcast-grib-fetch/1"
RETRY_STATUS = {429, 500, 502, 503, 504}


class FetchError(PipelineError):
    """A download that failed for good (after retries) or returned something unusable."""


class NotFound(FetchError):
    """HTTP 404: the file does not exist (yet)."""


@dataclass
class HeadResult:
    status: int
    headers: Mapping[str, str]

    @property
    def exists(self) -> bool:
        return self.status == 200

    @property
    def content_length(self) -> int | None:
        raw = {k.lower(): v for k, v in self.headers.items()}.get("content-length")
        return int(raw) if raw and raw.isdigit() else None

    @property
    def last_modified(self) -> datetime | None:
        raw = {k.lower(): v for k, v in self.headers.items()}.get("last-modified")
        if not raw:
            return None
        try:
            dt = parsedate_to_datetime(raw)
        except (TypeError, ValueError):
            return None
        return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


@dataclass
class Stats:
    requests: int = 0
    bytes: int = 0
    retries: int = 0
    lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def add(self, requests_: int = 0, bytes_: int = 0, retries: int = 0) -> None:
        with self.lock:
            self.requests += requests_
            self.bytes += bytes_
            self.retries += retries


class Http:
    """Thin wrapper over requests with retries. One session per thread (requests.Session is not documented as
    thread-safe)."""

    def __init__(
        self,
        retries: int = 5,
        backoff_s: float = 2.0,
        timeout: tuple[float, float] = (15.0, 120.0),
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.retries = retries
        self.backoff_s = backoff_s
        self.timeout = timeout
        self.sleep = sleep
        self.stats = Stats()
        self._local = threading.local()

    def _session(self) -> requests.Session:
        s = getattr(self._local, "session", None)
        if s is None:
            s = requests.Session()
            s.headers["User-Agent"] = USER_AGENT
            self._local.session = s
        return s

    def _request(self, method: str, url: str, headers: dict[str, str] | None = None) -> requests.Response:
        last: str = ""
        for attempt in range(self.retries + 1):
            try:
                resp = self._session().request(method, url, headers=headers, timeout=self.timeout, stream=(method == "GET"))
            except (requests.ConnectionError, requests.Timeout) as err:
                last = f"{type(err).__name__}: {err}"
            else:
                if resp.status_code not in RETRY_STATUS:
                    self.stats.add(requests_=1)
                    return resp
                last = f"HTTP {resp.status_code}"
                retry_after = resp.headers.get("Retry-After", "")
                resp.close()
                if retry_after.isdigit() and attempt < self.retries:
                    self.stats.add(retries=1)
                    self.sleep(min(float(retry_after), 60.0))
                    continue
            if attempt < self.retries:
                self.stats.add(retries=1)
                self.sleep(self.backoff_s * (2**attempt))
        raise FetchError(f"{method} {url} failed after {self.retries + 1} attempts ({last})")

    def head(self, url: str) -> HeadResult:
        resp = self._request("HEAD", url)
        try:
            return HeadResult(resp.status_code, dict(resp.headers))
        finally:
            resp.close()

    def get_text(self, url: str) -> str:
        resp = self._request("GET", url)
        try:
            if resp.status_code == 404:
                raise NotFound(f"GET {url}: HTTP 404")
            if resp.status_code != 200:
                raise FetchError(f"GET {url}: HTTP {resp.status_code}")
            body = resp.content
            self.stats.add(bytes_=len(body))
            return body.decode("utf-8")
        finally:
            resp.close()

    def get_range(self, url: str, offset: int, length: int | None) -> bytes:
        """Bytes [offset, offset+length) of the file, or from offset to the end if length is None.
        Fails unless the server answers 206 with the expected length."""
        end = "" if length is None else str(offset + length - 1)
        resp = self._request("GET", url, headers={"Range": f"bytes={offset}-{end}"})
        try:
            if resp.status_code == 404:
                raise NotFound(f"GET {url}: HTTP 404")
            if resp.status_code != 206:
                raise FetchError(
                    f"GET {url} with Range bytes={offset}-{end}: HTTP {resp.status_code}, expected 206 "
                    "(the server does not honour byte ranges; refusing to download the whole file)"
                )
            body = resp.content
        finally:
            resp.close()
        if length is not None and len(body) != length:
            raise FetchError(f"GET {url} bytes={offset}-{end}: got {len(body)} bytes, expected {length}")
        self.stats.add(bytes_=len(body))
        return body

    def get_file(self, url: str, max_bytes: int) -> bytes:
        """The whole file, which must come back as HTTP 200 with at most `max_bytes` bytes. A body that is shorter than
        the announced Content-Length (a cut connection) is retried like any transient error and fails after the
        last attempt. Used for GEM and ICON, which publish one field per file and no index."""
        last = ""
        for attempt in range(self.retries + 1):
            resp = self._request("GET", url)
            try:
                if resp.status_code == 404:
                    raise NotFound(f"GET {url}: HTTP 404")
                if resp.status_code != 200:
                    raise FetchError(f"GET {url}: HTTP {resp.status_code}, expected 200")
                announced = resp.headers.get("Content-Length", "")
                if announced.isdigit() and int(announced) > max_bytes:
                    raise FetchError(f"GET {url}: Content-Length {announced} exceeds the limit of {max_bytes} bytes")
                chunks: list[bytes] = []
                got = 0
                try:
                    for part in resp.iter_content(chunk_size=1 << 20):
                        got += len(part)
                        if got > max_bytes:
                            raise FetchError(f"GET {url}: more than {max_bytes} bytes received; refusing to keep reading")
                        chunks.append(part)
                except requests.RequestException as err:
                    last = f"{type(err).__name__} after {got} bytes: {err}"
                else:
                    if announced.isdigit() and got != int(announced):
                        last = f"truncated: {got} of {announced} bytes"
                    else:
                        self.stats.add(bytes_=got)
                        return b"".join(chunks)
            finally:
                resp.close()
            if attempt < self.retries:
                self.stats.add(retries=1)
                self.sleep(self.backoff_s * (2**attempt))
        raise FetchError(f"GET {url} failed after {self.retries + 1} attempts ({last})")
