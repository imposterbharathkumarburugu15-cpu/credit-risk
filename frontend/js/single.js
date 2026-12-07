// ---------- Single Applicant Assessment ----------
function renderSingleEmptyState() {//empty applicant dashboard 
  state.currentSingleApp = null;
  setGauge("single-gauge-arc", "single-score", 300, "single-gauge-dot");
  const scoreEl = document.getElementById("single-score");
  if (scoreEl) scoreEl.textContent = "--";

  const badge = document.getElementById("single-credit-badge");
  if (badge) {
    badge.className = "pill muted";
    badge.textContent = "No Applicant Loaded";
  }

  ["sd-email", "sd-name", "sd-age", "sd-edu", "sd-limit",
    "single-elig-amount", "single-elig-tenure",
    "si-avg-pay", "si-total-paid", "si-std", "sr-approval-prob"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.textContent = "--";
  });

  const onTimeEl = document.getElementById("si-ontime");
  if (onTimeEl) { onTimeEl.className = "pill muted"; onTimeEl.textContent = "--"; }
  const dueEl = document.getElementById("si-total-due");
  if (dueEl) { dueEl.className = "pill muted"; dueEl.textContent = "--"; }
  const riskPill = document.getElementById("sr-risk-pill");
  if (riskPill) { riskPill.className = "pill muted"; riskPill.textContent = "--"; }
  const utilBadge = document.getElementById("single-util-badge");
  if (utilBadge) utilBadge.textContent = "0.0% Latest";
  const limitNoteEl = document.getElementById("single-limit-note");
  if (limitNoteEl) limitNoteEl.textContent = "Load a sample applicant or enter risk inputs below to score.";

  const recEl = document.getElementById("sr-recommendation");
  if (recEl) {
    recEl.innerHTML = renderEmptyState({
      title: "No applicant assessed yet",
      message: isEmployeeSession()
        ? "Search by applicant email, load a Low/Medium/High risk sample, or score custom inputs below."
        : "Sign in as an employee to score applicants and view TreeSHAP explanations.",
      actionLabel: isEmployeeSession() ? "Load Low Risk Sample" : "Sign In as Employee",
      actionAttr: isEmployeeSession() ? 'data-empty-sample="low"' : 'data-open-auth="employee"',
    });
  }
  const shapEl = document.getElementById("sr-shap-reasons");
  if (shapEl) shapEl.innerHTML = "";

  const histBody = document.querySelector("#single-history-table tbody");
  if (histBody) {
    histBody.innerHTML = `<tr><td colspan="5">${renderEmptyState({
      title: "No payment history loaded",
      message: "Past 6-month billing and repayment records appear here after scoring an applicant.",
    })}</td></tr>`;
  }

  if (state.charts.single) { state.charts.single.destroy(); state.charts.single = null; }
  if (state.charts.singleUtil) { state.charts.singleUtil.destroy(); state.charts.singleUtil = null; }

  populateRaw23AndRender46({
    limit_bal: 50000,
    age: 30,
    sex: 2,
    education: 2,
    marriage: 1,
    email: "",
    score: "--",
    bills: [15000, 14000, 14000, 14000, 14000, 14000],
    payments: [3000, 3000, 3000, 3000, 3000, 3000],
    pay_statuses: [-1, -1, -1, -1, -1, -1],
  });
}

