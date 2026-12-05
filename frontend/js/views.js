// ---------- Dashboard (Employer Portfolio View) ----------
function renderDashboard() {
  const total = state.applicants.length;
  const highApps = state.applicants.filter((a) => a.flagged || a.risk_classification === "HIGH");
  const highC = state.applicants.filter((a) => a.risk_classification === "HIGH").length;
  const medC = state.applicants.filter((a) => a.risk_classification === "MEDIUM").length;
  const lowC = state.applicants.filter((a) => a.risk_classification === "LOW").length;

  const totalDue = state.applicants.reduce((s, a) => s + Number(a.due_amount || 0), 0);
  const exposureRisk = highApps.reduce((s, a) => s + Number(a.due_amount || 0), 0);
  const expectedLoss = state.applicants.reduce((s, a) => s + Number(a.default_probability || 0) * Number(a.due_amount || 0), 0);
  const avgScore = total ? Math.round(state.applicants.reduce((s, a) => s + Number(a.score || 0), 0) / total) : 0;
  const expShare = totalDue > 0 ? ((exposureRisk / totalDue) * 100).toFixed(1) : "0.0";

  document.getElementById("dash-exposure-risk").textContent = fmtINR(exposureRisk);
  document.getElementById("dash-exposure-share").textContent = `${expShare}% of total portfolio due`;
  document.getElementById("dash-expected-loss").textContent = fmtINR(expectedLoss);
  document.getElementById("dash-total-due-meta").textContent = `Total portfolio due: ${fmtINR(totalDue)}`;
  document.getElementById("dash-avg-score").textContent = total ? `${avgScore} / 900` : "--";
  document.getElementById("dash-default-rate").textContent = `${highC} high · ${medC} med · ${lowC} low`;
  document.getElementById("dash-mix-label").textContent = `${total} Applicants`;
  document.getElementById("notif-count").textContent = String(highApps.length);
  const actionSummaryEl = document.getElementById("dash-action-summary");
  if (actionSummaryEl) {
    if (!isEmployeeSession()) {
      actionSummaryEl.textContent = state.authUser?.role === "customer"
        ? "Signed in as Customer — submit or track your applications below"
        : "Sign in as an Employee to load portfolio collections & risk queues";
    } else {
      actionSummaryEl.textContent = highApps.length
        ? `${highApps.length} High-Risk account${highApps.length === 1 ? "" : "s"} (${fmtINR(exposureRisk)} due) require immediate review`
        : "No High-Risk accounts pending immediate review";
    }
  }

  // Employer Analytics Strip
  const avgUtil = total
    ? state.applicants.reduce((s, a) => s + (a.limit_bal > 0 ? (Math.max(0, a.bills[0] || 0) / a.limit_bal) * 100 : 0), 0) / total
    : 0;
  const onTimeTotal = state.applicants.reduce((s, a) => s + a.pay_statuses.filter((p) => Number(p) <= 0).length, 0);
  const onTimeDenom = state.applicants.reduce((s, a) => s + a.pay_statuses.length, 0) || 1;
  const severeLate = state.applicants.filter((a) => a.pay_statuses.some((p) => Number(p) >= 2)).length;
  document.getElementById("dash-avg-util").textContent = `${avgUtil.toFixed(1)}%`;
  document.getElementById("dash-ontime-rate").textContent = `${((onTimeTotal / onTimeDenom) * 100).toFixed(1)}%`;
  document.getElementById("dash-severe-late").textContent = String(severeLate);
  document.getElementById("dash-recovery-target").textContent = fmtINR(exposureRisk * 0.65);

  // Sort by highest exposure * default risk for employer collections priority
  const priorityList = [...state.applicants].sort((a, b) => (b.default_probability * b.due_amount) - (a.default_probability * a.due_amount));
  const tbody = document.querySelector("#dash-snapshot-table tbody");
  if (priorityList.length) {
    tbody.innerHTML = priorityList.slice(0, 5).map((a) => `
      <tr data-open-single="${esc(a.customer_id)}" data-open-email="${esc(a.email)}" tabindex="0">
        <td>${esc(a.customer_id)}</td>
        <td>${esc(a.customer_name)}</td>
        <td><strong>${a.score}</strong></td>
        <td>${fmtINR(a.due_amount)}</td>
        <td><span class="pill ${riskPillClass(a.risk_classification)}">${esc(a.risk_classification)}</span></td>
      </tr>
    `).join("");

    tbody.querySelectorAll("tr[data-open-single]").forEach((tr) => {
      const open = () => {
        const targetKey = tr.dataset.openEmail || tr.dataset.openSingle;
        document.getElementById("single-id-input").value = targetKey;
        switchView("single");
        loadSingleById(targetKey);
      };
      tr.addEventListener("click", open);
      tr.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
    });
  } else {
    tbody.innerHTML = `<tr><td colspan="5">${renderEmptyState({
      title: isEmployeeSession() ? "No applicants in queue" : "Employee access required for portfolio queue",
      message: isEmployeeSession()
        ? "Load the sample portfolio or upload a CSV in Bulk Processing to populate collections priority."
        : "Sign in with an Employee session to view portfolio exposure and priority collections.",
      actionLabel: isEmployeeSession() ? "Load Sample Portfolio" : "Employee Sign-In",
      actionAttr: isEmployeeSession() ? 'data-empty-action="load-sample"' : 'data-open-auth="employee"',
    })}</td></tr>`;
  }

  // Portfolio Risk Mix Donut Chart
  const riskCanvas = document.getElementById("dash-risk-chart");
  if (riskCanvas) {
    if (state.charts.dashRisk) state.charts.dashRisk.destroy();
    state.charts.dashRisk = new Chart(riskCanvas, {
      type: "doughnut",
      data: {
        labels: ["High", "Medium", "Low"],
        datasets: [{
          data: total ? [highC, medC, lowC] : [0, 0, 1],
          backgroundColor: total ? ["#ef4444", "#f59e0b", "#22c55e"] : ["#262a35", "#262a35", "#262a35"],
          borderWidth: 0,
        }],
      },
      options: {
        maintainAspectRatio: false,
        cutout: "68%",
        plugins: {
          legend: { position: "bottom", labels: { color: "#9ca3af", boxWidth: 10, font: { size: 11 } } },
        },
      },
    });
  }

  // Exposure by Risk Tier Bar Chart
  const expCanvas = document.getElementById("dash-exposure-chart");
  if (expCanvas) {
    const sumTier = (tier) => state.applicants.filter((a) => a.risk_classification === tier).reduce((s, a) => s + Number(a.due_amount || 0), 0);
    if (state.charts.dashExposure) state.charts.dashExposure.destroy();
    state.charts.dashExposure = new Chart(expCanvas, {
      type: "bar",
      data: {
        labels: ["High Risk", "Medium Risk", "Low Risk"],
        datasets: [{
          label: "Exposure (₹)",
          data: [sumTier("HIGH"), sumTier("MEDIUM"), sumTier("LOW")],
          backgroundColor: ["rgba(239,68,68,0.8)", "rgba(245,158,11,0.8)", "rgba(34,197,94,0.8)"],
          borderRadius: 6,
        }],
      },
      options: {
        maintainAspectRatio: false,
        scales: {
          x: { ticks: { color: "#9ca3af", font: { size: 11 } }, grid: { display: false } },
          y: { ticks: { color: "#9ca3af", font: { size: 10 } }, grid: { color: "rgba(255,255,255,0.06)" } },
        },
        plugins: { legend: { display: false } },
      },
    });
  }

  // Credit Score Distribution Histogram
  const distCanvas = document.getElementById("dash-score-dist-chart");
  if (distCanvas) {
    const buckets = [0, 0, 0, 0, 0];
    state.applicants.forEach((a) => {
      if (a.score < 450) buckets[0]++;
      else if (a.score < 550) buckets[1]++;
      else if (a.score < 650) buckets[2]++;
      else if (a.score < 750) buckets[3]++;
      else buckets[4]++;
    });
    if (state.charts.dashScoreDist) state.charts.dashScoreDist.destroy();
    state.charts.dashScoreDist = new Chart(distCanvas, {
      type: "bar",
      data: {
        labels: ["300-449", "450-549", "550-649", "650-749", "750-900"],
        datasets: [{
          label: "Applicants",
          data: buckets,
          backgroundColor: "#f4cd68",
          borderRadius: 5,
        }],
      },
      options: {
        maintainAspectRatio: false,
        scales: {
          x: { ticks: { color: "#9ca3af", font: { size: 10 } }, grid: { display: false } },
          y: { ticks: { color: "#9ca3af", stepSize: 1, font: { size: 10 } }, grid: { color: "rgba(255,255,255,0.06)" } },
        },
        plugins: { legend: { display: false } },
      },
    });
  }
}

