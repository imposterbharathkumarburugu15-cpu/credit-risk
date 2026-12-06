"""Black-box acceptance & regression tests for all 19 production-readiness items."""
import concurrent.futures
from datetime import datetime, timedelta, timezone
import gzip
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

from fastapi.testclient import TestClient
import pytest

BACKEND_DIR = Path(__file__).resolve().parent
ROOT_DIR = BACKEND_DIR.parent
FRONTEND_DIR = ROOT_DIR / "frontend"

if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import backup  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import observability  # noqa: E402
import security  # noqa: E402
import workflows  # noqa: E402


def _unique_email(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:10]}@example.com"


@pytest.fixture(autouse=True)
def _reset_limiters_and_cleanup(monkeypatch):
    """Ensure rate limiters are reset and test-created users/apps are cleaned up."""
    security.auth_rate_limiter.reset()
    security.api_rate_limiter.reset()
    monkeypatch.setenv("RATE_LIMIT_ENABLED", "true")
    monkeypatch.setenv("RATE_LIMIT_AUTH_MAX", "50")
    monkeypatch.setenv("RATE_LIMIT_API_MAX", "500")
    monkeypatch.setenv("RATE_LIMIT_WINDOW_SEC", "60")
    monkeypatch.setenv("EMPLOYEE_API_KEY", "test-emp-secret-key-123")

    created_accounts = []

    yield created_accounts

    for user_id, email in created_accounts:
        try:
            database.delete_user_account(user_id, email)
        except Exception:
            pass
    security.auth_rate_limiter.reset()
    security.api_rate_limiter.reset()


def _register_user(client: TestClient, tracker: list, prefix: str = "user", password: str = "SecretPass123!"):
    email = _unique_email(prefix)
    resp = client.post(
        "/api/auth/register",
        json={"name": f"Test {prefix.title()}", "email": email, "password": password},
    )
    assert resp.status_code == 201, resp.text
    data = resp.json()
    tracker.append((data["user"]["user_id"], email))
    return email, password, data


# ---------------------------------------------------------------------------
# Item 1: Real login, /api/auth/me, logout revoking jti
# ---------------------------------------------------------------------------
def test_item01_login_me_and_logout_revokes_jti(_reset_limiters_and_cleanup):
    client = TestClient(main.app)
    email, password, reg = _register_user(client, _reset_limiters_and_cleanup, "item1")
    reg_token = reg["access_token"]

    me_resp = client.get("/api/auth/me", headers={"Authorization": f"Bearer {reg_token}"})
    assert me_resp.status_code == 200
    assert me_resp.json()["user"]["email"] == email

    bad_login = client.post("/api/auth/login", json={"email": email, "password": "wrong-password"})
    assert bad_login.status_code == 401

    login_resp = client.post("/api/auth/login", json={"email": email, "password": password})
    assert login_resp.status_code == 200
    login_token = login_resp.json()["access_token"]

    me_login = client.get("/api/auth/me", headers={"Authorization": f"Bearer {login_token}"})
    assert me_login.status_code == 200
    assert me_login.json()["user"]["email"] == email

    logout_resp = client.post("/api/auth/logout", headers={"Authorization": f"Bearer {login_token}"})
    assert logout_resp.status_code == 200
    assert logout_resp.json().get("logged_out") is True

    # Reusing revoked token must fail with 401
    reused_resp = client.get("/api/auth/me", headers={"Authorization": f"Bearer {login_token}"})
    assert reused_resp.status_code == 401

    # Unauthenticated /api/auth/me must fail with 401
    anon_resp = client.get("/api/auth/me")
    assert anon_resp.status_code == 401


# ---------------------------------------------------------------------------
# Item 2: Password reset without SMTP credentials
# ---------------------------------------------------------------------------
def test_item02_password_reset_flow_and_token_single_use(monkeypatch, _reset_limiters_and_cleanup):
    monkeypatch.setenv("EMAIL_USER", "")
    monkeypatch.setenv("EMAIL_APP_PASSWORD", "")
    monkeypatch.setenv("RESEND_API_KEY", "")

    client = TestClient(main.app)
    email, old_pw, _ = _register_user(client, _reset_limiters_and_cleanup, "item2", password="OldPassword1!")

    captured_tokens = []
    orig_send = workflows.email_service.send_event_email

    def _spy_send(event_type, to_email, context=None, idempotency_key=None):
        res = orig_send(
            event_type=event_type,
            to_email=to_email,
            context=context,
            idempotency_key=idempotency_key,
        )
        if event_type == "password_reset" and context and "reset_token" in context:
            captured_tokens.append(context["reset_token"])
        return res

    monkeypatch.setattr(workflows.email_service, "send_event_email", _spy_send)

    # Unknown email still returns generic 200 without crashing or leaking
    unknown_resp = client.post("/api/auth/forgot-password", json={"email": _unique_email("missing")})
    assert unknown_resp.status_code == 200
    assert unknown_resp.json()["sent"] is True
    assert len(captured_tokens) == 0

    # Existing email returns identical generic 200 and dispatches token safely without SMTP creds
    forgot_resp = client.post("/api/auth/forgot-password", json={"email": email})
    assert forgot_resp.status_code == 200
    assert forgot_resp.json() == unknown_resp.json()
    assert len(captured_tokens) == 1
    reset_token = captured_tokens[0]

    # Reset password with valid token
    new_pw = "NewStrongPass9!"
    reset_resp = client.post(
        "/api/auth/reset-password",
        json={"email": email, "token": reset_token, "new_password": new_pw},
    )
    assert reset_resp.status_code == 200
    assert reset_resp.json().get("reset") is True

    # Old password rejected, new password accepted
    assert client.post("/api/auth/login", json={"email": email, "password": old_pw}).status_code == 401
    assert client.post("/api/auth/login", json={"email": email, "password": new_pw}).status_code == 200

    # Reusing the same reset token must fail with 400
    reuse_resp = client.post(
        "/api/auth/reset-password",
        json={"email": email, "token": reset_token, "new_password": "AnotherPass9!"},
    )
    assert reuse_resp.status_code == 400