async function loadSingleById(idOrKind) {
  const inputEl = document.getElementById("single-id-input");
  const query = String(idOrKind || "").trim();
  if (inputEl) clearFieldError(inputEl);
  if (!query) {
    if (inputEl) setFieldError(inputEl, "Enter an applicant email, ID, or choose a Low/Medium/High sample.");
    return;
  }

  let app = state.applicants.find(
    (a) =>
      (a.email && a.email.toLowerCase() === query.toLowerCase()) ||
      a.customer_id.toLowerCase() === query.toLowerCase()
  );

  let reasons = [];
  if (app) {
    const hasAll6 = (arr) =>
      Array.isArray(arr) &&
      arr.length === 6 &&
      arr.every((v) => v != null && v !== "" && Number.isFinite(Number(v)));
    if (
      !(app.limit_bal > 0) ||
      !(app.age >= 18) ||
      app.sex == null ||
      app.education == null ||
      app.marriage == null ||
      !hasAll6(app.bills) ||
      !hasAll6(app.payments) ||
      !hasAll6(app.pay_statuses)
    ) {
      showToast("Incomplete applicant record: required fields were not entered.", "error");
      return;
    }

    if (!isEmployeeSession()) {
      showToast("Employee sign-in required to run live ML scoring.", "error");
      return;
    }

    // Score via /api/predict to get real TreeSHAP reasons
    try {
      const payload = {
        LIMIT_BAL: Number(app.limit_bal),
        SEX: Number(app.sex),
        EDUCATION: Number(app.education),
        MARRIAGE: Number(app.marriage),
        AGE: Number(app.age),
        PAY_0: Number(app.pay_statuses[0]),
        PAY_2: Number(app.pay_statuses[1]),
        PAY_3: Number(app.pay_statuses[2]),
        PAY_4: Number(app.pay_statuses[3]),
        PAY_5: Number(app.pay_statuses[4]),
        PAY_6: Number(app.pay_statuses[5]),
        BILL_AMT1: Number(app.bills[0]),
        BILL_AMT2: Number(app.bills[1]),
        BILL_AMT3: Number(app.bills[2]),
        BILL_AMT4: Number(app.bills[3]),
        BILL_AMT5: Number(app.bills[4]),
        BILL_AMT6: Number(app.bills[5]),
        PAY_AMT1: Number(app.payments[0]),
        PAY_AMT2: Number(app.payments[1]),
        PAY_AMT3: Number(app.payments[2]),
        PAY_AMT4: Number(app.payments[3]),
        PAY_AMT5: Number(app.payments[4]),
        PAY_AMT6: Number(app.payments[5]),
      };
      const pred = await apiPost("/predict", payload);
      hideErrorBanner();
      reasons = pred.reasons || [];
      app.default_probability = pred.default_probability;
      app.score = probToScore(pred.default_probability);
      app.risk_classification = pred.risk_classification;
      app.flagged = Boolean(pred.flagged);
      app.suggested_action = pred.suggested_action;
    } catch (err) {
      const msg = friendlyError(err);
      showToast(msg, "error");
      if (err.status >= 500 || err.name === "TypeError") showErrorBanner(msg);
      return;
    }
  } else if (["low", "medium", "high"].includes(query.toLowerCase())) {
    const kind = query.toLowerCase();
    if (!isEmployeeSession()) {
      showToast("Please sign in as an Employee to score sample applicants.", "error");
      if (typeof openAuthModal === "function") openAuthModal("employee");
      return;
    }
    try {
      const raw = await apiGet(`/sample/${kind}`);
      const pred = await apiPost("/predict", raw);
      hideErrorBanner();
      reasons = pred.reasons || [];
      app = normalizeApplicant({
        customer_id: query.toUpperCase(),
        customer_name: `${kind.charAt(0).toUpperCase() + kind.slice(1)} Risk Sample`,
        email: "",
        default_probability: pred.default_probability,
        risk_classification: pred.risk_classification,
        suggested_action: pred.suggested_action,
        flagged: pred.flagged,
        features_summary: {
          limit_bal: raw.LIMIT_BAL,
          age: raw.AGE,
          sex: raw.SEX,
          education: raw.EDUCATION,
          marriage: raw.MARRIAGE,
          bills: [raw.BILL_AMT1, raw.BILL_AMT2, raw.BILL_AMT3, raw.BILL_AMT4, raw.BILL_AMT5, raw.BILL_AMT6],
          payments: [raw.PAY_AMT1, raw.PAY_AMT2, raw.PAY_AMT3, raw.PAY_AMT4, raw.PAY_AMT5, raw.PAY_AMT6],
          pay_statuses: [raw.PAY_0, raw.PAY_2, raw.PAY_3, raw.PAY_4, raw.PAY_5, raw.PAY_6],
        },
      });
    } catch (err) {
      const msg = friendlyError(err);
      showToast(msg, "error");
      if (err.status >= 500 || err.name === "TypeError") showErrorBanner(msg);
      return;
    }
  } else {
    const notFoundMsg = `Applicant "${query}" was not found. Enter a loaded email/ID or click Low, Medium, or High.`;
    if (inputEl) setFieldError(inputEl, notFoundMsg);
    showToast(notFoundMsg, "error");
    return;
  }

  renderSingleApplicant(app, reasons);
  trackEvent("single_applicant_loaded", { risk: app.risk_classification });
}