// ---------- Customer Row-Level Security Applications (Item 10) ----------
function _extractLimitFromApp(app) {
  if (app.requested_limit != null && Number.isFinite(Number(app.requested_limit))) {
    return fmtINR(app.requested_limit);
  }
  if (app.limit_bal != null && Number.isFinite(Number(app.limit_bal))) {
    return fmtINR(app.limit_bal);
  }
  const m = String(app.notes || "").match(/Requested Limit:\s*(?:₹\s*)?([\d,]+)/i);
  if (m) {
    const val = Number(m[1].replace(/,/g, ""));
    if (Number.isFinite(val)) return fmtINR(val);
  }
  return "Standard Review";
}

function renderMyApplications(apps = state.myApplications || []) {
  const card = document.getElementById("my-applications-card");
  if (!card) return;
  const isCustomer = Boolean(state.authToken && state.authUser && state.authUser.role === "customer");
  card.classList.toggle("hidden", !isCustomer);
  if (!isCustomer) return;

  const countEl = document.getElementById("my-applications-count");
  if (countEl) countEl.textContent = `${apps.length} Application${apps.length === 1 ? "" : "s"}`;

  const tbody = document.querySelector("#my-applications-table tbody");
  if (!tbody) return;
  if (!apps.length) {
    tbody.innerHTML = `<tr><td colspan="5">${renderEmptyState({
      title: "No credit applications yet",
      message: "Submit an application above. Only records belonging to your account are visible here.",
    })}</td></tr>`;
    return;
  }

  tbody.innerHTML = apps.map((app) => {
    const status = String(app.status || "SUBMITTED").toUpperCase();
    const pillCls = status === "APPROVED" ? "green" : (status === "DECLINED" || status === "MISSING_DOCUMENTS" ? "red" : "amber");
    const created = String(app.created_at || "").slice(0, 19).replace("T", " ") || "Just now";
    return `<tr>
      <td><strong>${esc(app.application_id)}</strong></td>
      <td><span class="pill ${pillCls}">${esc(status)}</span></td>
      <td>${esc(_extractLimitFromApp(app))}</td>
      <td>${esc(created)}</td>
      <td>${esc(app.notes || "—")}</td>
    </tr>`;
  }).join("");
}

async function loadMyApplications() {
  const card = document.getElementById("my-applications-card");
  const isCustomer = Boolean(state.authToken && state.authUser && state.authUser.role === "customer");
  if (!isCustomer) {
    state.myApplications = [];
    if (card) card.classList.add("hidden");
    return false;
  }
  if (card) card.classList.remove("hidden");
  try {
    const res = await apiGet("/applications");
    state.myApplications = res.applications || [];
    renderMyApplications(state.myApplications);
    return true;
  } catch (err) {
    state.myApplications = [];
    renderMyApplications([]);
    if (err.status === 401) {
      clearAuthSession();
      if (typeof updateAuthUI === "function") updateAuthUI();
    } else {
      showErrorBanner(friendlyError(err));
    }
    return false;
  }
}