# ---------------------------------------------------------------------------
# Item 3: Email verification (non-blocking, single-use, safe without SMTP)
# ---------------------------------------------------------------------------
def test_item03_email_verification_non_blocking_and_single_use(monkeypatch, _reset_limiters_and_cleanup):
    monkeypatch.setenv("EMAIL_USER", "")
    monkeypatch.setenv("EMAIL_APP_PASSWORD", "")
    monkeypatch.setenv("RESEND_API_KEY", "")
    monkeypatch.setenv("BREVO_API_KEY", "")

    captured_verify_tokens = []
    orig_send = workflows.email_service.send_event_email

    def _spy_send(event_type, to_email, context=None, idempotency_key=None):
        res = orig_send(
            event_type=event_type,
            to_email=to_email,
            context=context,
            idempotency_key=idempotency_key,
        )
        if event_type == "email_verification" and context and "verification_token" in context:
            captured_verify_tokens.append(context["verification_token"])
        return res

    monkeypatch.setattr(workflows.email_service, "send_event_email", _spy_send)

    client = TestClient(main.app)
    email, password, reg = _register_user(client, _reset_limiters_and_cleanup, "item3")
    token = reg["access_token"]

    assert reg["user"]["email_verified"] is False
    assert len(captured_verify_tokens) == 1
    first_verify_token = captured_verify_tokens[0]

    # Unverified account can still log in and submit an application (non-blocking)
    login_resp = client.post("/api/auth/login", json={"email": email, "password": password})
    assert login_resp.status_code == 200
    assert login_resp.json()["user"]["email_verified"] is False

    app_resp = client.post(
        "/api/applications",
        headers={"Authorization": f"Bearer {token}"},
        json={"notes": "Unverified customer application check"},
    )
    assert app_resp.status_code == 201

    # Resend verification works without SMTP creds (authenticated + unauthenticated)
    resend_auth = client.post(
        "/api/auth/resend-verification",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resend_auth.status_code == 200
    assert resend_auth.json()["status"] == "misconfigured"
    assert len(captured_verify_tokens) == 2
    latest_verify_token = captured_verify_tokens[-1]

    # Prior token was invalidated when resend issued a new token
    old_tok_resp = client.post(
        "/api/auth/verify-email",
        json={"email": email, "token": first_verify_token},
    )
    assert old_tok_resp.status_code == 400

    # Invalid token rejected
    bad_tok_resp = client.post(
        "/api/auth/verify-email",
        json={"email": email, "token": "not-a-valid-token"},
    )
    assert bad_tok_resp.status_code == 400

    # Valid latest token verifies account
    ok_resp = client.post(
        "/api/auth/verify-email",
        json={"email": email, "token": latest_verify_token},
    )
    assert ok_resp.status_code == 200
    assert ok_resp.json()["verified"] is True

    me_resp = client.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert me_resp.status_code == 200
    assert me_resp.json()["user"]["email_verified"] is True

    # Reusing already-consumed verification token returns 400
    reuse_resp = client.post(
        "/api/auth/verify-email",
        json={"email": email, "token": latest_verify_token},
    )
    assert reuse_resp.status_code == 400

    # Unauthenticated resend-verification returns generic 200 without crashing
    resend_anon = client.post(
        "/api/auth/resend-verification",
        json={"email": _unique_email("unknown")},
    )
    assert resend_anon.status_code == 200
    assert resend_anon.json()["sent"] is True


# ---------------------------------------------------------------------------
# Item 8: Rate limiting (429 + Retry-After, X-RateLimit-*, per-(ip, route))
# ---------------------------------------------------------------------------
def test_item08_rate_limiting_auth_and_api(monkeypatch):
    security.auth_rate_limiter.reset()
    security.api_rate_limiter.reset()
    monkeypatch.setenv("RATE_LIMIT_ENABLED", "true")
    monkeypatch.setenv("RATE_LIMIT_AUTH_MAX", "3")
    monkeypatch.setenv("RATE_LIMIT_API_MAX", "8")
    monkeypatch.setenv("RATE_LIMIT_WINDOW_SEC", "60")

    client = TestClient(main.app)

    # Normal API response includes X-RateLimit-* headers
    cfg = client.get("/api/config/public")
    assert cfg.status_code == 200
    assert "X-RateLimit-Limit" in cfg.headers
    assert "X-RateLimit-Remaining" in cfg.headers

    # Exhaust auth limit on /api/auth/login (3 allowed, 4th -> 429)
    for _ in range(3):
        r = client.post("/api/auth/login", json={"email": "nobody@example.com", "password": "wrong"})
        assert r.status_code == 401

    limited = client.post("/api/auth/login", json={"email": "nobody@example.com", "password": "wrong"})
    assert limited.status_code == 429
    assert int(limited.headers["Retry-After"]) >= 1
    assert limited.headers.get("X-RateLimit-Remaining") == "0"
    assert "Too many requests" in limited.json()["detail"]

    # Per-(ip, route) bucketing: another auth route (/api/auth/forgot-password) is not blocked
    other_route = client.post("/api/auth/forgot-password", json={"email": "nobody@example.com"})
    assert other_route.status_code == 200

    # Now exhaust general API rate limit (8 total across /api/* excluding /api/health; 5 already used above)
    got_api_429 = False
    for _ in range(10):
        resp = client.get("/api/config/public")
        if resp.status_code == 429:
            assert int(resp.headers["Retry-After"]) >= 1
            assert resp.headers.get("X-RateLimit-Remaining") == "0"
            got_api_429 = True
            break
    assert got_api_429


# ---------------------------------------------------------------------------
# Item 9: Database backups & Admin backup endpoints
# ---------------------------------------------------------------------------
def test_item09_backup_create_list_restore_checksum_pruning_and_api(tmp_path, monkeypatch, _reset_limiters_and_cleanup):
    monkeypatch.setenv("BACKUP_DIR", str(tmp_path))

    # Create 3 backups with retention=2 -> oldest pruned
    b1 = backup.create_backup(output_dir=tmp_path, retention=2)
    time.sleep(0.02)
    b2 = backup.create_backup(output_dir=tmp_path, retention=2)
    time.sleep(0.02)
    b3 = backup.create_backup(output_dir=tmp_path, retention=2)

    assert Path(b3["backup_file"]).is_file()
    assert Path(f"{b3['backup_file']}.sha256").is_file()
    assert b3["pruned"] >= 1

    listed = backup.list_backups(output_dir=tmp_path)
    assert len(listed) == 2
    assert listed[0]["filename"] == b3["filename"]
    assert listed[0]["sha256"] == b3["sha256"]
    assert listed[1]["filename"] == b2["filename"]
    assert not Path(b1["backup_file"]).exists()

    # Valid restore
    with gzip.open(b3["backup_file"], "rt", encoding="utf-8") as fh:
        payload = json.load(fh)
    assert "tables" in payload and "users" in payload["tables"]

    restored = backup.restore_backup(b3["filename"], base_dir=tmp_path)
    assert restored["restored"] is True
    assert "users" in restored["table_counts"]

    # Path traversal rejected
    with pytest.raises(ValueError):
        backup.restore_backup("../escape.json.gz", base_dir=tmp_path)

    # Checksum mismatch rejected
    sha_file = Path(f"{b3['backup_file']}.sha256")
    sha_file.write_text("0" * 64 + f"  {b3['filename']}\n", encoding="utf-8")
    with pytest.raises(ValueError):
        backup.restore_backup(b3["filename"], base_dir=tmp_path)

    # Admin API endpoints require employee auth and honor BACKUP_DIR=tmp_path
    client = TestClient(main.app)
    assert client.post("/api/admin/backup").status_code == 401
    assert client.get("/api/admin/backups").status_code == 401

    emp_sess = client.post(
        "/api/auth/employee-session",
        json={"employee_key": "test-emp-secret-key-123"},
    )
    assert emp_sess.status_code == 200
    emp_token = emp_sess.json()["access_token"]

    api_backup = client.post("/api/admin/backup", headers={"Authorization": f"Bearer {emp_token}"})
    assert api_backup.status_code == 200
    api_body = api_backup.json()
    assert Path(api_body["backup_file"]).parent == tmp_path.resolve()

    api_list = client.get("/api/admin/backups", headers={"Authorization": f"Bearer {emp_token}"})
    assert api_list.status_code == 200
    filenames = [item["filename"] for item in api_list.json()["backups"]]
    assert api_body["filename"] in filenames


# ---------------------------------------------------------------------------
# Item 10: Row-Level Security (RLS)
# ---------------------------------------------------------------------------
def test_item10_row_level_security_customer_isolation_and_legacy_fallback(_reset_limiters_and_cleanup):
    client = TestClient(main.app)
    email_a, _, reg_a = _register_user(client, _reset_limiters_and_cleanup, "rls_a")
    email_b, _, reg_b = _register_user(client, _reset_limiters_and_cleanup, "rls_b")
    tok_a = reg_a["access_token"]
    tok_b = reg_b["access_token"]

    sub_a = client.post(
        "/api/applications",
        headers={"Authorization": f"Bearer {tok_a}"},
        json={"notes": "Customer A application"},
    )
    assert sub_a.status_code == 201
    app_a_id = sub_a.json()["application_id"]

    sub_b = client.post(
        "/api/applications",
        headers={"Authorization": f"Bearer {tok_b}"},
        json={"notes": "Customer B application"},
    )
    assert sub_b.status_code == 201
    app_b_id = sub_b.json()["application_id"]

    # Legacy pre-migration row (user_id=None) belonging to Customer A by email
    legacy_app_id = f"APP-LEG-{uuid.uuid4().hex[:6].upper()}"
    database.save_application(
        {
            "application_id": legacy_app_id,
            "user_id": None,
            "customer_email": email_a,
            "customer_name": "Test Rls_A",
            "status": "SUBMITTED",
            "risk_classification": "LOW",
            "flagged": False,
            "default_probability": 0.12,
            "missing_documents": [],
            "final_decision": None,
            "notes": "Pre-migration legacy row",
        }
    )

    # Customer A sees own + legacy row, never B's
    list_a = client.get("/api/applications", headers={"Authorization": f"Bearer {tok_a}"})
    assert list_a.status_code == 200
    ids_a = {a["application_id"] for a in list_a.json()["applications"]}
    assert app_a_id in ids_a
    assert legacy_app_id in ids_a
    assert app_b_id not in ids_a

    # Customer B sees only B's
    list_b = client.get("/api/applications", headers={"Authorization": f"Bearer {tok_b}"})
    assert list_b.status_code == 200
    ids_b = {a["application_id"] for a in list_b.json()["applications"]}
    assert app_b_id in ids_b
    assert app_a_id not in ids_b
    assert legacy_app_id not in ids_b

    # Direct access checks
    assert client.get(f"/api/applications/{app_a_id}", headers={"Authorization": f"Bearer {tok_a}"}).status_code == 200
    assert client.get(f"/api/applications/{legacy_app_id}", headers={"Authorization": f"Bearer {tok_a}"}).status_code == 200
    assert client.get(f"/api/applications/{app_b_id}", headers={"Authorization": f"Bearer {tok_a}"}).status_code == 403
    assert client.get(f"/api/applications/{app_a_id}", headers={"Authorization": f"Bearer {tok_b}"}).status_code == 403
    assert client.get(f"/api/applications/{legacy_app_id}", headers={"Authorization": f"Bearer {tok_b}"}).status_code == 403

    # Employee sees all applications
    emp_sess = client.post("/api/auth/employee-session", json={"employee_key": "test-emp-secret-key-123"})
    assert emp_sess.status_code == 200
    emp_tok = emp_sess.json()["access_token"]

    list_emp = client.get("/api/applications", headers={"Authorization": f"Bearer {emp_tok}"})
    assert list_emp.status_code == 200
    ids_emp = {a["application_id"] for a in list_emp.json()["applications"]}
    assert {app_a_id, app_b_id, legacy_app_id}.issubset(ids_emp)
    assert client.get(f"/api/applications/{app_a_id}", headers={"Authorization": f"Bearer {emp_tok}"}).status_code == 200
    assert client.get(f"/api/applications/{app_b_id}", headers={"Authorization": f"Bearer {emp_tok}"}).status_code == 200


# ---------------------------------------------------------------------------
# Item 11: API keys off the frontend + employee session exchange
# ---------------------------------------------------------------------------
def test_item11_api_keys_off_frontend_and_employee_session():
    client = TestClient(main.app)

    bad_emp = client.post("/api/auth/employee-session", json={"employee_key": "wrong-key"})
    assert bad_emp.status_code == 401

    ok_emp = client.post("/api/auth/employee-session", json={"employee_key": "test-emp-secret-key-123"})
    assert ok_emp.status_code == 200
    body = ok_emp.json()
    assert body["token_type"] == "bearer"
    assert body["user"]["role"] == "employee"

    me = client.get("/api/auth/me", headers={"Authorization": f"Bearer {body['access_token']}"})
    assert me.status_code == 200
    assert me.json()["user"]["role"] == "employee"

    # Static scan of all frontend HTML and JS files
    frontend_files = (
        list(FRONTEND_DIR.glob("*.html"))
        + list(FRONTEND_DIR.glob("*.js"))
        + list((FRONTEND_DIR / "js").glob("*.js"))
    )
    assert len(frontend_files) >= 5

    secret_patterns = [
        re.compile(r"abhaya_emp_key"),
        re.compile(r"X-Employee-Key", re.IGNORECASE),
        re.compile(r"sk_live_[A-Za-z0-9]{12,}"),
        re.compile(r"AKIA[0-9A-Z]{16}"),
        re.compile(r"ghp_[A-Za-z0-9]{20,}"),
        re.compile(r"re_[A-Za-z0-9_]{20,}"),
        re.compile(r"AIza[0-9A-Za-z_\-]{25,}"),
        re.compile(r"-----BEGIN (?:RSA |EC )?PRIVATE KEY-----"),
    ]
    for path in frontend_files:
        text = path.read_text(encoding="utf-8")
        for pat in secret_patterns:
            assert not pat.search(text), f"Forbidden key/secret pattern {pat.pattern!r} found in {path}"


# ---------------------------------------------------------------------------
# Item 12: Mobile layout CSS & sidebar drawer markup
# ---------------------------------------------------------------------------
def test_item12_mobile_layout_css_and_drawer_elements():
    css = (FRONTEND_DIR / "style.css").read_text(encoding="utf-8")
    html = (FRONTEND_DIR / "index.html").read_text(encoding="utf-8")

    assert "overflow-x: hidden" in css
    assert "@media (max-width: 768px)" in css
    assert "@media (max-width: 480px)" in css
    assert 'id="sidebar-backdrop"' in html
    assert 'id="sidebar-close-btn"' in html


# ---------------------------------------------------------------------------
# Item 13: Custom 404 page (FastAPI + Node frontend/server.js smoke check)
# ---------------------------------------------------------------------------
def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_item13_custom_404_fastapi_and_node_server():
    client = TestClient(main.app)

    page_404 = client.get("/nonexistent-page")
    assert page_404.status_code == 404
    assert "text/html" in page_404.headers.get("content-type", "")
    assert "404" in page_404.text
    assert "Abhaya" in page_404.text

    nested_404 = client.get("/nested/unknown/route")
    assert nested_404.status_code == 404
    assert "text/html" in nested_404.headers.get("content-type", "")

    api_404 = client.get("/api/nonexistent")
    assert api_404.status_code == 404
    assert "application/json" in api_404.headers.get("content-type", "")
    assert "detail" in api_404.json()

    asset_404 = client.get("/missing-asset.js")
    assert asset_404.status_code == 404
    assert "application/json" in asset_404.headers.get("content-type", "")

    # Node frontend/server.js smoke check
    port = _find_free_port()
    env = dict(os.environ)
    env["PORT"] = str(port)
    proc = subprocess.Popen(
        ["node", str(FRONTEND_DIR / "server.js")],
        cwd=str(FRONTEND_DIR),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        base_url = f"http://127.0.0.1:{port}"
        ready = False
        for _ in range(30):
            try:
                with urllib.request.urlopen(f"{base_url}/privacy.html", timeout=1) as r:
                    if r.status == 200:
                        ready = True
                        break
            except Exception:
                time.sleep(0.1)
        assert ready, "Node server.js did not become ready in time"

        # Unknown page route -> 404 text/html custom page
        with pytest.raises(urllib.error.HTTPError) as err_page:
            urllib.request.urlopen(f"{base_url}/nonexistent-page", timeout=2)
        assert err_page.value.code == 404
        assert "text/html" in (err_page.value.headers.get("Content-Type") or "")
        body_404 = err_page.value.read().decode("utf-8")
        assert "404" in body_404 and "Abhaya" in body_404

        # Missing JS asset -> 404 text/plain
        with pytest.raises(urllib.error.HTTPError) as err_js:
            urllib.request.urlopen(f"{base_url}/missing.js", timeout=2)
        assert err_js.value.code == 404
        assert "text/plain" in (err_js.value.headers.get("Content-Type") or "")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


# ---------------------------------------------------------------------------
# Items 14 & 15: Analytics, Error tracking, Secret scrubbing, Safe 500 JSON
# ---------------------------------------------------------------------------
def test_items14_15_analytics_error_tracking_scrubbing_and_500_handler(monkeypatch):
    monkeypatch.setenv("SENTRY_DSN", "")
    monkeypatch.setenv("ANALYTICS_ENDPOINT", "")

    client = TestClient(main.app)

    # Public config exposes zero secrets
    pub = client.get("/api/config/public")
    assert pub.status_code == 200
    pub_json = pub.json()
    assert pub_json["analytics_enabled"] is True
    assert "app_env" in pub_json
    assert "ga_measurement_id" in pub_json
    for forbidden in ("auth_secret", "employee_api_key", "sentry_dsn", "mysql_password"):
        assert forbidden not in pub_json

    # Analytics event ingestion + summary
    ev_resp = client.post(
        "/api/analytics/events",
        json={
            "event_name": "prod_readiness_check",
            "view": "dashboard",
            "session_id": "sess-test-1",
            "properties": {"source": "qa", "password": "should-be-scrubbed"},
        },
    )
    assert ev_resp.status_code == 202
    assert ev_resp.json()["accepted"] is True

    # Oversized properties (> 2048 bytes) rejected with clean 422
    huge_props = {"blob": "x" * 2500}
    oversized = client.post(
        "/api/analytics/events",
        json={"event_name": "too_big", "properties": huge_props},
    )
    assert oversized.status_code == 422

    # Error reporting + secret scrubbing
    err_resp = client.post(
        "/api/errors/report",
        json={
            "source": "frontend",
            "message": "Simulated UI error",
            "path": "/dashboard",
            "error_type": "TypeError",
            "status_code": 500,
        },
    )
    assert err_resp.status_code == 202
    err_body = err_resp.json()
    assert err_body["recorded"] is True
    assert err_body["error_id"].startswith("ERR-")

    scrubbed = observability.sanitize_data(
        {
            "password": "my-secret-password",
            "token": "abc.def",
            "authorization": "Bearer supersecret",
            "employee_key": "emp-123",
            "api_key": "rk_123",
            "safe": "visible",
        }
    )
    assert scrubbed["password"] == "[REDACTED]"
    assert scrubbed["token"] == "[REDACTED]"
    assert scrubbed["authorization"] == "[REDACTED]"
    assert scrubbed["employee_key"] == "[REDACTED]"
    assert scrubbed["api_key"] == "[REDACTED]"
    assert scrubbed["safe"] == "visible"

    # Employee-protected summary & recent errors
    assert client.get("/api/analytics/summary").status_code == 401
    assert client.get("/api/errors/recent").status_code == 401

    emp_tok = client.post(
        "/api/auth/employee-session",
        json={"employee_key": "test-emp-secret-key-123"},
    ).json()["access_token"]

    summary = client.get("/api/analytics/summary", headers={"Authorization": f"Bearer {emp_tok}"})
    assert summary.status_code == 200
    assert summary.json()["total_events"] >= 1
    assert "prod_readiness_check" in summary.json()["by_event"]

    recent_errs = client.get("/api/errors/recent", headers={"Authorization": f"Bearer {emp_tok}"})
    assert recent_errs.status_code == 200
    error_ids = {e["error_id"] for e in recent_errs.json()["errors"]}
    assert err_body["error_id"] in error_ids

    # Unhandled exception on a real route returns sanitized JSON 500 + error_id (no traceback)
    import chatbot

    def _boom(_msg: str):
        raise RuntimeError("simulated internal failure with secret=do_not_leak")

    monkeypatch.setattr(chatbot, "answer_query", _boom)
    unhandled_client = TestClient(main.app, raise_server_exceptions=False)
    boom_resp = unhandled_client.post("/api/chatbot", json={"message": "hello"})
    assert boom_resp.status_code == 500
    boom_json = boom_resp.json()
    assert boom_json["error_code"] == "INTERNAL_SERVER_ERROR"
    assert boom_json["error_id"].startswith("ERR-")
    assert "Traceback" not in boom_resp.text
    assert "RuntimeError" not in boom_json["detail"]
    assert "do_not_leak" not in boom_resp.text

    recent_after_boom = client.get("/api/errors/recent", headers={"Authorization": f"Bearer {emp_tok}"})
    assert recent_after_boom.status_code == 200
    assert boom_json["error_id"] in {e["error_id"] for e in recent_after_boom.json()["errors"]}


# ---------------------------------------------------------------------------
# Items 16 & 17: Privacy policy & Terms pages
# ---------------------------------------------------------------------------
def test_items16_17_privacy_and_terms_pages_and_links():
    client = TestClient(main.app)

    priv = client.get("/privacy.html")
    assert priv.status_code == 200
    assert "text/html" in priv.headers.get("content-type", "")
    assert "Privacy Policy" in priv.text
    assert "/terms.html" in priv.text

    terms = client.get("/terms.html")
    assert terms.status_code == 200
    assert "text/html" in terms.headers.get("content-type", "")
    assert "Terms of Service" in terms.text
    assert "/privacy.html" in terms.text

    index_html = (FRONTEND_DIR / "index.html").read_text(encoding="utf-8")
    not_found_html = (FRONTEND_DIR / "404.html").read_text(encoding="utf-8")
    for page_html in (index_html, not_found_html):
        assert "/privacy.html" in page_html
        assert "/terms.html" in page_html


# ---------------------------------------------------------------------------
# Item 18: Delete account (DELETE & POST, validation, token revocation)
# ---------------------------------------------------------------------------
def test_item18_delete_account_validation_and_purge(_reset_limiters_and_cleanup):
    client = TestClient(main.app)

    # Test DELETE /api/auth/account
    email1, pw1, reg1 = _register_user(client, _reset_limiters_and_cleanup, "del1")
    tok1 = reg1["access_token"]

    # Wrong confirmation -> 400
    bad_confirm = client.request(
        "DELETE",
        "/api/auth/account",
        headers={"Authorization": f"Bearer {tok1}"},
        json={"password": pw1, "confirmation": "WRONG"},
    )
    assert bad_confirm.status_code == 400

    # Wrong password -> 401
    bad_pw = client.request(
        "DELETE",
        "/api/auth/account",
        headers={"Authorization": f"Bearer {tok1}"},
        json={"password": "WrongPassword!", "confirmation": "DELETE"},
    )
    assert bad_pw.status_code == 401

    # Valid DELETE -> 200, revokes token, prevents login
    ok_del = client.request(
        "DELETE",
        "/api/auth/account",
        headers={"Authorization": f"Bearer {tok1}"},
        json={"password": pw1, "confirmation": "DELETE"},
    )
    assert ok_del.status_code == 200
    assert ok_del.json()["deleted"] is True

    assert client.get("/api/auth/me", headers={"Authorization": f"Bearer {tok1}"}).status_code == 401
    assert client.post("/api/auth/login", json={"email": email1, "password": pw1}).status_code == 401

    # Test POST /api/auth/account/delete
    email2, pw2, reg2 = _register_user(client, _reset_limiters_and_cleanup, "del2")
    tok2 = reg2["access_token"]
    ok_post_del = client.post(
        "/api/auth/account/delete",
        headers={"Authorization": f"Bearer {tok2}"},
        json={"password": pw2, "confirmation": "DELETE"},
    )
    assert ok_post_del.status_code == 200
    assert ok_post_del.json()["deleted"] is True
    assert client.get("/api/auth/me", headers={"Authorization": f"Bearer {tok2}"}).status_code == 401


# ---------------------------------------------------------------------------
# Item 19: Onboarding persistence & DOM modal presence
# ---------------------------------------------------------------------------
def test_item19_onboarding_persistence_and_modal_dom(_reset_limiters_and_cleanup):
    client = TestClient(main.app)
    email, pw, reg = _register_user(client, _reset_limiters_and_cleanup, "onboard")
    tok = reg["access_token"]

    assert reg["user"]["onboarding_completed"] is False

    ob_resp = client.post(
        "/api/auth/onboarding",
        headers={"Authorization": f"Bearer {tok}"},
        json={"completed": True},
    )
    assert ob_resp.status_code == 200
    assert ob_resp.json()["onboarding_completed"] is True
    assert ob_resp.json()["user"]["onboarding_completed"] is True

    me = client.get("/api/auth/me", headers={"Authorization": f"Bearer {tok}"})
    assert me.status_code == 200
    assert me.json()["user"]["onboarding_completed"] is True

    login = client.post("/api/auth/login", json={"email": email, "password": pw})
    assert login.status_code == 200
    assert login.json()["user"]["onboarding_completed"] is True

    html = (FRONTEND_DIR / "index.html").read_text(encoding="utf-8")
    for required_id in (
        'id="onboarding-modal"',
        'id="onboarding-step-indicator"',
        'id="onboarding-prev-btn"',
        'id="onboarding-next-btn"',
        'id="onboarding-skip-btn"',
        'id="onboarding-finish-btn"',
    ):
        assert required_id in html


# ---------------------------------------------------------------------------
# Items 4, 5, 6, 7: Validation JSON, clean errors, loading/empty/form helpers
# ---------------------------------------------------------------------------
def test_items04_05_06_07_validation_json_routes_errors_and_frontend_helpers():
    client = TestClient(main.app)

    # Clean 422 JSON structure from RequestValidationError handler
    bad_422 = client.post("/api/cost/calculate", json={"fp_count": -5, "fn_count": "not-an-int"})
    assert bad_422.status_code == 422
    body = bad_422.json()
    assert body["error_code"] == "VALIDATION_ERROR"
    assert isinstance(body["detail"], str) and body["detail"]
    assert isinstance(body["errors"], list) and len(body["errors"]) >= 1
    assert {"field", "message", "type"}.issubset(body["errors"][0].keys())
    assert "Traceback" not in bad_422.text

    # Clean non-traceback error formatting from routes.py
    bad_model = client.post("/api/threshold/optimize", json={"model_name": "nonexistent_model"})
    assert bad_model.status_code == 400
    assert "detail" in bad_model.json()
    assert "Traceback" not in bad_model.text

    routes_src = (BACKEND_DIR / "routes.py").read_text(encoding="utf-8")
    assert "except (ValueError, KeyError)" in routes_src

    # Frontend static assertions for loading states, empty states, friendly errors, form validation
    core_js = (FRONTEND_DIR / "js" / "core.js").read_text(encoding="utf-8")
    single_js = (FRONTEND_DIR / "js" / "single.js").read_text(encoding="utf-8")
    views_js = (FRONTEND_DIR / "js" / "views.js").read_text(encoding="utf-8")
    app_js = (FRONTEND_DIR / "app.js").read_text(encoding="utf-8")
    combined_views = single_js + "\n" + views_js + "\n" + app_js

    assert "function withLoading(" in core_js
    assert "function renderEmptyState(" in core_js
    assert "function friendlyError(" in core_js
    assert "function setFieldError(" in core_js
    assert 'setAttribute("aria-invalid", "true")' in core_js

    assert "withLoading(" in combined_views
    assert "renderEmptyState(" in combined_views
    assert "friendlyError(" in combined_views
    assert "setFieldError(" in combined_views


# ---------------------------------------------------------------------------
# Gate 2 Regression & Boundary Tests
# ---------------------------------------------------------------------------
def test_regression_rate_limiter_concurrency_max_buckets_and_xff_spoofing(monkeypatch):
    # MAX_BUCKETS memory bound
    lim = security.RateLimiter()
    for i in range(security.RateLimiter.MAX_BUCKETS + 250):
        lim.check(f"bucket-{i}", max_requests=5, window_seconds=60)
    assert len(lim._buckets) <= security.RateLimiter.MAX_BUCKETS

    # Concurrent exactness
    conc_lim = security.RateLimiter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
        results = list(pool.map(lambda _: conc_lim.check("hot-key", max_requests=20, window_seconds=60)[0], range(50)))
    assert results.count(True) == 20
    assert results.count(False) == 30

    # TRUST_PROXY_HEADERS=false ignores spoofed X-Forwarded-For
    security.auth_rate_limiter.reset()
    security.api_rate_limiter.reset()
    monkeypatch.setenv("RATE_LIMIT_ENABLED", "true")
    monkeypatch.setenv("RATE_LIMIT_AUTH_MAX", "3")
    monkeypatch.setenv("RATE_LIMIT_API_MAX", "100")
    monkeypatch.setenv("RATE_LIMIT_WINDOW_SEC", "60")
    monkeypatch.setenv("TRUST_PROXY_HEADERS", "false")

    client = TestClient(main.app)
    for i in range(3):
        r = client.post(
            "/api/auth/login",
            headers={"X-Forwarded-For": f"10.0.0.{i + 1}"},
            json={"email": "spoof@example.com", "password": "wrong"},
        )
        assert r.status_code == 401
    blocked = client.post(
        "/api/auth/login",
        headers={"X-Forwarded-For": "203.0.113.42"},
        json={"email": "spoof@example.com", "password": "wrong"},
    )
    assert blocked.status_code == 429

    # TRUST_PROXY_HEADERS=true uses rightmost X-Forwarded-For IP
    security.auth_rate_limiter.reset()
    security.api_rate_limiter.reset()
    monkeypatch.setenv("TRUST_PROXY_HEADERS", "true")
    for i in range(3):
        r = client.post(
            "/api/auth/login",
            headers={"X-Forwarded-For": f"1.1.1.{i + 1}, 198.51.100.10"},
            json={"email": "spoof@example.com", "password": "wrong"},
        )
        assert r.status_code == 401
    assert client.post(
        "/api/auth/login",
        headers={"X-Forwarded-For": "9.9.9.9, 198.51.100.10"},
        json={"email": "spoof@example.com", "password": "wrong"},
    ).status_code == 429
    assert client.post(
        "/api/auth/login",
        headers={"X-Forwarded-For": "9.9.9.9, 198.51.100.11"},
        json={"email": "spoof@example.com", "password": "wrong"},
    ).status_code == 401


def test_regression_auth_concurrency_and_expired_tokens(monkeypatch, _reset_limiters_and_cleanup):
    monkeypatch.setenv("EMAIL_USER", "")
    monkeypatch.setenv("EMAIL_APP_PASSWORD", "")
    monkeypatch.setenv("RESEND_API_KEY", "")
    client = TestClient(main.app)

    # Expired JWT rejected
    expired_tok = workflows._create_token("expired@example.com", "customer", "Exp", ttl_seconds=-10, user_id="USR-EXP")
    assert client.get("/api/auth/me", headers={"Authorization": f"Bearer {expired_tok}"}).status_code == 401

    # Concurrent jti revocation enforcement
    email, pw, reg = _register_user(client, _reset_limiters_and_cleanup, "conc_jti")
    tok = reg["access_token"]
    assert client.post("/api/auth/logout", headers={"Authorization": f"Bearer {tok}"}).status_code == 200
    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        codes = list(pool.map(lambda _: client.get("/api/auth/me", headers={"Authorization": f"Bearer {tok}"}).status_code, range(20)))
    assert all(c == 401 for c in codes)

    # Expired verification token rejected
    raw_exp_tok = "expired-verify-tok-regression"
    database.create_auth_token(
        email=email,
        user_id=reg["user"]["user_id"],
        purpose="email_verify",
        token_hash=workflows._hash_token(raw_exp_tok),
        expires_at=datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(minutes=5),
    )
    assert client.post("/api/auth/verify-email", json={"email": email, "token": raw_exp_tok}).status_code == 400

    # Concurrent single-use password reset token race: strictly 1 succeeds
    captured_tokens = []
    orig_send = workflows.email_service.send_event_email

    def _spy(event_type, to_email, context=None, idempotency_key=None):
        res = orig_send(event_type=event_type, to_email=to_email, context=context, idempotency_key=idempotency_key)
        if event_type == "password_reset" and context and "reset_token" in context:
            captured_tokens.append(context["reset_token"])
        return res

    monkeypatch.setattr(workflows.email_service, "send_event_email", _spy)
    assert client.post("/api/auth/forgot-password", json={"email": email}).status_code == 200
    reset_tok = captured_tokens[-1]

    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        rcodes = list(pool.map(
            lambda i: client.post(
                "/api/auth/reset-password",
                json={"email": email, "token": reset_tok, "new_password": f"RacePass{i}!"},
            ).status_code,
            range(12),
        ))
    assert rcodes.count(200) == 1 and rcodes.count(400) == 11


def test_regression_backup_traversal_variants_and_roundtrip(tmp_path, monkeypatch, _reset_limiters_and_cleanup):
    monkeypatch.setenv("BACKUP_DIR", str(tmp_path))
    client = TestClient(main.app)
    email, pw, reg = _register_user(client, _reset_limiters_and_cleanup, "bkp_rt")
    app_res = client.post("/api/applications", headers={"Authorization": f"Bearer {reg['access_token']}"}, json={"notes": "roundtrip"})
    assert app_res.status_code == 201
    app_id = app_res.json()["application_id"]

    snap = backup.create_backup(output_dir=tmp_path, retention=2)
    fname = snap["filename"]

    for bad_path in ("../../etc/passwd", "..\\..\\win.ini", f"sub/../{fname}", "bad_ext.txt"):
        with pytest.raises((ValueError, FileNotFoundError)):
            backup.restore_backup(bad_path, base_dir=tmp_path)

    # Empty .sha256 sidecar must be rejected
    sha_file = Path(f"{snap['backup_file']}.sha256")
    orig_sha = sha_file.read_text(encoding="utf-8")
    sha_file.write_text("   \n", encoding="utf-8")
    with pytest.raises(ValueError):
        backup.restore_backup(fname, base_dir=tmp_path)
    sha_file.write_text(orig_sha, encoding="utf-8")

    # Delete and restore roundtrip
    database.delete_user_account(reg["user"]["user_id"], email)
    assert database.get_user_by_email(email) is None
    restored = backup.restore_backup(fname, base_dir=tmp_path)
    assert restored["restored"] is True
    assert database.get_user_by_email(email) is not None
    assert database.get_application(app_id) is not None


def test_regression_rls_delete_purge_and_forged_submit_fields(_reset_limiters_and_cleanup):
    client = TestClient(main.app)
    email_a, pw_a, reg_a = _register_user(client, _reset_limiters_and_cleanup, "rls_purge_a")
    email_b, _, reg_b = _register_user(client, _reset_limiters_and_cleanup, "rls_purge_b")

    # Forged customer_email/user_id in body must be ignored
    sub = client.post(
        "/api/applications",
        headers={"Authorization": f"Bearer {reg_a['access_token']}"},
        json={"customer_email": email_b, "user_id": reg_b["user"]["user_id"], "notes": "forged"},
    )
    assert sub.status_code == 201
    app_id = sub.json()["application_id"]
    assert client.get(f"/api/applications/{app_id}", headers={"Authorization": f"Bearer {reg_b['access_token']}"}).status_code == 403

    # Delete account purges applications and prevents re-registration inheritance
    del_resp = client.request(
        "DELETE",
        "/api/auth/account",
        headers={"Authorization": f"Bearer {reg_a['access_token']}"},
        json={"password": pw_a, "confirmation": "DELETE"},
    )
    assert del_resp.status_code == 200
    assert database.get_application(app_id) is None

    rereg = client.post("/api/auth/register", json={"name": "Reborn", "email": email_a, "password": pw_a})
    assert rereg.status_code == 201
    _reset_limiters_and_cleanup.append((rereg.json()["user"]["user_id"], email_a))
    listed = client.get("/api/applications", headers={"Authorization": f"Bearer {rereg.json()['access_token']}"})
    assert listed.status_code == 200 and len(listed.json()["applications"]) == 0


def test_regression_mysql_rls_view_created_without_error_1351():
    conn = database.get_db()
    if conn is None:
        pytest.skip("MySQL offline; skipping live MySQL RLS view check")
    security.ensure_rls_views(conn)
    with conn.cursor() as cur:
        cur.execute("SHOW FULL TABLES LIKE 'v_user_applications'")
        row = cur.fetchone()
    assert row is not None, "MySQL RLS view v_user_applications was not created (likely Error 1351 on session variables in VIEW)"


def test_regression_application_submit_invalid_features_returns_400_not_500(_reset_limiters_and_cleanup):
    client = TestClient(main.app, raise_server_exceptions=False)
    _, _, reg = _register_user(client, _reset_limiters_and_cleanup, "app_val")
    resp = client.post(
        "/api/applications",
        headers={"Authorization": f"Bearer {reg['access_token']}"},
        json={"customer_features": {"LIMIT_BAL": "not-a-number"}},
    )
    assert resp.status_code in (400, 422), f"Expected 400/422 for invalid customer_features, got {resp.status_code}: {resp.text}"


def test_regression_api_root_404_returns_json():
    client = TestClient(main.app)
    resp = client.get("/api")
    assert resp.status_code == 404
    assert "application/json" in resp.headers.get("content-type", "")


def test_regression_applications_ignores_client_threshold_and_no_default_low(_reset_limiters_and_cleanup):
    client = TestClient(main.app)
    _, _, reg = _register_user(client, _reset_limiters_and_cleanup, "app_thresh")
    tok = reg["access_token"]

    # 1. No features -> PENDING_REVIEW (never LOW)
    r_empty = client.post(
        "/api/applications",
        headers={"Authorization": f"Bearer {tok}"},
        json={"notes": "No features provided"},
    )
    assert r_empty.status_code == 201
    assert r_empty.json()["risk_classification"] == "PENDING_REVIEW"
    assert r_empty.json()["status"] == "PENDING_REVIEW"

    # 2. High-risk borrower attempting threshold=1.0 bypass still gets scored at server DEFAULT_THRESHOLD
    r_high = client.post(
        "/api/applications",
        headers={"Authorization": f"Bearer {tok}"},
        json={
            "threshold": 1.0,
            "customer_features": {
                "LIMIT_BAL": 20000, "SEX": 1, "EDUCATION": 2, "MARRIAGE": 1, "AGE": 35,
                "PAY_0": 3, "PAY_2": 3, "PAY_3": 2, "PAY_4": 2, "PAY_5": 2, "PAY_6": 2,
                "BILL_AMT1": 19500, "BILL_AMT2": 19000, "BILL_AMT3": 18500,
                "BILL_AMT4": 18000, "BILL_AMT5": 17500, "BILL_AMT6": 17000,
                "PAY_AMT1": 0, "PAY_AMT2": 0, "PAY_AMT3": 0, "PAY_AMT4": 0, "PAY_AMT5": 0, "PAY_AMT6": 0,
            },
        },
    )
    assert r_high.status_code == 201
    assert r_high.json()["risk_classification"] == "HIGH"
    assert r_high.json()["flagged"] is True


def test_regression_model_version_unified_threshold_and_annual_ocr():
    import config
    import routes
    assert config.MODEL_VERSION == "local_xgboost_v1.0"
    assert config.DEFAULT_THRESHOLD == 0.32
    inc, debt = routes._extract_income_debt("Annual Income: Rs. 600,000\nExisting Monthly EMI: Rs. 5,000")
    assert inc == 50000.0
    assert debt == 5000.0


def test_regression_backup_strips_password_hashes_and_privacy_honest(tmp_path):
    import backup
    import gzip
    out = backup.create_backup(output_dir=tmp_path)
    with gzip.open(out["backup_file"], "rt", encoding="utf-8") as fh:
        snap = json.load(fh)
    for u in snap.get("tables", {}).get("users", []):
        assert "password_hash" not in u
    privacy_html = (Path(__file__).resolve().parent.parent / "frontend" / "privacy.html").read_text(encoding="utf-8").lower()
    assert "encrypted" not in privacy_html
    assert "gzip" in privacy_html and "sha-256" in privacy_html
