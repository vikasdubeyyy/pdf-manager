"""Small in-process guards for a server that strangers can reach. One process, so memory is enough."""
import threading
import time
from collections import deque
from contextlib import contextmanager

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

MAX_TRACKED_VISITORS = 10_000


def visitor(request: Request) -> str:
    # Behind a Cloudflare Tunnel every connection comes from the tunnel; this header has the real address.
    return request.headers.get("cf-connecting-ip") or (request.client.host if request.client else "unknown")


class RateLimit:
    """Sliding window per visitor. Addresses are held only in memory and only for the window."""

    def __init__(self, window_seconds: float):
        self.window = window_seconds
        self.hits: dict[str, deque] = {}
        self.lock = threading.Lock()

    def allow(self, key: str, limit: int) -> bool:
        if limit <= 0:
            return True
        now = time.monotonic()
        with self.lock:
            if key not in self.hits and len(self.hits) >= MAX_TRACKED_VISITORS:
                self.hits = {k: v for k, v in self.hits.items() if v and now - v[-1] < self.window}
                if len(self.hits) >= MAX_TRACKED_VISITORS:
                    return False
            seen = self.hits.setdefault(key, deque())
            while seen and now - seen[0] >= self.window:
                seen.popleft()
            if len(seen) >= limit:
                return False
            seen.append(now)
            return True


class Slots:
    """A fixed number of jobs at once; others wait a little, then are asked to come back."""

    def __init__(self, count: int, wait_seconds: float = 10):
        self.semaphore = threading.BoundedSemaphore(max(count, 1))
        self.wait = wait_seconds

    @contextmanager
    def hold(self):
        if not self.semaphore.acquire(timeout=self.wait):
            raise HTTPException(429, "The server is busy with another file. Try again in a minute.")
        try:
            yield
        finally:
            self.semaphore.release()


class _TooLarge(Exception):
    pass


class BodyCap:
    """ASGI middleware: stop reading a request body once it passes the cap."""

    def __init__(self, app, max_bytes):
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        received, limit, too_large, started = 0, self.max_bytes(), False, False

        async def counted():
            nonlocal received, too_large
            message = await receive()
            received += len(message.get("body", b""))
            if received > limit:
                too_large = True
                raise _TooLarge
            return message

        async def guarded(message):
            nonlocal started
            # The form parser may turn our exception into its own 400; answer 413 instead.
            if too_large and not started:
                return
            started = started or message["type"] == "http.response.start"
            await send(message)

        try:
            await self.app(scope, counted, guarded)
        except Exception:
            if not too_large:
                raise
        if too_large and not started:
            await JSONResponse({"detail": "Upload too large"}, status_code=413)(scope, receive, send)
