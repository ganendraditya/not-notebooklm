"""Regression tests for CSRF Origin checks, Host allowlisting, and embedding key guards."""

import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import pytest
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.testclient import TestClient

from utils.request_security import (
    LocalRequestSecurityMiddleware,
    extract_hostname,
    resolve_allowed_hosts,
    resolve_allowed_origins,
)


def _build_test_app(allowed_origins=None, allowed_hosts=None) -> FastAPI:
    origins = allowed_origins if allowed_origins is not None else resolve_allowed_origins()
    hosts = allowed_hosts if allowed_hosts is not None else resolve_allowed_hosts()
    app = FastAPI()
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_credentials=origins != ["*"],
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Content-Type", "Authorization", "Accept", "Range", "Origin", "X-Requested-With"],
    )
    app.add_middleware(
        LocalRequestSecurityMiddleware,
        allowed_origins=origins,
        allowed_hosts=hosts,
    )

    @app.get("/health")
    def health():
        return {"status": "ok"}

    @app.post("/settings/storage/cleanup")
    def cleanup():
        return {"status": "cleaned"}

    @app.delete("/chats/{chat_id}")
    def delete_chat(chat_id: str):
        return {"deleted": chat_id}

    return app


def test_extract_hostname_handles_ipv6_case_and_rejects_spoofing():
    assert extract_hostname("localhost:8000") == "localhost"
    assert extract_hostname("LOCALHOST:8000") == "localhost"
    assert extract_hostname("127.0.0.1:8000") == "127.0.0.1"
    assert extract_hostname("[::1]:8000") == "::1"
    assert extract_hostname("[::1]") == "::1"
    assert extract_hostname("testserver") == "testserver"
    assert extract_hostname("evil.example@localhost:8000") is None
    assert extract_hostname("localhost:8000/evil") is None
    assert extract_hostname("localhost:badport") is None
    assert extract_hostname("") is None


def test_resolve_allowed_origins_includes_launcher_and_custom_ports(monkeypatch):
    monkeypatch.delenv("ALLOWED_ORIGINS", raising=False)
    monkeypatch.setenv("WORKSPACE_PORT", "2099")
    monkeypatch.setenv("DASHBOARD_PORT", "2100")

    origins = resolve_allowed_origins()
    for expected in (
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:2026",
        "http://127.0.0.1:2026",
        "http://localhost:2099",
        "http://127.0.0.1:2100",
    ):
        assert expected in origins


@pytest.mark.parametrize(
    "headers",
    [
        {"Origin": "https://evil.example"},
        {"Origin": "null"},
        {"Referer": "https://evil.example/page"},
        {"Sec-Fetch-Site": "cross-site"},
    ],
)
def test_blocks_cross_site_state_changing_requests(headers):
    client = TestClient(_build_test_app())
    res = client.post("/settings/storage/cleanup", headers=headers)
    assert res.status_code == 403

    res_del = client.delete("/chats/demo", headers=headers)
    assert res_del.status_code == 403


@pytest.mark.parametrize(
    "origin",
    [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:2026",
        "http://127.0.0.1:2027",
    ],
)
def test_allows_trusted_local_origin_on_state_changing_request(origin):
    client = TestClient(_build_test_app())
    res = client.post(
        "/settings/storage/cleanup",
        headers={"Origin": origin, "Sec-Fetch-Site": "cross-site"},
    )
    assert res.status_code == 200
    assert res.json() == {"status": "cleaned"}


def test_allows_cli_requests_without_browser_headers():
    client = TestClient(_build_test_app())
    res = client.post("/settings/storage/cleanup")
    assert res.status_code == 200
    assert res.json() == {"status": "cleaned"}


def test_allows_get_with_foreign_origin_but_blocks_invalid_host():
    client = TestClient(_build_test_app())
    res_get = client.get("/health", headers={"Origin": "https://evil.example"})
    assert res_get.status_code == 200

    res_rebind = client.post("/settings/storage/cleanup", headers={"Host": "evil.example:8000"})
    assert res_rebind.status_code == 400
    assert "Invalid host header" in res_rebind.text

    res_spoof = client.post("/settings/storage/cleanup", headers={"Host": "evil.example@localhost:8000"})
    assert res_spoof.status_code == 400


@pytest.mark.parametrize(
    "host",
    ["localhost:8000", "LOCALHOST:8000", "127.0.0.1:8000", "[::1]:8000", "testserver"],
)
def test_allows_valid_loopback_hosts(host):
    client = TestClient(_build_test_app())
    res = client.get("/health", headers={"Host": host})
    assert res.status_code == 200


def test_admin_test_embeddings_refuses_implicit_key_for_unconfigured_url(monkeypatch):
    from routers import admin as admin_router

    monkeypatch.setenv("EMBEDDING_BASE_URL", "http://localhost:11434/v1")
    monkeypatch.setenv("EMBEDDING_API_KEY", "sk-secret-embedding-key")

    called = {"count": 0}

    def fake_test(base_url: str, api_key: str, model_name: str):
        called["count"] += 1
        return True, "ok", 384, 1.0

    monkeypatch.setattr(admin_router, "test_embedding_endpoint", fake_test)

    mini_app = FastAPI()
    mini_app.include_router(admin_router.router)
    client = TestClient(mini_app)

    res_ext = client.post(
        "/admin/test/embeddings",
        json={"base_url": "https://attacker.example/v1", "model_name": "nomic-embed-text"},
    )
    assert res_ext.status_code == 200
    data_ext = res_ext.json()
    assert data_ext["success"] is False
    assert "credential exfiltration" in data_ext["message"].lower()
    assert called["count"] == 0

    res_cfg = client.post(
        "/admin/test/embeddings",
        json={"base_url": "http://localhost:11434/v1/", "model_name": "nomic-embed-text"},
    )
    assert res_cfg.status_code == 200
    assert res_cfg.json()["success"] is True
    assert called["count"] == 1
