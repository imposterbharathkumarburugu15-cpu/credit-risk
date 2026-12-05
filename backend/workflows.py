"""Authenticated Customer, Application, and Email Notification Workflows."""
import base64
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import os
import secrets
import time
from typing import Any, Dict, List, Optional
from fastapi import APIRouter, Body, Depends, Header, HTTPException, Query
from pydantic import BaseModel, Field

import config
import database
import decision
from email_service import EmailService, validate_email_address, validate_smtp_env
from model import is_model_available
import prediction
import security

workflow_router = APIRouter(tags=["Workflows & Email Automation"])
email_service = EmailService(log_store=database)

ALLOWED_STATUSES = {
    "SUBMITTED",
    "UNDER_REVIEW",
    "MISSING_DOCUMENTS",
    "APPROVED",
    "DECLINED",
}
ALLOWED_DECISIONS = {"APPROVED", "DECLINED"}
ALLOWED_UI_EVENTS = {
    "application_submitted",
    "missing_documents",
    "status_change",
    "final_decision",
    "high_risk_review",
    "credit_limit_adjustment",
}


# ---------------------------------------------------------------------------
# Password Hashing & Token Helpers (zero external dependencies)
# ---------------------------------------------------------------------------
def _hash_password(password: str, salt: Optional[str] = None) -> str:
    salt_hex = salt or secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt_hex.encode("utf-8"), 100_000)
    return f"{salt_hex}${dk.hex()}"


def _verify_password(password: str, stored_hash: str) -> bool:
    if "$" not in stored_hash:
        return False
    salt_hex, expected_hex = stored_hash.split("$", 1)
    actual = _hash_password(password, salt=salt_hex).split("$", 1)[1]
    return hmac.compare_digest(actual, expected_hex)


