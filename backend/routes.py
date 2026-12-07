"""API Route definitions for CreditRisk-X FastAPI backend."""
import json
import os
from typing import Any, Dict, List, Literal, Optional, Union
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator

import analytics
import backup
import chatbot
import config
import cost
import database
import decision
import explainability
from model import get_meta, is_model_available
import observability
import optimization
import prediction
import service
from workflows import require_employee, workflow_router

router = APIRouter(prefix="/api", tags=["CreditRisk-X Core API"])
router.include_router(workflow_router)


# ---------------------------------------------------------------------------
# Pydantic Schemas
# ---------------------------------------------------------------------------
class CostCalcRequest(BaseModel):
    fp_count: int = Field(..., ge=0, description="False positive count")
    fn_count: int = Field(..., ge=0, description="False negative count")
    fp_cost: float = Field(config.DEFAULT_FP_COST, ge=0)
    fn_cost: float = Field(config.DEFAULT_FN_COST, ge=0)


class CostCompareRequest(BaseModel):
    baseline_fp: int = Field(..., ge=0)
    baseline_fn: int = Field(..., ge=0)
    optimized_fp: int = Field(..., ge=0)
    optimized_fn: int = Field(..., ge=0)
    fp_cost: float = Field(config.DEFAULT_FP_COST, ge=0)
    fn_cost: float = Field(config.DEFAULT_FN_COST, ge=0)


class ThresholdOptimizeRequest(BaseModel):
    model_name: str = "xgboost"
    fp_cost: float = config.DEFAULT_FP_COST
    fn_cost: float = config.DEFAULT_FN_COST
    min_recall: Optional[float] = None


class ThresholdCompareRequest(BaseModel):
    thresholds: List[float] = Field(default_factory=lambda: [0.16, 0.35, 0.50])
    model_name: str = "xgboost"
    fp_cost: float = config.DEFAULT_FP_COST
    fn_cost: float = config.DEFAULT_FN_COST


class AnalyticsEvaluateRequest(BaseModel):
    y_true: Optional[List[int]] = None
    y_proba: Optional[List[float]] = None


class PortfolioAnalyzeRequest(BaseModel):
    probabilities: List[float] = Field(..., min_length=1)
    threshold: Optional[float] = config.DEFAULT_THRESHOLD


class ExplainRequest(BaseModel):
    features: Dict[str, Any]
    top_n: int = 6
    model_name: str = "xgboost"


class ChatbotRequest(BaseModel):
    message: str


class NTCAssessRequest(BaseModel):
    applicant_name: str = "New Applicant"
    email: Optional[str] = None
    age: int = Field(24, ge=18, le=100)
    employment_type: Literal["salaried", "self_employed", "student"] = "salaried"
    monthly_income: Optional[float] = Field(None, ge=0)
    existing_monthly_debt: Optional[float] = Field(None, ge=0)
    documents_provided: List[str] = Field(default_factory=list)
    extracted_text: Optional[str] = None


class NTCDocFile(BaseModel):
    filename: str
    content_base64: str


class NTCOCRRequest(BaseModel):
    files: List[NTCDocFile]


class PredictBatchRequest(BaseModel):
    records: List[Dict[str, Any]] = Field(..., min_length=1, max_length=10000)
    threshold: Optional[float] = Field(config.DEFAULT_THRESHOLD, ge=0.0, le=1.0)
    source_name: Optional[str] = "uploaded.csv"


class AnalyticsEventRequest(BaseModel):
    event_name: str = Field(..., min_length=1, max_length=64)
    view: Optional[str] = Field(default=None, max_length=64)
    session_id: Optional[str] = Field(default=None, max_length=64)
    user_role: Optional[str] = Field(default=None, max_length=32)
    properties: Dict[str, Any] = Field(default_factory=dict)

    @field_validator("properties")
    @classmethod
    def validate_properties_size(cls, v: Dict[str, Any]) -> Dict[str, Any]:
        if len(json.dumps(v, default=str).encode("utf-8")) > 2048:
            raise ValueError("properties payload exceeds 2048 bytes.")
        return v


class ErrorReportRequest(BaseModel):
    source: str = Field("frontend", min_length=1, max_length=32)
    message: str = Field(..., min_length=1, max_length=500)
    stack: Optional[str] = Field(default=None, max_length=2000)
    path: Optional[str] = Field(default=None, max_length=255)
    error_type: Optional[str] = Field(default="ClientError", max_length=128)
    status_code: Optional[int] = Field(default=None, ge=100, le=599)