async function submitCustomerApplication() {
  const form = document.getElementById("submit-customer-app-form");
  if (!form) return;
  clearFormErrors(form);

  if (!state.authToken || !state.authUser) {
    showToast("Please sign in to submit an application.", "error");
    if (typeof openAuthModal === "function") openAuthModal("login");
    return;
  }

  const limitRaw = (document.getElementById("cust-app-limit")?.value ?? "").trim();
  const incomeRaw = (document.getElementById("cust-app-income")?.value ?? "").trim();
  const notesRaw = (document.getElementById("cust-app-notes")?.value ?? "").trim();

  let hasErr = false;
  const limitVal = Number(limitRaw);
  if (limitRaw === "" || !Number.isFinite(limitVal) || limitVal < 1000) {
    setFieldError("cust-app-limit", "Requested credit limit must be at least ₹ 1,000.");
    hasErr = true;
  }
  const incomeVal = Number(incomeRaw);
  if (incomeRaw === "" || !Number.isFinite(incomeVal) || incomeVal < 0) {
    setFieldError("cust-app-income", "Monthly income must be 0 or greater.");
    hasErr = true;
  }
  if (notesRaw.length > 300) {
    setFieldError("cust-app-notes", "Notes must be 300 characters or fewer.");
    hasErr = true;
  }
  if (hasErr) return;

  const formattedNotes = `Requested Limit: ₹${Math.round(limitVal).toLocaleString("en-IN")} | Monthly Income: ₹${Math.round(incomeVal).toLocaleString("en-IN")}${notesRaw ? ` — ${notesRaw}` : ""}`.slice(0, 500);

  await withLoading("cust-app-submit-btn", "Submitting...", async () => {
    try {
      const res = await apiPost("/applications", { notes: formattedNotes });
      hideErrorBanner();
      const notesInput = document.getElementById("cust-app-notes");
      if (notesInput) notesInput.value = "";
      showToast(`Application ${res.application_id} submitted (${res.status}).`, "success");
      trackEvent("customer_application_submitted", { status: res.status });
      await loadMyApplications();
    } catch (err) {
      const msg = friendlyError(err);
      showToast(msg, "error");
      showErrorBanner(msg);
    }
  });
}

// ---------- Bulk Processing ----------
function setStepper(stepNum) {
  document.querySelectorAll("#bulk-stepper .step").forEach((s) => {
    s.classList.toggle("active", Number(s.dataset.step) <= stepNum);
  });
}

async function runBulkPrediction(records, sourceName = "uploaded.csv") {
  if (!records.length) {
    document.getElementById("bulk-status-text").textContent = "No valid rows found in CSV.";
    showToast("No valid rows found in CSV.", "error");
    return;
  }
  if (!isEmployeeSession()) {
    const msg = "Employee sign-in required to run batch predictions.";
    document.getElementById("bulk-status-text").textContent = msg;
    showToast(msg, "error");
    if (typeof openAuthModal === "function") openAuthModal("employee");
    return;
  }

  setStepper(2);
  document.getElementById("bulk-status-text").textContent = `Scoring ${records.length} rows with XGBoost...`;

  await withLoading("run-bulk-btn", "Scoring...", async () => {
    try {
      const preparedRecords = records.map(expandQuickRowIfNeeded);
      const res = await apiPost("/predict/batch", { records: preparedRecords, source_name: sourceName });
      hideErrorBanner();
      const defList = (res.table_predicted_default || []).map((r, i) => normalizeApplicant(r, i));
      const nonDefList = (res.table_predicted_non_default || []).map((r, i) => normalizeApplicant(r, defList.length + i));
      state.applicants = [...defList, ...nonDefList];
      state.bulkSelectedIds.clear();
      state.bulkTab = "default";
      document.querySelectorAll("[data-bulk-tab]").forEach((b) => {
        b.classList.toggle("active", b.dataset.bulkTab === "default");
      });
      state.bulkPage = 1;
      state.activeBulkId = state.applicants[0]?.customer_id || null;

      document.getElementById("csv-file-name").textContent = sourceName;
      document.getElementById("csv-file-meta").textContent = `${state.applicants.length} rows scored`;
      const skippedMsg = res.skipped_count ? ` (${res.skipped_count} invalid rows skipped)` : "";
      const imputedMsg = res.imputed_count ? ` · ${res.imputed_count} rows had null values — imputed with dataset defaults` : "";
      document.getElementById("bulk-status-text").textContent = `Completed: ${defList.length} predicted default, ${nonDefList.length} no default${skippedMsg}${imputedMsg}.`;

      setStepper(3);
      renderBulkView();
      renderDashboard();
      trackEvent("bulk_score", { total: state.applicants.length, defaults: defList.length });
      showToast(`Scored ${state.applicants.length} applicants (${defList.length} default, ${nonDefList.length} no default)${skippedMsg}.`, res.skipped_count ? "info" : "success");
      if (res.imputed_count) {
        showToast(`⚠️ ${res.imputed_count} row(s) had null/missing values — imputed with dataset defaults before scoring.`, "info");
      }
    } catch (err) {
      const msg = friendlyError(err);
      document.getElementById("bulk-status-text").textContent = `Batch scoring failed: ${msg}`;
      showToast(msg, "error");
      showErrorBanner(msg);
    }
  });
}

function getBulkFilteredList() {
  const isDefaultTab = state.bulkTab === "default";
  const q = (document.getElementById("bulk-search-input").value || "").trim().toLowerCase();
  return state.applicants.filter((a) => {
    const isDef = a.flagged || a.risk_classification === "HIGH";
    if (isDefaultTab !== isDef) return false;
    if (!q) return true;
    return a.customer_id.toLowerCase().includes(q) || a.customer_name.toLowerCase().includes(q);
  });
}