function renderSingleApplicant(app, reasons = []) {
  setGauge("single-gauge-arc", "single-score", app.score, "single-gauge-dot");
  const badge = document.getElementById("single-credit-badge");
  if (app.score >= 700) {
    badge.className = "pill green";
    badge.textContent = "Good Credit";
  } else if (app.score >= 560) {
    badge.className = "pill amber";
    badge.textContent = "Fair Credit";
  } else {
    badge.className = "pill red";
    badge.textContent = "High Risk";
  }

  state.currentSingleApp = app;
  document.getElementById("sd-email").textContent = app.email || "Not provided";
  document.getElementById("sd-name").textContent = app.customer_name;
  document.getElementById("sd-age").textContent = app.age ? `${app.age} Years` : "--";
  document.getElementById("sd-edu").textContent = EDU_LABELS[app.education] || "Not specified";
  document.getElementById("sd-limit").textContent = fmtINR(app.limit_bal);

  const approvalProb = Math.max(0, 1 - app.default_probability);
  const currentLimit = Number(app.limit_bal || 0);
  let recLimit = currentLimit;
  let limitLabel = "Eligible Credit Limit";
  let payLabel = "Recommended Tenure";
  let payValue = "60 Months";
  let limitNote = "Strong credit score — eligible for full limit or expansion.";
// caluclation of credit limit decreases 
  if (app.risk_classification === "HIGH" || app.score < 560) {
    recLimit = Math.round(currentLimit * 0.5);
    const reducedEmi = app.due_amount > 0 ? Math.max(1000, Math.round(app.due_amount / 6)) : 0;
    limitLabel = "Reduced Credit Limit (-50%)";
    payLabel = "Reduced Monthly Payment";
    payValue = reducedEmi > 0 ? `${fmtINR(reducedEmi)} / mo` : "₹ 0 (No Due)";
    limitNote = `Low credit score (${app.score}/900): reduce credit limit from ${fmtINR(currentLimit)} to ${fmtINR(recLimit)} and lower monthly payment to prevent next-cycle default.`;
  } else if (app.risk_classification === "MEDIUM" || app.score < 700) {
    recLimit = Math.round(currentLimit * 0.8);
    const reducedEmi = app.due_amount > 0 ? Math.max(1500, Math.round(app.due_amount / 4)) : 0;
    limitLabel = "Capped Credit Limit (-20%)";
    payLabel = "Adjusted Monthly Payment";
    payValue = reducedEmi > 0 ? `${fmtINR(reducedEmi)} / mo` : "₹ 0 (No Due)";
    limitNote = `Moderate risk (${app.score}/900): cap credit limit at ${fmtINR(recLimit)} and monitor monthly payments.`;
  } else {
    recLimit = Math.round(currentLimit * (0.8 + approvalProb * 0.4));
  }

  document.getElementById("single-elig-label").textContent = limitLabel;
  document.getElementById("single-pay-label").textContent = payLabel;
  document.getElementById("single-elig-amount").textContent = fmtINR(recLimit);
  document.getElementById("single-elig-tenure").textContent = payValue;
  document.getElementById("single-limit-note").textContent = limitNote;

  const pays = app.payments.map((x) => Number(x || 0));
  const bills = app.bills.map((x) => Math.max(0, Number(x || 0)));
  const totalPaid = pays.reduce((a, b) => a + b, 0);
  const avgPay = totalPaid / (pays.length || 1);
  const variance = pays.reduce((acc, p) => acc + Math.pow(p - avgPay, 2), 0) / (pays.length || 1);
  const stdDev = Math.sqrt(variance);
  const onTimeCount = app.pay_statuses.filter((s) => Number(s) <= 0).length;
  const onTimePct = ((onTimeCount / (app.pay_statuses.length || 1)) * 100).toFixed(1) + "%";

  document.getElementById("si-avg-pay").textContent = fmtINR(avgPay);
  const ontimeEl = document.getElementById("si-ontime");
  ontimeEl.className = "pill green";
  ontimeEl.textContent = onTimePct;
  document.getElementById("si-total-paid").textContent = fmtINR(totalPaid);
  const dueEl = document.getElementById("si-total-due");
  dueEl.className = "pill red";
  dueEl.textContent = fmtINR(app.due_amount);
  document.getElementById("si-std").textContent = fmtINR(stdDev);

  // Past Payments History table
  const histBody = document.querySelector("#single-history-table tbody");
  histBody.innerHTML = MONTHS_6.map((m, i) => {
    const code = Number(app.pay_statuses[i] ?? 0);
    const paid = code <= 0;
    return `<tr>
      <td>${m}</td>
      <td>${fmtINR(bills[i])}</td>
      <td>${fmtINR(pays[i])}</td>
      <td>${code}</td>
      <td><span class="pill ${paid ? "green" : "red"}">${paid ? "Paid / Current" : `${code}M Late`}</span></td>
    </tr>`;
  }).join("");

  // Risk & Recommendation
  const riskPill = document.getElementById("sr-risk-pill");
  riskPill.className = `pill ${riskPillClass(app.risk_classification)}`;
  riskPill.textContent = `${app.risk_classification} Risk`;
  document.getElementById("sr-approval-prob").textContent = `${(approvalProb * 100).toFixed(0)}%`;
  document.getElementById("sr-recommendation").textContent =
    app.suggested_action || `Predicted default probability is ${(app.default_probability * 100).toFixed(1)}%.`;

  const shapEl = document.getElementById("sr-shap-reasons");
  shapEl.innerHTML = reasons.slice(0, 4).map((r) =>
    `<li>${esc(r.feature)}: <strong>${esc(r.direction)}</strong> (impact ${Number(r.shap_value).toFixed(3)})</li>`
  ).join("");

  // Payment Behavior Chart
  const ctx = document.getElementById("single-payment-chart");
  if (state.charts.single) state.charts.single.destroy();
  state.charts.single = new Chart(ctx, {
    type: "bar",
    data: {
      labels: [...MONTHS_6].reverse(),
      datasets: [
        { label: "Paid Amount", data: [...pays].reverse(), backgroundColor: "#e6b447", borderRadius: 4 },
        { label: "Due Amount", data: [...bills].reverse(), backgroundColor: "#333846", borderRadius: 4 },
      ],
    },
    options: {
      maintainAspectRatio: false,
      scales: {
        x: { ticks: { color: "#9ca3af" }, grid: { display: false } },
        y: { ticks: { color: "#9ca3af" }, grid: { color: "rgba(255,255,255,0.06)" } },
      },
      plugins: { legend: { display: false } },
    },
  });

  // Utilization Trend Chart
  const limit = Math.max(1, Number(app.limit_bal || 1));
  const utils = bills.map((b) => Number(((b / limit) * 100).toFixed(1)));
  document.getElementById("single-util-badge").textContent = `${utils[0].toFixed(1)}% Latest`;
  const uCtx = document.getElementById("single-util-chart");
  if (uCtx) {
    if (state.charts.singleUtil) state.charts.singleUtil.destroy();
    state.charts.singleUtil = new Chart(uCtx, {
      type: "line",
      data: {
        labels: [...MONTHS_6].reverse(),
        datasets: [{
          label: "Utilization %",
          data: [...utils].reverse(),
          borderColor: "#f4cd68",
          backgroundColor: "rgba(244, 205, 104, 0.14)",
          fill: true,
          tension: 0.3,
          pointRadius: 3,
        }],
      },
      options: {
        maintainAspectRatio: false,
        scales: {
          x: { ticks: { color: "#9ca3af" }, grid: { display: false } },
          y: { ticks: { color: "#9ca3af" }, grid: { color: "rgba(255,255,255,0.06)" } },
        },
        plugins: { legend: { display: false } },
      },
    });
  }

  populateRaw23AndRender46(app);
}

