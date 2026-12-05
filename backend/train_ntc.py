"""Train a separate Random Forest model for New-to-Credit (First-Time) Applicants.

Generates data/ntc_training_data.csv from realistic banking/NTC parameters
(age, employment_type, monthly_income, existing_monthly_debt, dti_ratio,
disposable_income, docs_verified_count) and saves:
  - backend/artifacts/ntc_model.joblib
  - backend/artifacts/ntc_meta.json
"""
import json
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import RandomForestClassifier
from sklearn.metrics import average_precision_score, roc_auc_score
from sklearn.model_selection import train_test_split

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_PATH = ROOT_DIR / "data" / "ntc_training_data.csv"
ARTIFACT_DIR = Path(__file__).resolve().parent / "artifacts"

NTC_FEATURES = [
    "age",
    "employment_code",      # 0=student, 1=self_employed, 2=salaried
    "monthly_income",
    "existing_monthly_debt",
    "dti_ratio",
    "disposable_income",
    "docs_verified_count",
]


def generate_ntc_dataset(n_rows: int = 5000, seed: int = 42) -> pd.DataFrame:
    rng = np.random.default_rng(seed)

    age = rng.integers(18, 61, size=n_rows)
    employment_code = rng.choice([0, 1, 2], size=n_rows, p=[0.15, 0.30, 0.55])

    base_income = np.where(
        employment_code == 2,
        rng.lognormal(mean=10.65, sigma=0.45, size=n_rows),
        np.where(
            employment_code == 1,
            rng.lognormal(mean=10.50, sigma=0.55, size=n_rows),
            rng.uniform(8000, 28000, size=n_rows),
        ),
    )
    monthly_income = np.clip(np.round(base_income, -2), 8000, 300000)

    dti_raw = rng.beta(a=1.8, b=4.2, size=n_rows) * 0.85
    existing_monthly_debt = np.round(monthly_income * dti_raw, -2)
    dti_ratio = np.round(existing_monthly_debt / np.maximum(monthly_income, 1.0), 4)
    disposable_income = np.maximum(0.0, monthly_income - existing_monthly_debt)
    docs_verified_count = rng.choice([0, 1, 2, 3], size=n_rows, p=[0.10, 0.22, 0.33, 0.35])

    # Ground-truth risk logit based on banking NTC underwriting rules
    logit = (
        -2.1
        + 4.2 * np.clip(dti_ratio - 0.25, 0, 1)
        + 1.3 * (disposable_income < 10000).astype(float)
        + 0.7 * (employment_code == 0).astype(float)
        + 0.3 * (employment_code == 1).astype(float)
        - 0.35 * docs_verified_count
        + 0.4 * (age < 22).astype(float)
        + rng.normal(0, 0.35, size=n_rows)
    )
    prob_true = 1.0 / (1.0 + np.exp(-logit))
    default_risk = (rng.uniform(0, 1, size=n_rows) < prob_true).astype(int)

    df = pd.DataFrame(
        {
            "age": age,
            "employment_code": employment_code,
            "monthly_income": monthly_income,
            "existing_monthly_debt": existing_monthly_debt,
            "dti_ratio": dti_ratio,
            "disposable_income": disposable_income,
            "docs_verified_count": docs_verified_count,
            "default_risk": default_risk,
        }
    )
    DATA_PATH.parent.mkdir(parents=True, exist_ok=True)
    df.to_csv(DATA_PATH, index=False)
    return df


def train_ntc_model() -> dict:
    df = generate_ntc_dataset()
    X = df[NTC_FEATURES]
    y = df["default_risk"].to_numpy()

    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size=0.2, random_state=42, stratify=y
    )

    clf = RandomForestClassifier(
        n_estimators=250,
        max_depth=8,
        min_samples_leaf=8,
        random_state=42,
        n_jobs=-1,
    )
    clf.fit(X_train, y_train)

    y_prob = clf.predict_proba(X_test)[:, 1]
    roc_auc = round(float(roc_auc_score(y_test, y_prob)), 4)
    pr_auc = round(float(average_precision_score(y_test, y_prob)), 4)

    ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
    joblib.dump(clf, ARTIFACT_DIR / "ntc_model.joblib")
    meta = {
        "model_name": "ntc_random_forest_synthetic_demo_v1.0",
        "is_synthetic_demo": True,
        "features": NTC_FEATURES,
        "dataset_rows": len(df),
        "default_rate": round(float(y.mean()), 4),
        "roc_auc": roc_auc,
        "pr_auc": pr_auc,
    }
    (ARTIFACT_DIR / "ntc_meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(f"Trained NTC Random Forest (synthetic demo) model -> ROC-AUC={roc_auc}, PR-AUC={pr_auc}, rows={len(df)}")
    return meta


if __name__ == "__main__":
    train_ntc_model()
