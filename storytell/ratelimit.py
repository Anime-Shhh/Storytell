"""A small in-memory sliding-window rate limiter.

It protects the shared free-tier API keys from a single visitor using them up.
State lives in the process, which is enough for one free instance; on
serverless hosts each warm instance keeps its own window (best effort).
"""

from __future__ import annotations

import threading
import time
from collections import defaultdict, deque
from typing import Deque, Dict, Tuple


class RateLimiter:
    def __init__(self, per_minute: int, per_day: int):
        self.windows: Tuple[Tuple[int, float], ...] = ((per_minute, 60.0), (per_day, 86400.0))
        self._hits: Dict[str, Deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()

    def check(self, key: str) -> Tuple[bool, int]:
        """Record a hit for `key`. Returns (allowed, retry_after_seconds)."""
        now = time.time()
        with self._lock:
            hits = self._hits[key]
            longest = max(w for _, w in self.windows)
            while hits and now - hits[0] > longest:
                hits.popleft()
            for limit, window in self.windows:
                in_window = [t for t in hits if now - t <= window]
                if len(in_window) >= limit:
                    return False, int(window - (now - in_window[0])) + 1
            hits.append(now)
            if len(self._hits) > 50_000:  # drop idle keys so memory stays bounded
                for k in [k for k, v in self._hits.items() if not v][:10_000]:
                    del self._hits[k]
            return True, 0