const PAY_KEYS = ["PAY_0", "PAY_2", "PAY_3", "PAY_4", "PAY_5", "PAY_6"];

function populateRaw23AndRender46(app) {
  const limit = app.limit_bal != null && Number(app.limit_bal) > 0 ? Number(app.limit_bal) : null;
  const bills = app.bills.map((x) => (x != null && x !== "" ? Number(x) : null));
  const pays = app.payments.map((x) => (x != null && x !== "" ? Number(x) : null));
  const statuses = app.pay_statuses.map((x) => (x != null && x !== "" ? Number(x) : null));
  const avg6 = (arr) => (arr.length ? arr.reduce((s, x) => s + Number(x || 0), 0) / arr.length : 0);

  let streak = 0;
  for (const s of statuses) { if (s != null && s > 0) streak++; else break; }

  document.getElementById("in-LIMIT_BAL").value = app.limit_bal != null ? app.limit_bal : "";
  document.getElementById("in-AGE").value = app.age != null ? app.age : "";
  document.getElementById("in-MARRIAGE").value = app.marriage != null ? String(app.marriage) : "";
  document.getElementById("in-SEX").value = app.sex != null ? String(app.sex) : "";
  document.getElementById("in-EDUCATION").value = app.education != null ? String(app.education) : "";
  const emailInput = document.getElementById("in-EMAIL");
  if (emailInput) emailInput.value = app.email || "";

  document.getElementById("in-UTIL_LATEST").value = limit ? ((bills[0] || 0) / limit).toFixed(2) : "";
  document.getElementById("in-UTIL_MEAN_6M").value = limit ? (avg6(bills) / limit).toFixed(2) : "";
  document.getElementById("in-RECENT_LATE_3M").value = statuses.slice(0, 3).filter((s) => s != null && s > 0).length;
  document.getElementById("in-SEVERE_LATE_6M").value = statuses.filter((s) => s != null && s >= 2).length;
  document.getElementById("in-ACTIVE_PAY_6M").value = pays.filter((p) => p != null && p > 0).length;
  document.getElementById("in-CONSEC_LATE").value = streak;

  const tbody = document.getElementById("raw-months-inputs");
  if (tbody) {
    tbody.innerHTML = MONTHS_6.map((m, i) => `
      <tr>
        <td>${m}</td>
        <td><input type="number" class="input compact" id="in-${PAY_KEYS[i]}" value="${app.pay_statuses[i] != null && app.pay_statuses[i] !== "" ? Number(app.pay_statuses[i]) : ""}" min="-2" max="8"></td>
        <td><input type="number" class="input compact" id="in-BILL_AMT${i + 1}" value="${app.bills[i] != null && app.bills[i] !== "" ? Number(app.bills[i]) : ""}"></td>
        <td><input type="number" class="input compact" id="in-PAY_AMT${i + 1}" value="${app.payments[i] != null && app.payments[i] !== "" ? Number(app.payments[i]) : ""}" min="0"></td>
      </tr>
    `).join("");
  }

  render46Features(app);
}