# ---------------------------------------------------------------------------
# 1. Health Endpoint
# ---------------------------------------------------------------------------
@router.get("/health")
def health():
    db_connected = False
    try:
        client = database.get_client()
        if client is not None:
            client.ping(reconnect=True)
            db_connected = True
    except Exception:
        db_connected = False

    return {
        "status": "ok",
        "service": "CreditRisk-X Python Core Engine",
        "model_loaded": is_model_available(),
        "model_version": config.MODEL_VERSION,
        "features_expected": 43,
        "mysql_connected": db_connected,
        "default_threshold": config.DEFAULT_THRESHOLD,
    }


# ---------------------------------------------------------------------------
# 2. Prediction Endpoint (supports both full, raw, and wrapped schemas)
# ---------------------------------------------------------------------------
@router.post("/predict", dependencies=[Depends(require_employee)])
def predict_endpoint(payload: Dict[str, Any]):
    if not is_model_available():
        raise HTTPException(status_code=503, detail="ML model artifacts are not available.")

    # Unpack customer features if nested
    customer_data = payload.get("customer", payload.get("features", payload))
    raw_threshold = payload.get("threshold", config.DEFAULT_THRESHOLD)
    try:
        threshold = float(raw_threshold)
    except (TypeError, ValueError):
        raise HTTPException(status_code=422, detail="threshold must be a number between 0 and 1.")
    if not (0.0 <= threshold <= 1.0):
        raise HTTPException(status_code=422, detail="threshold must be between 0.0 and 1.0.")

    try:
        pred_res = prediction.predict_probability(customer_data, model_name=config.PRIMARY_MODEL_NAME)
        prob = pred_res["default_probability"]
        dec_res = decision.make_decision(prob, threshold=threshold)

        # Generate TreeSHAP explanations
        explanation = explainability.explain_prediction(
            features=pred_res["features_df"],
            top_n=6,
            model_name=config.PRIMARY_MODEL_NAME
        )

        response_payload = {
            "default_probability": prob,
            "threshold": dec_res["threshold"],
            "band": dec_res["risk_classification"],
            "risk_classification": dec_res["risk_classification"],
            "decision": dec_res["suggested_action"],
            "suggested_action": dec_res["suggested_action"],
            "review_recommendation": dec_res["review_recommendation"],
            "flagged": dec_res["flagged"],
            "reasons": explanation["top_features"],
            "model": "XGBoost (primary)",
            "model_version": config.MODEL_VERSION,
        }

        # Persist to database if available
        database.save_prediction_record(response_payload)
        cust_email = str(payload.get("email") or customer_data.get("email") or "").strip().lower()
        if cust_email:
            import secrets
            database.save_application(
                {
                    "application_id": f"APP-{secrets.token_hex(3).upper()}",
                    "customer_email": cust_email,
                    "customer_name": str(payload.get("customer_name") or customer_data.get("customer_name") or "Scored Applicant"),
                    "status": "UNDER_REVIEW" if dec_res["flagged"] else "SUBMITTED",
                    "risk_classification": dec_res["risk_classification"],
                    "flagged": dec_res["flagged"],
                    "default_probability": prob,
                    "missing_documents": [],
                    "notes": f"Scored via Single/Quick Assessment ({config.MODEL_VERSION})",
                }
            )
        return response_payload

    except (ValueError, KeyError) as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/predict/raw", dependencies=[Depends(require_employee)])
def predict_raw_endpoint(data: prediction.RawCustomerInput):
    return predict_endpoint({"customer": data.model_dump()})


