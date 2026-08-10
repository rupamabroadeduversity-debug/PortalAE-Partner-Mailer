const DEFAULT_PARTNERS = [];
const state = {
  rows: DEFAULT_PARTNERS,
  columns: [],
  partners: [],
  selected: new Set(),
  delivery: new Map(),
  activeIndex: 0,
  search: "",
  isSending: false,
  stopRequested: false,
  sendController: null
};
let xlsxLoadPromise;
let sendConfig = {
  sendGapMs: 30000
};

const els = {
  sheetInput: document.getElementById("sheetInput"),
  fileName: document.getElementById("fileName"),
  partnerCount: document.getElementById("partnerCount"),
  heroStatus: document.getElementById("heroStatus"),
  companyColumn: document.getElementById("companyColumn"),
  emailColumn: document.getElementById("emailColumn"),
  subjectInput: document.getElementById("subjectInput"),
  inactiveDays: document.getElementById("inactiveDays"),
  portalUrl: document.getElementById("portalUrl"),
  partnerList: document.getElementById("partnerList"),
  searchInput: document.getElementById("searchInput"),
  clearSearchBtn: document.getElementById("clearSearchBtn"),
  selectAllBtn: document.getElementById("selectAllBtn"),
  sendSelectedBtn: document.getElementById("sendSelectedBtn"),
  sendPaceNote: document.getElementById("sendPaceNote"),
  themeToggle: document.getElementById("themeToggle"),
  themeLabel: document.getElementById("themeLabel"),
  prevPartnerBtn: document.getElementById("prevPartnerBtn"),
  nextPartnerBtn: document.getElementById("nextPartnerBtn"),
  partnerPosition: document.getElementById("partnerPosition"),
  statusText: document.getElementById("statusText"),
  pageTabs: document.getElementById("pageTabs"),
  previewFrame: document.getElementById("previewFrame"),
  previewHint: document.getElementById("previewHint")
};

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("portalae-theme", theme);
  els.themeLabel.textContent = theme === "dark" ? "Dark" : "Light";
  els.themeToggle.setAttribute("aria-label", theme === "dark" ? "Switch to light mode" : "Switch to dark mode");
}

function initTheme() {
  const savedTheme = localStorage.getItem("portalae-theme");
  const preferredTheme = window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  applyTheme(savedTheme || preferredTheme);
}

function normalizeHeader(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

function detectColumn(columns, preferred) {
  const normalized = columns.map((column) => ({
    original: column,
    key: normalizeHeader(column)
  }));

  const companyKeys = ["partnerscompanyname", "partnercompanyname", "companyname", "company", "partnername", "partnersname"];
  const emailKeys = ["partnersemail", "partneremail", "email", "emailid", "mail", "mailid"];
  const keys = preferred === "company" ? companyKeys : emailKeys;

  return normalized.find((column) => keys.includes(column.key))?.original || "";
}

function validateSheetColumns(columns) {
  const company = detectColumn(columns, "company");
  const email = detectColumn(columns, "email");

  if (!company || !email) {
    throw new Error("Wrong sheet format. Please use the sample format with partner company and email columns.");
  }

  if (company === email) {
    throw new Error("Wrong sheet format. Company and email must be separate columns.");
  }

  return { company, email };
}

function countValidEmails(rows, emailKey) {
  return rows.filter((row) => isValidEmail(row[emailKey])).length;
}

function setStatus(message, type = "success") {
  els.statusText.textContent = message;
  els.statusText.classList.toggle("error", type === "error");
}

function resetDeliveryStatus() {
  state.delivery = new Map(state.partners.map((partner) => [partner.id, "pending"]));
}

function setDeliveryStatus(partnerId, status) {
  state.delivery.set(partnerId, status);
  renderPartnerList();
}

function deliveryMeta(status) {
  if (status === "sent") return { className: "sent", label: "Sent", symbol: "" };
  if (status === "sending") return { className: "sending", label: "Sending", symbol: "" };
  if (status === "waiting") return { className: "waiting", label: "Waiting", symbol: "" };
  if (status === "failed") return { className: "failed", label: "Failed", symbol: "" };
  if (status === "stopped") return { className: "stopped", label: "Stopped", symbol: "" };
  return { className: "pending", label: "Not sent", symbol: "" };
}

function formatSeconds(ms) {
  return `${Math.ceil(ms / 1000)}s`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitBeforeNextSend(ms, onTick = () => {}) {
  let remainingMs = ms;

  while (remainingMs > 0) {
    if (state.stopRequested) return false;
    onTick(remainingMs);
    const waitMs = Math.min(1000, remainingMs);
    await delay(waitMs);
    remainingMs -= waitMs;
  }

  return !state.stopRequested;
}

async function loadSendConfig() {
  try {
    const response = await fetch("/api/health");
    const result = await response.json();
    if (result?.sendGapMs >= 0) {
      sendConfig.sendGapMs = Number(result.sendGapMs);
    }
  } catch {
    sendConfig.sendGapMs = 30000;
  }

  els.sendPaceNote.textContent = sendConfig.sendGapMs
    ? `Hostinger-safe delivery: selected mails are sent one by one with about ${formatSeconds(sendConfig.sendGapMs)} between sends.`
    : "Mail delivery uses the configured SMTP account. Selected mails are sent one by one.";
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      existing.addEventListener("load", resolve, { once: true });
      existing.addEventListener("error", reject, { once: true });
      return;
    }

    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = resolve;
    script.onerror = () => reject(new Error("Could not load the Excel parser. Please check your internet connection."));
    document.head.appendChild(script);
  });
}