function readRaw23FromForm() {
  const formRoot = document.getElementById("single-existing-wrap");
  if (formRoot) clearFormErrors(formRoot);

  const rawStr = (id) => (document.getElementById(id)?.value ?? "").trim();
  const fieldErrors = [];
  const addError = (id, msg) => {
    setFieldError(id, msg);
    fieldErrors.push({ id, msg });
  };
  const readNum = (id, label) => {
    const s = rawStr(id);
    if (s === "" || !Number.isFinite(Number(s))) {
      addError(id, `${label} must be a valid number.`);
      return null;
    }
    return Number(s);
  };

  const formEmail = rawStr("in-EMAIL");
  if (formEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(formEmail)) {
    addError("in-EMAIL", "Please enter a valid email address.");
  }

  const advOpen = !document.getElementById("advanced-23-wrap")?.classList.contains("hidden");
  const limit = readNum("in-LIMIT_BAL", "Credit Limit");
  if (limit !== null && (limit < 1000 || limit > 1e9)) {
    addError("in-LIMIT_BAL", "Credit Limit must be between ₹ 1,000 and ₹ 1,00,00,00,000.");
  }

  const age = readNum("in-AGE", "Age");
  if (age !== null && (!Number.isInteger(age) || age < 18 || age > 100)) {
    addError("in-AGE", "Age must be a whole number between 18 and 100.");
  }

  const marriage = readNum("in-MARRIAGE", "Marital Status");
  if (marriage !== null && ![1, 2, 3].includes(marriage)) {
    addError("in-MARRIAGE", "Marital Status must be 1, 2, or 3.");
  }

  const sex = readNum("in-SEX", "Gender");
  if (sex !== null && ![1, 2].includes(sex)) {
    addError("in-SEX", "Gender must be 1 or 2.");
  }

  const education = readNum("in-EDUCATION", "Education");
  if (education !== null && ![1, 2, 3, 4].includes(education)) {
    addError("in-EDUCATION", "Education must be between 1 and 4.");
  }

  const raw = {
    LIMIT_BAL: limit,
    SEX: sex,
    EDUCATION: education,
    MARRIAGE: marriage,
    AGE: age,
  };

  if (advOpen) {
    PAY_KEYS.forEach((k, i) => {
      const pay = readNum(`in-${k}`, k);
      if (pay !== null && (!Number.isInteger(pay) || pay < -2 || pay > 8)) {
        addError(`in-${k}`, `${k} must be an integer between -2 and 8.`);
      }
      const bill = readNum(`in-BILL_AMT${i + 1}`, `BILL_AMT${i + 1}`);
      const pamt = readNum(`in-PAY_AMT${i + 1}`, `PAY_AMT${i + 1}`);
      if (pamt !== null && pamt < 0) {
        addError(`in-PAY_AMT${i + 1}`, `PAY_AMT${i + 1} cannot be negative.`);
      }
      raw[k] = pay;
      raw[`BILL_AMT${i + 1}`] = bill;
      raw[`PAY_AMT${i + 1}`] = pamt;
    });
  } else {
    const rawUtilLatest = readNum("in-UTIL_LATEST", "Current Credit Usage");
    if (rawUtilLatest !== null && (rawUtilLatest < 0 || rawUtilLatest > 500)) {
      addError("in-UTIL_LATEST", "Current Credit Usage must be between 0 and 500 (0–500%).");
    }

    const rawUtilMean = readNum("in-UTIL_MEAN_6M", "6-Month Avg. Credit Usage");
    if (rawUtilMean !== null && (rawUtilMean < 0 || rawUtilMean > 500)) {
      addError("in-UTIL_MEAN_6M", "6-Month Avg. Credit Usage must be between 0 and 500 (0–500%).");
    }

    const recentLate3 = readNum("in-RECENT_LATE_3M", "Late Months (Last 3M)");
    if (recentLate3 !== null && (!Number.isInteger(recentLate3) || recentLate3 < 0 || recentLate3 > 3)) {
      addError("in-RECENT_LATE_3M", "Late Months (Last 3M) must be 0, 1, 2, or 3.");
    }

    const severeLate6 = readNum("in-SEVERE_LATE_6M", "Severe Delays (6M)");
    if (severeLate6 !== null && (!Number.isInteger(severeLate6) || severeLate6 < 0 || severeLate6 > 6)) {
      addError("in-SEVERE_LATE_6M", "Severe Delays (6M) must be between 0 and 6.");
    }

    const activePay6 = readNum("in-ACTIVE_PAY_6M", "Months With Payment (6M)");
    if (activePay6 !== null && (!Number.isInteger(activePay6) || activePay6 < 0 || activePay6 > 6)) {
      addError("in-ACTIVE_PAY_6M", "Months With Payment (6M) must be between 0 and 6.");
    }

    const consecLate = readNum("in-CONSEC_LATE", "Consecutive Late Months");
    if (consecLate !== null && (!Number.isInteger(consecLate) || consecLate < 0 || consecLate > 6)) {
      addError("in-CONSEC_LATE", "Consecutive Late Months must be between 0 and 6.");
    } else if (consecLate !== null && recentLate3 !== null && consecLate > 0 && recentLate3 === 0) {
      addError("in-CONSEC_LATE", "Consecutive Late Months cannot exceed 0 when Late Months (Last 3M) is 0.");
    }

    if (!fieldErrors.length) {
      const normUtil = (v) => (v > 2 ? v / 100 : v);
      const utilLatest = normUtil(rawUtilLatest);
      const utilMean = normUtil(rawUtilMean);

      const billLatest = Math.round(limit * utilLatest);
      const billPrev = Math.max(0, Math.round(limit * ((6 * utilMean - utilLatest) / 5)));

      // Build 6-month PAY_0..PAY_6 consistent with consecutive streak, 3m late, and 6m severe late
      const statuses = [0, 0, 0, 0, 0, 0];
      for (let i = 0; i < consecLate; i++) statuses[i] = 1;
      let remaining3m = Math.max(0, recentLate3 - Math.min(3, consecLate));
      for (let i = 0; i < 3 && remaining3m > 0; i++) {
        if (statuses[i] === 0) { statuses[i] = 1; remaining3m--; }
      }
      let remainingSevere = severeLate6;
      for (let i = 0; i < 6 && remainingSevere > 0; i++) {
        if (statuses[i] > 0 || i >= 3) { statuses[i] = 2; remainingSevere--; }
      }
      if (consecLate === 0 && recentLate3 === 0 && severeLate6 === 0 && activePay6 === 6) {
        for (let i = 0; i < 6; i++) statuses[i] = -1;
      }

      PAY_KEYS.forEach((k, i) => {
        const bill = i === 0 ? billLatest : billPrev;
        raw[k] = statuses[i];
        raw[`BILL_AMT${i + 1}`] = bill;
        raw[`PAY_AMT${i + 1}`] = i < activePay6 ? Math.max(500, Math.round(bill * 0.2)) : 0;
      });
    }
  }

  if (fieldErrors.length) {
    const firstInput = document.getElementById(fieldErrors[0].id);
    if (firstInput && typeof firstInput.focus === "function") firstInput.focus();
    throw new Error(fieldErrors[0].msg);
  }
  return raw;
}