@router.post("/predict/batch", dependencies=[Depends(require_employee)])
def predict_batch_endpoint(payload: PredictBatchRequest):
    """
    Batch prediction endpoint that separates results into:
      - TABLE 1: PREDICTED DEFAULT (HIGH risk, probability >= threshold)
      - TABLE 2: PREDICTED NON-DEFAULT (LOW / MEDIUM risk)
    """
    if not is_model_available():
        raise HTTPException(status_code=503, detail="ML model artifacts are not available.")

    threshold = config.DEFAULT_THRESHOLD if payload.threshold is None else payload.threshold
    table_predicted_default: List[Dict[str, Any]] = []
    table_predicted_non_default: List[Dict[str, Any]] = []

    probs, errors, imputed_count = prediction.predict_batch_probabilities(
        payload.records, model_name=config.PRIMARY_MODEL_NAME
    )
    skipped_count = sum(1 for p in probs if p is None)

    for idx, rec in enumerate(payload.records):
        prob = probs[idx]
        if prob is None:
            continue

        cust_id = rec.get("customer_id", rec.get("record_id", rec.get("id", f"CUST-{idx+1:04d}")))
        cust_name = rec.get("customer_name", rec.get("name", f"Applicant #{idx+1}"))
        email = rec.get("email", rec.get("email_address", ""))
        app_id = rec.get("application_id", rec.get("app_id", f"APP-{idx+1001}"))

        dec_res = decision.make_decision(prob, threshold=threshold)
        has_valid_email = bool(email and "@" in email and "." in email)
        email_status = "ELIGIBLE" if has_valid_email else "NO_EMAIL"

        item = {
            "customer_id": str(cust_id),
            "customer_name": str(cust_name),
            "email": str(email),
            "application_id": str(app_id),
            "default_probability": prob,
            "risk_classification": dec_res["risk_classification"],
            "suggested_action": dec_res["suggested_action"],
            "review_recommendation": dec_res["review_recommendation"],
            "email_status": email_status,
            "flagged": dec_res["flagged"],
            "features_summary": {
                "limit_bal": rec.get("LIMIT_BAL"),
                "age": rec.get("AGE"),
                "sex": rec.get("SEX"),
                "education": rec.get("EDUCATION"),
                "marriage": rec.get("MARRIAGE"),
                "pay_0": rec.get("PAY_0"),
                "due_date": rec.get("due_date"),
                "due_amount": rec.get("due_amount"),
                "bills": [
                    rec.get("BILL_AMT1", 0),
                    rec.get("BILL_AMT2", 0),
                    rec.get("BILL_AMT3", 0),
                    rec.get("BILL_AMT4", 0),
                    rec.get("BILL_AMT5", 0),
                    rec.get("BILL_AMT6", 0),
                ],
                "payments": [
                    rec.get("PAY_AMT1", 0),
                    rec.get("PAY_AMT2", 0),
                    rec.get("PAY_AMT3", 0),
                    rec.get("PAY_AMT4", 0),
                    rec.get("PAY_AMT5", 0),
                    rec.get("PAY_AMT6", 0),
                ],
                "pay_statuses": [
                    rec.get("PAY_0", 0),
                    rec.get("PAY_2", 0),
                    rec.get("PAY_3", 0),
                    rec.get("PAY_4", 0),
                    rec.get("PAY_5", 0),
                    rec.get("PAY_6", 0),
                ],
            },
        }

        if dec_res["flagged"] or prob >= threshold:
            table_predicted_default.append(item)
        else:
            table_predicted_non_default.append(item)

    batch_id = database.save_prediction_batch(
        table_predicted_default + table_predicted_non_default,
        source_name=payload.source_name or "uploaded.csv",
    )

    return {
        "batch_id": batch_id,
        "threshold": threshold,
        "total_processed": len(payload.records),
        "skipped_count": skipped_count,
        "imputed_count": imputed_count,
        "errors": errors,
        "predicted_default_count": len(table_predicted_default),
        "predicted_non_default_count": len(table_predicted_non_default),
        "table_predicted_default": table_predicted_default,
        "table_predicted_non_default": table_predicted_non_default,
    }


@router.get("/predict/batch/latest", dependencies=[Depends(require_employee)])
def get_latest_batch_endpoint():
    return database.get_latest_prediction_batch()


@router.delete("/predict/batch/latest", dependencies=[Depends(require_employee)])
def clear_latest_batch_endpoint():
    database.clear_prediction_batches()
    return {"cleared": True}


# ---------------------------------------------------------------------------
# 3. Cost Engine Endpoints
# ---------------------------------------------------------------------------
@router.post("/cost/calculate")
def cost_calculate(req: CostCalcRequest):
    return cost.compute_classification_cost(
        fp_count=req.fp_count,
        fn_count=req.fn_count,
        fp_cost=req.fp_cost,
        fn_cost=req.fn_cost,
    )


@router.post("/cost/compare")
def cost_compare(req: CostCompareRequest):
    return cost.compare_policy_costs(
        baseline_fp=req.baseline_fp,
        baseline_fn=req.baseline_fn,
        optimized_fp=req.optimized_fp,
        optimized_fn=req.optimized_fn,
        fp_cost=req.fp_cost,
        fn_cost=req.fn_cost,
    )


