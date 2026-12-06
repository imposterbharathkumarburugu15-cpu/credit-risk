// ---------- Global Auth, Modal & Onboarding State ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ONBOARDING_STEPS = [
  {
    title: "Welcome to Abhaya Risk Intelligence",
    body: `
      <p>Abhaya scores credit applicants with a cost-sensitive <strong>XGBoost</strong> model calibrated at an optimal threshold (<code>0.35</code>) to balance false negatives and false positives.</p>
      <ul style="margin:10px 0 0 18px; line-height:1.6;">
        <li><strong>Dashboard</strong>: Monitor portfolio exposure, expected credit loss, and priority collections.</li>
        <li><strong>Single &amp; NTC Assessment</strong>: Inspect 46 engineered features, TreeSHAP drivers, and first-time borrower starter limits.</li>
      </ul>
    `,
  },
  {
    title: "Account Verification & Role Access",
    body: `
      <p>Your session determines the workflows available in the portal:</p>
      <ul style="margin:10px 0 0 18px; line-height:1.6;">
        <li><strong>Customers</strong>: Submit private credit applications and track status under Row-Level Security.</li>
        <li><strong>Employees</strong>: Sign in with your Employee Passcode in <em>Settings</em> or the <em>Employee Sign-In</em> tab to run ML scoring, bulk CSV batches, and automated notifications.</li>
        <li><strong>Verify Email</strong>: Check your email verification badge in <em>Settings</em> at any time.</li>
      </ul>
    `,
  },
  {
    title: "Ready to Assess & Policy Transparency",
    body: `
      <p>You can jump right in with sample portfolios in <strong>Bulk Processing</strong>, tune FN/FP weights in <strong>Reports</strong>, or ask the floating <strong>Abhaya Risk Assistant</strong> about thresholds and TreeSHAP.</p>
      <p style="margin-top:10px;">Review our <a href="/privacy.html" style="color:var(--gold-1);">Privacy Policy</a> and <a href="/terms.html" style="color:var(--gold-1);">Terms of Service</a>, or reopen this tour anytime from <strong>Settings</strong>.</p>
    `,
  },
];

let _onboardingStepIdx = 0;

function _isModalOpen(id) {
  const el = document.getElementById(id);
  return Boolean(el && !el.classList.contains("hidden"));
}

function updateAuthUI() {
  const signedIn = Boolean(state.authToken && state.authUser);
  const emp = isEmployeeSession();
  const user = state.authUser;

  const topAuthBtn = document.getElementById("topbar-auth-btn");
  if (topAuthBtn) {
    topAuthBtn.textContent = signedIn ? "Sign Out" : "Sign In";
  }

  const avatarEl = document.getElementById("employee-avatar");
  const labelEl = document.getElementById("employee-label");
  if (avatarEl) {
    const ch = signedIn ? (user.name || user.email || "U").trim().charAt(0).toUpperCase() : "G";
    avatarEl.textContent = ch || "U";
  }
  if (labelEl) {
    if (signedIn) {
      const roleTag = emp ? "Employee" : "Customer";
      labelEl.textContent = `${user.name || user.email} (${roleTag})`;
    } else {
      labelEl.textContent = "Guest";
    }
  }

  const logoutBtn = document.getElementById("logout-btn");
  if (logoutBtn) {
    const span = logoutBtn.querySelector("span");
    if (span) span.textContent = signedIn ? "Logout" : "Sign In";
  }

  const emailDisplay = document.getElementById("account-email-display");
  const verifiedBadge = document.getElementById("account-verified-badge");
  const openVerifyBtn = document.getElementById("open-verify-modal-btn");
  const resendVerifyBtn = document.getElementById("resend-verify-btn");
  const deleteAccBtn = document.getElementById("delete-account-btn");

  if (emailDisplay) {
    emailDisplay.textContent = signedIn ? `${user.email} (${user.role || "customer"})` : "Not signed in";
  }
  if (verifiedBadge) {
    if (!signedIn) {
      verifiedBadge.className = "pill muted";
      verifiedBadge.textContent = "Guest";
    } else if (user.email_verified) {
      verifiedBadge.className = "pill green";
      verifiedBadge.textContent = "Verified";
    } else {
      verifiedBadge.className = "pill amber";
      verifiedBadge.textContent = "Unverified";
    }
  }
  if (openVerifyBtn) {
    openVerifyBtn.disabled = Boolean(signedIn && user.email_verified);
  }
  if (resendVerifyBtn) {
    resendVerifyBtn.disabled = Boolean(signedIn && user.email_verified);
  }
  if (deleteAccBtn) {
    deleteAccBtn.disabled = !signedIn;
  }

  const empKeyInput = document.getElementById("settings-emp-key");
  if (empKeyInput) empKeyInput.value = "";
  const empKeyMsg = document.getElementById("settings-key-msg");
  if (empKeyMsg && emp) {
    empKeyMsg.textContent = "Employee Bearer session is active.";
  } else if (empKeyMsg && !signedIn) {
    empKeyMsg.textContent = "";
  }

  const myAppCard = document.getElementById("my-applications-card");
  if (myAppCard) {
    myAppCard.classList.toggle("hidden", !(signedIn && user.role === "customer"));
  }
}

function switchAuthTab(tabName) {
  const modal = document.getElementById("auth-modal");
  if (!modal) return;
  clearFormErrors(modal);
  modal.querySelectorAll("[data-auth-tab]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.authTab === tabName);
  });
  modal.querySelectorAll("[data-auth-panel]").forEach((form) => {
    form.classList.toggle("hidden", form.dataset.authPanel !== tabName);
  });
  if (tabName === "verify" && state.authUser?.email) {
    const vEmail = document.getElementById("auth-verify-email");
    if (vEmail && !vEmail.value) vEmail.value = state.authUser.email;
  }
  if (tabName === "forgot" && state.authUser?.email) {
    const fEmail = document.getElementById("auth-forgot-email");
    if (fEmail && !fEmail.value) fEmail.value = state.authUser.email;
  }
}

function openAuthModal(defaultTab = "login") {
  const modal = document.getElementById("auth-modal");
  if (!modal) return;
  const onboardModal = document.getElementById("onboarding-modal");
  if (onboardModal && !onboardModal.classList.contains("hidden")) {
    onboardModal.classList.add("hidden");
  }
  switchAuthTab(defaultTab);
  modal.classList.remove("hidden");
  const activePanel = modal.querySelector(`[data-auth-panel="${defaultTab}"]`);
  const firstInput = activePanel?.querySelector("input");
  if (firstInput && typeof firstInput.focus === "function") {
    firstInput.focus();
  }
}

function closeAuthModal() {
  const modal = document.getElementById("auth-modal");
  if (!modal) return;
  modal.classList.add("hidden");
  clearFormErrors(modal);
}

function renderOnboardingStep() {
  const step = ONBOARDING_STEPS[_onboardingStepIdx] || ONBOARDING_STEPS[0];
  const indicator = document.getElementById("onboarding-step-indicator");
  const titleEl = document.getElementById("onboarding-title");
  const bodyEl = document.getElementById("onboarding-body");
  const prevBtn = document.getElementById("onboarding-prev-btn");
  const nextBtn = document.getElementById("onboarding-next-btn");
  const finishBtn = document.getElementById("onboarding-finish-btn");

  if (indicator) indicator.textContent = `Step ${_onboardingStepIdx + 1} of ${ONBOARDING_STEPS.length}`;
  if (titleEl) titleEl.textContent = step.title;
  if (bodyEl) bodyEl.innerHTML = step.body;
  if (prevBtn) prevBtn.disabled = _onboardingStepIdx === 0;
  const isLast = _onboardingStepIdx === ONBOARDING_STEPS.length - 1;
  if (nextBtn) nextBtn.classList.toggle("hidden", isLast);
  if (finishBtn) finishBtn.classList.toggle("hidden", !isLast);
}