function expandQuickRowIfNeeded(rec) {// 8 to 23 
  if (rec.utilization_latest === undefined || rec.PAY_0 !== undefined) return rec;
  const limit = Number(rec.LIMIT_BAL || 0);
  if (!(limit > 0)) return rec;
  const normUtil = (v) => (Number(v) > 2 ? Number(v) / 100 : Number(v));
  const utilLatest = Math.max(0, normUtil(rec.utilization_latest || 0));
  const utilMean = Math.max(0, normUtil(rec.utilization_mean_6m ?? utilLatest));
  const recentLate3 = Math.min(3, Math.max(0, Math.round(Number(rec.recent_late_month_count_3m || 0))));
  const severeLate6 = Math.min(6, Math.max(0, Math.round(Number(rec.severe_late_month_count_6m || 0))));
  const activePay6 = Math.min(6, Math.max(0, Math.round(Number(rec.payment_active_months_6m ?? 6))));
  const consecLate = Math.min(6, Math.max(0, Math.round(Number(rec.consecutive_recent_late_months || 0))));

  const billLatest = Math.round(limit * utilLatest);
  const billPrev = Math.max(0, Math.round(limit * ((6 * utilMean - utilLatest) / 5)));
  const statuses = [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < consecLate; i++) statuses[i] = 1;
  let rem3 = Math.max(0, recentLate3 - Math.min(3, consecLate));
  for (let i = 0; i < 3 && rem3 > 0; i++) {
    if (statuses[i] === 0) { statuses[i] = 1; rem3--; }
  }
  let remSev = severeLate6;
  for (let i = 0; i < 6 && remSev > 0; i++) {
    if (statuses[i] > 0 || i >= 3) { statuses[i] = 2; remSev--; }
  }
  if (consecLate === 0 && recentLate3 === 0 && severeLate6 === 0 && activePay6 === 6) {
    for (let i = 0; i < 6; i++) statuses[i] = -1;
  }

  const out = {
    ...rec,
    LIMIT_BAL: limit,
    SEX: Number(rec.SEX || 2),
    EDUCATION: Number(rec.EDUCATION || 2),
    MARRIAGE: Number(rec.MARRIAGE || 1),
    AGE: Number(rec.AGE || 30),
  };
  PAY_KEYS.forEach((k, i) => {
    const bill = i === 0 ? billLatest : billPrev;
    out[k] = statuses[i];
    out[`BILL_AMT${i + 1}`] = bill;
    out[`PAY_AMT${i + 1}`] = i < activePay6 ? Math.max(500, Math.round(bill * 0.2)) : 0;
  });
  return out;
}

