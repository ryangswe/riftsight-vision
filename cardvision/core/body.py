# SPDX-License-Identifier: Apache-2.0
"""Reading the body of an HTTP response under a size cap and an overall deadline.

A socket timeout bounds the wait for one read, not the whole download: a server that sends a
byte every few seconds never trips it. ``read_body`` adds the deadline, and stops reading at
the cap, so one bad link cannot hold a command for hours or fill memory.
"""

from __future__ import annotations

import http.client
import time
from typing import Any

MIN_DEADLINE = 120.0  # seconds for one body, at least
MIN_RATE = 50_000  # bytes per second the deadline allows for, so a larger body gets longer
ART_LIMIT = 50_000_000  # bytes of one card image or similar file from a link


class BodyTooSlow(TimeoutError):
    """The body did not arrive within the deadline."""


class BodyTooLarge(OSError):
    """The body is larger than the cap."""


def read_body(response: Any, limit: int, *, min_deadline: float = MIN_DEADLINE, min_rate: float = MIN_RATE) -> bytes:
    """The body of ``response``, read in chunks, at most ``limit`` + 1 bytes (one more than the
    cap, so that the caller can tell a body that fills it exactly from one that overruns it).

    Raises ``http.client.IncompleteRead`` when the body ends before the length the server
    promised, and ``BodyTooSlow`` when reading takes longer than
    ``max(min_deadline, limit / min_rate)`` seconds."""
    started = time.monotonic()
    allowed = max(min_deadline, limit / min_rate)
    read = getattr(response, "read1", response.read)
    chunks: list[bytes] = []
    total = 0
    while total <= limit:
        chunk = read(min(1 << 16, limit + 1 - total))
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
        if time.monotonic() - started > allowed:
            raise BodyTooSlow(f"too slow ({total} bytes in {time.monotonic() - started:.0f} s; the limit is {allowed:.0f} s)")
    if total <= limit and getattr(response, "length", None):
        # the server promised more than it sent, as ``read()`` reports it
        raise http.client.IncompleteRead(b"".join(chunks), response.length)
    return b"".join(chunks)


def read_capped(response: Any, limit: int) -> bytes:
    """The body, read through ``read_body``, or ``BodyTooLarge`` when it is longer than ``limit``
    bytes."""
    data = read_body(response, limit)
    if len(data) > limit:
        raise BodyTooLarge(f"larger than {limit} bytes")
    return data