async function getXlsx() {
  if (window.XLSX) return window.XLSX;

  xlsxLoadPromise ||= loadScript("https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js");
  await xlsxLoadPromise;

  if (!window.XLSX) {
    throw new Error("Excel parser did not initialize.");
  }

  return window.XLSX;
}

function getSettings() {
  return {
    subject: els.subjectInput.value.trim() || "PortalAE Weekly Activity Reminder - Inactive for 10 Days",
    inactiveDays: Math.max(1, Number(els.inactiveDays.value || 10)),
    portalUrl: els.portalUrl.value.trim() || "https://www.portalae.com"
  };
}

function readPartnersFromRows() {
  const companyKey = els.companyColumn.value;
  const emailKey = els.emailColumn.value;

  state.partners = state.rows
    .map((row, index) => ({
      id: `${index}-${String(row[emailKey] || "").trim()}`,
      company: String(row[companyKey] || "").trim(),
      email: String(row[emailKey] || "").trim()
    }))
    .filter((partner) => partner.company && partner.email);

  state.selected = new Set(state.partners.map((partner) => partner.id));
  state.activeIndex = 0;
  resetDeliveryStatus();
}

function selectedPartners() {
  return state.partners.filter((partner) => state.selected.has(partner.id));
}

function filteredPartners() {
  const query = state.search.toLowerCase().trim();
  if (!query) return state.partners;
  return state.partners.filter((partner) =>
    `${partner.company} ${partner.email}`.toLowerCase().includes(query)
  );
}

function renderControls() {
  const hasPartners = state.partners.length > 0;
  const selected = selectedPartners();
  if (selected.length) {
    state.activeIndex = Math.min(state.activeIndex, selected.length - 1);
  } else {
    state.activeIndex = 0;
  }

  els.partnerCount.textContent = `${state.partners.length} partner${state.partners.length === 1 ? "" : "s"}`;
  els.heroStatus.textContent = hasPartners ? `${selected.length} selected for mail` : "No sheet uploaded";
  els.searchInput.disabled = !hasPartners;
  els.clearSearchBtn.disabled = !hasPartners;
  els.selectAllBtn.disabled = !hasPartners;
  els.selectAllBtn.textContent = selected.length === state.partners.length ? "Clear All" : "Select All";
  els.sendSelectedBtn.disabled = selected.length === 0;
  els.prevPartnerBtn.disabled = selected.length < 2 || state.activeIndex <= 0;
  els.nextPartnerBtn.disabled = selected.length < 2 || state.activeIndex >= selected.length - 1;
  els.partnerPosition.textContent = selected.length ? `${state.activeIndex + 1} of ${selected.length}` : "0 of 0";
  els.previewHint.textContent = selected.length
    ? `Reviewing ${state.activeIndex + 1} of ${selected.length}: ${selected[state.activeIndex].company}`
    : "Each selected partner gets a separate generated mail page.";
}

