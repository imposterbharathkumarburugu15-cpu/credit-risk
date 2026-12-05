"""Security utilities: sliding-window rate limiting and MySQL RLS views."""
import base64
from collections import deque
import hashlib
import hmac
import json
import logging
import math
import os
import threading
import time
from typing import Any, Deque, Dict, Optional, Tuple

from fastapi import HTTPException, Request

import config

logger = logging.getLogger("creditrisk_x.security")


class RateLimiter:
    """Thread-safe in-memory sliding-window rate limiter using Python stdlib only."""

    MAX_BUCKETS = 10_000

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._buckets: Dict[Any, Deque[float]] = {}

    def check(self, key: Any, max_requests: int, window_seconds: int) -> Tuple[bool, int, int]:
        """Check and record one request for `key`.

        Returns (allowed, remaining, retry_after_seconds).
        """
        if max_requests <= 0 or window_seconds <= 0:
            return True, max(0, max_requests), 0

        with self._lock:
            now = time.monotonic()
            cutoff = now - window_seconds

            bucket = self._buckets.get(key)
            if bucket is None:
                if len(self._buckets) >= self.MAX_BUCKETS:
                    # First prune stale buckets whose newest timestamp expired.
                    stale_keys = [
                        k for k, dq in self._buckets.items() if not dq or dq[-1] <= cutoff
                    ]
                    for k in stale_keys:
                        self._buckets.pop(k, None)
                    # Hard cap fallback: evict oldest inserted keys if still at limit.
                    while len(self._buckets) >= self.MAX_BUCKETS:
                        oldest_key = next(iter(self._buckets))
                        self._buckets.pop(oldest_key, None)
                bucket = deque()
                self._buckets[key] = bucket

            while bucket and bucket[0] <= cutoff:
                bucket.popleft()

            if len(bucket) >= max_requests:
                oldest_ts = bucket[0]
                retry_after = max(1, int(math.ceil(window_seconds - (now - oldest_ts))))
                return False, 0, retry_after

            bucket.append(now)
            remaining = max(0, max_requests - len(bucket))
            return True, remaining, 0

    def reset(self) -> None:
        """Clear all rate-limit buckets."""
        with self._lock:
            self._buckets.clear()


auth_rate_limiter = RateLimiter()
api_rate_limiter = RateLimiter()


def _is_rate_limit_enabled() -> bool:
    raw = os.getenv("RATE_LIMIT_ENABLED", str(config.RATE_LIMIT_ENABLED))
    return raw.strip().lower() in ("1", "true", "yes")


def _get_auth_max() -> int:
    return int(os.getenv("RATE_LIMIT_AUTH_MAX", str(config.RATE_LIMIT_AUTH_MAX)))


def _get_api_max() -> int:
    return int(os.getenv("RATE_LIMIT_API_MAX", str(config.RATE_LIMIT_API_MAX)))


def _get_window_sec() -> int:
    return int(os.getenv("RATE_LIMIT_WINDOW_SEC", str(config.RATE_LIMIT_WINDOW_SEC)))


def _trust_proxy_headers() -> bool:
    raw = os.getenv("TRUST_PROXY_HEADERS", str(config.TRUST_PROXY_HEADERS))
    return raw.strip().lower() in ("1", "true", "yes")


def get_client_ip(request: Request) -> str:
    """Resolve client IP safely, honoring rightmost X-Forwarded-For only when trusted."""
    if _trust_proxy_headers():
        xff = request.headers.get("x-forwarded-for", "")
        if xff:
            parts = [p.strip() for p in xff.split(",") if p.strip()]
            if parts:
                return parts[-1]
    if request.client and request.client.host:
        return request.client.host
    return "testclient"


def rate_limit_auth(request: Request) -> None:
    """Apply strict per-(client_ip, route_path) sliding-window limit to auth endpoints."""
    if not _is_rate_limit_enabled():
        return
    limit = _get_auth_max()
    window = _get_window_sec()
    ip = get_client_ip(request)
    route_path = request.url.path
    allowed, _remaining, retry_after = auth_rate_limiter.check((ip, route_path), limit, window)
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail=f"Too many requests. Please try again in {retry_after} seconds.",
            headers={
                "Retry-After": str(retry_after),
                "X-RateLimit-Limit": str(limit),
                "X-RateLimit-Remaining": "0",
            },
        )