function renderBulkView() {
  const total = state.applicants.length;
  const defCount = state.applicants.filter((a) => a.flagged || a.risk_classification === "HIGH").length;
  const nonDefCount = total - defCount;
  const defPct = total ? ((defCount / total) * 100).toFixed(1) : "0";
  const nonDefPct = total ? ((nonDefCount / total) * 100).toFixed(1) : "0";

  document.getElementById("bulk-total-count").textContent = String(total);
  document.getElementById("bulk-default-count").innerHTML = `${defCount} <span class="stat-pct">(${defPct}%)</span>`;
  document.getElementById("bulk-nodefault-count").innerHTML = `${nonDefCount} <span class="stat-pct">(${nonDefPct}%)</span>`;
  document.getElementById("tab-default-btn").textContent = `Default Applicants (${defCount})`;
  document.getElementById("tab-nodefault-btn").textContent = `No Default Applicants (${nonDefCount})`;
  document.getElementById("bulk-target-selected").textContent = `Selected Applicants (${state.bulkSelectedIds.size})`;
  document.getElementById("bulk-target-default").textContent = `All Default (${defCount})`;
  document.getElementById("bulk-target-nodefault").textContent = `All No Default (${nonDefCount})`;

  const list = getBulkFilteredList();
  const totalPages = Math.max(1, Math.ceil(list.length / state.bulkPageSize));
  if (state.bulkPage > totalPages) state.bulkPage = totalPages;
  const start = (state.bulkPage - 1) * state.bulkPageSize;
  const pageItems = list.slice(start, start + state.bulkPageSize);

  const tbody = document.querySelector("#bulk-table tbody");
  if (pageItems.length) {
    tbody.innerHTML = pageItems.map((a) => {
      const checked = state.bulkSelectedIds.has(a.customer_id) ? "checked" : "";
      const activeRow = state.activeBulkId === a.customer_id ? "selected-row" : "";
      return `<tr class="${activeRow}" data-id="${esc(a.customer_id)}">
        <td><input type="checkbox" class="bulk-row-cb" data-id="${esc(a.customer_id)}" ${checked}></td>
        <td>${esc(a.customer_id)}</td>
        <td>${esc(a.customer_name)}</td>
        <td><span class="pill ${riskPillClass(a.risk_classification)}">${a.score}</span></td>
        <td>${fmtINR(a.due_amount)}</td>
        <td>${esc(a.due_date)}</td>
      </tr>`;
    }).join("");

    tbody.querySelectorAll("tr[data-id]").forEach((tr) => {
      tr.addEventListener("click", (e) => {
        if (e.target.type === "checkbox") return;
        state.activeBulkId = tr.dataset.id;
        renderBulkView();
      });
    });

    tbody.querySelectorAll(".bulk-row-cb").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) state.bulkSelectedIds.add(cb.dataset.id);
        else state.bulkSelectedIds.delete(cb.dataset.id);
        document.getElementById("bulk-target-selected").textContent = `Selected Applicants (${state.bulkSelectedIds.size})`;
      });
    });
  } else {
    const emptyTitle = state.applicants.length
      ? "No matching applicants in this category"
      : (isEmployeeSession() ? "No batch results loaded" : "Employee sign-in required");
    const emptyMsg = state.applicants.length
      ? "Try switching tabs or clearing the search filter."
      : (isEmployeeSession()
        ? "Upload a CSV file or load the 15-row sample portfolio to run XGBoost scoring."
        : "Sign in as an Employee to load sample CSV data and score applicant batches.");
    tbody.innerHTML = `<tr><td colspan="6">${renderEmptyState({
      title: emptyTitle,
      message: emptyMsg,
      actionLabel: isEmployeeSession() ? "Load Sample CSV" : "Employee Sign-In",
      actionAttr: isEmployeeSession() ? 'data-empty-action="load-sample"' : 'data-open-auth="employee"',
    })}</td></tr>`;
  }

  // Windowed Pagination (prevents 2000+ DOM buttons on 10k-row CSVs)
  const pagEl = document.getElementById("bulk-pagination");
  pagEl.innerHTML = "";
  const pages = [];
  for (let p = 1; p <= totalPages; p++) {
    if (p === 1 || p === totalPages || Math.abs(p - state.bulkPage) <= 1) {
      pages.push(p);
    } else if (pages[pages.length - 1] !== "...") {
      pages.push("...");
    }
  }
  pages.forEach((p) => {
    if (p === "...") {
      const span = document.createElement("span");
      span.className = "hint";
      span.style.padding = "4px 6px";
      span.textContent = "…";
      pagEl.appendChild(span);
      return;
    }
    const btn = document.createElement("button");
    btn.className = `page-btn ${p === state.bulkPage ? "active" : ""}`;
    btn.textContent = String(p);
    btn.addEventListener("click", () => { state.bulkPage = p; renderBulkView(); });
    pagEl.appendChild(btn);
  });

  // Sync Select-All checkbox for current filtered list
  const selectAllCb = document.getElementById("bulk-select-all");
  if (selectAllCb) {
    selectAllCb.checked = list.length > 0 && list.every((a) => state.bulkSelectedIds.has(a.customer_id));
  }

  // Right-hand details panel
  const active = state.applicants.find((a) => a.customer_id === state.activeBulkId) || pageItems[0];
  if (active) renderBulkDetailPanel(active);
  else resetBulkDetailPanel();
}

function resetBulkDetailPanel() {
  document.getElementById("bulk-detail-title").textContent = "Select an applicant";
  const pill = document.getElementById("bulk-detail-pill");
  pill.className = "pill muted";
  pill.textContent = "--";
  setGauge("bulk-gauge-arc", "bulk-detail-score", 300);
  document.getElementById("bulk-detail-score").textContent = "--";
  document.getElementById("bd-risk").className = "pill muted";
  document.getElementById("bd-risk").textContent = "--";
  document.getElementById("bd-due").textContent = "--";
  document.getElementById("bd-date").textContent = "--";
  document.getElementById("bd-prob").textContent = "--";
  document.getElementById("bd-limit-action").textContent = "--";
  document.querySelector("#bulk-tx-table tbody").innerHTML = `<tr><td colspan="4">${renderEmptyState({
    title: "No applicant selected",
    message: "Select any scored applicant row to inspect their 6-month payment history.",
  })}</td></tr>`;
}