function slope6(arrOldToNew) {
  const n = arrOldToNew.length;
  const meanX = (n - 1) / 2;
  const meanY = arrOldToNew.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  arrOldToNew.forEach((y, x) => {
    num += (x - meanX) * (y - meanY);
    den += (x - meanX) ** 2;
  });
  return den ? num / den : 0;
}

function render46Features(app) {
  const grid = document.getElementById("features-46-grid");
  if (!grid) return;

  const limit = Math.max(1, Number(app.limit_bal || 1));
  const bills = app.bills.map(Number);
  const pays = app.payments.map(Number);
  const statuses = app.pay_statuses.map(Number);
  const utils = bills.map((b) => b / limit);
  const delays = statuses.map((s) => Math.max(0, s));

  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const std = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((v) => (v - m) ** 2))); };

  let streak = 0;
  for (const s of statuses) { if (s > 0) streak++; else break; }

  const totalBill = bills.reduce((a, b) => a + Math.max(0, b), 0);
  const totalPay = pays.reduce((a, b) => a + b, 0);

  const pairs = [
    ["LIMIT_BAL", fmtINR(app.limit_bal)], ["SEX", app.sex], ["EDUCATION", app.education], ["MARRIAGE", app.marriage], ["AGE", app.age],
    ...PAY_KEYS.map((k, i) => [k, statuses[i]]),
    ...bills.map((b, i) => [`BILL_AMT${i + 1}`, fmtINR(b)]),
    ...pays.map((p, i) => [`PAY_AMT${i + 1}`, fmtINR(p)]),
    ["utilization_latest", (utils[0] * 100).toFixed(1) + "%"],
    ["utilization_mean_6m", (mean(utils) * 100).toFixed(1) + "%"],
    ["utilization_max_6m", (Math.max(...utils) * 100).toFixed(1) + "%"],
    ["utilization_std_6m", (std(utils) * 100).toFixed(1) + "%"],
    ["utilization_trend_6m", slope6([...utils].reverse()).toFixed(3)],
    ["avg_bill_6m", fmtINR(mean(bills))],
    ["max_bill_6m", fmtINR(Math.max(...bills))],
    ["bill_volatility_6m", fmtINR(std(bills))],
    ["bill_trend_slope_6m", Math.round(slope6([...bills].reverse()))],
    ["total_payment_6m", fmtINR(totalPay)],
    ["avg_payment_6m", fmtINR(mean(pays))],
    ["payment_volatility_6m", fmtINR(std(pays))],
    ["payment_trend_slope_6m", Math.round(slope6([...pays].reverse()))],
    ["payment_active_months_6m", pays.filter((p) => p > 0).length],
    ["late_month_count_6m", statuses.filter((s) => s > 0).length],
    ["severe_late_month_count_6m", statuses.filter((s) => s >= 2).length],
    ["recent_late_month_count_3m", statuses.slice(0, 3).filter((s) => s > 0).length],
    ["max_delay_severity_6m", Math.max(...delays)],
    ["avg_delay_severity_6m", mean(delays).toFixed(2)],
    ["consecutive_recent_late_months", streak],
    ["credit_score_300_900", app.score],
    ["payment_to_bill_ratio", totalBill > 0 ? ((totalPay / totalBill) * 100).toFixed(1) + "%" : "100%"],
    ["credit_headroom", fmtINR(Math.max(0, limit - Math.max(0, bills[0] || 0)))],
  ];

  grid.innerHTML = pairs.map(([k, v], idx) => {
    const catClass = idx < 23 ? "feat-raw" : idx < 43 ? "feat-eng" : "feat-ratio";
    return `<div class="feat-chip ${catClass}"><span>${esc(k)}</span><strong>${esc(v)}</strong></div>`;
  }).join("");
}