function setSendingState(isSending) {
  state.isSending = isSending;
  els.sheetInput.disabled = isSending;
  els.inactiveDays.disabled = isSending;
  els.searchInput.disabled = isSending || !state.partners.length;
  els.clearSearchBtn.disabled = isSending || !state.partners.length;
  els.selectAllBtn.disabled = isSending || !state.partners.length;
  els.prevPartnerBtn.disabled = isSending || selectedPartners().length < 2 || state.activeIndex <= 0;
  els.nextPartnerBtn.disabled = isSending || selectedPartners().length < 2 || state.activeIndex >= selectedPartners().length - 1;
  els.sendSelectedBtn.disabled = selectedPartners().length === 0 && !isSending;
  els.sendSelectedBtn.classList.toggle("danger", isSending);
}

function renderPartnerList() {
  const partners = filteredPartners();

  if (!state.partners.length) {
    els.partnerList.innerHTML = `<div class="empty"><div><strong>Upload the reference sheet</strong><span>Partner pages will appear here after import.</span></div></div>`;
    return;
  }

  if (!partners.length) {
    els.partnerList.innerHTML = `<div class="empty"><div><strong>No matching partner</strong><span>Try a different company name or email.</span></div></div>`;
    return;
  }

  els.partnerList.innerHTML = partners.map((partner) => `
    ${(() => {
      const meta = deliveryMeta(state.delivery.get(partner.id));
      return `
    <label class="partner-row">
      <input type="checkbox" data-id="${escapeHtml(partner.id)}" ${state.selected.has(partner.id) ? "checked" : ""}>
      <span>
        <span class="partner-name">${escapeHtml(partner.company)}</span>
        <span class="partner-mail">${escapeHtml(partner.email)}</span>
      </span>
      <span class="delivery-status ${meta.className}" title="${meta.label}" aria-label="${meta.label}">${meta.symbol}</span>
    </label>
      `;
    })()}
  `).join("");

  els.partnerList.querySelectorAll("input[type='checkbox']").forEach((input) => {
    input.addEventListener("change", () => {
      if (input.checked) state.selected.add(input.dataset.id);
      else state.selected.delete(input.dataset.id);
      state.activeIndex = Math.min(state.activeIndex, Math.max(0, selectedPartners().length - 1));
      render();
    });
  });
}

function plainTextEmail(partner) {
  const { inactiveDays, portalUrl } = getSettings();
  return [
    `Dear ${partner.company},`,
    "",
    `This is a weekly follow-up regarding your PortalAE account activity. We noticed that your account has remained inactive for the last ${inactiveDays} days and no application has been submitted during this period.`,
    "",
    "Activity Overview",
    "Account Status: Inactive",
    `Inactive Period: ${inactiveDays} Days`,
    "Applications Submitted: 0 During This Interval",
    "Required Action: Resume activity and update application progress",
    "",
    "Please log in to PortalAE and review your pending leads, student follow-ups, and application opportunities so that partner activity can continue without delay.",
    "",
    `Login URL: ${portalUrl}`,
    "",
    "Need Help?",
    "Email: portalaegg@abroadedus.com",
    "Tech Team: Rupam Das +91 8420272535, Arka Ghosh +91 9382628050",
    "",
    "Warm regards,",
    "PortalAE Team"
  ].join("\n");
}