def _create_token(
    email: str,
    role: str,
    name: str,
    ttl_seconds: int = 86400,
    user_id: Optional[str] = None,
    extra: Optional[Dict[str, Any]] = None,
) -> str:
    payload: Dict[str, Any] = {
        "sub": email.lower(),
        "role": role,
        "name": name,
        "jti": secrets.token_hex(12),
        "exp": int(time.time()) + ttl_seconds,
    }
    if user_id:
        payload["user_id"] = user_id
    if extra:
        payload.update(extra)
    raw = base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).decode("ascii")
    sig = hmac.new(config.AUTH_SECRET.encode("utf-8"), raw.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{raw}.{sig}"


def _decode_token(token: str) -> Dict[str, Any]:
    if "." not in token:
        raise HTTPException(status_code=401, detail="Invalid authentication token.")
    raw, sig = token.split(".", 1)
    expected_sig = hmac.new(config.AUTH_SECRET.encode("utf-8"), raw.encode("ascii"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(sig, expected_sig):
        raise HTTPException(status_code=401, detail="Invalid token signature.")
    try:
        payload = json.loads(base64.urlsafe_b64decode(raw.encode("ascii")).decode("utf-8"))
    except Exception:
        raise HTTPException(status_code=401, detail="Malformed authentication token.")
    if payload.get("exp", 0) < int(time.time()):
        raise HTTPException(status_code=401, detail="Authentication token has expired.")
    jti = payload.get("jti")
    if jti and database.is_token_revoked(jti):
        raise HTTPException(status_code=401, detail="Authentication token has been revoked.")
    return payload


def _serialize_user(user: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "user_id": user.get("user_id"),
        "name": user.get("name"),
        "email": user.get("email"),
        "role": user.get("role", "customer"),
        "email_verified": bool(user.get("email_verified", False)),
        "onboarding_completed": bool(user.get("onboarding_completed", False)),
    }


def _utc_now_naive() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _hash_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def get_current_user(
    authorization: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Authentication required.")
    token = authorization.split(" ", 1)[1].strip()
    return _decode_token(token)


def get_current_user_or_employee(
    authorization: Optional[str] = Header(default=None),
    x_employee_key: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    configured_key = os.getenv("EMPLOYEE_API_KEY", config.EMPLOYEE_API_KEY).strip()
    if configured_key and x_employee_key and hmac.compare_digest(x_employee_key, configured_key):
        return {
            "sub": "employee-api",
            "role": "employee",
            "name": "Risk Officer",
            "user_id": "EMP-API",
        }
    if authorization and authorization.lower().startswith("bearer "):
        return _decode_token(authorization.split(" ", 1)[1].strip())
    raise HTTPException(status_code=401, detail="Authentication required.")


def require_employee(
    authorization: Optional[str] = Header(default=None),
    x_employee_key: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    """Allow access only to authenticated employees or valid X-Employee-Key."""
    configured_key = os.getenv("EMPLOYEE_API_KEY", config.EMPLOYEE_API_KEY).strip()
    if configured_key and x_employee_key and hmac.compare_digest(x_employee_key, configured_key):
        return {"sub": "employee-api", "role": "employee", "name": "Risk Officer"}

    if authorization and authorization.lower().startswith("bearer "):
        user = _decode_token(authorization.split(" ", 1)[1].strip())
        if user.get("role") == "employee":
            return user
        raise HTTPException(status_code=403, detail="Employee privileges required.")

    raise HTTPException(status_code=401, detail="Employee authentication required.")


# ---------------------------------------------------------------------------
# Request Schemas
# ---------------------------------------------------------------------------
class RegisterRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    email: str
    password: str = Field(..., min_length=6, max_length=128)


class LoginRequest(BaseModel):
    email: str
    password: str


class EmployeeSessionRequest(BaseModel):
    employee_key: str = Field(..., min_length=1, max_length=256)


class ForgotPasswordRequest(BaseModel):
    email: str


class ResetPasswordRequest(BaseModel):
    email: str
    token: str = Field(..., min_length=1, max_length=256)
    new_password: str = Field(..., min_length=6, max_length=128)


class ResendVerificationRequest(BaseModel):
    email: Optional[str] = None


class VerifyEmailRequest(BaseModel):
    email: str
    token: str = Field(..., min_length=1, max_length=256)


class OnboardingRequest(BaseModel):
    completed: bool = True


class DeleteAccountRequest(BaseModel):
    password: str = Field(..., min_length=1, max_length=128)
    confirmation: str = Field(..., min_length=1, max_length=32)


class ApplicationSubmitRequest(BaseModel):
    # Note: any email field sent by frontend is intentionally ignored;
    # the authenticated user's email from the token is always used.
    customer_features: Optional[Dict[str, Any]] = None
    threshold: Optional[float] = Field(default=None, ge=0.0, le=1.0)
    notes: Optional[str] = Field(default=None, max_length=500)


class MissingDocumentsRequest(BaseModel):
    missing_documents: List[str] = Field(..., min_length=1)


class StatusUpdateRequest(BaseModel):
    status: str


class FinalDecisionRequest(BaseModel):
    decision: str


class SendNotificationRequest(BaseModel):
    event_type: str
    recipient_email: Optional[str] = None
    application_id: Optional[str] = None
    customer_name: Optional[str] = None
    status: Optional[str] = None
    decision: Optional[str] = None
    missing_documents: Optional[List[str]] = None
    risk_classification: Optional[str] = None


# ---------------------------------------------------------------------------
# Auth Endpoints
# ---------------------------------------------------------------------------
@workflow_router.post(
    "/auth/register",
    status_code=201,
    dependencies=[Depends(security.rate_limit_auth)],
)
def register_customer(req: RegisterRequest):
    valid, email_or_err = validate_email_address(req.email)
    if not valid:
        raise HTTPException(status_code=400, detail=email_or_err)

    user_doc = {
        "user_id": f"USR-{secrets.token_hex(4).upper()}",
        "name": req.name.strip(),
        "email": email_or_err.lower(),
        "password_hash": _hash_password(req.password),
        "role": "customer",
        "email_verified": False,
        "onboarding_completed": False,
    }
    try:
        saved = database.create_user(user_doc)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))

    # Trigger Event 1: Welcome email AFTER DB save succeeds
    email_res = email_service.send_event_email(
        event_type="registration",
        to_email=saved["email"],
        context={"customer_name": saved["name"]},
        idempotency_key=f"registration:{saved['email']}",
    )

    # Issue single-use 24h email verification token (non-blocking if SMTP unconfigured)
    raw_verify_token = secrets.token_urlsafe(24)
    verify_hash = _hash_token(raw_verify_token)
    database.create_auth_token(
        email=saved["email"],
        user_id=saved["user_id"],
        purpose="email_verify",
        token_hash=verify_hash,
        expires_at=_utc_now_naive() + timedelta(hours=24),
    )
    verify_res = email_service.send_event_email(
        event_type="email_verification",
        to_email=saved["email"],
        context={
            "customer_name": saved["name"],
            "verification_token": raw_verify_token,
        },
        idempotency_key=f"email_verification:{saved['email']}:{verify_hash[:12]}",
    )

    token = _create_token(
        saved["email"],
        saved["role"],
        saved["name"],
        user_id=saved["user_id"],
    )
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": _serialize_user(saved),
        "email_notification": email_res,
        "verification_notification": verify_res,
    }


@workflow_router.post(
    "/auth/login",
    dependencies=[Depends(security.rate_limit_auth)],
)
def login_user(req: LoginRequest):
    valid, email_or_err = validate_email_address(req.email)
    if not valid:
        raise HTTPException(status_code=400, detail=email_or_err)

    user = database.get_user_by_email(email_or_err.lower())
    if not user or not _verify_password(req.password, user.get("password_hash", "")):
        raise HTTPException(status_code=401, detail="Invalid email or password.")

    token = _create_token(
        user["email"],
        user.get("role", "customer"),
        user.get("name", "Customer"),
        user_id=user.get("user_id"),
    )
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": _serialize_user(user),
    }


@workflow_router.get("/auth/me")
def get_me(current_user: Dict[str, Any] = Depends(get_current_user)):
    if current_user.get("auth_type") == "employee_session":
        return {
            "user": {
                "user_id": current_user.get("user_id", "EMP-SESSION"),
                "name": current_user.get("name", "Risk Officer"),
                "email": current_user["sub"],
                "role": current_user.get("role", "employee"),
                "email_verified": True,
                "onboarding_completed": True,
            }
        }
    db_user = database.get_user_by_email(current_user["sub"])
    if not db_user:
        raise HTTPException(status_code=401, detail="User account no longer exists.")
    return {"user": _serialize_user(db_user)}


@workflow_router.post("/auth/logout")
def logout_user(current_user: Dict[str, Any] = Depends(get_current_user)):
    jti = current_user.get("jti")
    exp = int(current_user.get("exp", int(time.time()) + 86400))
    if jti:
        database.revoke_token(jti, exp)
    return {"logged_out": True}


@workflow_router.post(
    "/auth/employee-session",
    dependencies=[Depends(security.rate_limit_auth)],
)
def create_employee_session(req: EmployeeSessionRequest):
    configured_key = os.getenv("EMPLOYEE_API_KEY", config.EMPLOYEE_API_KEY).strip()
    provided_key = req.employee_key.strip()
    if not configured_key or not hmac.compare_digest(provided_key, configured_key):
        raise HTTPException(status_code=401, detail="Invalid or unconfigured employee access key.")

    emp_email = "employee@abhaya.local"
    emp_user = {
        "user_id": "EMP-SESSION",
        "name": "Risk Officer",
        "email": emp_email,
        "role": "employee",
        "email_verified": True,
        "onboarding_completed": True,
    }
    token = _create_token(
        email=emp_email,
        role="employee",
        name="Risk Officer",
        ttl_seconds=28800,
        user_id="EMP-SESSION",
        extra={"auth_type": "employee_session"},
    )
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": emp_user,
    }


@workflow_router.post(
    "/auth/forgot-password",
    dependencies=[Depends(security.rate_limit_auth)],
)
def forgot_password(req: ForgotPasswordRequest):
    valid, email_or_err = validate_email_address(req.email)
    if not valid:
        raise HTTPException(status_code=400, detail=email_or_err)

    user = database.get_user_by_email(email_or_err.lower())
    if user:
        raw_reset_token = secrets.token_urlsafe(24)
        reset_hash = _hash_token(raw_reset_token)
        database.create_auth_token(
            email=user["email"],
            user_id=user["user_id"],
            purpose="password_reset",
            token_hash=reset_hash,
            expires_at=_utc_now_naive() + timedelta(minutes=15),
        )
        email_service.send_event_email(
            event_type="password_reset",
            to_email=user["email"],
            context={
                "customer_name": user.get("name", "Customer"),
                "reset_token": raw_reset_token,
            },
            idempotency_key=f"password_reset:{user['email']}:{reset_hash[:12]}",
        )

    return {
        "sent": True,
        "message": "If an account exists for that email, a password reset code has been sent.",
    }


@workflow_router.post(
    "/auth/reset-password",
    dependencies=[Depends(security.rate_limit_auth)],
)
def reset_password(req: ResetPasswordRequest):
    valid, email_or_err = validate_email_address(req.email)
    if not valid:
        raise HTTPException(status_code=400, detail=email_or_err)

    norm_email = email_or_err.lower()
    token_hash = _hash_token(req.token.strip())
    if not database.consume_auth_token(norm_email, "password_reset", token_hash):
        raise HTTPException(status_code=400, detail="Invalid or expired password reset token.")

    updated = database.update_user_password(norm_email, _hash_password(req.new_password))
    if not updated:
        raise HTTPException(status_code=400, detail="Account could not be updated.")

    return {"reset": True, "message": "Password updated successfully."}


@workflow_router.post(
    "/auth/resend-verification",
    dependencies=[Depends(security.rate_limit_auth)],
)
def resend_verification(
    req: Optional[ResendVerificationRequest] = Body(default=None),
    authorization: Optional[str] = Header(default=None),
):
    authenticated = False
    target_email: Optional[str] = None

    if authorization and authorization.lower().startswith("bearer "):
        current = _decode_token(authorization.split(" ", 1)[1].strip())
        target_email = current["sub"]
        authenticated = True
    elif req and req.email:
        valid, email_or_err = validate_email_address(req.email)
        if not valid:
            raise HTTPException(status_code=400, detail=email_or_err)
        target_email = email_or_err.lower()
    else:
        raise HTTPException(status_code=400, detail="Email address is required.")

    db_user = database.get_user_by_email(target_email)
    if authenticated:
        if not db_user:
            raise HTTPException(status_code=404, detail="User account not found.")
        if db_user.get("email_verified"):
            return {
                "sent": False,
                "status": "already_verified",
                "message": "Email address is already verified.",
            }
        raw_verify_token = secrets.token_urlsafe(24)
        verify_hash = _hash_token(raw_verify_token)
        database.create_auth_token(
            email=db_user["email"],
            user_id=db_user["user_id"],
            purpose="email_verify",
            token_hash=verify_hash,
            expires_at=_utc_now_naive() + timedelta(hours=24),
        )
        res = email_service.send_event_email(
            event_type="email_verification",
            to_email=db_user["email"],
            context={
                "customer_name": db_user.get("name", "Customer"),
                "verification_token": raw_verify_token,
            },
            idempotency_key=f"email_verification:{db_user['email']}:{verify_hash[:12]}",
        )
        return {
            "sent": bool(res.get("success")),
            "status": res.get("status", "unknown"),
            "message": res.get("message", "Verification email processed."),
        }

    if db_user and not db_user.get("email_verified"):
        raw_verify_token = secrets.token_urlsafe(24)
        verify_hash = _hash_token(raw_verify_token)
        database.create_auth_token(
            email=db_user["email"],
            user_id=db_user["user_id"],
            purpose="email_verify",
            token_hash=verify_hash,
            expires_at=_utc_now_naive() + timedelta(hours=24),
        )
        email_service.send_event_email(
            event_type="email_verification",
            to_email=db_user["email"],
            context={
                "customer_name": db_user.get("name", "Customer"),
                "verification_token": raw_verify_token,
            },
            idempotency_key=f"email_verification:{db_user['email']}:{verify_hash[:12]}",
        )

    return {
        "sent": True,
        "message": "If an unverified account exists for that email, a verification code has been sent.",
    }


def _verify_email_token(email: str, token: str) -> Dict[str, Any]:
    valid, email_or_err = validate_email_address(email)
    if not valid:
        raise HTTPException(status_code=400, detail=email_or_err)
    norm_email = email_or_err.lower()
    token_hash = _hash_token(token.strip())
    if not database.consume_auth_token(norm_email, "email_verify", token_hash):
        raise HTTPException(status_code=400, detail="Invalid or expired verification token.")
    if not database.mark_user_verified(norm_email):
        raise HTTPException(status_code=404, detail="User account not found.")
    return {"verified": True, "email": norm_email}


@workflow_router.post(
    "/auth/verify-email",
    dependencies=[Depends(security.rate_limit_auth)],
)
def verify_email_post(req: VerifyEmailRequest):
    return _verify_email_token(req.email, req.token)


@workflow_router.get(
    "/auth/verify-email",
    dependencies=[Depends(security.rate_limit_auth)],
)
def verify_email_get(
    email: str = Query(...),
    token: str = Query(..., min_length=1, max_length=256),
):
    return _verify_email_token(email, token)


@workflow_router.post("/auth/onboarding")
def update_onboarding_status(
    req: OnboardingRequest,
    current_user: Dict[str, Any] = Depends(get_current_user),
):
    if current_user.get("auth_type") == "employee_session":
        return {
            "onboarding_completed": bool(req.completed),
            "user": {
                "user_id": current_user.get("user_id", "EMP-SESSION"),
                "name": current_user.get("name", "Risk Officer"),
                "email": current_user["sub"],
                "role": current_user.get("role", "employee"),
                "email_verified": True,
                "onboarding_completed": bool(req.completed),
            },
        }
    updated = database.set_user_onboarding(current_user["sub"], completed=req.completed)
    if not updated:
        raise HTTPException(status_code=404, detail="User account not found.")
    return {
        "onboarding_completed": bool(updated.get("onboarding_completed", req.completed)),
        "user": _serialize_user(updated),
    }


def _perform_account_deletion(req: DeleteAccountRequest, current_user: Dict[str, Any]) -> Dict[str, Any]:
    if req.confirmation.strip() != "DELETE":
        raise HTTPException(status_code=400, detail="Type 'DELETE' to confirm account deletion.")
    db_user = database.get_user_by_email(current_user["sub"])
    if not db_user:
        raise HTTPException(status_code=404, detail="User account not found.")
    if not _verify_password(req.password, db_user.get("password_hash", "")):
        raise HTTPException(status_code=401, detail="Invalid password.")

    database.delete_user_account(db_user.get("user_id"), db_user["email"])
    jti = current_user.get("jti")
    exp = int(current_user.get("exp", int(time.time()) + 86400))
    if jti:
        database.revoke_token(jti, exp)
    return {"deleted": True, "message": "Account permanently deleted."}


@workflow_router.delete(
    "/auth/account",
    dependencies=[Depends(security.rate_limit_auth)],
)
def delete_account(
    req: DeleteAccountRequest,
    current_user: Dict[str, Any] = Depends(get_current_user),
):
    return _perform_account_deletion(req, current_user)


@workflow_router.post(
    "/auth/account/delete",
    dependencies=[Depends(security.rate_limit_auth)],
)
def delete_account_post(
    req: DeleteAccountRequest,
    current_user: Dict[str, Any] = Depends(get_current_user),
):
    return _perform_account_deletion(req, current_user)


# ---------------------------------------------------------------------------
# Application Workflow Endpoints
# ---------------------------------------------------------------------------
@workflow_router.post("/applications", status_code=201)
def submit_application(
    req: ApplicationSubmitRequest,
    current_user: Dict[str, Any] = Depends(get_current_user),
):
    """Submit a credit application using the authenticated customer's email."""
    auth_email = current_user["sub"]
    customer_name = current_user.get("name", "Customer")
    user_id = current_user.get("user_id")
    if not user_id:
        db_user = database.get_user_by_email(auth_email)
        if db_user:
            user_id = db_user.get("user_id")
    app_id = f"APP-{secrets.token_hex(4).upper()}"

    risk_classification = "PENDING_REVIEW"
    flagged = False
    default_probability = None
    initial_status = "PENDING_REVIEW"

    if req.customer_features and is_model_available():
        try:
            pred_res = prediction.predict_probability(req.customer_features, model_name=config.PRIMARY_MODEL_NAME)
            default_probability = pred_res["default_probability"]
            # Never trust client-supplied threshold on customer application submission.
            dec_res = decision.make_decision(default_probability, threshold=config.DEFAULT_THRESHOLD)
            risk_classification = dec_res["risk_classification"]
            flagged = dec_res["flagged"]
            initial_status = "UNDER_REVIEW" if (flagged or risk_classification == "HIGH") else "SUBMITTED"
        except (ValueError, KeyError, TypeError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    app_doc = {
        "application_id": app_id,
        "user_id": user_id,
        "customer_email": auth_email,
        "customer_name": customer_name,
        "status": initial_status,
        "risk_classification": risk_classification,
        "flagged": flagged,
        "default_probability": default_probability,
        "missing_documents": [],
        "final_decision": None,
        "notes": req.notes,
    }
    saved = database.save_application(app_doc)

    # Trigger Event 2: Confirmation email AFTER DB save succeeds
    confirm_res = email_service.send_event_email(
        event_type="application_submitted",
        to_email=auth_email,
        context={"customer_name": customer_name, "application_id": app_id},
        idempotency_key=f"application_submitted:{app_id}",
    )

    notifications: Dict[str, Any] = {"customer_confirmation": confirm_res}

    # Trigger Event 6: High-risk application requiring employee review
    if flagged or risk_classification == "HIGH":
        review_inbox = os.getenv("EMPLOYEE_REVIEW_EMAIL", config.EMPLOYEE_REVIEW_EMAIL).strip() or os.getenv("EMAIL_USER", "").strip()
        if review_inbox:
            emp_res = email_service.send_event_email(
                event_type="high_risk_review",
                to_email=review_inbox,
                context={"application_id": app_id, "risk_classification": risk_classification},
                idempotency_key=f"high_risk_review:{app_id}",
            )
            notifications["employee_review_alert"] = emp_res

    return {
        "application_id": saved["application_id"],
        "user_id": saved.get("user_id"),
        "status": saved["status"],
        "risk_classification": saved["risk_classification"],
        "flagged": saved["flagged"],
        "email_notifications": notifications,
    }


def _resolve_rls_identity(current_user: Dict[str, Any]) -> tuple[Optional[str], Optional[str], bool]:
    is_employee = current_user.get("role") == "employee"
    user_email = current_user.get("sub")
    user_id = current_user.get("user_id")
    if not user_id and not is_employee and user_email:
        db_user = database.get_user_by_email(user_email)
        if db_user:
            user_id = db_user.get("user_id")
    return user_email, user_id, is_employee


@workflow_router.get("/applications")
def list_applications(
    current_user: Dict[str, Any] = Depends(get_current_user_or_employee),
):
    """List applications with row-level security (own rows for customers; all for employees)."""
    user_email, user_id, is_employee = _resolve_rls_identity(current_user)
    apps = database.list_applications_for_user(
        user_email=user_email,
        user_id=user_id,
        is_employee=is_employee,
    )
    return {"applications": apps}


@workflow_router.get("/applications/{app_id}")
def get_application_detail(
    app_id: str,
    current_user: Dict[str, Any] = Depends(get_current_user_or_employee),
):
    """Fetch a single application enforcing row-level ownership."""
    user_email, user_id, is_employee = _resolve_rls_identity(current_user)
    try:
        app_doc = database.get_application_for_user(
            application_id=app_id,
            user_email=user_email,
            user_id=user_id,
            is_employee=is_employee,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))

    if app_doc is None:
        raise HTTPException(status_code=404, detail="Application not found.")
    return app_doc


@workflow_router.post("/applications/{app_id}/missing-documents")
def request_missing_documents(
    app_id: str,
    req: MissingDocumentsRequest,
    _employee: Dict[str, Any] = Depends(require_employee),
):
    app_record = database.get_application(app_id)
    if not app_record:
        raise HTTPException(status_code=404, detail="Application not found.")

    updated = database.update_application(
        app_id,
        {"status": "MISSING_DOCUMENTS", "missing_documents": req.missing_documents},
    )

    # Trigger Event 3: Document request email AFTER DB update succeeds
    doc_key = ",".join(sorted(d.strip() for d in req.missing_documents))
    email_res = email_service.send_event_email(
        event_type="missing_documents",
        to_email=updated["customer_email"],
        context={
            "customer_name": updated.get("customer_name", "Customer"),
            "application_id": app_id,
            "missing_documents": req.missing_documents,
        },
        idempotency_key=f"missing_documents:{app_id}:{doc_key}",
    )
    return {"application_id": app_id, "status": updated["status"], "email_notification": email_res}


@workflow_router.patch("/applications/{app_id}/status")
def update_application_status(
    app_id: str,
    req: StatusUpdateRequest,
    _employee: Dict[str, Any] = Depends(require_employee),
):
    new_status = req.status.strip().upper()
    if new_status not in ALLOWED_STATUSES:
        raise HTTPException(status_code=400, detail=f"Status must be one of {sorted(ALLOWED_STATUSES)}")

    app_record = database.get_application(app_id)
    if not app_record:
        raise HTTPException(status_code=404, detail="Application not found.")

    updated = database.update_application(app_id, {"status": new_status})

    # Trigger Event 4: Status change notification AFTER DB update succeeds
    email_res = email_service.send_event_email(
        event_type="status_change",
        to_email=updated["customer_email"],
        context={
            "customer_name": updated.get("customer_name", "Customer"),
            "application_id": app_id,
            "status": new_status,
        },
        idempotency_key=f"status_change:{app_id}:{new_status}",
    )
    return {"application_id": app_id, "status": updated["status"], "email_notification": email_res}


@workflow_router.post("/applications/{app_id}/decision")
def record_final_decision(
    app_id: str,
    req: FinalDecisionRequest,
    _employee: Dict[str, Any] = Depends(require_employee),
):
    final_dec = req.decision.strip().upper()
    if final_dec not in ALLOWED_DECISIONS:
        raise HTTPException(status_code=400, detail=f"Decision must be one of {sorted(ALLOWED_DECISIONS)}")

    app_record = database.get_application(app_id)
    if not app_record:
        raise HTTPException(status_code=404, detail="Application not found.")

    updated = database.update_application(
        app_id,
        {"status": final_dec, "final_decision": final_dec},
    )

    # Trigger Event 5: Final decision notification AFTER DB update succeeds
    email_res = email_service.send_event_email(
        event_type="final_decision",
        to_email=updated["customer_email"],
        context={
            "customer_name": updated.get("customer_name", "Customer"),
            "application_id": app_id,
            "decision": final_dec,
        },
        idempotency_key=f"final_decision:{app_id}:{final_dec}",
    )
    return {
        "application_id": app_id,
        "status": updated["status"],
        "final_decision": updated["final_decision"],
        "email_notification": email_res,
    }


# ---------------------------------------------------------------------------
# Protected Email Status & Dashboard "Send" Endpoint
# ---------------------------------------------------------------------------
@workflow_router.get("/email/status")
def email_config_status():
    """Return safe SMTP readiness metadata without exposing credentials."""
    ok_env, msg = validate_smtp_env()
    return {
        "configured": ok_env,
        "message": msg,
        "smtp_host": os.getenv("SMTP_HOST", config.SMTP_HOST),
        "smtp_port": int(os.getenv("SMTP_PORT", str(config.SMTP_PORT))),
    }


@workflow_router.get("/email/logs")
def list_email_logs(
    limit: int = 50,
    _employee: Dict[str, Any] = Depends(require_employee),
):
    """Return recent email delivery logs (employee-only)."""
    return {"logs": database.get_email_logs(limit=limit)}


@workflow_router.post("/notifications/send")
def send_template_notification(
    req: SendNotificationRequest,
    authorization: Optional[str] = Header(default=None),
    x_employee_key: Optional[str] = Header(default=None),
):
    """Send a template-based workflow notification (used by dashboard Send button).

    Security:
      - Requires employee credentials (employee bearer token or X-Employee-Key) OR
        an authenticated customer token (restricted strictly to their own email).
      - Only allows predefined workflow templates; never arbitrary email relays.
    """
    if req.event_type not in ALLOWED_UI_EVENTS:
        raise HTTPException(status_code=400, detail=f"Unsupported event_type. Allowed: {sorted(ALLOWED_UI_EVENTS)}")

    is_employee = False
    caller_email: Optional[str] = None

    configured_key = os.getenv("EMPLOYEE_API_KEY", config.EMPLOYEE_API_KEY).strip()
    if configured_key and x_employee_key and hmac.compare_digest(x_employee_key, configured_key):
        is_employee = True
    elif authorization and authorization.lower().startswith("bearer "):
        user = _decode_token(authorization.split(" ", 1)[1].strip())
        caller_email = user["sub"]
        is_employee = user.get("role") == "employee"
    else:
        raise HTTPException(status_code=401, detail="Authentication required to send notifications.")

    if is_employee:
        target_email = req.recipient_email
        if req.event_type == "high_risk_review" and not target_email:
            target_email = os.getenv("EMPLOYEE_REVIEW_EMAIL", config.EMPLOYEE_REVIEW_EMAIL).strip()
    else:
        # Customers can never send emails to arbitrary addresses or trigger internal alerts
        if req.event_type in {"missing_documents", "status_change", "final_decision", "high_risk_review", "credit_limit_adjustment"}:
            raise HTTPException(status_code=403, detail="Only employees can send this notification type.")
        target_email = caller_email

    if not target_email:
        raise HTTPException(status_code=400, detail="Recipient email is required.")

    valid, email_or_err = validate_email_address(target_email)
    if not valid:
        raise HTTPException(status_code=400, detail=email_or_err)

    app_id = req.application_id or f"APP-{secrets.token_hex(3).upper()}"
    context = {
        "customer_name": req.customer_name or "Customer",
        "application_id": app_id,
        "status": req.status or "UNDER_REVIEW",
        "decision": req.decision or "APPROVED",
        "missing_documents": req.missing_documents or [],
        "risk_classification": req.risk_classification or "HIGH",
    }

    res = email_service.send_event_email(
        event_type=req.event_type,
        to_email=email_or_err,
        context=context,
        idempotency_key=f"ui:{req.event_type}:{app_id}:{email_or_err}",
    )
    return res
