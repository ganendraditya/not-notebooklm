"""Local HTTP request security controls for CSRF and DNS rebinding defense.

Provides pure ASGI middleware that validates Host headers on all HTTP/WebSocket
requests and verifies Origin/Referer/Sec-Fetch-Site headers on state-changing
HTTP methods without buffering streaming responses.
"""

from __future__ import annotations

import os
from typing import Iterable, Optional
from urllib.parse import urlsplit

from starlette.datastructures import Headers
from starlette.responses import PlainTextResponse
from starlette.types import ASGIApp, Receive, Scope, Send

STATE_CHANGING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
DEFAULT_LOCAL_PORTS = (3000, 8000, 2026, 2027)
DEFAULT_ALLOWED_HOSTS = ("localhost", "127.0.0.1", "::1", "testserver")


def _normalize_origin(raw_origin: str) -> Optional[str]:
    """Normalizes an HTTP(S) origin string to lowercase 'scheme://netloc'."""
    value = raw_origin.strip()
    if not value or value.lower() == "null":
        return None
    if any(ch.isspace() for ch in value):
        return None
    try:
        parts = urlsplit(value)
    except ValueError:
        return None
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        return None
    hostname = parts.hostname.lower()
    if ":" in hostname:
        hostname = f"[{hostname}]"
    try:
        port = parts.port
    except ValueError:
        return None
    default_port = 80 if parts.scheme.lower() == "http" else 443
    netloc = f"{hostname}:{port}" if (port is not None and port != default_port) else hostname
    return f"{parts.scheme.lower()}://{netloc}"


def extract_hostname(raw_host: str) -> Optional[str]:
    """Extracts and normalizes a Host header hostname safely (IPv6-aware)."""
    value = raw_host.strip()
    if not value or any(ch.isspace() for ch in value):
        return None
    if any(ch in value for ch in ("@", "/", "\\", "?", "#")):
        return None
    try:
        parsed = urlsplit(f"//{value}")
        # Validate port syntax if present
        _ = parsed.port
    except ValueError:
        return None
    if not parsed.hostname:
        return None
    return parsed.hostname.lower()


def resolve_allowed_origins() -> list[str]:
    """Resolves explicit CORS and CSRF allowed origins from env or local defaults."""
    env_value = os.getenv("ALLOWED_ORIGINS", "").strip()
    if env_value:
        items = [orig.strip().rstrip("/") for orig in env_value.split(",") if orig.strip()]
        if items == ["*"]:
            return ["*"]
        normalized = []
        for item in items:
            norm = _normalize_origin(item)
            if norm and norm not in normalized:
                normalized.append(norm)
        return normalized

    ports = list(DEFAULT_LOCAL_PORTS)
    for env_key in ("WORKSPACE_PORT", "DASHBOARD_PORT"):
        raw_port = os.getenv(env_key, "").strip()
        if raw_port.isdigit():
            port = int(raw_port)
            if 1 <= port <= 65535 and port not in ports:
                ports.append(port)

    origins: list[str] = []
    for port in ports:
        for host in ("localhost", "127.0.0.1"):
            origin = f"http://{host}:{port}"
            if origin not in origins:
                origins.append(origin)
    return origins


def resolve_allowed_hosts() -> list[str]:
    """Resolves allowed Host header values from env or loopback defaults."""
    env_value = os.getenv("ALLOWED_HOSTS", "").strip()
    if env_value:
        hosts: list[str] = []
        for raw in env_value.split(","):
            entry = raw.strip().lower()
            if not entry:
                continue
            if entry == "*":
                return ["*"]
            if entry.startswith("[") and entry.endswith("]"):
                entry = entry[1:-1]
            if entry not in hosts:
                hosts.append(entry)
        if hosts:
            return hosts
    return list(DEFAULT_ALLOWED_HOSTS)


def _is_host_allowed(hostname: str, allowed_hosts: Iterable[str]) -> bool:
    for pattern in allowed_hosts:
        if pattern == "*":
            return True
        if pattern.startswith("*.") and hostname.endswith(pattern[1:]) and hostname != pattern[2:]:
            return True
        if hostname == pattern:
            return True
    return False


def is_origin_allowed(raw_origin: str, allowed_origins: Iterable[str]) -> bool:
    """Checks whether an Origin/Referer URL matches the trusted origin allowlist."""
    allowed_set = set(allowed_origins)
    if "*" in allowed_set:
        return True
    normalized = _normalize_origin(raw_origin)
    if not normalized:
        return False
    return normalized in allowed_set


def check_state_changing_request(
    method: str,
    headers: Headers,
    allowed_origins: Iterable[str],
) -> Optional[str]:
    """Returns a rejection reason if a state-changing request appears cross-site."""
    if method.upper() not in STATE_CHANGING_METHODS:
        return None

    allowed_list = list(allowed_origins)
    if "*" in allowed_list:
        return None

    origin = headers.get("origin")
    if origin is not None:
        if not is_origin_allowed(origin, allowed_list):
            return "Cross-origin state-changing request rejected."
        return None

    referer = headers.get("referer")
    if referer is not None:
        if not is_origin_allowed(referer, allowed_list):
            return "Cross-origin state-changing request rejected."
        return None

    sec_fetch_site = headers.get("sec-fetch-site", "").strip().lower()
    if sec_fetch_site == "cross-site":
        return "Cross-site state-changing request rejected."

    return None


class LocalRequestSecurityMiddleware:
    """Enforces Host allowlisting and cross-site request checks for local deployments."""

    def __init__(
        self,
        app: ASGIApp,
        allowed_origins: Iterable[str],
        allowed_hosts: Iterable[str],
    ) -> None:
        self.app = app
        self.allowed_origins = list(allowed_origins)
        self.allowed_hosts = [h.lower() for h in allowed_hosts]
        self.allow_any_host = "*" in self.allowed_hosts

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        scope_type = scope.get("type")
        if scope_type not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return

        headers = Headers(scope=scope)

        if not self.allow_any_host:
            hostname = extract_hostname(headers.get("host", ""))
            if not hostname or not _is_host_allowed(hostname, self.allowed_hosts):
                if scope_type == "websocket":
                    await send({"type": "websocket.close", "code": 1008})
                else:
                    response = PlainTextResponse("Invalid host header", status_code=400)
                    await response(scope, receive, send)
                return

        if scope_type == "http":
            rejection = check_state_changing_request(
                method=scope.get("method", ""),
                headers=headers,
                allowed_origins=self.allowed_origins,
            )
            if rejection:
                response = PlainTextResponse(rejection, status_code=403)
                await response(scope, receive, send)
                return

        await self.app(scope, receive, send)