function emailHtml(partner, asDocument = false) {
  const { inactiveDays, portalUrl } = getSettings();
  const company = escapeHtml(partner.company);
  const portal = escapeHtml(portalUrl);
  const content = `
    <div class="email-card">
      <div class="email-header">
        <div class="email-logo">PortalAE</div>
        <div class="email-subtitle">Weekly Activity Reminder</div>
        <div class="email-pill"><strong>Status</strong><span>|</span><span>Inactive for ${inactiveDays} Days</span></div>
      </div>
      <div class="email-body">
        <p class="dear">Dear ${company},</p>
        <p>This is a weekly follow-up regarding your PortalAE account activity. We noticed that your account has remained inactive for the last ${inactiveDays} days and no application has been submitted during this period.</p>
        <div class="email-section">
          <h3>Activity Overview</h3>
          <div class="email-detail"><strong>Partner Company</strong><span>${company}</span></div>
          <div class="email-detail"><strong>Account Status</strong><span class="status-pill">Inactive</span></div>
          <div class="email-detail"><strong>Inactive Period</strong><span>${inactiveDays} Days</span></div>
          <div class="email-detail"><strong>Applications Submitted</strong><span>0 During This Interval</span></div>
          <div class="email-detail"><strong>Required Action</strong><span>Resume activity and update application progress</span></div>
        </div>
        <div class="callout warn">
          <h3>Attention Required</h3>
          <p>Please log in to PortalAE and review your pending leads, student follow-ups, and application opportunities so that partner activity can continue without delay.</p>
        </div>
        <div class="callout info">
          <h3>Why This Matters</h3>
          <p>Regular portal activity helps maintain smooth student processing, faster application movement, and better coordination with the PortalAE team.</p>
        </div>
        <div class="login-card">
          <h3>Ready to resume your PortalAE activity?</h3>
          <a class="login-button" href="${portal}">Login to PortalAE &rarr;</a>
          <p style="margin:0;color:#64748b;font-size:12px;line-height:19px;">If the button does not work, use this link: <a class="email-link" href="${portal}">${portal}</a></p>
        </div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;">
          <tr>
            <td align="center" style="padding:20px 22px;text-align:center;">
              <div style="margin:0 0 14px;color:#312E81;font-size:16px;line-height:24px;font-weight:700;text-align:center;">
                Need Help?
              </div>
              <div style="margin:0 0 12px;color:#334155;font-size:14px;line-height:22px;font-weight:700;text-align:center;">
                📩 Email
              </div>
              <div style="margin:0 0 14px;color:#475569;font-size:14px;line-height:22px;font-weight:400;text-align:center;word-break:break-word;">
                <a href="mailto:portalaegg@abroadedus.com" style="color:#4F46E5;text-decoration:none;">portalaegg@abroadedus.com</a>
              </div>
              <div style="margin:0 0 12px;color:#334155;font-size:14px;line-height:22px;font-weight:700;text-align:center;">
                📞 Call
              </div>
              <div style="margin:0;color:#475569;font-size:14px;line-height:22px;font-weight:400;text-align:center;">
                Tech Team:<br>(Rupam Das) <a href="tel:+918420272535" style="color:#4F46E5;text-decoration:none;">+91 8420272535</a><br>(Arka Ghosh) <a href="tel:+919382628050" style="color:#4F46E5;text-decoration:none;">+91 9382628050</a>
              </div>
            </td>
          </tr>
        </table>
        <p style="margin-bottom:6px;">Warm regards,</p>
        <p class="signoff">PortalAE Team</p>
      </div>
      <div class="email-footer">
        <p>This email was sent as a weekly reminder regarding inactivity on your PortalAE partner account.</p>
        <p>&copy; 2026 AE GLOBAL GROUP</p>
        <p>India Office: 1st Floor, 16th, Suite No. 201E, Diamond Heritage Building, Strand Road, BBD Bagh, Kolkata, West Bengal - 700001</p>
      </div>
    </div>
  `;

  if (!asDocument) return content;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${company} - PortalAE Weekly Activity Reminder</title>
<style>
body{margin:0;padding:24px 12px;background:#f8fafc;font-family:Arial,Helvetica,sans-serif;color:#14213d}.email-card{max-width:600px;margin:0 auto;overflow:hidden;border:1px solid #e2e8f0;border-radius:18px;background:#fff}.email-header{padding:22px 24px 20px;background:#283593;color:#fff;text-align:center}.email-logo{margin:0;color:#fff;font-size:28px;line-height:34px;font-weight:700}.email-subtitle{margin:8px 0 0;color:#eef2ff;font-size:16px;line-height:24px;font-weight:600}.email-pill{display:inline-flex;gap:10px;align-items:center;margin-top:16px;border:1px solid #fdba74;border-radius:999px;padding:8px 14px;background:#fff7ed;color:#ea580c;font-size:13px;font-weight:700}.email-pill strong{color:#9a3412}.email-body{padding:28px 28px 30px}.email-body p{margin:0 0 18px;color:#475569;font-size:15px;line-height:24px}.email-body .dear{color:#334155}.email-section{margin-bottom:22px;border:1px solid #e2e8f0;border-radius:10px;background:#f8fafc;padding:20px 22px}.email-section h3{margin:0 0 14px;color:#312e81;font-size:16px;line-height:24px}.email-detail{display:grid;grid-template-columns:40% 1fr;gap:10px;margin-bottom:10px;color:#334155;font-size:14px;line-height:22px}.email-detail strong{font-weight:700}.status-pill{display:inline-flex;width:fit-content;border:1px solid #fdba74;border-radius:999px;padding:4px 10px;background:#fff7ed;color:#c2410c;font-size:13px;line-height:18px;font-weight:700}.callout{margin-bottom:22px;border-radius:10px;padding:18px 20px}.callout h3{margin:0 0 10px;font-size:16px;line-height:24px}.callout p{margin:0;font-size:14px;line-height:22px}.callout.warn{border-left:4px solid #f59e0b;background:#fff7ed}.callout.warn h3,.callout.warn p{color:#7c2d12}.callout.info{border-left:4px solid #4f46e5;background:#eef2ff}.callout.info h3{color:#312e81}.callout.info p{color:#475569}.login-card{margin-bottom:22px;border:1px solid #e2e8f0;border-radius:10px;padding:20px 22px;text-align:center}.login-card h3{margin:0 0 8px;color:#312e81;font-size:16px;line-height:24px}.login-button{display:inline-block;min-width:280px;margin-bottom:14px;border-radius:10px;padding:15px 22px;background:#4f46e5;color:#fff;font-size:15px;line-height:20px;font-weight:700;text-decoration:none}.email-link{color:#4f46e5;text-decoration:none;word-break:break-word}.help-grid{display:grid;grid-template-columns:110px 1fr;gap:12px 0;color:#475569;font-size:14px;line-height:22px}.help-grid strong{color:#334155}.signoff{margin-bottom:0;color:#1e293b;font-weight:700}.email-footer{border-top:1px solid #e5e7eb;background:#fafafa;padding:20px 24px 24px;text-align:center}.email-footer p{margin:0 0 8px;color:#64748b;font-size:12px;line-height:18px}@media(max-width:600px){.email-body{padding:22px 18px 24px}.email-detail,.help-grid{grid-template-columns:1fr;gap:4px}.login-button{width:100%;min-width:0;box-sizing:border-box}}
</style>
</head>
<body>${content}</body>
</html>`;
}

function renderTabs() {
  const selected = selectedPartners();
  if (!selected.length) {
    els.pageTabs.innerHTML = "";
    return;
  }

  state.activeIndex = Math.min(state.activeIndex, selected.length - 1);
  els.pageTabs.innerHTML = `<span class="page-tab active">${escapeHtml(selected[state.activeIndex].company)}</span>`;
}

function renderPreview() {
  const selected = selectedPartners();

  if (!selected.length) {
    els.previewFrame.innerHTML = `<div class="empty"><div><strong>No partner selected</strong><span>Upload the Excel sheet, then select one or more partners.</span></div></div>`;
    return;
  }

  els.previewFrame.innerHTML = emailHtml(selected[state.activeIndex]);
}

function render() {
  renderControls();
  renderPartnerList();
  renderTabs();
  renderPreview();
}

function fillColumnSelects() {
  const { company, email } = validateSheetColumns(state.columns);
  const options = state.columns.map((column) => `<option value="${escapeHtml(column)}">${escapeHtml(column)}</option>`).join("");
  els.companyColumn.innerHTML = options;
  els.emailColumn.innerHTML = options;
  els.companyColumn.value = company;
  els.emailColumn.value = email;
  els.companyColumn.disabled = false;
  els.emailColumn.disabled = false;
}

async function handleFileUpload(file) {
  if (!file) return;
  setStatus("Preparing sheet import...");
  els.fileName.textContent = file.name;

  try {
    const XLSX = await getXlsx();
    setStatus("Reading sheet...");
    const buffer = await file.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: "array" });
    const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(firstSheet, { defval: "" });

    if (!rows.length) {
      throw new Error("The uploaded sheet is empty.");
    }

    state.rows = rows;
    state.columns = Object.keys(rows[0]);
    const { email } = validateSheetColumns(state.columns);
    const validEmailCount = countValidEmails(rows, email);

    if (!validEmailCount) {
      throw new Error("Wrong sheet format. The email column does not contain valid email addresses.");
    }

    fillColumnSelects();
    readPartnersFromRows();

    const invalidEmails = state.partners.filter((partner) => !isValidEmail(partner.email)).length;
    const imported = state.partners.length;

    if (!imported) {
      throw new Error("No partner rows were found. Please check the company and email columns.");
    }

    setStatus(invalidEmails
      ? `Imported ${imported} partners. ${invalidEmails} email address${invalidEmails === 1 ? "" : "es"} should be checked.`
      : `Imported ${imported} partners successfully.`
    );
    render();
  } catch (error) {
    state.rows = [];
    state.columns = [];
    state.partners = [];
    state.selected = new Set();
    resetDeliveryStatus();
    setStatus(error.message || "Could not read the uploaded sheet.", "error");
    render();
  }
}

function currentPartner() {
  return selectedPartners()[state.activeIndex];
}

function moveActivePartner(direction) {
  const selected = selectedPartners();
  if (!selected.length) return;

  state.activeIndex = Math.min(
    Math.max(state.activeIndex + direction, 0),
    selected.length - 1
  );
  renderControls();
  renderTabs();
  renderPreview();
}

async function sendSelectedMail() {
  if (state.isSending) {
    state.stopRequested = true;
    state.sendController?.abort();
    els.sendSelectedBtn.disabled = true;
    els.sendSelectedBtn.textContent = "Stopping...";
    setStatus("Stop requested. The sender will pause before the next mail.", "error");
    return;
  }

  const partners = selectedPartners();
  if (!partners.length) return;

  const invalid = partners.find((partner) => !isValidEmail(partner.email));
  if (invalid) {
    setStatus(`Please check the email address for ${invalid.company}.`, "error");
    return;
  }

  const { subject } = getSettings();
  const queue = partners.filter((partner) => state.delivery.get(partner.id) !== "sent");

  if (!queue.length) {
    setStatus("All selected partners are already marked as sent.");
    return;
  }

  const recipients = queue.map((partner) => ({
    id: partner.id,
    company: partner.company,
    to: partner.email,
    subject,
    html: emailHtml(partner, true),
    text: plainTextEmail(partner)
  }));

  state.stopRequested = false;
  setSendingState(true);
  els.sendSelectedBtn.textContent = "Stop Sending";
  setStatus(`Starting Hostinger-safe send: 1 of ${recipients.length}...`);

  try {
    const warnings = [];
    let sentCount = 0;
    let activeIndex = -1;
    const queueIds = new Set(queue.map((partner) => partner.id));
    state.partners.forEach((partner) => {
      if (queueIds.has(partner.id)) {
        state.delivery.set(partner.id, "waiting");
      } else if (state.delivery.get(partner.id) !== "sent") {
        state.delivery.set(partner.id, "pending");
      }
    });
    renderPartnerList();

    for (let index = 0; index < recipients.length; index += 1) {
      if (state.stopRequested) {
        queue.slice(index).forEach((partner) => setDeliveryStatus(partner.id, "stopped"));
        setStatus(`Stopped after ${sentCount} of ${recipients.length} mail${recipients.length === 1 ? "" : "s"}.`, "error");
        return;
      }

      const recipient = recipients[index];
      const partner = queue[index];
      activeIndex = index;
      state.activeIndex = selectedPartners().findIndex((selectedPartner) => selectedPartner.id === partner.id);
      renderTabs();
      renderPreview();
      renderControls();
      setSendingState(true);
      setDeliveryStatus(partner.id, "sending");
      setStatus(`Sending ${index + 1} of ${recipients.length}: ${recipient.company}...`);

      state.sendController = new AbortController();
      const response = await fetch("/api/send-inactive-reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ recipients: [recipient] }),
        signal: state.sendController.signal
      });
      state.sendController = null;
      const result = await response.json().catch(() => ({}));

      if (!response.ok || !result.ok) {
        setDeliveryStatus(partner.id, "failed");
        throw new Error(result.error || `Email could not be sent to ${recipient.company}.`);
      }

      const sentResult = result.results?.[0];
      if (sentResult?.warning) {
        warnings.push(`${recipient.company}: ${sentResult.warning}`);
      }
      setDeliveryStatus(partner.id, "sent");
      sentCount = index + 1;

      if (index < recipients.length - 1 && sendConfig.sendGapMs > 0) {
        setDeliveryStatus(queue[index + 1].id, "waiting");
        const shouldContinue = await waitBeforeNextSend(sendConfig.sendGapMs, (remainingMs) => {
          setStatus(`Sent ${index + 1} of ${recipients.length}. Waiting ${formatSeconds(remainingMs)} before the next mail...`);
        });
        if (!shouldContinue) {
          queue.slice(index + 1).forEach((remainingPartner) => setDeliveryStatus(remainingPartner.id, "stopped"));
          setStatus(`Stopped after ${sentCount} of ${recipients.length} mail${recipients.length === 1 ? "" : "s"}.`, "error");
          return;
        }
      }
    }

    setStatus(warnings.length
      ? `Sent ${recipients.length} mails with ${warnings.length} sent-folder warning${warnings.length === 1 ? "" : "s"}.`
      : `Sent ${recipients.length} selected mail${recipients.length === 1 ? "" : "s"} safely.`
    );
  } catch (error) {
    state.sendController = null;
    const selected = selectedPartners();
    const failedIndex = Math.max(0, state.activeIndex);
    const failedPartner = selected[failedIndex];

    if (state.stopRequested) {
      selected.slice(failedIndex).forEach((partner) => setDeliveryStatus(partner.id, "stopped"));
      setStatus(`Stopped before completing ${selected.length} selected mail${selected.length === 1 ? "" : "s"}.`, "error");
    } else {
      if (failedPartner) {
        setDeliveryStatus(failedPartner.id, "failed");
      }
      selected.slice(failedIndex + 1).forEach((partner) => setDeliveryStatus(partner.id, "stopped"));

      const message = error.message === "Failed to fetch"
        ? "Backend connection failed. Keep npm start running, then try again."
        : `${error.message} Check SMTP settings in .env.`;
      setStatus(message, "error");
    }
  } finally {
    state.stopRequested = false;
    state.sendController = null;
    els.sendSelectedBtn.textContent = "Send Selected Safely";
    renderControls();
    setSendingState(false);
  }
}

els.sheetInput.addEventListener("change", (event) => handleFileUpload(event.target.files[0]));
els.companyColumn.addEventListener("change", () => {
  readPartnersFromRows();
  setStatus("Company column updated.");
  render();
});
els.emailColumn.addEventListener("change", () => {
  readPartnersFromRows();
  setStatus("Email column updated.");
  render();
});
els.searchInput.addEventListener("input", () => {
  state.search = els.searchInput.value;
  renderPartnerList();
});
els.clearSearchBtn.addEventListener("click", () => {
  state.search = "";
  els.searchInput.value = "";
  renderPartnerList();
});
els.selectAllBtn.addEventListener("click", () => {
  const allSelected = selectedPartners().length === state.partners.length;
  state.selected = allSelected ? new Set() : new Set(state.partners.map((partner) => partner.id));
  state.activeIndex = 0;
  render();
});
els.sendSelectedBtn.addEventListener("click", sendSelectedMail);
els.prevPartnerBtn.addEventListener("click", () => moveActivePartner(-1));
els.nextPartnerBtn.addEventListener("click", () => moveActivePartner(1));
els.themeToggle.addEventListener("click", () => {
  const currentTheme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  applyTheme(currentTheme === "dark" ? "light" : "dark");
});
els.previewFrame.addEventListener("wheel", (event) => {
  event.preventDefault();
}, { passive: false });
[els.subjectInput, els.inactiveDays, els.portalUrl].forEach((input) => {
  input.addEventListener("input", () => {
    renderPreview();
    renderTabs();
  });
});

initTheme();
loadSendConfig();
render();