function openOnboardingModal(force = false) {
  // Modal precedence (Item 19): never open onboarding on top of auth or delete modals
  if (_isModalOpen("auth-modal") || _isModalOpen("delete-account-modal")) return false;
  if (!force && !shouldShowOnboarding()) return false;
  const modal = document.getElementById("onboarding-modal");
  if (!modal) return false;
  _onboardingStepIdx = 0;
  renderOnboardingStep();
  modal.classList.remove("hidden");
  return true;
}

function shouldShowOnboarding() {
  if (state.authToken && state.authUser) {
    return state.authUser.onboarding_completed === false;
  }
  try {
    return localStorage.getItem(STORAGE_KEYS.ONBOARDING_DONE) !== "true";
  } catch (_) {
    return false;
  }
}

function maybeLaunchOnboarding() {
  if (_isModalOpen("auth-modal") || _isModalOpen("delete-account-modal")) return false;
  if (!shouldShowOnboarding()) return false;
  return openOnboardingModal(false);
}

async function completeOnboarding(skipped = false) {
  const modal = document.getElementById("onboarding-modal");
  if (modal) modal.classList.add("hidden");
  try {
    localStorage.setItem(STORAGE_KEYS.ONBOARDING_DONE, "true");
  } catch (_) {}

  if (state.authToken) {
    try {
      const res = await apiPost("/auth/onboarding", { completed: true });
      const updatedUser = res.user || (state.authUser ? { ...state.authUser, onboarding_completed: true } : null);
      if (updatedUser) setAuthSession(state.authToken, updatedUser);
    } catch (_) {
      if (state.authUser) {
        setAuthSession(state.authToken, { ...state.authUser, onboarding_completed: true });
      }
    }
  }
  updateAuthUI();
  trackEvent("onboarding_completed", { skipped });
}

function openDeleteAccountModal() {
  if (!state.authToken || !state.authUser) {
    showToast("Please sign in before deleting an account.", "error");
    openAuthModal("login");
    return;
  }
  const modal = document.getElementById("delete-account-modal");
  if (!modal) return;
  clearFormErrors(modal);
  const confirmIn = document.getElementById("delete-confirm-input");
  const passIn = document.getElementById("delete-password-input");
  const statusEl = document.getElementById("delete-account-status");
  if (confirmIn) confirmIn.value = "";
  if (passIn) passIn.value = "";
  if (statusEl) statusEl.textContent = "";
  modal.classList.remove("hidden");
  if (confirmIn) confirmIn.focus();
}

function closeDeleteAccountModal() {
  const modal = document.getElementById("delete-account-modal");
  if (!modal) return;
  modal.classList.add("hidden");
  clearFormErrors(modal);
  const passIn = document.getElementById("delete-password-input");
  if (passIn) passIn.value = "";
}

async function syncSessionViews() {
  updateAuthUI();
  if (isEmployeeSession()) {
    state.myApplications = [];
    await Promise.all([loadEmailLogs(), loadLatestOrDemoApplicants()]);
    renderDashboard();
    renderBulkView();
    renderDirectory();
    renderEmailView();
    if (state.applicants[0]) {
      const initialKey = state.applicants[0].email || state.applicants[0].customer_id;
      const singleInput = document.getElementById("single-id-input");
      if (singleInput) singleInput.value = initialKey;
      await loadSingleById(initialKey);
    }
  } else {
    state.applicants = [];
    state.rawCsvRecords = [];
    state.emailLogs = [];
    state.bulkSelectedIds.clear();
    state.emailSelectedIds.clear();
    await loadMyApplications();
    renderDashboard();
    renderBulkView();
    renderDirectory();
    renderEmailView();
    renderSingleEmptyState();
  }
}

async function performLogout() {
  if (state.authToken) {
    try {
      await apiPost("/auth/logout", {});
    } catch (_) {
      // Proceed with local sign-out even if token was already expired
    }
  }
  clearAuthSession();
  state.applicants = [];
  state.rawCsvRecords = [];
  state.emailLogs = [];
  state.myApplications = [];
  state.bulkSelectedIds.clear();
  state.emailSelectedIds.clear();

  const empKeyInput = document.getElementById("settings-emp-key");
  if (empKeyInput) empKeyInput.value = "";
  const empMsg = document.getElementById("settings-key-msg");
  if (empMsg) empMsg.textContent = "";

  updateAuthUI();
  renderDashboard();
  renderBulkView();
  renderDirectory();
  renderEmailView();
  renderSingleEmptyState();
  trackEvent("auth_logout");
  showToast("Signed out successfully.", "info");
  openAuthModal("login");
}

async function loadSampleCsvPortfolio() {
  if (!isEmployeeSession()) {
    showToast("Employee sign-in required to load sample portfolio.", "error");
    openAuthModal("employee");
    return;
  }
  await withLoading("load-sample-csv-btn", "Loading...", async () => {
    try {
      const res = await apiGet("/demo-applicants?limit=15");
      hideErrorBanner();
      state.applicants = (res.records || []).map((r, i) => normalizeApplicant(r, i));
      state.activeBulkId = state.applicants[0]?.customer_id || null;
      document.getElementById("csv-file-name").textContent = "sample_applications_with_emails.csv";
      document.getElementById("csv-file-meta").textContent = `${state.applicants.length} rows loaded`;
      setStepper(3);
      renderBulkView();
      renderDashboard();
      renderDirectory();
      renderEmailView();
      trackEvent("sample_csv_loaded", { row_count: state.applicants.length });
      showToast(`Loaded ${state.applicants.length} sample CSV rows.`, "success");
    } catch (err) {
      const msg = friendlyError(err);
      showToast(msg, "error");
      showErrorBanner(msg);
    }
  });
}