# ---------------------------------------------------------------------------
# 4. Threshold Optimization Endpoints
# ---------------------------------------------------------------------------
@router.post("/threshold/optimize")
def threshold_optimize(req: ThresholdOptimizeRequest):
    try:
        return optimization.optimize_threshold(
            model_name=req.model_name,
            fp_cost=req.fp_cost,
            fn_cost=req.fn_cost,
            min_recall=req.min_recall,
        )
    except (ValueError, KeyError) as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/threshold/compare")
def threshold_compare(req: ThresholdCompareRequest):
    try:
        return optimization.compare_thresholds(
            thresholds=req.thresholds,
            model_name=req.model_name,
            fp_cost=req.fp_cost,
            fn_cost=req.fn_cost,
        )
    except (ValueError, KeyError) as e:
        raise HTTPException(status_code=400, detail=str(e))


# ---------------------------------------------------------------------------
# 5. Explainability Endpoints
# ---------------------------------------------------------------------------
@router.post("/explain")
def explain_endpoint(req: ExplainRequest):
    try:
        return explainability.explain_prediction(
            features=req.features,
            top_n=req.top_n,
            model_name=req.model_name,
        )
    except (ValueError, KeyError) as e:
        raise HTTPException(status_code=400, detail=str(e))


# ---------------------------------------------------------------------------
# 6. Analytics Endpoints
# ---------------------------------------------------------------------------
@router.post("/analytics/evaluate")
def analytics_evaluate(req: AnalyticsEvaluateRequest):
    try:
        if req.y_true is not None and req.y_proba is not None:
            return analytics.evaluate_model_performance(req.y_true, req.y_proba)
        # Default to pre-computed test set metrics
        return analytics.get_stored_test_metrics()
    except (ValueError, KeyError) as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/analytics/portfolio")
def analytics_portfolio(req: PortfolioAnalyzeRequest):
    try:
        return analytics.analyze_portfolio(req.probabilities, req.threshold)
    except (ValueError, KeyError) as e:
        raise HTTPException(status_code=400, detail=str(e))


# ---------------------------------------------------------------------------
# 7. Chatbot Endpoint
# ---------------------------------------------------------------------------
@router.post("/chatbot")
def chatbot_endpoint(req: ChatbotRequest):
    return chatbot.answer_query(req.message)


# ---------------------------------------------------------------------------
# 8. Dashboard Compatibility Routes (matches original app.js expectations)
# ---------------------------------------------------------------------------
def _parse_costs(cost_fn: float, cost_fp: float, cost_tp: float, cost_tn: float) -> Dict[str, float]:
    return {"fn": cost_fn, "fp": cost_fp, "tp": cost_tp, "tn": cost_tn}


@router.get("/models/comparison")
def models_comparison(
    cost_fn: float = Query(config.DEFAULT_FN_COST, ge=0),
    cost_fp: float = Query(config.DEFAULT_FP_COST, ge=0),
    cost_tp: float = Query(0.0, ge=0),
    cost_tn: float = Query(0.0, ge=0),
):
    costs = _parse_costs(cost_fn, cost_fp, cost_tp, cost_tn)
    return service.comparison(costs)


@router.get("/cost-curves")
def cost_curves(
    cost_fn: float = Query(config.DEFAULT_FN_COST, ge=0),
    cost_fp: float = Query(config.DEFAULT_FP_COST, ge=0),
    cost_tp: float = Query(0.0, ge=0),
    cost_tn: float = Query(0.0, ge=0),
):
    costs = _parse_costs(cost_fn, cost_fp, cost_tp, cost_tn)
    return service.cost_curves(costs)


@router.get("/pr-curves")
def pr_curves():
    return service.pr_curves()


@router.get("/rules")
def rules():
    return service.rules()


@router.get("/sample/{kind}")
def sample(kind: str):
    row = service.sample_customer(kind)
    if row is None:
        raise HTTPException(status_code=404, detail="Sample not found. Must be low, medium, or high.")
    return row