function renderBulkDetailPanel(a) {
  document.getElementById("bulk-detail-title").textContent = `${a.customer_id} – ${a.customer_name}`;
  const pill = document.getElementById("bulk-detail-pill");
  pill.className = `pill ${riskPillClass(a.risk_classification)}`;
  pill.textContent = a.flagged || a.risk_classification === "HIGH" ? "Predicted Default" : "No Default";

  setGauge("bulk-gauge-arc", "bulk-detail-score", a.score);
  const riskEl = document.getElementById("bd-risk");
  riskEl.className = `pill ${riskPillClass(a.risk_classification)}`;
  riskEl.textContent = `${a.risk_classification} Risk`;
  document.getElementById("bd-due").textContent = fmtINR(a.due_amount);
  document.getElementById("bd-date").textContent = a.due_date;
  document.getElementById("bd-prob").textContent = `${(a.default_probability * 100).toFixed(1)}%`;
  const lim = Number(a.limit_bal || 0);
  const limAction = a.risk_classification === "HIGH"
    ? `Reduce -50% (${fmtINR(lim * 0.5)})`
    : a.risk_classification === "MEDIUM"
      ? `Cap -20% (${fmtINR(lim * 0.8)})`
      : `Maintain (${fmtINR(lim)})`;
  document.getElementById("bd-limit-action").textContent = limAction;

  const txBody = document.querySelector("#bulk-tx-table tbody");
  txBody.innerHTML = MONTHS_6.map((m, i) => {
    const code = Number(a.pay_statuses[i] ?? 0);
    const paid = code <= 0;
    return `<tr>
      <td>${m}</td>
      <td>Payment</td>
      <td>${fmtINR(a.payments[i] || 0)}</td>
      <td><span class="pill ${paid ? "green" : "red"}">${paid ? "Paid" : `${code}M Late`}</span></td>
    </tr>`;
  }).join("");
}

// ---------- Directory ----------
function renderDirectory() {
  const q = (document.getElementById("dir-search").value || "").trim().toLowerCase();
  const rf = document.getElementById("dir-risk-filter").value;
  const rows = state.applicants.filter((a) => {
    if (rf !== "ALL" && a.risk_classification !== rf) return false;
    if (!q) return true;
    return a.customer_id.toLowerCase().includes(q) || a.customer_name.toLowerCase().includes(q) || a.email.toLowerCase().includes(q);
  });

  const tbody = document.querySelector("#dir-table tbody");
  if (rows.length) {
    tbody.innerHTML = rows.map((a) => `
      <tr>
        <td>${esc(a.customer_id)}</td>
        <td>${esc(a.customer_name)}</td>
        <td>${esc(a.email || "—")}</td>
        <td><strong>${a.score}</strong></td>
        <td>${(a.default_probability * 100).toFixed(1)}%</td>
        <td><span class="pill ${riskPillClass(a.risk_classification)}">${esc(a.risk_classification)}</span></td>
        <td>
          <button class="btn ghost small" data-assess="${esc(a.email || a.customer_id)}">Assess</button>
        </td>
      </tr>
    `).join("");

    tbody.querySelectorAll("[data-assess]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.getElementById("single-id-input").value = btn.dataset.assess;
        switchView("single");
        loadSingleById(btn.dataset.assess);
      });
    });
  } else {
    const hasApps = state.applicants.length > 0;
    tbody.innerHTML = `<tr><td colspan="7">${renderEmptyState({
      title: hasApps ? "No applicants match your filters" : (isEmployeeSession() ? "Applicants directory is empty" : "Employee sign-in required"),
      message: hasApps
        ? "Reset your search query or risk filter to view loaded applicants."
        : (isEmployeeSession() ? "Load sample data or score a batch CSV to populate the directory." : "Sign in as an Employee to view the applicants directory."),
      actionLabel: hasApps ? "Clear Filters" : (isEmployeeSession() ? "Load Sample CSV" : "Employee Sign-In"),
      actionAttr: hasApps ? 'data-empty-action="clear-dir-filters"' : (isEmployeeSession() ? 'data-empty-action="load-sample"' : 'data-open-auth="employee"'),
    })}</td></tr>`;
  }
}

// ---------- Automated Emails ----------
function getEmailFilteredRows() {
  const rf = document.getElementById("email-risk-filter").value;
  const q = (document.getElementById("email-search-input").value || "").trim().toLowerCase();
  return state.applicants.filter((a) => {
    if (!(a.email && a.email.includes("@"))) return false;
    if (rf !== "ALL" && a.risk_classification !== rf) return false;
    if (!q) return true;
    return a.customer_id.toLowerCase().includes(q) || a.customer_name.toLowerCase().includes(q);
  });
}