def _extract_rate_limit_user_key(request: Request) -> Optional[str]:
    """Return 'user:<sub_or_id>' when a valid Bearer token is present, else None."""
    auth_header = request.headers.get("authorization", "")
    if not auth_header.lower().startswith("bearer "):
        return None
    token = auth_header.split(" ", 1)[1].strip()
    if "." not in token:
        return None
    raw, sig = token.split(".", 1)
    expected_sig = hmac.new(
        config.AUTH_SECRET.encode("utf-8"), raw.encode("ascii"), hashlib.sha256
    ).hexdigest()
    if not hmac.compare_digest(sig, expected_sig):
        return None
    try:
        payload = json.loads(base64.urlsafe_b64decode(raw.encode("ascii")).decode("utf-8"))
    except Exception:
        return None
    if not isinstance(payload, dict):
        return None
    exp = payload.get("exp")
    if exp is not None and int(exp) < int(time.time()):
        return None
    ident = payload.get("sub") or payload.get("user_id")
    if not ident:
        return None
    return f"user:{str(ident).strip().lower()}"


def rate_limit_api(request: Request) -> None:
    """Apply general sliding-window limit to /api/* requests (per-user when authenticated, else per-IP)."""
    if not _is_rate_limit_enabled():
        limit = _get_api_max()
        request.state.rate_limit_limit = limit
        request.state.rate_limit_remaining = limit
        return
    limit = _get_api_max()
    window = _get_window_sec()
    bucket_key = _extract_rate_limit_user_key(request) or get_client_ip(request)
    allowed, remaining, retry_after = api_rate_limiter.check(bucket_key, limit, window)
    request.state.rate_limit_limit = limit
    request.state.rate_limit_remaining = remaining if allowed else 0
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail=f"Too many requests. Please try again in {retry_after} seconds.",
            headers={
                "Retry-After": str(retry_after),
                "X-RateLimit-Limit": str(limit),
                "X-RateLimit-Remaining": "0",
            },
        )


def ensure_rls_views(conn: Any) -> None:
    """Create MySQL 8.0-compatible RLS view `v_user_applications` if MySQL is online.

    MySQL rejects `@var` directly inside `CREATE VIEW` (Error 1351). We first
    attempt `NO SQL` session-variable wrapper functions; if routine creation is
    restricted (e.g., Error 1418 / privileges), we fall back to a
    `CONNECTION_ID()`-keyed `rls_session_context` table.
    """
    if conn is None:
        return
    try:
        with conn.cursor() as cur:
            try:
                cur.execute("DROP FUNCTION IF EXISTS abhaya_rls_role")
                cur.execute(
                    "CREATE FUNCTION abhaya_rls_role() "
                    "RETURNS VARCHAR(32) CHARSET utf8mb4 COLLATE utf8mb4_unicode_ci "
                    "DETERMINISTIC NO SQL RETURN @abhaya_role"
                )
                cur.execute("DROP FUNCTION IF EXISTS abhaya_rls_user_id")
                cur.execute(
                    "CREATE FUNCTION abhaya_rls_user_id() "
                    "RETURNS VARCHAR(64) CHARSET utf8mb4 COLLATE utf8mb4_unicode_ci "
                    "DETERMINISTIC NO SQL RETURN @abhaya_user_id"
                )
                cur.execute("DROP FUNCTION IF EXISTS abhaya_rls_user_email")
                cur.execute(
                    "CREATE FUNCTION abhaya_rls_user_email() "
                    "RETURNS VARCHAR(255) CHARSET utf8mb4 COLLATE utf8mb4_unicode_ci "
                    "DETERMINISTIC NO SQL RETURN @abhaya_user_email"
                )
                cur.execute(
                    """
                    CREATE OR REPLACE VIEW v_user_applications AS
                    SELECT *
                    FROM applications
                    WHERE (abhaya_rls_role() = _utf8mb4'employee' COLLATE utf8mb4_unicode_ci)
                       OR (user_id IS NOT NULL AND user_id = abhaya_rls_user_id())
                       OR (user_id IS NULL AND LOWER(customer_email) = LOWER(abhaya_rls_user_email()))
                    """
                )
                return
            except Exception as fn_exc:
                logger.info(
                    "RLS helper functions unavailable (%s); using rls_session_context fallback.",
                    fn_exc,
                )

            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS rls_session_context (
                    conn_id BIGINT UNSIGNED PRIMARY KEY,
                    rls_role VARCHAR(32) NULL,
                    user_id VARCHAR(64) NULL,
                    user_email VARCHAR(255) NULL,
                    updated_at DATETIME(6) NOT NULL
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
                """
            )
            cur.execute(
                """
                CREATE OR REPLACE VIEW v_user_applications AS
                SELECT a.*
                FROM applications a
                INNER JOIN rls_session_context ctx ON ctx.conn_id = CONNECTION_ID()
                WHERE (ctx.rls_role = _utf8mb4'employee' COLLATE utf8mb4_unicode_ci)
                   OR (a.user_id IS NOT NULL AND a.user_id = ctx.user_id)
                   OR (a.user_id IS NULL AND LOWER(a.customer_email) = LOWER(ctx.user_email))
                """
            )
    except Exception as exc:
        logger.warning("Could not ensure MySQL RLS view v_user_applications: %s", exc)
