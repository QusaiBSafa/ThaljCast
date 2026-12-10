"""net.Http against a throw-away server on 127.0.0.1 (no external network)."""

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from net import FetchError, Http, NotFound

DATA = bytes(range(256)) * 4


class Handler(BaseHTTPRequestHandler):
    hits: dict[str, int] = {}

    def log_message(self, *a):  # quiet
        pass

    def do_HEAD(self):
        if self.path == "/exists":
            self.send_response(200)
            self.send_header("Last-Modified", "Tue, 08 Dec 2026 04:40:00 GMT")
        else:
            self.send_response(404)
        self.end_headers()

    def do_GET(self):
        Handler.hits[self.path] = Handler.hits.get(self.path, 0) + 1
        if self.path == "/flaky" and Handler.hits[self.path] < 3:
            self.send_response(503)
            self.end_headers()
            return
        if self.path == "/missing":
            self.send_response(404)
            self.end_headers()
            return
        if self.path in ("/file", "/cut", "/cut-once"):
            cut = self.path == "/cut" or (self.path == "/cut-once" and Handler.hits[self.path] == 1)
            self.send_response(200)
            self.send_header("Content-Length", str(len(DATA)))
            self.end_headers()
            self.wfile.write(DATA[: len(DATA) // 2] if cut else DATA)
            self.close_connection = True
            return
        if self.path == "/text":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"1:0:d=2026120800:APCP:surface:0-3 hour acc fcst:\n")
            return
        rng = self.headers.get("Range")
        if self.path == "/norange" or not rng:  # a server that ignores Range
            self.send_response(200)
            self.end_headers()
            self.wfile.write(DATA)
            return
        a, _, b = rng.removeprefix("bytes=").partition("-")
        start = int(a)
        end = int(b) if b else len(DATA) - 1
        body = DATA[start : end + 1]
        if self.path == "/short":
            body = body[:-1]
        self.send_response(206)
        self.send_header("Content-Range", f"bytes {start}-{end}/{len(DATA)}")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@pytest.fixture
def server(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    Handler.hits = {}
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


def http() -> Http:
    return Http(retries=3, backoff_s=0.0, sleep=lambda s: None, timeout=(2, 5))


def test_range_returns_exactly_the_bytes(server):
    h = http()
    assert h.get_range(f"{server}/data", 10, 20) == DATA[10:30]
    assert h.get_range(f"{server}/data", 1000, None) == DATA[1000:]
    assert h.stats.bytes == 20 + len(DATA) - 1000


def test_server_ignoring_range_is_an_error_not_a_full_download(server):
    with pytest.raises(FetchError, match="HTTP 200, expected 206"):
        http().get_range(f"{server}/norange", 0, 10)


def test_short_body_is_an_error(server):
    with pytest.raises(FetchError, match="got 9 bytes, expected 10"):
        http().get_range(f"{server}/short", 0, 10)


def test_retries_transient_errors(server):
    h = http()
    assert h.get_range(f"{server}/flaky", 0, 4) == DATA[:4]
    assert h.stats.retries == 2


def test_gives_up_after_the_retries(server):
    h = Http(retries=2, backoff_s=0.0, sleep=lambda s: None, timeout=(2, 5))
    # reuse the running server: /flaky returns 503 twice, so 2 retries (3 attempts) is just enough; 1 retry is not
    h1 = Http(retries=1, backoff_s=0.0, sleep=lambda s: None, timeout=(2, 5))
    with pytest.raises(FetchError, match="after 2 attempts"):
        h1.get_range(f"{server}/flaky", 0, 4)
    assert h.get_range(f"{server}/flaky", 0, 4) == DATA[:4]


def test_404_is_not_found_and_not_retried(server):
    h = http()
    with pytest.raises(NotFound):
        h.get_text(f"{server}/missing")
    assert Handler.hits["/missing"] == 1


def test_head_and_last_modified(server):
    r = http().head(f"{server}/exists")
    assert r.exists and r.last_modified.isoformat() == "2026-12-08T04:40:00+00:00"
    assert not http().head(f"{server}/nope").exists


def test_get_text(server):
    assert http().get_text(f"{server}/text").startswith("1:0:d=2026120800")


def test_get_file_returns_the_whole_body_and_counts_bytes(server):
    h = http()
    assert h.get_file(f"{server}/file", 10_000) == DATA
    assert h.stats.bytes == len(DATA)


def test_get_file_refuses_a_file_over_the_size_cap_before_reading_it(server):
    with pytest.raises(FetchError, match="exceeds the limit of 100 bytes"):
        http().get_file(f"{server}/file", 100)


def test_get_file_only_accepts_200_and_reports_404_as_not_found(server):
    with pytest.raises(NotFound):
        http().get_file(f"{server}/missing", 10_000)


def test_get_file_retries_a_cut_connection_and_gives_up_on_a_persistent_one(server):
    h = http()
    assert h.get_file(f"{server}/cut-once", 10_000) == DATA
    assert h.stats.retries == 1
    with pytest.raises(FetchError, match="failed after 4 attempts"):
        http().get_file(f"{server}/cut", 10_000)


def test_head_exposes_content_length():
    from net import HeadResult

    assert HeadResult(200, {"Content-Length": "123"}).content_length == 123
    assert HeadResult(200, {}).content_length is None