@router.get("/demo-applicants", dependencies=[Depends(require_employee)])
def demo_applicants(limit: int = Query(5, ge=1, le=15)):
    """Return a small set of real sample applicants from data/sample_applications_with_emails.csv scored by XGBoost."""
    import csv
    csv_path = config.DATA_DIR / "sample_applications_with_emails.csv"
    if not csv_path.is_file():
        return {"records": []}

    records: List[Dict[str, Any]] = []
    with csv_path.open("r", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for idx, row in enumerate(reader):
            if idx >= limit:
                break
            parsed: Dict[str, Any] = {}
            for k, v in row.items():
                if k in ("record_id", "customer_name", "email", "application_id", "due_date"):
                    parsed[k] = v
                else:
                    try:
                        parsed[k] = float(v) if "." in str(v) else int(v)
                    except (TypeError, ValueError):
                        parsed[k] = v
            records.append(parsed)

    if not records or not is_model_available():
        return {"records": records}

    scored = predict_batch_endpoint(PredictBatchRequest(records=records, threshold=config.DEFAULT_THRESHOLD))
    combined = scored["table_predicted_default"] + scored["table_predicted_non_default"]
    return {"records": combined, "threshold": scored["threshold"]}


_ocr_engine = None


def _get_ocr_engine():
    global _ocr_engine
    if _ocr_engine is None:
        from rapidocr_onnxruntime import RapidOCR
        _ocr_engine = RapidOCR()
    return _ocr_engine


def _extract_income_debt(text: str):
    import re
    income = None
    debt = None

    # Prefer explicit monthly income/salary first so annual/CTC figures aren't misread as monthly.
    m_monthly = re.search(
        r"(?:monthly\s*(?:gross\s+|net\s+)?(?:income|salary|pay)|net\s*pay)(?!\s*tax)\s*[:=\-]?\s*(?:rs\.?|inr|₹|\$)?\s*(\d[\d,]*(?:\.\d+)?)",
        text, re.I,
    )
    if m_monthly:
        income = float(m_monthly.group(1).replace(",", ""))
    else:
        m_inc = re.search(
            r"((?:(?:annual|yearly|gross|net)\s+)*(?:income|salary|ctc)(?:\s*(?:per\s*annum|p\.?a\.?))?)(?!\s*tax)\s*[:=\-]?\s*(?:rs\.?|inr|₹|\$)?\s*(\d[\d,]*(?:\.\d+)?)",
            text, re.I,
        )
        if m_inc:
            label = m_inc.group(1).lower()
            val = float(m_inc.group(2).replace(",", ""))
            if any(k in label for k in ("annual", "yearly", "per annum", "p.a", "ctc")):
                val = round(val / 12.0, 2)
            income = val

    m_debt = re.search(
        r"(?:existing\s*(?:monthly\s*)?(?:em[il1]|debt)|em[il1]|debt|loan(?!\s*(?:account|id|no|number))|obligation)\s*[:=\-]?\s*(?:rs\.?|inr|₹|\$)?\s*(\d[\d,]*(?:\.\d+)?)",
        text, re.I,
    )
    if m_debt:
        debt = float(m_debt.group(1).replace(",", ""))
    return income, debt


MAX_OCR_BYTES = 5 * 1024 * 1024  # 5 MB per uploaded file


@router.post("/ntc/ocr", dependencies=[Depends(require_employee)])
def ntc_ocr(req: NTCOCRRequest):
    """Extract text and Income/EMI fields from uploaded PDF, image, or text documents."""
    import base64
    import binascii
    import io
    import numpy as np
    from PIL import Image

    Image.MAX_IMAGE_PIXELS = 25_000_000

    all_texts: List[str] = []
    for f in req.files[:5]:
        b64 = f.content_base64.split(",", 1)[-1].strip()
        if len(b64) > int(MAX_OCR_BYTES * 1.4):
            raise HTTPException(status_code=413, detail=f"File '{f.filename}' exceeds 5 MB limit.")
        try:
            raw = base64.b64decode(b64, validate=True)
        except (binascii.Error, ValueError):
            raise HTTPException(status_code=400, detail=f"Invalid base64 encoding for '{f.filename}'.")
        if len(raw) > MAX_OCR_BYTES:
            raise HTTPException(status_code=413, detail=f"File '{f.filename}' exceeds 5 MB limit.")

        ext = f.filename.lower().rsplit(".", 1)[-1] if "." in f.filename else ""

        if ext in ("txt", "csv"):
            all_texts.append(raw.decode("utf-8", errors="replace"))
        elif ext == "pdf":
            import pymupdf
            try:
                doc = pymupdf.open(stream=raw, filetype="pdf")
            except Exception:
                raise HTTPException(status_code=400, detail=f"Invalid or corrupted PDF '{f.filename}'.")
            pdf_text = "\n".join(page.get_text() for page in doc[:5]).strip()
            if len(pdf_text) >= 15:
                all_texts.append(pdf_text)
            else:
                ocr = _get_ocr_engine()
                for page in doc[:3]:
                    pix = page.get_pixmap(dpi=180)
                    img = np.array(Image.open(io.BytesIO(pix.tobytes("png"))).convert("RGB"))
                    res, _ = ocr(img)
                    if res:
                        all_texts.append("\n".join(line[1] for line in res))
        elif ext in ("png", "jpg", "jpeg", "webp", "bmp"):
            try:
                img = np.array(Image.open(io.BytesIO(raw)).convert("RGB"))
            except Exception:
                raise HTTPException(status_code=400, detail=f"Invalid or corrupted image '{f.filename}'.")
            ocr = _get_ocr_engine()
            res, _ = ocr(img)
            if res:
                all_texts.append("\n".join(line[1] for line in res))
        else:
            raise HTTPException(status_code=400, detail=f"Unsupported file type for '{f.filename}'.")

    combined = "\n".join(t for t in all_texts if t.strip()).strip()
    income, debt = _extract_income_debt(combined) if combined else (None, None)
    return {
        "extracted_text": combined,
        "monthly_income": income,
        "existing_monthly_debt": debt,
        "engine": "pymupdf+rapidocr",
    }


_NTC_MODEL = None
_NTC_META: Dict[str, Any] = {}


def _get_ntc_model():
    global _NTC_MODEL, _NTC_META
    if _NTC_MODEL is None:
        import json
        import joblib

        model_path = config.ARTIFACT_DIR / "ntc_model.joblib"
        meta_path = config.ARTIFACT_DIR / "ntc_meta.json"
        if model_path.exists():
            _NTC_MODEL = joblib.load(model_path)
        if meta_path.exists():
            _NTC_META = json.loads(meta_path.read_text(encoding="utf-8"))
    return _NTC_MODEL, _NTC_META


@router.post("/ntc/assess", dependencies=[Depends(require_employee)])
def ntc_assess(req: NTCAssessRequest):
    """Assess a New-to-Credit (first-time card) applicant using the trained NTC XGBoost model and document text."""
    import re
    import numpy as np

    income = req.monthly_income
    debt = req.existing_monthly_debt
    text = req.extracted_text or ""

    if text and (income is None or debt is None):
        ext_inc, ext_debt = _extract_income_debt(text)
        if income is None:
            income = ext_inc
        if debt is None:
            debt = ext_debt
#ntc logic 
    if income is None or income <= 0:
        raise HTTPException(status_code=400, detail="Monthly income was not entered (or could not be extracted).")
    if debt is None:
        raise HTTPException(status_code=400, detail="Existing monthly debt / EMI was not entered (enter 0 if none).")

    dti = debt / income
    disposable = max(0.0, income - debt)
    emp_factor = 1.0 if req.employment_type == "salaried" else (0.85 if req.employment_type == "self_employed" else 0.5)
    emp_code = 2 if req.employment_type == "salaried" else (1 if req.employment_type == "self_employed" else 0)
    docs_count = len(req.documents_provided)

    ntc_model, ntc_meta = _get_ntc_model()
    if ntc_model is not None:
        X = np.array([[float(req.age), float(emp_code), float(income), float(debt), float(dti), float(disposable), float(docs_count)]])
        default_prob = float(ntc_model.predict_proba(X)[0][1])
    else:
        default_prob = min(0.95, max(0.05, 0.15 + dti * 0.65 - docs_count * 0.03))

    if default_prob >= 0.45 or dti > 0.50 or disposable < 8000:
        risk = "HIGH"
        starter_limit = 10000
        action = "High predicted default risk / DTI for a first-time borrower. Recommend Secured Card only (₹ 10,000 limit) or Decline."
    elif default_prob >= 0.25 or dti > 0.30:
        risk = "MEDIUM"
        starter_limit = int(min(50000, max(15000, round((disposable * 1.2 * emp_factor) / 1000) * 1000)))
        action = "Moderate NTC risk profile. Approve with conservative New-to-Credit starter limit and review after 6 months of on-time payments."
    else:
        risk = "LOW"
        starter_limit = int(min(75000, max(20000, round((disposable * 1.8 * emp_factor) / 1000) * 1000)))
        action = "Healthy NTC ML & cash-flow profile. Approve with initial New-to-Credit starter limit; eligible for limit upgrade after 6 months."

    names_lower = " ".join(d.lower() for d in req.documents_provided)
    missing_docs: List[str] = []
    if not any(k in names_lower for k in ("pan", "aadhaar", "aadhar", "id", "passport", "driver", "licen", "voter")):
        missing_docs.append("Identity Proof (PAN/Aadhaar)")
    if not any(k in names_lower for k in ("payslip", "salary", "itr", "income")):
        missing_docs.append("Income Proof (Payslip / ITR)")
    if not any(k in names_lower for k in ("bank", "statement")):
        missing_docs.append("6-Month Bank Statement")

    import secrets
    app_id = f"NTC-{secrets.token_hex(3).upper()}"
    database.save_application(
        {
            "application_id": app_id,
            "customer_email": (req.email or "").strip().lower(),
            "customer_name": req.applicant_name or "New Applicant",
            "status": "UNDER_REVIEW" if risk == "HIGH" else "SUBMITTED",
            "risk_classification": risk,
            "flagged": risk == "HIGH",
            "default_probability": round(default_prob, 4),
            "missing_documents": missing_docs,
            "notes": f"NTC Random Forest Synthetic Demo (Starter limit: Rs {starter_limit})",
        }
    )

    return {
        "application_id": app_id,
        "applicant_type": "NEW_TO_CREDIT",
        "applicant_name": req.applicant_name,
        "email": req.email,
        "monthly_income": income,
        "existing_monthly_debt": debt,
        "disposable_income": round(disposable, 2),
        "dti_pct": round(dti * 100, 1),
        "default_probability": round(default_prob, 4),
        "ntc_model_used": ntc_meta.get("model_name", "ntc_random_forest_synthetic_demo_v1.0") if ntc_model is not None else "heuristic_fallback",
        "ntc_model_roc_auc": ntc_meta.get("roc_auc"),
        "ntc_is_synthetic_demo": bool(ntc_meta.get("is_synthetic_demo", True)),
        "risk_classification": risk,
        "starter_credit_limit": starter_limit,
        "recommended_action": action,
        "documents_count": docs_count,
        "missing_documents": missing_docs,
    }


# ---------------------------------------------------------------------------
# 9. Public Config, Product Analytics, Error Tracking & Admin Backups
# ---------------------------------------------------------------------------
@router.get("/config/public")
def get_public_config():
    """Return safe, non-secret public runtime configuration for the frontend."""
    return {
        "app_env": os.getenv("APP_ENV", config.APP_ENV),
        "analytics_enabled": True,
        "ga_measurement_id": os.getenv("GA_MEASUREMENT_ID", config.GA_MEASUREMENT_ID),
    }


@router.post("/analytics/events", status_code=202)
def record_analytics_event(req: AnalyticsEventRequest):
    """Ingest a bounded, sanitized UI product analytics event."""
    observability.track_analytics_event(
        event_name=req.event_name,
        view=req.view,
        properties=req.properties,
        session_id=req.session_id,
        user_role=req.user_role,
    )
    return {"accepted": True}


@router.get("/analytics/summary", dependencies=[Depends(require_employee)])
def get_analytics_summary_endpoint(limit: int = Query(100, ge=1, le=500)):
    """Return product analytics summary for employees."""
    return database.get_analytics_summary(limit=limit)


@router.post("/errors/report", status_code=202)
def report_client_error(req: ErrorReportRequest):
    """Record a sanitized client-side error report."""
    error_id = observability.capture_frontend_error(req.model_dump())
    return {"recorded": True, "error_id": error_id}


@router.get("/errors/recent", dependencies=[Depends(require_employee)])
def get_recent_errors_endpoint(limit: int = Query(50, ge=1, le=500)):
    """Return recent captured backend and frontend errors for employees."""
    return {"errors": database.get_recent_error_events(limit=limit)}


@router.post("/admin/backup", dependencies=[Depends(require_employee)])
def trigger_database_backup():
    """Create a gzipped JSON database snapshot with SHA-256 checksum."""
    return backup.create_backup()


@router.get("/admin/backups", dependencies=[Depends(require_employee)])
def list_database_backups():
    """List available database backup snapshots."""
    return {"backups": backup.list_backups()}