function renderEmailView() {
  const eligible = state.applicants.filter((a) => a.email && a.email.includes("@"));
  const highRisk = eligible.filter((a) => a.risk_classification === "HIGH" || a.flagged);
  document.getElementById("tab-pending-emails").textContent = `Pending Reminders (${eligible.length})`;
  document.getElementById("tab-sent-emails").textContent = `Sent Emails (${state.emailLogs.length})`;
  document.getElementById("ep-target-selected").textContent = `Selected (${state.emailSelectedIds.size})`;
  document.getElementById("ep-target-high").textContent = `All High Risk (${highRisk.length})`;
  document.getElementById("ep-target-all").textContent = `All Eligible (${eligible.length})`;

  const pendingSec = document.getElementById("email-pending-section");
  const logsCard = document.getElementById("email-logs-card");
  if (pendingSec && logsCard) {
    pendingSec.style.display = state.emailTab === "pending" ? "block" : "none";
    logsCard.style.display = state.emailTab === "sent" ? "block" : "none";
  }

  const rows = getEmailFilteredRows();
  const selectAllEmailCb = document.getElementById("email-select-all");
  if (selectAllEmailCb) {
    selectAllEmailCb.checked = rows.length > 0 && rows.every((a) => state.emailSelectedIds.has(a.customer_id));
  }

  const tbody = document.querySelector("#email-applicants-table tbody");
  if (rows.length) {
    tbody.innerHTML = rows.map((a) => {
      const checked = state.emailSelectedIds.has(a.customer_id) ? "checked" : "";
      return `<tr>
        <td><input type="checkbox" class="email-row-cb" data-id="${esc(a.customer_id)}" ${checked}></td>
        <td>${esc(a.customer_id)}</td>
        <td>${esc(a.customer_name)}</td>
        <td>${fmtINR(a.due_amount)}</td>
        <td>${esc(a.due_date)}</td>
        <td><span class="pill ${riskPillClass(a.risk_classification)}">${esc(a.risk_classification)}</span></td>
      </tr>`;
    }).join("");

    tbody.querySelectorAll(".email-row-cb").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) state.emailSelectedIds.add(cb.dataset.id);
        else state.emailSelectedIds.delete(cb.dataset.id);
        document.getElementById("ep-target-selected").textContent = `Selected (${state.emailSelectedIds.size})`;
        renderEmailPreview();
      });
    });
  } else {
    tbody.innerHTML = `<tr><td colspan="6">${renderEmptyState({
      title: isEmployeeSession() ? "No eligible email recipients" : "Employee sign-in required",
      message: isEmployeeSession()
        ? "Load sample applicants or upload a CSV containing valid email addresses."
        : "Sign in as an Employee to manage automated workflow notifications.",
      actionLabel: isEmployeeSession() ? "Load Sample CSV" : "Employee Sign-In",
      actionAttr: isEmployeeSession() ? 'data-empty-action="load-sample"' : 'data-open-auth="employee"',
    })}</td></tr>`;
  }

  renderEmailPreview();
  renderEmailLogs();
}

function renderEmailPreview() {
  const firstId = Array.from(state.emailSelectedIds)[0];
  const app = state.applicants.find((a) => a.customer_id === firstId)
    || state.applicants.find((a) => a.email)
    || { customer_name: "Applicant", application_id: "APP-001", due_amount: 15000, due_date: "05 Dec 2026", risk_classification: "HIGH" };

  const tpl = document.getElementById("email-template-select").value;
  const safeName = esc(app.customer_name || "Customer");
  const safeAppId = esc(app.application_id || "N/A");
  const safeRisk = esc(app.risk_classification || "HIGH");

  let subject = `Application Received — Reference ${app.application_id || "N/A"}`;
  let greeting = `Dear <strong>${safeName}</strong>,`;
  let body = `Thank you for submitting your credit application (Reference: <strong>${safeAppId}</strong>) with Abhaya. Our underwriting and risk review team has received your submission and will notify you promptly as your application progresses.`;

  if (tpl === "missing_documents") {
    subject = `Action Required: Supporting Documents Needed (${app.application_id || "N/A"})`;
    body = `To continue processing your credit application (Reference: <strong>${safeAppId}</strong>), please provide the following supporting documents:<ul><li>Proof of identity</li><li>Recent income verification</li></ul>Kindly upload the requested items through your Abhaya portal at your earliest convenience.`;
  } else if (tpl === "status_change") {
    subject = `Application Status Update (${app.application_id || "N/A"}): UNDER_REVIEW`;
    body = `The status of your credit application (Reference: <strong>${safeAppId}</strong>) has been updated to: <strong>UNDER_REVIEW</strong>. Please sign in to your Abhaya portal to review the latest details and any next steps.`;
  } else if (tpl === "final_decision") {
    subject = `Final Decision Notice — Application ${app.application_id || "N/A"}: REVIEWED`;
    body = `A final decision has been recorded for your credit application (Reference: <strong>${safeAppId}</strong>): <strong>REVIEWED</strong>. Please sign in to your Abhaya portal to view the complete decision summary.`;
  } else if (tpl === "credit_limit_adjustment") {
    subject = `Important Account Notice: Credit Limit Adjustment (${app.application_id})`;
    body = `Following a recent review of your account (<strong>${esc(app.application_id)}</strong>), we noted that your credit score is currently below our standard benchmark. To help keep your repayments manageable, we are <strong>temporarily decreasing your credit limit</strong>. Please continue making on-time payments and keeping utilization low to improve your credit score for future limit reviews.`;
  } else if (tpl === "high_risk_review") {
    subject = `[Review Required] High-Risk Application ${app.application_id || "N/A"}`;
    greeting = `Dear <strong>Risk Review Team</strong>,`;
    body = `Application <strong>${safeAppId}</strong> has been classified as <strong>${safeRisk}</strong> risk and requires manual underwriting review. Please open the Abhaya internal review queue to inspect the application and record your assessment.`;
  }

  document.getElementById("email-preview-box").innerHTML = `
    <div class="email-preview-subject">Subject: ${esc(subject)}</div>
    <p>${greeting}</p>
    <div style="margin:10px 0;">${body}</div>
    <p>Sincerely,<br><strong>Abhaya Risk &amp; Collections Team</strong></p>
  `;
}

function renderEmailLogs() {
  const tbody = document.querySelector("#email-log-table tbody");
  if (!tbody) return;
  if (state.emailLogs.length) {
    tbody.innerHTML = state.emailLogs.map((log) => `
      <tr>
        <td>${esc(String(log.created_at || "").slice(0, 19).replace("T", " "))}</td>
        <td>${esc(log.recipient || "—")}</td>
        <td>${esc(log.event_type || "—")}</td>
        <td>${esc(log.message || "")}</td>
        <td><span class="pill ${log.success ? "green" : "red"}">${esc(log.status || (log.success ? "sent" : "failed"))}</span></td>
      </tr>
    `).join("");
  } else {
    tbody.innerHTML = `<tr><td colspan="5">${renderEmptyState({
      title: isEmployeeSession() ? "No email logs recorded yet" : "Employee sign-in required",
      message: isEmployeeSession()
        ? "Sent, suppressed, and delivery-status logs will appear here once notifications are dispatched."
        : "Sign in as an Employee to inspect automated email delivery logs.",
      actionLabel: isEmployeeSession() ? "" : "Employee Sign-In",
      actionAttr: isEmployeeSession() ? "" : 'data-open-auth="employee"',
    })}</td></tr>`;
  }
}