// ---------- Boot & Event Wiring ----------
async function init() {
  const sidebarEl = document.querySelector(".sidebar");
  const backdropEl = document.getElementById("sidebar-backdrop");
  const mobileBtn = document.getElementById("mobile-menu-btn");
  const sidebarCloseBtn = document.getElementById("sidebar-close-btn");

  const openSidebar = () => {
    if (sidebarEl) sidebarEl.classList.add("open");
    if (backdropEl) backdropEl.classList.remove("hidden");
  };
  const closeSidebar = () => {
    if (sidebarEl) sidebarEl.classList.remove("open");
    if (backdropEl) backdropEl.classList.add("hidden");
  };

  if (mobileBtn && sidebarEl) {
    mobileBtn.addEventListener("click", () => {
      if (sidebarEl.classList.contains("open")) closeSidebar();
      else openSidebar();
    });
  }
  if (sidebarCloseBtn) sidebarCloseBtn.addEventListener("click", closeSidebar);
  if (backdropEl) backdropEl.addEventListener("click", closeSidebar);

  // Clear inline validation errors as soon as a user edits a field
  document.addEventListener("input", (e) => {
    if (e.target && e.target.classList?.contains("input-error")) clearFieldError(e.target);
  });
  document.addEventListener("change", (e) => {
    if (e.target && e.target.classList?.contains("input-error")) clearFieldError(e.target);
  });

  // Delegated empty-state CTA handlers
  document.addEventListener("click", (e) => {
    const authBtn = e.target.closest("[data-open-auth]");
    if (authBtn) {
      openAuthModal(authBtn.dataset.openAuth || "login");
      return;
    }
    const emptySample = e.target.closest("[data-empty-sample]");
    if (emptySample) {
      const kind = emptySample.dataset.emptySample || "low";
      const inEl = document.getElementById("single-id-input");
      if (inEl) inEl.value = kind;
      loadSingleById(kind);
      return;
    }
    const emptyAct = e.target.closest("[data-empty-action]");
    if (emptyAct) {
      const act = emptyAct.dataset.emptyAction;
      if (act === "load-sample") loadSampleCsvPortfolio();
      else if (act === "clear-dir-filters") {
        const ds = document.getElementById("dir-search");
        const dr = document.getElementById("dir-risk-filter");
        if (ds) ds.value = "";
        if (dr) dr.value = "ALL";
        renderDirectory();
      }
    }
  });

  // Global Escape handler for drawer, modals, and assistant
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (_isModalOpen("delete-account-modal")) {
      closeDeleteAccountModal();
    } else if (_isModalOpen("onboarding-modal")) {
      document.getElementById("onboarding-modal").classList.add("hidden");
    } else if (_isModalOpen("auth-modal")) {
      closeAuthModal();
    } else if (sidebarEl && sidebarEl.classList.contains("open")) {
      closeSidebar();
    } else {
      const assistPanel = document.getElementById("assistant-panel");
      if (assistPanel && !assistPanel.classList.contains("hidden")) {
        assistPanel.classList.add("hidden");
      }
    }
  });

  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      switchView(btn.dataset.view);
      closeSidebar();
    });
  });
  document.querySelectorAll("[data-goto]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.goto));
  });

  const topbarAuthBtn = document.getElementById("topbar-auth-btn");
  if (topbarAuthBtn) {
    topbarAuthBtn.addEventListener("click", () => {
      if (state.authToken && state.authUser) performLogout();
      else openAuthModal("login");
    });
  }

  const empPill = document.getElementById("employee-pill");
  const handlePillAction = () => {
    if (state.authToken && state.authUser) switchView("settings");
    else openAuthModal("login");
  };
  if (empPill) {
    empPill.addEventListener("click", handlePillAction);
    empPill.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); handlePillAction(); }
    });
  }

  document.getElementById("notif-btn").addEventListener("click", () => switchView("emails"));

  const dashOpenHighRiskBtn = document.getElementById("dash-open-highrisk-btn");
  if (dashOpenHighRiskBtn) {
    dashOpenHighRiskBtn.addEventListener("click", () => {
      state.bulkTab = "default";
      state.bulkPage = 1;
      document.querySelectorAll("[data-bulk-tab]").forEach((b) => {
        b.classList.toggle("active", b.dataset.bulkTab === "default");
      });
      renderBulkView();
      switchView("bulk");
    });
  }
  const dashSendNoticesBtn = document.getElementById("dash-send-notices-btn");
  if (dashSendNoticesBtn) {
    dashSendNoticesBtn.addEventListener("click", () => switchView("emails"));
  }

  document.getElementById("logout-btn").addEventListener("click", () => {
    if (state.authToken) performLogout();
    else openAuthModal("login");
  });

  // Customer RLS Applications Form
  const custAppForm = document.getElementById("submit-customer-app-form");
  if (custAppForm) {
    custAppForm.addEventListener("submit", (e) => {
      e.preventDefault();
      submitCustomerApplication();
    });
  }

  // ---------- Auth Modal Wiring (Items 1, 2, 3, 7, 11) ----------
  const authCloseBtn = document.getElementById("auth-close-btn");
  if (authCloseBtn) authCloseBtn.addEventListener("click", closeAuthModal);

  const authModalBackdrop = document.getElementById("auth-modal");
  if (authModalBackdrop) {
    authModalBackdrop.addEventListener("click", (e) => {
      if (e.target === authModalBackdrop) closeAuthModal();
    });
  }

  document.querySelectorAll("[data-auth-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchAuthTab(btn.dataset.authTab));
  });
  document.querySelectorAll("[data-auth-jump]").forEach((btn) => {
    btn.addEventListener("click", () => switchAuthTab(btn.dataset.authJump));
  });

  const authLoginForm = document.getElementById("auth-login-form");
  if (authLoginForm) {
    authLoginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearFormErrors(authLoginForm);
      const email = (document.getElementById("auth-login-email")?.value || "").trim();
      const password = document.getElementById("auth-login-password")?.value || "";
      const statusEl = document.getElementById("auth-login-status");
      if (statusEl) statusEl.textContent = "";

      let invalid = false;
      if (!EMAIL_RE.test(email)) {
        setFieldError("auth-login-email", "Please enter a valid email address.");
        invalid = true;
      }
      if (!password) {
        setFieldError("auth-login-password", "Password is required.");
        invalid = true;
      }
      if (invalid) return;

      await withLoading("auth-login-submit", "Signing in...", async () => {
        try {
          const res = await apiPost("/auth/login", { email, password });
          hideErrorBanner();
          setAuthSession(res.access_token, res.user);
          document.getElementById("auth-login-password").value = "";
          closeAuthModal();
          await syncSessionViews();
          trackEvent("auth_login", { role: res.user?.role || "customer" });
          showToast(`Welcome back, ${res.user?.name || res.user?.email}!`, "success");
          maybeLaunchOnboarding();
        } catch (err) {
          const msg = friendlyError(err);
          if (statusEl) statusEl.textContent = msg;
          showToast(msg, "error");
        }
      });
    });
  }

  const authRegisterForm = document.getElementById("auth-register-form");
  if (authRegisterForm) {
    authRegisterForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearFormErrors(authRegisterForm);
      const name = (document.getElementById("auth-reg-name")?.value || "").trim();
      const email = (document.getElementById("auth-reg-email")?.value || "").trim();
      const password = document.getElementById("auth-reg-password")?.value || "";
      const statusEl = document.getElementById("auth-reg-status");
      if (statusEl) statusEl.textContent = "";

      let invalid = false;
      if (!name || name.length > 120) {
        setFieldError("auth-reg-name", "Full name is required (max 120 characters).");
        invalid = true;
      }
      if (!EMAIL_RE.test(email)) {
        setFieldError("auth-reg-email", "Please enter a valid email address.");
        invalid = true;
      }
      if (password.length < 6) {
        setFieldError("auth-reg-password", "Password must be at least 6 characters.");
        invalid = true;
      }
      if (invalid) return;

      await withLoading("auth-reg-submit", "Creating...", async () => {
        try {
          const res = await apiPost("/auth/register", { name, email, password });
          hideErrorBanner();
          setAuthSession(res.access_token, res.user);
          document.getElementById("auth-reg-password").value = "";
          closeAuthModal();
          await syncSessionViews();
          trackEvent("auth_register", { role: res.user?.role || "customer" });
          const verStatus = res.verification_notification?.status;
          const note = verStatus === "misconfigured"
            ? "Account created. (Server email delivery is unconfigured; verify later via Settings.)"
            : "Account created! Please check your email for a verification code.";
          showToast(note, "success");
          maybeLaunchOnboarding();
        } catch (err) {
          const msg = friendlyError(err);
          if (statusEl) statusEl.textContent = msg;
          showToast(msg, "error");
        }
      });
    });
  }

  const exchangeEmployeePasscode = async (inputEl, btnEl, statusEl, fromModal) => {
    if (!inputEl) return;
    clearFieldError(inputEl);
    if (statusEl) statusEl.textContent = "";
    const passcode = inputEl.value.trim();
    if (!passcode) {
      setFieldError(inputEl, "Enter your employee passcode.");
      return;
    }
    // Clear passcode from input immediately so raw secret never remains in DOM (Item 11)
    inputEl.value = "";

    await withLoading(btnEl, "Signing in...", async () => {
      try {
        const res = await apiPost("/auth/employee-session", { employee_key: passcode });
        hideErrorBanner();
        setAuthSession(res.access_token, res.user);
        if (statusEl) statusEl.textContent = "Employee Bearer session active.";
        if (fromModal) closeAuthModal();
        await syncSessionViews();
        trackEvent("auth_employee_session");
        showToast("Employee session started.", "success");
        maybeLaunchOnboarding();
      } catch (err) {
        const msg = friendlyError(err);
        if (statusEl) statusEl.textContent = msg;
        showToast(msg, "error");
      } finally {
        inputEl.value = "";
      }
    });
  };

  const authEmployeeForm = document.getElementById("auth-employee-form");
  if (authEmployeeForm) {
    authEmployeeForm.addEventListener("submit", (e) => {
      e.preventDefault();
      exchangeEmployeePasscode(
        document.getElementById("auth-emp-passcode"),
        document.getElementById("auth-emp-submit"),
        document.getElementById("auth-emp-status"),
        true
      );
    });
  }

  const saveEmpKeyBtn = document.getElementById("save-emp-key-btn");
  if (saveEmpKeyBtn) {
    saveEmpKeyBtn.addEventListener("click", () => {
      exchangeEmployeePasscode(
        document.getElementById("settings-emp-key"),
        saveEmpKeyBtn,
        document.getElementById("settings-key-msg"),
        false
      );
    });
  }

  const authForgotForm = document.getElementById("auth-forgot-form");
  if (authForgotForm) {
    authForgotForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearFormErrors(authForgotForm);
      const email = (document.getElementById("auth-forgot-email")?.value || "").trim();
      const statusEl = document.getElementById("auth-forgot-status");
      if (statusEl) statusEl.textContent = "";
      if (!EMAIL_RE.test(email)) {
        setFieldError("auth-forgot-email", "Please enter a valid email address.");
        return;
      }

      await withLoading("auth-forgot-submit", "Sending...", async () => {
        try {
          const res = await apiPost("/auth/forgot-password", { email });
          if (statusEl) statusEl.textContent = res.message || "If an account exists for that email, a reset code has been sent.";
          const resetEmailEl = document.getElementById("auth-reset-email");
          if (resetEmailEl) resetEmailEl.value = email;
          trackEvent("auth_forgot_password");
          showToast("Password reset request processed.", "info");
        } catch (err) {
          const msg = friendlyError(err);
          if (statusEl) statusEl.textContent = msg;
          showToast(msg, "error");
        }
      });
    });
  }

  const authResetForm = document.getElementById("auth-reset-form");
  if (authResetForm) {
    authResetForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearFormErrors(authResetForm);
      const email = (document.getElementById("auth-reset-email")?.value || "").trim();
      const token = (document.getElementById("auth-reset-token")?.value || "").trim();
      const newPassword = document.getElementById("auth-reset-password")?.value || "";
      const statusEl = document.getElementById("auth-reset-status");
      if (statusEl) statusEl.textContent = "";

      let invalid = false;
      if (!EMAIL_RE.test(email)) {
        setFieldError("auth-reset-email", "Please enter a valid email address.");
        invalid = true;
      }
      if (!token) {
        setFieldError("auth-reset-token", "Reset code is required.");
        invalid = true;
      }
      if (newPassword.length < 6) {
        setFieldError("auth-reset-password", "New password must be at least 6 characters.");
        invalid = true;
      }
      if (invalid) return;

      await withLoading("auth-reset-submit", "Updating...", async () => {
        try {
          const res = await apiPost("/auth/reset-password", { email, token, new_password: newPassword });
          document.getElementById("auth-reset-token").value = "";
          document.getElementById("auth-reset-password").value = "";
          const loginEmail = document.getElementById("auth-login-email");
          if (loginEmail) loginEmail.value = email;
          switchAuthTab("login");
          const loginStatus = document.getElementById("auth-login-status");
          if (loginStatus) loginStatus.textContent = res.message || "Password updated. You can now sign in.";
          trackEvent("auth_reset_password");
          showToast("Password updated successfully.", "success");
        } catch (err) {
          const msg = friendlyError(err);
          if (statusEl) statusEl.textContent = msg;
          showToast(msg, "error");
        }
      });
    });
  }

  const authVerifyForm = document.getElementById("auth-verify-form");
  if (authVerifyForm) {
    authVerifyForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearFormErrors(authVerifyForm);
      const email = (document.getElementById("auth-verify-email")?.value || "").trim();
      const token = (document.getElementById("auth-verify-token")?.value || "").trim();
      const statusEl = document.getElementById("auth-verify-status");
      if (statusEl) statusEl.textContent = "";

      let invalid = false;
      if (!EMAIL_RE.test(email)) {
        setFieldError("auth-verify-email", "Please enter a valid email address.");
        invalid = true;
      }
      if (!token) {
        setFieldError("auth-verify-token", "Verification code is required.");
        invalid = true;
      }
      if (invalid) return;

      await withLoading("auth-verify-submit", "Verifying...", async () => {
        try {
          await apiPost("/auth/verify-email", { email, token });
          document.getElementById("auth-verify-token").value = "";
          if (state.authToken && state.authUser && state.authUser.email?.toLowerCase() === email.toLowerCase()) {
            setAuthSession(state.authToken, { ...state.authUser, email_verified: true });
            updateAuthUI();
          }
          if (statusEl) statusEl.textContent = "Email verified successfully.";
          trackEvent("auth_verify_email");
          showToast("Email verified!", "success");
        } catch (err) {
          const msg = friendlyError(err);
          if (statusEl) statusEl.textContent = msg;
          showToast(msg, "error");
        }
      });
    });
  }

  const triggerResendVerification = async (btnId, statusId, emailOverride = "") => {
    const statusEl = document.getElementById(statusId);
    if (statusEl) statusEl.textContent = "";
    const emailToUse = (emailOverride || state.authUser?.email || "").trim();
    if (!state.authToken && !EMAIL_RE.test(emailToUse)) {
      if (statusId === "auth-verify-status") {
        setFieldError("auth-verify-email", "Enter a valid email address to resend the code.");
      } else {
        showToast("Please sign in or enter your email in Verify Email.", "error");
        openAuthModal("verify");
      }
      return;
    }

    await withLoading(btnId, "Sending...", async () => {
      try {
        const payload = emailToUse ? { email: emailToUse } : {};
        const res = await apiPost("/auth/resend-verification", payload);
        const msg = res.status === "misconfigured"
          ? "Email delivery is not configured on the server; contact your administrator."
          : (res.message || "Verification code sent.");
        if (statusEl) statusEl.textContent = msg;
        showToast(msg, res.status === "misconfigured" ? "info" : "success");
        trackEvent("auth_resend_verification");
      } catch (err) {
        const msg = friendlyError(err);
        if (statusEl) statusEl.textContent = msg;
        showToast(msg, "error");
      }
    });
  };

  const modalResendBtn = document.getElementById("auth-verify-resend-btn");
  if (modalResendBtn) {
    modalResendBtn.addEventListener("click", () => {
      const emailVal = document.getElementById("auth-verify-email")?.value || "";
      triggerResendVerification("auth-verify-resend-btn", "auth-verify-status", emailVal);
    });
  }

  const settingsOpenVerifyBtn = document.getElementById("open-verify-modal-btn");
  if (settingsOpenVerifyBtn) {
    settingsOpenVerifyBtn.addEventListener("click", () => openAuthModal("verify"));
  }

  const settingsResendVerifyBtn = document.getElementById("resend-verify-btn");
  if (settingsResendVerifyBtn) {
    settingsResendVerifyBtn.addEventListener("click", () => {
      triggerResendVerification("resend-verify-btn", "settings-verify-msg");
    });
  }

  // ---------- Onboarding Modal Wiring (Item 19) ----------
  const launchOnboardingBtn = document.getElementById("launch-onboarding-btn");
  if (launchOnboardingBtn) {
    launchOnboardingBtn.addEventListener("click", () => openOnboardingModal(true));
  }
  const onbPrevBtn = document.getElementById("onboarding-prev-btn");
  if (onbPrevBtn) {
    onbPrevBtn.addEventListener("click", () => {
      if (_onboardingStepIdx > 0) {
        _onboardingStepIdx--;
        renderOnboardingStep();
      }
    });
  }
  const onbNextBtn = document.getElementById("onboarding-next-btn");
  if (onbNextBtn) {
    onbNextBtn.addEventListener("click", () => {
      if (_onboardingStepIdx < ONBOARDING_STEPS.length - 1) {
        _onboardingStepIdx++;
        renderOnboardingStep();
      }
    });
  }
  const onbSkipBtn = document.getElementById("onboarding-skip-btn");
  if (onbSkipBtn) onbSkipBtn.addEventListener("click", () => completeOnboarding(true));
  const onbFinishBtn = document.getElementById("onboarding-finish-btn");
  if (onbFinishBtn) onbFinishBtn.addEventListener("click", () => completeOnboarding(false));

  // ---------- Delete Account Modal Wiring (Item 18) ----------
  const deleteAccBtn = document.getElementById("delete-account-btn");
  if (deleteAccBtn) deleteAccBtn.addEventListener("click", openDeleteAccountModal);
  const cancelDeleteBtn = document.getElementById("cancel-delete-account-btn");
  if (cancelDeleteBtn) cancelDeleteBtn.addEventListener("click", closeDeleteAccountModal);

  const deleteModalBackdrop = document.getElementById("delete-account-modal");
  if (deleteModalBackdrop) {
    deleteModalBackdrop.addEventListener("click", (e) => {
      if (e.target === deleteModalBackdrop) closeDeleteAccountModal();
    });
  }

  const deleteAccForm = document.getElementById("delete-account-form");
  if (deleteAccForm) {
    deleteAccForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearFormErrors(deleteAccForm);
      const confirmation = (document.getElementById("delete-confirm-input")?.value || "").trim();
      const password = document.getElementById("delete-password-input")?.value || "";
      const statusEl = document.getElementById("delete-account-status");
      if (statusEl) statusEl.textContent = "";

      let invalid = false;
      if (confirmation !== "DELETE") {
        setFieldError("delete-confirm-input", 'Type "DELETE" exactly to confirm.');
        invalid = true;
      }
      if (!password) {
        setFieldError("delete-password-input", "Current password is required.");
        invalid = true;
      }
      if (invalid) return;

      await withLoading("confirm-delete-account-btn", "Deleting...", async () => {
        try {
          await apiDelete("/auth/account", { password, confirmation: "DELETE" });
          closeDeleteAccountModal();
          clearAuthSession();
          state.applicants = [];
          state.rawCsvRecords = [];
          state.emailLogs = [];
          state.myApplications = [];
          state.bulkSelectedIds.clear();
          state.emailSelectedIds.clear();
          updateAuthUI();
          renderDashboard();
          renderBulkView();
          renderDirectory();
          renderEmailView();
          renderSingleEmptyState();
          trackEvent("account_deleted");
          showToast("Your account has been permanently deleted.", "info");
        } catch (err) {
          const msg = friendlyError(err);
          if (statusEl) statusEl.textContent = msg;
          showToast(msg, "error");
        }
      });
    });
  }

  // ---------- Health Button ----------
  document.getElementById("refresh-health-btn").addEventListener("click", () => {
    withLoading("refresh-health-btn", "Refreshing...", refreshHealth);
  });

  // ---------- Single Applicant ----------
  document.getElementById("fetch-single-btn").addEventListener("click", () => {
    withLoading("fetch-single-btn", "Loading...", () =>
      loadSingleById(document.getElementById("single-id-input").value)
    );
  });
  document.getElementById("single-id-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      withLoading("fetch-single-btn", "Loading...", () => loadSingleById(e.target.value));
    }
  });

  const sendSingleApplicantEmail = async (triggerBtnId) => {
    const app = state.currentSingleApp;
    if (!app) {
      showToast("Please load and score an applicant first.", "error");
      return;
    }
    const typedEmail = document.getElementById("single-id-input").value.trim();
    const recipient = (typedEmail.includes("@") ? typedEmail : app.email) || "";
    if (!EMAIL_RE.test(recipient)) {
      setFieldError("single-id-input", "Enter a valid applicant email address first.");
      showToast("Enter a valid email address in Applicant Email first.", "error");
      return;
    }
    if (!isEmployeeSession()) {
      showToast("Please sign in as an Employee first.", "error");
      openAuthModal("employee");
      return;
    }
    await withLoading(triggerBtnId, "Sending...", async () => {
      try {
        const isLowScore = app.risk_classification === "HIGH" || app.score < 560;
        const res = await apiPost("/notifications/send", {
          event_type: isLowScore ? "credit_limit_adjustment" : "application_submitted",
          recipient_email: recipient,
          application_id: app.application_id,
          customer_name: app.customer_name,
          risk_classification: app.risk_classification,
        });
        showToast(res.success ? `Email sent to ${recipient}` : `Email status: ${res.message}`, res.success ? "success" : "info");
        trackEvent("single_email_sent", { success: Boolean(res.success) });
        await loadEmailLogs();
      } catch (err) {
        const msg = friendlyError(err);
        showToast(msg, "error");
        showErrorBanner(msg);
      }
    });
  };
  document.getElementById("single-send-email-btn").addEventListener("click", () => sendSingleApplicantEmail("single-send-email-btn"));
  const srNotifyBtn = document.getElementById("sr-notify-btn");
  if (srNotifyBtn) srNotifyBtn.addEventListener("click", () => sendSingleApplicantEmail("sr-notify-btn"));
  document.querySelectorAll("[data-sample-kind]").forEach((b) => {
    b.addEventListener("click", () => {
      document.getElementById("single-id-input").value = b.dataset.sampleKind;
      loadSingleById(b.dataset.sampleKind);
    });
  });

  const scoreCustom23 = async (rawObj) => {
    if (!isEmployeeSession()) {
      showToast("Please sign in as an Employee to score applicants.", "error");
      openAuthModal("employee");
      return;
    }
    await withLoading("score-custom-23-btn", "Scoring...", async () => {
      try {
        const formEmail = (document.getElementById("in-EMAIL")?.value || "").trim();
        const emailToUse = rawObj.email || formEmail;
        if (emailToUse && !rawObj.email) rawObj.email = emailToUse;
        const pred = await apiPost("/predict", rawObj);
        hideErrorBanner();
        const app = normalizeApplicant({
          customer_id: rawObj.customer_id || rawObj.record_id || "CUSTOM-23",
          customer_name: rawObj.customer_name || "Custom Applicant",
          email: emailToUse,
          default_probability: pred.default_probability,
          risk_classification: pred.risk_classification,
          suggested_action: pred.suggested_action,
          flagged: pred.flagged,
          features_summary: {
            limit_bal: rawObj.LIMIT_BAL,
            age: rawObj.AGE,
            sex: rawObj.SEX,
            education: rawObj.EDUCATION,
            marriage: rawObj.MARRIAGE,
            bills: [1, 2, 3, 4, 5, 6].map((i) => rawObj[`BILL_AMT${i}`] || 0),
            payments: [1, 2, 3, 4, 5, 6].map((i) => rawObj[`PAY_AMT${i}`] || 0),
            pay_statuses: PAY_KEYS.map((k) => rawObj[k] || 0),
          },
        });
        document.getElementById("single-id-input").value = app.email || app.customer_id;
        renderSingleApplicant(app, pred.reasons || []);
        trackEvent("single_custom_score", { risk: app.risk_classification });
        showToast(`Scored all 46 features: ${app.risk_classification} Risk (${app.score}/900)`, "success");
      } catch (err) {
        const msg = friendlyError(err);
        showToast(msg, "error");
        showErrorBanner(msg);
      }
    });
  };

  document.getElementById("score-custom-23-btn").addEventListener("click", () => {
    try {
      const payload = readRaw23FromForm();
      scoreCustom23(payload);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  const toggle23Btn = document.getElementById("toggle-23-btn");
  const adv23Wrap = document.getElementById("advanced-23-wrap");
  if (toggle23Btn && adv23Wrap) {
    toggle23Btn.addEventListener("click", () => {
      const hidden = adv23Wrap.classList.toggle("hidden");
      toggle23Btn.textContent = hidden ? "Show All 23 Inputs" : "Use Final 9 Inputs";
    });
  }

  // Case 2: Existing vs New-to-Credit (NTC) tabs & handlers
  document.querySelectorAll("[data-single-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-single-mode]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const isNtc = btn.dataset.singleMode === "ntc";
      const exWrap = document.getElementById("single-existing-wrap");
      exWrap.style.display = isNtc ? "none" : "flex";
      document.getElementById("single-ntc-wrap").classList.toggle("hidden", !isNtc);
      trackEvent("single_mode_switch", { mode: btn.dataset.singleMode });
    });
  });

  const ntcDocs = [];
  document.getElementById("ntc-doc-input").addEventListener("change", async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    if (!isEmployeeSession()) {
      showToast("Please sign in as an Employee to run document OCR.", "error");
      openAuthModal("employee");
      return;
    }
    ntcDocs.length = 0;
    files.forEach((f) => ntcDocs.push(f.name));
    document.getElementById("ntc-doc-list").textContent = `Attached: ${ntcDocs.join(", ")} (running OCR...)`;
    showToast("Running OCR extraction on uploaded document(s)...", "info");

    try {
      const toBase64 = (file) => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ filename: file.name, content_base64: String(reader.result || "") });
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const encodedFiles = await Promise.all(files.slice(0, 5).map(toBase64));
      const ocrRes = await apiPost("/ntc/ocr", { files: encodedFiles });
      document.getElementById("ntc-doc-text").value = ocrRes.extracted_text || "";
      if (ocrRes.monthly_income != null) {
        document.getElementById("ntc-income").value = String(ocrRes.monthly_income);
      }
      if (ocrRes.existing_monthly_debt != null) {
        document.getElementById("ntc-debt").value = String(ocrRes.existing_monthly_debt);
      }
      document.getElementById("ntc-doc-list").textContent = `Attached & OCR scanned: ${ntcDocs.join(", ")}`;
      showToast(
        ocrRes.extracted_text
          ? "OCR extraction complete!"
          : "No readable text found in document; please enter Income & EMI manually.",
        ocrRes.extracted_text ? "success" : "info"
      );
    } catch (err) {
      document.getElementById("ntc-doc-list").textContent = `Attached: ${ntcDocs.join(", ")}`;
      showToast(friendlyError(err), "error");
    }
  });

  document.getElementById("ntc-sample-btn").addEventListener("click", () => {
    clearFormErrors("#single-ntc-wrap");
    ntcDocs.length = 0;
    ntcDocs.push("PAN_Card.pdf", "Salary_Slip_Nov2026.txt");
    document.getElementById("ntc-doc-list").textContent = `Attached: ${ntcDocs.join(", ")}`;
    document.getElementById("ntc-doc-text").value =
      "Employee: Aarav Verma\nMonthly Income: ₹45,000\nExisting Education Loan EMI: ₹8,000\nBank: HDFC Salary Account";
    document.getElementById("ntc-income").value = "45000";
    document.getElementById("ntc-debt").value = "8000";
    showToast("Sample payslip extracted into Income & Debt fields.", "info");
  });

  let latestNtcRes = null;
  document.getElementById("ntc-assess-btn").addEventListener("click", async () => {
    clearFormErrors("#single-ntc-wrap");
    const emailVal = (document.getElementById("ntc-email")?.value || "").trim();
    const nameVal = (document.getElementById("ntc-name")?.value || "").trim();
    const incStr = (document.getElementById("ntc-income")?.value || "").trim();
    const debtStr = (document.getElementById("ntc-debt")?.value || "").trim();
    const docText = (document.getElementById("ntc-doc-text")?.value || "").trim();

    let invalid = false;
    if (emailVal && !EMAIL_RE.test(emailVal)) {
      setFieldError("ntc-email", "Please enter a valid applicant email address.");
      invalid = true;
    }
    if (!nameVal) {
      setFieldError("ntc-name", "Applicant name is required.");
      invalid = true;
    }
    if (incStr !== "") {
      const incNum = Number(incStr);
      if (!Number.isFinite(incNum) || incNum <= 0) {
        setFieldError("ntc-income", "Monthly income must be greater than 0.");
        invalid = true;
      }
    } else if (!docText) {
      setFieldError("ntc-income", "Enter monthly income or upload/paste a payslip.");
      invalid = true;
    }
    if (debtStr !== "") {
      const debtNum = Number(debtStr);
      if (!Number.isFinite(debtNum) || debtNum < 0) {
        setFieldError("ntc-debt", "Existing monthly debt cannot be negative.");
        invalid = true;
      }
    } else if (!docText) {
      setFieldError("ntc-debt", "Enter existing monthly debt (0 if none).");
      invalid = true;
    }
    if (invalid) return;

    if (!isEmployeeSession()) {
      showToast("Please sign in as an Employee to run NTC assessments.", "error");
      openAuthModal("employee");
      return;
    }

    await withLoading("ntc-assess-btn", "Assessing...", async () => {
      try {
        const res = await apiPost("/ntc/assess", {
          applicant_name: nameVal || "New Applicant",
          email: emailVal || null,
          employment_type: document.getElementById("ntc-emp").value,
          monthly_income: incStr === "" ? null : Number(incStr),
          existing_monthly_debt: debtStr === "" ? null : Number(debtStr),
          documents_provided: ntcDocs,
          extracted_text: docText || null,
        });
        hideErrorBanner();
        latestNtcRes = res;
        const probEl = document.getElementById("ntc-res-prob");
        if (probEl) {
          probEl.textContent = res.default_probability != null
            ? `${(res.default_probability * 100).toFixed(1)}%`
            : "--";
        }
        document.getElementById("ntc-res-dti").textContent = `${res.dti_pct}%`;
        document.getElementById("ntc-res-disp").textContent = fmtINR(res.disposable_income);
        document.getElementById("ntc-res-limit").textContent = fmtINR(res.starter_credit_limit);
        document.getElementById("ntc-res-risk").innerHTML = `<span class="pill ${riskPillClass(res.risk_classification)}">${esc(res.risk_classification)}</span>`;
        const modelTag = res.ntc_model_used
          ? ` [Synthetic Demo Model: ${res.ntc_model_used}${res.ntc_model_roc_auc ? `, AUC ${res.ntc_model_roc_auc}` : ""} — for demonstration only, not trained on live bureau data]`
          : " [Synthetic Demo Random Forest — for demonstration only, not trained on live bureau data]";
        document.getElementById("ntc-res-action").textContent =
          `${res.recommended_action}${modelTag}${res.missing_documents.length ? ` Missing docs: ${res.missing_documents.join(", ")}.` : ""}`;
        trackEvent("ntc_assess", { risk: res.risk_classification });
        showToast(`NTC Starter Limit: ${fmtINR(res.starter_credit_limit)} (${res.risk_classification})`, "success");
      } catch (err) {
        const msg = friendlyError(err);
        showToast(msg, "error");
        showErrorBanner(msg);
      }
    });
  });

  const sendNtcEmail = async (eventType, btnId) => {
    const emailInput = document.getElementById("ntc-email");
    clearFieldError(emailInput);
    const recipient = (emailInput?.value || "").trim();
    if (!EMAIL_RE.test(recipient)) {
      setFieldError("ntc-email", "Enter a valid Applicant Email to send notifications.");
      showToast("Enter a valid Applicant Email in the New-to-Credit form.", "error");
      return;
    }
    if (!isEmployeeSession()) {
      showToast("Please sign in as an Employee first.", "error");
      openAuthModal("employee");
      return;
    }
    if (eventType === "final_decision" && !latestNtcRes) {
      showToast("Click Assess & Set Starter Limit before sending the decision email.", "error");
      return;
    }
    const appId = `NTC-${recipient.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8)}`;
    const decText = latestNtcRes?.risk_classification === "HIGH"
      ? "SECURED CARD ONLY (₹10,000 LIMIT)"
      : `APPROVED (STARTER LIMIT ${fmtINR(latestNtcRes?.starter_credit_limit || 20000)})`;

    await withLoading(btnId, "Sending...", async () => {
      try {
        const res = await apiPost("/notifications/send", {
          event_type: eventType,
          recipient_email: recipient,
          application_id: appId,
          customer_name: document.getElementById("ntc-name").value.trim() || "Applicant",
          decision: decText,
          risk_classification: latestNtcRes?.risk_classification || "MEDIUM",
          missing_documents: latestNtcRes?.missing_documents?.length ? latestNtcRes.missing_documents : ["Income Proof", "6-Month Bank Statement"],
        });
        showToast(res.success ? `Email sent to ${recipient}` : res.message, res.success ? "success" : "info");
        trackEvent("ntc_email_sent", { event_type: eventType });
        await loadEmailLogs();
      } catch (err) {
        const msg = friendlyError(err);
        showToast(msg, "error");
        showErrorBanner(msg);
      }
    });
  };
  document.getElementById("ntc-send-missing-btn").addEventListener("click", () => sendNtcEmail("missing_documents", "ntc-send-missing-btn"));
  document.getElementById("ntc-send-approval-btn").addEventListener("click", () => sendNtcEmail("final_decision", "ntc-send-approval-btn"));

  document.getElementById("single-csv-input").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const rows = parseCSV(String(ev.target.result || ""));
      if (!rows.length) {
        showToast("CSV file has no data rows.", "error");
        return;
      }
      const row = rows[0];
      if (row.utilization_latest !== undefined && row.PAY_0 === undefined) {
        if (row.email) document.getElementById("in-EMAIL").value = row.email;
        if (row.LIMIT_BAL != null) document.getElementById("in-LIMIT_BAL").value = row.LIMIT_BAL;
        if (row.AGE != null) document.getElementById("in-AGE").value = row.AGE;
        if (row.MARRIAGE != null) document.getElementById("in-MARRIAGE").value = String(row.MARRIAGE);
        if (row.SEX != null) document.getElementById("in-SEX").value = String(row.SEX);
        document.getElementById("in-UTIL_LATEST").value = row.utilization_latest;
        document.getElementById("in-UTIL_MEAN_6M").value = row.utilization_mean_6m ?? row.utilization_latest;
        document.getElementById("in-RECENT_LATE_3M").value = row.recent_late_month_count_3m ?? 0;
        document.getElementById("in-SEVERE_LATE_6M").value = row.severe_late_month_count_6m ?? 0;
        document.getElementById("in-ACTIVE_PAY_6M").value = row.payment_active_months_6m ?? 6;
        document.getElementById("in-CONSEC_LATE").value = row.consecutive_recent_late_months ?? 0;
        try {
          const payload = readRaw23FromForm();
          payload.customer_name = row.customer_name || "Custom Applicant";
          payload.email = row.email || "";
          scoreCustom23(payload);
        } catch (err) {
          showToast(err.message, "error");
        }
      } else {
        scoreCustom23(row);
      }
      e.target.value = "";
    };
    reader.readAsText(file);
  });

  // CSV Upload & Drag/Drop
  const dropzone = document.getElementById("csv-dropzone");
  const fileInput = document.getElementById("csv-file-input");
  const handleFile = (file) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      const parsed = parseCSV(String(e.target.result || ""));
      state.rawCsvRecords = parsed;
      document.getElementById("csv-file-name").textContent = file.name;
      document.getElementById("csv-file-meta").textContent = `${parsed.length} rows ready · ${(file.size / 1024).toFixed(1)} KB`;
      document.getElementById("bulk-status-text").textContent = `Uploaded ${file.name} (${parsed.length} rows). Click ▶ Start Prediction to split Default & No Default.`;
      setStepper(1);
      trackEvent("csv_uploaded", { row_count: parsed.length });
      showToast(`Uploaded ${file.name} (${parsed.length} rows). Click ▶ Start Prediction.`, "info");
    };
    reader.readAsText(file);
  };

  fileInput.addEventListener("change", (e) => handleFile(e.target.files[0]));
  dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("dragover"); });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    handleFile(e.dataTransfer.files[0]);
  });

  document.getElementById("load-sample-csv-btn").addEventListener("click", loadSampleCsvPortfolio);

  document.getElementById("clear-csv-btn").addEventListener("click", () => {
    state.applicants = [];
    state.rawCsvRecords = [];
    state.bulkSelectedIds.clear();
    fileInput.value = "";
    document.getElementById("csv-file-name").textContent = "No file selected";
    document.getElementById("csv-file-meta").textContent = "0 rows";
    document.getElementById("bulk-status-text").textContent = "Upload a CSV file or click Load Sample CSV.";
    setStepper(1);
    renderBulkView();
    renderDashboard();
    renderDirectory();
    if (isEmployeeSession()) {
      apiDelete("/predict/batch/latest").catch(() => {});
    }
  });

  document.getElementById("run-bulk-btn").addEventListener("click", () => {
    if (state.rawCsvRecords.length) {
      runBulkPrediction(state.rawCsvRecords, document.getElementById("csv-file-name").textContent);
    } else {
      showToast("Upload a CSV file or click Load Sample CSV first.", "info");
    }
  });

  document.getElementById("export-bulk-btn").addEventListener("click", () => {
    if (!state.applicants.length) {
      showToast("No scored applicants to export.", "error");
      return;
    }
    const csvCell = (val) => `"${String(val == null ? "" : val).replace(/"/g, '""')}"`;
    const headers = ["customer_id", "customer_name", "email", "credit_score", "default_probability", "risk_classification", "due_amount", "due_date"];
    const csvRows = [headers.join(",")].concat(
      state.applicants.map((a) => [
        csvCell(a.customer_id),
        csvCell(a.customer_name),
        csvCell(a.email),
        csvCell(a.score),
        csvCell(a.default_probability.toFixed(4)),
        csvCell(a.risk_classification),
        csvCell(a.due_amount),
        csvCell(a.due_date),
      ].join(","))
    );
    const blob = new Blob([csvRows.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "abhaya_scored_applicants.csv";
    link.click();
    URL.revokeObjectURL(url);
    trackEvent("bulk_export_csv", { row_count: state.applicants.length });
    showToast(`Exported ${state.applicants.length} scored rows to CSV.`, "success");
  });

  document.querySelectorAll("[data-bulk-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-bulk-tab]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.bulkTab = btn.dataset.bulkTab;
      state.bulkPage = 1;
      renderBulkView();
    });
  });

  document.getElementById("bulk-search-input").addEventListener("input", () => { state.bulkPage = 1; renderBulkView(); });
  document.getElementById("bulk-page-size").addEventListener("change", (e) => {
    state.bulkPageSize = Number(e.target.value) || 5;
    state.bulkPage = 1;
    renderBulkView();
  });
  document.getElementById("bulk-select-all").addEventListener("change", (e) => {
    const list = getBulkFilteredList();
    list.forEach((a) => e.target.checked ? state.bulkSelectedIds.add(a.customer_id) : state.bulkSelectedIds.delete(a.customer_id));
    renderBulkView();
  });

  document.getElementById("bulk-send-email-btn").addEventListener("click", () => {
    const mode = document.querySelector('input[name="bulk-email-target"]:checked').value;
    let targets = [];
    if (mode === "selected") targets = state.applicants.filter((a) => state.bulkSelectedIds.has(a.customer_id));
    else if (mode === "default") targets = state.applicants.filter((a) => a.flagged || a.risk_classification === "HIGH");
    else targets = state.applicants.filter((a) => !(a.flagged || a.risk_classification === "HIGH"));
    sendBatchEmails(targets, mode === "default" ? "credit_limit_adjustment" : "application_submitted", "bulk-email-feedback", "bulk-send-email-btn");
  });

  // Directory filters
  document.getElementById("dir-search").addEventListener("input", renderDirectory);
  document.getElementById("dir-risk-filter").addEventListener("change", renderDirectory);

  // Email view filters & actions
  document.querySelectorAll("[data-email-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-email-tab]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.emailTab = btn.dataset.emailTab;
      renderEmailView();
    });
  });
  document.getElementById("email-risk-filter").addEventListener("change", renderEmailView);
  document.getElementById("email-search-input").addEventListener("input", renderEmailView);
  document.getElementById("email-template-select").addEventListener("change", renderEmailPreview);
  document.getElementById("email-select-all").addEventListener("change", (e) => {
    getEmailFilteredRows().forEach((a) =>
      e.target.checked ? state.emailSelectedIds.add(a.customer_id) : state.emailSelectedIds.delete(a.customer_id)
    );
    renderEmailView();
  });
  document.getElementById("email-page-send-btn").addEventListener("click", () => {
    const mode = document.querySelector('input[name="email-page-target"]:checked').value;
    const eligible = state.applicants.filter((a) => a.email && a.email.includes("@"));
    let targets = [];
    if (mode === "selected") targets = eligible.filter((a) => state.emailSelectedIds.has(a.customer_id));
    else if (mode === "high") targets = eligible.filter((a) => a.risk_classification === "HIGH" || a.flagged);
    else targets = eligible;
    const tpl = document.getElementById("email-template-select").value;
    sendBatchEmails(targets, tpl, "email-page-feedback", "email-page-send-btn");
  });
  document.getElementById("refresh-logs-btn").addEventListener("click", async () => {
    await withLoading("refresh-logs-btn", "Refreshing...", async () => {
      await loadEmailLogs();
      renderEmailLogs();
    });
  });

  // Reports & Chatbot
  document.getElementById("apply-costs-btn").addEventListener("click", () => {
    withLoading("apply-costs-btn", "Recalculating...", loadReports);
  });
  const sendChat = async () => {
    const input = document.getElementById("chat-input");
    const msg = input.value.trim();
    if (!msg) return;
    const replyEl = document.getElementById("chat-reply");
    replyEl.classList.remove("hidden");
    replyEl.textContent = "Thinking...";
    await withLoading("chat-send-btn", "...", async () => {
      try {
        const res = await apiPost("/chatbot", { message: msg });
        replyEl.textContent = res.reply;
        trackEvent("chatbot_ask");
      } catch (err) {
        replyEl.textContent = friendlyError(err);
      }
    });
  };
  document.getElementById("chat-send-btn").addEventListener("click", sendChat);
  document.getElementById("chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") sendChat();
  });

  const assistPanel = document.getElementById("assistant-panel");
  document.getElementById("assistant-toggle-btn").addEventListener("click", () => {
    assistPanel.classList.toggle("hidden");
    if (!assistPanel.classList.contains("hidden")) {
      document.getElementById("chat-input").focus();
    }
  });
  document.getElementById("assistant-close-btn").addEventListener("click", () => {
    assistPanel.classList.add("hidden");
  });
  document.querySelectorAll("[data-chat-q]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("chat-input").value = btn.dataset.chatQ;
      sendChat();
    });
  });

  // Validate stored Bearer token before firing role-restricted calls (Items 1, 10, 11)
  if (state.authToken) {
    try {
      const me = await apiGet("/auth/me");
      if (me && me.user) {
        setAuthSession(state.authToken, me.user);
      }
    } catch (err) {
      if (err.status === 401) {
        clearAuthSession();
      }
    }
  }

  updateAuthUI();

  // Initial data load (role-gated so guests/customers do not fire 403 bursts)
  await Promise.all([
    refreshHealth(),
    loadReports(),
    isEmployeeSession() ? loadEmailLogs() : Promise.resolve(false),
    isEmployeeSession() ? loadLatestOrDemoApplicants() : loadMyApplications(),
  ]);

  renderDashboard();
  renderBulkView();
  renderDirectory();
  renderEmailView();
  if (state.applicants[0]) {
    const initialKey = state.applicants[0].email || state.applicants[0].customer_id;
    document.getElementById("single-id-input").value = initialKey;
    await loadSingleById(initialKey);
  } else {
    renderSingleEmptyState();
  }

  maybeLaunchOnboarding();
}

init();
