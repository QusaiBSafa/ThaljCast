"""One base class for every failure the fetcher raises on purpose, so callers can catch it in one place and
everything else (a bug) still shows a traceback."""


class PipelineError(RuntimeError):
    """A download failed, a file is not what we expect, or the data fails a check. Nothing is published."""