async function sendBatchEmails(targets, eventType, feedbackId, triggerBtnId = null) {
  const fb = document.getElementById(feedbackId);
  if (!isEmployeeSession()) {
    const msg = "Please sign in as an Employee first to send workflow emails.";
    if (fb) fb.textContent = msg;
    showToast(msg, "error");
    if (typeof openAuthModal === "function") openAuthModal("employee");
    return;
  }
  const withEmail = targets.filter((a) => a.email && a.email.includes("@"));
  if (!withEmail.length) {
    if (fb) fb.textContent = "No selected applicants have a valid email address.";
    showToast("No selected applicants have a valid email address.", "error");
    return;
  }

  const runSend = async () => {
    if (fb) fb.textContent = `Sending ${withEmail.length} email(s)...`;
    let sent = 0;
    let suppressed = 0;
    let failed = 0;
    let lastErr = "";
    for (const a of withEmail) {
      try {
        const payload = {
          event_type: eventType,
          application_id: a.application_id,
          customer_name: a.customer_name,
          risk_classification: a.risk_classification,
          missing_documents: ["Proof of identity", "Recent income verification"],
        };
        if (eventType !== "high_risk_review") {
          payload.recipient_email = a.email;
        }
        const res = await apiPost("/notifications/send", payload);
        if (res.success) sent++;
        else if (res.status === "suppressed") suppressed++;
        else { failed++; lastErr = res.message || "Delivery failed"; }
      } catch (err) {
        failed++;
        lastErr = friendlyError(err);
      }
    }
    setStepper(4);
    const summary = sent === 0 && suppressed === 0 && lastErr
      ? `Error: ${lastErr}`
      : `Done: ${sent} sent, ${suppressed} already sent (suppressed), ${failed} failed.`;
    if (fb) fb.textContent = summary;
    showToast(summary, sent > 0 ? "success" : (suppressed > 0 && failed === 0 ? "info" : "error"));
    trackEvent("batch_email_sent", { event_type: eventType, sent, suppressed, failed });
    await loadEmailLogs();
    renderEmailView();
  };

  if (triggerBtnId) {
    await withLoading(triggerBtnId, "Sending...", runSend);
  } else {
    await runSend();
  }
}

async function loadEmailLogs() {
  if (!isEmployeeSession()) {
    state.emailLogs = [];
    return false;
  }
  try {
    const res = await apiGet("/email/logs?limit=30");
    state.emailLogs = res.logs || [];
    return true;
  } catch (err) {
    state.emailLogs = [];
    if (err.status === 401) {
      clearAuthSession();
      if (typeof updateAuthUI === "function") updateAuthUI();
    } else {
      showErrorBanner(friendlyError(err));
    }
    return false;
  }
}

// ---------- Reports ----------
async function loadReports() {
  const reportsView = document.getElementById("view-reports");
  if (reportsView) clearFormErrors(reportsView);

  const costFields = [
    ["cost-fn", "False Negative (FN)"],
    ["cost-fp", "False Positive (FP)"],
    ["cost-tp", "True Positive (TP)"],
    ["cost-tn", "True Negative (TN)"],
  ];
  const costVals = [];
  let hasErr = false;
  for (const [id, label] of costFields) {
    const raw = (document.getElementById(id)?.value ?? "").trim();
    const num = raw === "" ? NaN : Number(raw);
    if (!Number.isFinite(num) || num < 0) {
      setFieldError(id, `${label} must be a valid non-negative number.`);
      hasErr = true;
    } else {
      costVals.push(num);
    }
  }
  if (hasErr) {
    showToast("Please correct the highlighted cost matrix values.", "error");
    return;
  }
  const [fn, fp, tp, tn] = costVals;
  const qs = `cost_fn=${fn}&cost_fp=${fp}&cost_tp=${tp}&cost_tn=${tn}`;

  try {
    const [comp, costC, prC, rules] = await Promise.all([
      apiGet(`/models/comparison?${qs}`),
      apiGet(`/cost-curves?${qs}`),
      apiGet("/pr-curves"),
      apiGet("/rules"),
    ]);
    hideErrorBanner();

    const rows = comp.models || [];
    const lowest = rows.length ? Math.min(...rows.map((r) => r.at_best.total_cost)) : 0;
    document.getElementById("compare-table").innerHTML =
      `<thead><tr><th>Model</th><th>ROC-AUC</th><th>PR-AUC</th><th>Threshold</th><th>Recall</th><th>Precision</th><th>Cost @ Best (Units)</th><th>Saving</th></tr></thead><tbody>` +
      (rows.map((r) => `
        <tr class="${r.at_best.total_cost === lowest ? "selected-row" : ""}">
          <td><strong>${esc(r.label)}</strong></td>
          <td>${r.roc_auc.toFixed(3)}</td>
          <td>${r.pr_auc.toFixed(3)}</td>
          <td>${r.best_threshold.toFixed(2)}</td>
          <td>${(r.at_best.recall * 100).toFixed(1)}%</td>
          <td>${(r.at_best.precision * 100).toFixed(1)}%</td>
          <td>${Math.round(r.at_best.total_cost).toLocaleString()}</td>
          <td><span class="pill green">${r.saving_pct}%</span></td>
        </tr>
      `).join("") || `<tr><td colspan="8">${renderEmptyState({ title: "No model comparison metrics available" })}</td></tr>`) + `</tbody>`;

    if (comp.baselines) {
      document.getElementById("baselines").textContent =
        `Test set (${Number(comp.test_size || 0).toLocaleString()} rows) baselines (weighted cost units): Approve everyone = ${Math.round(comp.baselines.approve_everyone).toLocaleString()} units, Flag everyone = ${Math.round(comp.baselines.flag_everyone).toLocaleString()} units.`;
    }

    const xgb = rows.find((r) => r.name === "xgboost") || rows[0];
    if (xgb) {
      document.getElementById("dash-threshold").textContent = xgb.best_threshold.toFixed(2);
      document.getElementById("dash-saving").textContent = `ROC-AUC ${xgb.roc_auc.toFixed(3)} · ${xgb.saving_pct}% weighted cost saving`;
    }

    if (state.charts.cost) state.charts.cost.destroy();
    state.charts.cost = new Chart(document.getElementById("cost-chart"), {
      type: "line",
      data: {
        labels: costC.thresholds,
        datasets: Object.entries(costC.curves).map(([name, c]) => ({
          label: `${c.label} (${c.best_threshold.toFixed(2)})`,
          data: c.cost,
          borderColor: MODEL_COLORS[name] || "#ccc",
          borderWidth: name === "xgboost" ? 3 : 1.5,
          pointRadius: 0,
        })),
      },
      options: {
        maintainAspectRatio: false,
        plugins: { legend: { labels: { color: "#cbd5e1" } } },
        scales: {
          x: { title: { display: true, text: "Decision Threshold", color: "#94a3b8" } },
          y: { title: { display: true, text: "Total Cost (Weighted Units)", color: "#94a3b8" } },
        },
      },
    });

    if (state.charts.pr) state.charts.pr.destroy();
    state.charts.pr = new Chart(document.getElementById("pr-chart"), {
      type: "line",
      data: {
        datasets: Object.entries(prC.curves).map(([name, c]) => ({
          label: `${c.label} (AP ${c.average_precision.toFixed(3)})`,
          data: c.points,
          borderColor: MODEL_COLORS[name] || "#ccc",
          borderWidth: name === "xgboost" ? 3 : 1.5,
          pointRadius: 0,
          showLine: true,
        })),
      },
      options: {
        maintainAspectRatio: false,
        scales: { x: { type: "linear", min: 0, max: 1 }, y: { min: 0, max: 1 } },
        plugins: { legend: { labels: { color: "#cbd5e1" } } },
      },
    });

    document.getElementById("policy-text").textContent = rules.policy || "";
    document.getElementById("tree-rules-table").innerHTML =
      `<thead><tr><th>Rule</th><th>Samples</th><th>Default Rate</th></tr></thead><tbody>` +
      ((rules.tree_rules || []).slice(0, 8).map((r) => `
        <tr><td>${esc(r.rule)}</td><td>${r.samples}</td><td>${(r.default_rate * 100).toFixed(1)}%</td></tr>
      `).join("") || `<tr><td colspan="3">${renderEmptyState({ title: "No decision tree rules available" })}</td></tr>`) + `</tbody>`;
    trackEvent("reports_loaded");
  } catch (err) {
    const msg = friendlyError(err);
    showToast(msg, "error");
    showErrorBanner(msg);
  }
}

// ---------- Health & Settings ----------
async function refreshHealth() {
  try {
    const [h, em] = await Promise.all([apiGet("/health"), apiGet("/email/status")]);
    document.getElementById("set-api-status").textContent = h.status === "ok" ? "Online" : "Offline";
    document.getElementById("set-model-status").textContent = h.model_loaded ? `Loaded (${h.model_version})` : "Not loaded";
    document.getElementById("set-mysql-status").textContent = h.mysql_connected ? "Connected" : "Offline (in-memory fallback)";
    document.getElementById("set-smtp-status").textContent = em.configured ? "Configured" : em.message;
    document.getElementById("set-smtp-host").textContent = `${em.smtp_host}:${em.smtp_port}`;

    document.getElementById("dash-system-status").textContent = h.model_loaded ? "Online" : "Degraded";
    document.getElementById("dash-db-status").textContent =
      `MySQL: ${h.mysql_connected ? "Connected" : "Fallback"} · SMTP: ${em.configured ? "Ready" : "Not configured"}`;
  } catch (err) {
    const msg = friendlyError(err);
    document.getElementById("dash-system-status").textContent = "Offline";
    document.getElementById("set-api-status").textContent = msg;
    showErrorBanner(msg);
  }
}

async function loadLatestOrDemoApplicants() {
  if (!isEmployeeSession()) {
    state.applicants = [];
    state.activeBulkId = null;
    return false;
  }
  try {
    const res = await apiGet("/predict/batch/latest");
    if (res.records && res.records.length > 0) {
      state.applicants = res.records.map((r, i) => normalizeApplicant(r, i));
      state.activeBulkId = state.applicants[0]?.customer_id || null;
      const fileNameEl = document.getElementById("csv-file-name");
      const fileMetaEl = document.getElementById("csv-file-meta");
      if (fileNameEl) fileNameEl.textContent = res.source_name || "uploaded.csv";
      if (fileMetaEl) fileMetaEl.textContent = `${state.applicants.length} rows scored`;
      setStepper(3);
      return true;
    }
  } catch (err) {
    if (err.status === 401) {
      clearAuthSession();
      if (typeof updateAuthUI === "function") updateAuthUI();
      return false;
    }
    if (err.status && err.status !== 404) {
      showErrorBanner(friendlyError(err));
    }
  }
  try {
    const res = await apiGet("/demo-applicants?limit=5");
    state.applicants = (res.records || []).map((r, i) => normalizeApplicant(r, i));
    state.activeBulkId = state.applicants[0]?.customer_id || null;
    const fileNameEl = document.getElementById("csv-file-name");
    const fileMetaEl = document.getElementById("csv-file-meta");
    if (fileNameEl) fileNameEl.textContent = "sample_applications_with_emails.csv (demo)";
    if (fileMetaEl) fileMetaEl.textContent = `${state.applicants.length} demo rows loaded`;
    return true;
  } catch (err) {
    state.applicants = [];
    state.activeBulkId = null;
    if (err.status === 401) {
      clearAuthSession();
      if (typeof updateAuthUI === "function") updateAuthUI();
    } else {
      showErrorBanner(friendlyError(err));
    }
    return false;
  }
}
