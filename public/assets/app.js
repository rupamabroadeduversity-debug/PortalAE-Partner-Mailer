const TEMPLATE_KEYS = ["inactive", "mou"];
const TEMPLATE_STORAGE_KEY = "portalae-mail-template";
const PORTAL_URL = "https://www.portalae.com";
const MOU_URL = "https://mou.aeglobal.study";
const SAMPLE_PARTNER = { id: "sample", company: "{Partner Name}", email: "" };
const state = {
  // Recipients come from two sources: the uploaded sheet (replaced on every
  // import) and manual entries (kept until removed). `partners` is the merge.
  sheetPartners: [],
  manualPartners: [],
  partners: [],
  importSeq: 0,
  manualSeq: 0,
  source: "sheet",
  selected: new Set(),
  // Delivery status is tracked per mail type, so sending one type never
  // marks partners as "sent" for the other.
  deliveryByTemplate: Object.fromEntries(TEMPLATE_KEYS.map((key) => [key, new Map()])),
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
  sourceTabs: document.querySelectorAll(".source-tab"),
  sheetPane: document.getElementById("sheetPane"),
  manualPane: document.getElementById("manualPane"),
  manualName: document.getElementById("manualName"),
  manualEmail: document.getElementById("manualEmail"),
  addManualBtn: document.getElementById("addManualBtn"),
  templateInputs: document.querySelectorAll("input[name='template']"),
  dropzone: document.getElementById("dropzone"),
  subjectPreview: document.getElementById("subjectPreview"),
  inactiveDaysField: document.getElementById("inactiveDaysField"),
  inactiveDays: document.getElementById("inactiveDays"),
  partnerList: document.getElementById("partnerList"),
  searchInput: document.getElementById("searchInput"),
  selectAllBtn: document.getElementById("selectAllBtn"),
  sendSelectedBtn: document.getElementById("sendSelectedBtn"),
  sendPaceNote: document.getElementById("sendPaceNote"),
  themeToggle: document.getElementById("themeToggle"),
  themeLabel: document.getElementById("themeLabel"),
  prevPartnerBtn: document.getElementById("prevPartnerBtn"),
  nextPartnerBtn: document.getElementById("nextPartnerBtn"),
  partnerPosition: document.getElementById("partnerPosition"),
  statusText: document.getElementById("statusText"),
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
  els.sendSelectedBtn.title = els.sendPaceNote.textContent;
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

function currentTemplateKey() {
  const value = document.querySelector("input[name='template']:checked")?.value;
  return TEMPLATE_KEYS.includes(value) ? value : "inactive";
}

function currentTemplate() {
  return TEMPLATES[currentTemplateKey()];
}

function getSettings() {
  const inactiveDays = Math.max(1, Number(els.inactiveDays.value || 10));
  return {
    inactiveDays,
    portalUrl: PORTAL_URL,
    mouUrl: MOU_URL
  };
}

function currentSubject() {
  return currentTemplate().subject(getSettings());
}

function rebuildPartners() {
  state.partners = [...state.manualPartners, ...state.sheetPartners];
  const ids = new Set(state.partners.map((partner) => partner.id));
  state.selected = new Set([...state.selected].filter((id) => ids.has(id)));
}

function emailKey(email) {
  return String(email || "").trim().toLowerCase();
}

// Ids are unique per import / manual entry, so a re-imported sheet never
// inherits "sent" status from an earlier import.
function partnersFromRows(rows, keys) {
  state.importSeq += 1;
  return rows
    .map((row, index) => ({
      id: `s${state.importSeq}-${index}`,
      source: "sheet",
      company: String(row[keys.company] || "").trim(),
      email: String(row[keys.email] || "").trim()
    }))
    .filter((partner) => partner.company && partner.email);
}

function addManualPartner(event) {
  event?.preventDefault();
  if (state.isSending) return;

  const company = els.manualName.value.trim().replace(/\s+/g, " ");
  const email = els.manualEmail.value.trim();

  if (!company) {
    setStatus("Enter the partner name.", "error");
    els.manualName.focus();
    return;
  }

  if (!isValidEmail(email)) {
    setStatus("Enter a valid partner email address.", "error");
    els.manualEmail.focus();
    return;
  }

  const duplicate = state.partners.find((partner) => emailKey(partner.email) === emailKey(email));
  if (duplicate) {
    setStatus(`${email} is already in the list (${duplicate.company}).`, "error");
    els.manualEmail.focus();
    return;
  }

  state.manualSeq += 1;
  const partner = { id: `m${state.manualSeq}`, source: "manual", company, email };
  state.manualPartners.push(partner);
  rebuildPartners();
  state.selected.add(partner.id);
  state.activeIndex = selectedPartners().findIndex((item) => item.id === partner.id);

  els.manualName.value = "";
  els.manualEmail.value = "";
  els.manualName.focus();
  setStatus(`Added ${company}.`);
  render();
}

function removeManualPartner(id) {
  if (state.isSending) return;
  const partner = state.manualPartners.find((item) => item.id === id);
  if (!partner) return;
  state.manualPartners = state.manualPartners.filter((item) => item.id !== id);
  state.selected.delete(id);
  rebuildPartners();
  setStatus(`Removed ${partner.company}.`);
  render();
}

function setSource(source) {
  state.source = source === "manual" ? "manual" : "sheet";
  els.sourceTabs.forEach((tab) => {
    const active = tab.dataset.source === state.source;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  els.sheetPane.classList.toggle("hidden", state.source !== "sheet");
  els.manualPane.classList.toggle("hidden", state.source !== "manual");
  if (state.source === "manual") els.manualName.focus();
  renderPreview();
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
  els.heroStatus.textContent = hasPartners ? `${selected.length} selected for mail` : "No recipients";
  els.searchInput.disabled = !hasPartners;
  els.selectAllBtn.disabled = !hasPartners;
  els.selectAllBtn.textContent = hasPartners && selected.length === state.partners.length ? "Clear all" : "Select all";
  els.sendSelectedBtn.disabled = selected.length === 0;
  if (!state.isSending) {
    els.sendSelectedBtn.textContent = selected.length > 1 ? `Send ${selected.length} Selected Safely` : "Send Selected Safely";
  }
  els.prevPartnerBtn.disabled = selected.length < 2 || state.activeIndex <= 0;
  els.nextPartnerBtn.disabled = selected.length < 2 || state.activeIndex >= selected.length - 1;
  els.partnerPosition.textContent = selected.length ? `${state.activeIndex + 1} of ${selected.length}` : "0 of 0";
}

function setSendingState(isSending) {
  state.isSending = isSending;
  els.sheetInput.disabled = isSending;
  els.manualName.disabled = isSending;
  els.manualEmail.disabled = isSending;
  els.addManualBtn.disabled = isSending;
  els.templateInputs.forEach((input) => { input.disabled = isSending; });
  els.dropzone.classList.toggle("disabled", isSending);
  els.inactiveDays.disabled = isSending;
  els.searchInput.disabled = isSending || !state.partners.length;
  els.partnerList.classList.toggle("is-sending", isSending);
  els.selectAllBtn.disabled = isSending || !state.partners.length;
  els.prevPartnerBtn.disabled = isSending || selectedPartners().length < 2 || state.activeIndex <= 0;
  els.nextPartnerBtn.disabled = isSending || selectedPartners().length < 2 || state.activeIndex >= selectedPartners().length - 1;
  els.sendSelectedBtn.disabled = selectedPartners().length === 0 && !isSending;
  els.sendSelectedBtn.classList.toggle("danger", isSending);
}

function renderPartnerList() {
  const partners = filteredPartners();

  if (!state.partners.length) {
    els.partnerList.innerHTML = `<div class="empty"><div><strong>No recipients yet</strong><span>Upload a sheet or add a partner manually.</span></div></div>`;
    return;
  }

  if (!partners.length) {
    els.partnerList.innerHTML = `<div class="empty"><div><strong>No matching partner</strong><span>Try a different company name or email.</span></div></div>`;
    return;
  }

  els.partnerList.innerHTML = partners.map((partner) => {
    const meta = deliveryMeta(state.delivery.get(partner.id));
    const isManual = partner.source === "manual";
    return `
    <div class="partner-row${isManual ? " manual" : ""}">
      <input type="checkbox" id="pick-${escapeHtml(partner.id)}" data-id="${escapeHtml(partner.id)}" ${state.selected.has(partner.id) ? "checked" : ""}>
      <label for="pick-${escapeHtml(partner.id)}">
        <span class="partner-name">${escapeHtml(partner.company)}${isManual ? `<span class="source-tag">Manual</span>` : ""}</span>
        <span class="partner-mail">${escapeHtml(partner.email)}</span>
      </label>
      <span class="row-end">
        <span class="delivery-status ${meta.className}" title="${meta.label}" aria-label="${meta.label}"></span>
        ${isManual ? `<button class="remove-btn" type="button" data-remove="${escapeHtml(partner.id)}" title="Remove ${escapeHtml(partner.company)}" aria-label="Remove ${escapeHtml(partner.company)}" ${state.isSending ? "disabled" : ""}>&times;</button>` : ""}
      </span>
    </div>`;
  }).join("");
}

// One delegated listener survives the frequent list re-renders.
els.partnerList.addEventListener("change", (event) => {
  const input = event.target.closest("input[type='checkbox'][data-id]");
  if (!input) return;
  if (input.checked) state.selected.add(input.dataset.id);
  else state.selected.delete(input.dataset.id);
  state.activeIndex = Math.min(state.activeIndex, Math.max(0, selectedPartners().length - 1));
  render();
});
els.partnerList.addEventListener("click", (event) => {
  const button = event.target.closest("[data-remove]");
  if (button) removeManualPartner(button.dataset.remove);
});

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

const MOU_BRAND_IMAGES = {
  aeGlobal: { file: "ae-global-logo.jpg", cid: "ae-global-logo", alt: "AE Global Group", width: 72, height: 72 },
  britishCouncil: { file: "british-council.png", cid: "british-council", alt: "British Council", width: 96, height: 46 },
  icef: { file: "icef-badge.jpg", cid: "icef-badge", alt: "ICEF Accredited Agency #7314", width: 64, height: 72 }
};

const MOU_COMPANY = {
  name: "VEDVYOM OVERSEAS SOLUTIONS PRIVATE LIMITED",
  indiaAddress: "1st Floor, 16th, Suite No. 201E, Diamond Heritage Building, Strand Road, BBD Bagh, Kolkata, West Bengal, 700001",
  indiaPhone: "033 45198322",
  indiaPhoneTel: "+913345198322",
  chicago: "4229 N Ashland Ave, Chicago, IL 60613",
  chicagoMap: "https://www.google.com/maps/search/4229+N+Ashland+Ave,+Chicago,+IL+60613",
  california: "1228 Hibiscus Way, Livermore, CA 94551",
  californiaMap: "https://www.google.com/maps/search/1228+Hibiscus+Way,+Livermore,+CA+94551",
  gstin: "19AAJCV4964A1Z4",
  cin: "U85499WB2023PTC263272",
  iec: "AAJCV4964A"
};

// In the preview, images load from the app; in the sent mail they are inline
// CID attachments added by the server, so they show without remote image loading.
function mouImage(key, forSend, scale = 1) {
  const image = MOU_BRAND_IMAGES[key];
  const src = forSend ? `cid:${image.cid}` : `assets/brand/${image.file}`;
  const width = Math.round(image.width * scale);
  const height = Math.round(image.height * scale);
  return `<img src="${src}" alt="${image.alt}" width="${width}" height="${height}" style="display:block;border:0;outline:none;text-decoration:none;width:${width}px;height:${height}px;">`;
}

function mouPlainTextEmail(partner) {
  const { mouUrl } = getSettings();
  return [
    `Dear ${partner.company},`,
    "",
    "Greetings from AE Global Group!",
    "",
    `We would like to bring to your attention that your Memorandum of Understanding (MOU) is still pending completion and submission. Please visit this link: ${mouUrl}`,
    "",
    "As part of our partnership formalities, we kindly request you to complete and submit the MOU within 7 days of receiving this email to ensure compliance with our partnership requirements and the smooth continuation of our professional association.",
    "",
    "We request you to treat this matter as a priority and complete the necessary formalities within the stipulated timeframe.",
    "",
    "IMPORTANT: Please note that if the MOU is not completed and submitted within 7 days of receiving this email, your partner account will be blocked.",
    "",
    "Should you require any assistance or clarification regarding the MOU submission process, please feel free to contact our team.",
    "",
    "We appreciate your cooperation and look forward to your continued partnership.",
    "",
    "Best regards,",
    "AE Global Group",
    "",
    MOU_COMPANY.name,
    `Address: ${MOU_COMPANY.indiaAddress}, ${MOU_COMPANY.indiaPhone}`,
    `Chicago, USA: ${MOU_COMPANY.chicago}`,
    `California, USA: ${MOU_COMPANY.california}`,
    `GSTIN - ${MOU_COMPANY.gstin}`,
    `CIN - ${MOU_COMPANY.cin}`,
    `IEC - ${MOU_COMPANY.iec}`
  ].join("\n");
}

function mouEmailHtml(partner, asDocument = false) {
  const { mouUrl } = getSettings();
  const company = escapeHtml(partner.company);
  const link = escapeHtml(mouUrl);
  const linkLabel = escapeHtml(mouUrl.replace(/^https?:\/\//, ""));
  const navy = "#1E2A5E";
  const teal = "#17807A";
  const text = "color:#334155;font-size:15px;line-height:24px;margin:0 0 18px;";
  const footerLine = "margin:0;color:#334155;font-size:12px;line-height:19px;";
  const footerLink = `color:${teal};text-decoration:underline;`;

  const content = `
<div class="email-card" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #E2E8F0;border-radius:12px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
    <tr>
      <td style="height:6px;line-height:6px;font-size:0;background:${teal};">&nbsp;</td>
    </tr>
    <tr>
      <td align="center" style="padding:24px 24px 18px;background:#ffffff;border-bottom:1px solid #E2E8F0;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td align="center">${mouImage("aeGlobal", asDocument)}</td></tr></table>
        <div style="margin:14px 0 0;color:${navy};font-size:20px;line-height:28px;font-weight:700;">MOU Submission Reminder</div>
        <div style="display:inline-block;margin-top:12px;border:1px solid #FDBA74;border-radius:999px;padding:6px 14px;background:#FFF7ED;color:#C2410C;font-size:13px;line-height:18px;font-weight:700;">Action Required Within 7 Days</div>
      </td>
    </tr>
    <tr>
      <td style="padding:28px 28px 8px;">
        <p style="${text}color:#1E293B;">Dear ${company},</p>
        <p style="${text}color:#1E293B;font-weight:700;">Greetings from AE Global Group!</p>
        <p style="${text}">We would like to bring to your attention that your Memorandum of Understanding (MOU) is still pending completion and submission. Please visit this link <a href="${link}" style="color:${teal};font-weight:700;text-decoration:underline;">${linkLabel}</a>.</p>
        <p style="${text}">As part of our partnership formalities, we kindly request you to complete and submit the MOU <strong style="color:#1E293B;">within 7 days of receiving this email</strong> to ensure compliance with our partnership requirements and the smooth continuation of our professional association.</p>

        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;border-collapse:separate;background:#FEF2F2;border-left:4px solid #DC2626;border-radius:8px;">
          <tr>
            <td style="padding:16px 18px;font-size:14px;line-height:22px;">
              <div style="margin:0 0 6px;color:#991B1B;font-size:15px;line-height:22px;font-weight:700;">&#9888; Important Notice</div>
              <div style="margin:0 0 8px;color:#7F1D1D;">We request you to treat this matter as a priority and complete the necessary formalities within the stipulated timeframe.</div>
              <div style="margin:0;color:#991B1B;font-weight:700;">Please note that if the MOU is not completed and submitted within 7 days of receiving this email, your partner account will be blocked.</div>
            </td>
          </tr>
        </table>

        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;">
          <tr>
            <td align="center">
              <a href="${link}" style="display:inline-block;padding:14px 32px;background:${navy};border-radius:8px;color:#ffffff;font-size:15px;line-height:20px;font-weight:700;text-decoration:none;">Complete Your MOU &rarr;</a>
              <p style="margin:12px 0 0;color:#64748B;font-size:12px;line-height:18px;">If the button does not work, open: <a href="${link}" style="color:${teal};text-decoration:none;word-break:break-all;">${link}</a></p>
            </td>
          </tr>
        </table>

        <p style="${text}">Should you require any assistance or clarification regarding the MOU submission process, please feel free to contact our team.</p>
        <p style="${text}">We appreciate your cooperation and look forward to your continued partnership.</p>
        <p style="margin:0 0 4px;color:#334155;font-size:15px;line-height:24px;">Best regards,</p>
        <p style="margin:0 0 24px;color:#1E293B;font-size:15px;line-height:24px;font-weight:700;">AE Global Group</p>
      </td>
    </tr>
    <tr>
      <td style="padding:20px 28px 26px;background:#F8FAFC;border-top:1px solid #E2E8F0;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px;">
          <tr>
            <td valign="middle" style="padding:0 16px 0 0;">${mouImage("aeGlobal", asDocument, 56 / 72)}</td>
            <td valign="middle" style="padding:0 16px 0 0;">${mouImage("britishCouncil", asDocument)}</td>
            <td valign="middle">${mouImage("icef", asDocument)}</td>
          </tr>
        </table>
        <p style="${footerLine}font-weight:700;color:${navy};">${MOU_COMPANY.name}</p>
        <p style="${footerLine}">Address: ${MOU_COMPANY.indiaAddress}, <a href="tel:${MOU_COMPANY.indiaPhoneTel}" style="color:#334155;text-decoration:none;">${MOU_COMPANY.indiaPhone}</a></p>
        <p style="${footerLine}margin-top:6px;font-weight:700;">Chicago, USA</p>
        <p style="${footerLine}"><a href="${MOU_COMPANY.chicagoMap}" style="${footerLink}">${MOU_COMPANY.chicago}</a></p>
        <p style="${footerLine}margin-top:6px;font-weight:700;">California, USA</p>
        <p style="${footerLine}"><a href="${MOU_COMPANY.californiaMap}" style="${footerLink}">${MOU_COMPANY.california}</a></p>
        <p style="${footerLine}margin-top:10px;color:#64748B;">GSTIN - ${MOU_COMPANY.gstin} &nbsp;|&nbsp; CIN - ${MOU_COMPANY.cin} &nbsp;|&nbsp; IEC - ${MOU_COMPANY.iec}</p>
      </td>
    </tr>
  </table>
</div>`;

  if (!asDocument) return content;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${company} - Pending MOU Submission</title>
</head>
<body style="margin:0;padding:24px 12px;background:#F1F5F9;">${content}</body>
</html>`;
}

const TEMPLATES = {
  inactive: {
    label: "10-Day Inactive Reminder",
    subject: ({ inactiveDays }) => `PortalAE Weekly Activity Reminder - Inactive for ${inactiveDays} Days`,
    html: emailHtml,
    text: plainTextEmail,
    usesInactiveDays: true
  },
  mou: {
    label: "MOU Submission Reminder",
    subject: () => "Important Reminder: Pending MOU Submission – Action Required Within 7 Days",
    html: mouEmailHtml,
    text: mouPlainTextEmail,
    usesInactiveDays: false
  }
};

function renderTemplateControls() {
  const template = currentTemplate();
  els.inactiveDaysField.classList.toggle("hidden", !template.usesInactiveDays);
  els.subjectPreview.textContent = currentSubject();
}

// With nothing selected, show a sample so the mail can always be reviewed.
// In manual mode the sample follows the name being typed.
function previewPartner() {
  const selected = selectedPartners();
  if (selected.length) {
    state.activeIndex = Math.min(state.activeIndex, selected.length - 1);
    return { partner: selected[state.activeIndex], sample: false };
  }
  const typedName = state.source === "manual" ? els.manualName.value.trim() : "";
  return {
    partner: typedName ? { ...SAMPLE_PARTNER, company: typedName } : SAMPLE_PARTNER,
    sample: true
  };
}

function renderPreview() {
  const { partner, sample } = previewPartner();
  const scrollTop = els.previewFrame.scrollTop;

  els.previewHint.textContent = sample
    ? "Sample preview · add partners to review each mail"
    : `To: ${partner.company} <${partner.email}>`;
  els.previewFrame.innerHTML = currentTemplate().html(partner);
  els.previewFrame.scrollTop = sample ? scrollTop : 0;
}

function render() {
  renderTemplateControls();
  renderControls();
  renderPartnerList();
  renderPreview();
}

// Parses into locals and only replaces the sheet recipients on success, so a
// bad file never wipes the current list or manual entries.
async function handleFileUpload(file) {
  if (!file) return;
  setStatus("Preparing sheet import...");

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

    const keys = validateSheetColumns(Object.keys(rows[0]));
    if (!countValidEmails(rows, keys.email)) {
      throw new Error("Wrong sheet format. The email column does not contain valid email addresses.");
    }

    const imported = partnersFromRows(rows, keys);
    if (!imported.length) {
      throw new Error("No partner rows were found. Please check the company and email columns.");
    }

    const oldSheetIds = new Set(state.sheetPartners.map((partner) => partner.id));
    state.selected = new Set([...state.selected].filter((id) => !oldSheetIds.has(id)));
    state.sheetPartners = imported;
    rebuildPartners();
    imported.forEach((partner) => state.selected.add(partner.id));
    state.activeIndex = 0;
    els.fileName.textContent = file.name;

    const invalidEmails = imported.filter((partner) => !isValidEmail(partner.email)).length;
    setStatus(invalidEmails
      ? `Imported ${imported.length} partners. ${invalidEmails} email address${invalidEmails === 1 ? "" : "es"} should be checked.`
      : `Imported ${imported.length} partners successfully.`,
      invalidEmails ? "error" : "success"
    );
  } catch (error) {
    setStatus(error.message || "Could not read the uploaded sheet.", "error");
  } finally {
    // Allow re-selecting the same file after fixing it.
    els.sheetInput.value = "";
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

  const templateKey = currentTemplateKey();
  const template = TEMPLATES[templateKey];
  const subject = currentSubject();
  const queue = partners.filter((partner) => state.delivery.get(partner.id) !== "sent");

  if (!queue.length) {
    setStatus(`All selected partners are already marked as sent for "${template.label}".`);
    return;
  }

  const recipients = queue.map((partner) => ({
    id: partner.id,
    company: partner.company,
    to: partner.email,
    subject,
    html: template.html(partner, true),
    text: template.text(partner)
  }));

  state.stopRequested = false;
  setSendingState(true);
  els.sendSelectedBtn.textContent = "Stop Sending";
  setStatus(`Starting Hostinger-safe send (${template.label}): 1 of ${recipients.length}...`);

  let activeIndex = -1;
  try {
    const warnings = [];
    let sentCount = 0;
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
      renderPreview();
      renderControls();
      setSendingState(true);
      setDeliveryStatus(partner.id, "sending");
      setStatus(`Sending ${index + 1} of ${recipients.length}: ${recipient.company}...`);

      state.sendController = new AbortController();
      const response = await fetch("/api/send-mails", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ template: templateKey, recipients: [recipient] }),
        signal: state.sendController.signal
      });
      state.sendController = null;
      const result = await response.json().catch(() => ({}));

      if (response.status === 401) {
        const authError = new Error("Your session has expired. Sign in, then send again.");
        authError.authRequired = true;
        throw authError;
      }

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
    // Use the send queue (not the whole selection) so partners that were
    // already sent earlier are never re-marked as failed or stopped.
    const failedIndex = Math.max(0, activeIndex);
    const failedPartner = queue[failedIndex];

    if (state.stopRequested) {
      queue.slice(failedIndex).forEach((partner) => setDeliveryStatus(partner.id, "stopped"));
      setStatus(`Stopped before completing ${queue.length} selected mail${queue.length === 1 ? "" : "s"}.`, "error");
    } else {
      if (failedPartner) {
        setDeliveryStatus(failedPartner.id, "failed");
      }
      queue.slice(failedIndex + 1).forEach((partner) => setDeliveryStatus(partner.id, "stopped"));

      if (error.authRequired) {
        // Nothing was sent for this partner, so it is "stopped", not "failed".
        if (failedPartner) setDeliveryStatus(failedPartner.id, "stopped");
        setStatus(error.message, "error");
        showLogin(true);
      } else {
        const message = error.message === "Failed to fetch"
          ? "Could not reach the server. Check your connection and try again."
          : error.message;
        setStatus(message, "error");
      }
    }
  } finally {
    state.stopRequested = false;
    state.sendController = null;
    setSendingState(false);
    renderControls();
    renderPartnerList();
  }
}

els.sheetInput.addEventListener("change", (event) => handleFileUpload(event.target.files[0]));
els.sourceTabs.forEach((tab) => {
  tab.addEventListener("click", () => setSource(tab.dataset.source));
});
els.manualPane.addEventListener("submit", addManualPartner);
els.manualName.addEventListener("input", () => {
  if (!selectedPartners().length) renderPreview();
});
els.searchInput.addEventListener("input", () => {
  state.search = els.searchInput.value;
  renderPartnerList();
});
els.searchInput.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    state.search = "";
    els.searchInput.value = "";
    renderPartnerList();
  }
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
els.inactiveDays.addEventListener("input", () => {
  renderTemplateControls();
  renderPreview();
});
els.templateInputs.forEach((input) => input.addEventListener("change", () => {
  const key = currentTemplateKey();
  localStorage.setItem(TEMPLATE_STORAGE_KEY, key);
  state.delivery = state.deliveryByTemplate[key];
  setStatus(`Mail type: ${TEMPLATES[key].label}.`);
  render();
}));

// Drag-and-drop for the sheet dropzone (click-to-browse works via the label).
["dragenter", "dragover"].forEach((type) => els.dropzone.addEventListener(type, (event) => {
  event.preventDefault();
  if (!state.isSending) els.dropzone.classList.add("dragging");
}));
["dragleave", "dragend"].forEach((type) => els.dropzone.addEventListener(type, () => {
  els.dropzone.classList.remove("dragging");
}));
els.dropzone.addEventListener("drop", (event) => {
  event.preventDefault();
  els.dropzone.classList.remove("dragging");
  if (state.isSending) return;
  const file = event.dataTransfer?.files?.[0];
  if (!file) return;
  if (!/\.(xlsx|xls|csv)$/i.test(file.name)) {
    setStatus("Please drop an .xlsx, .xls or .csv file.", "error");
    return;
  }
  handleFileUpload(file);
});

function initTemplate() {
  const saved = localStorage.getItem(TEMPLATE_STORAGE_KEY);
  const key = TEMPLATE_KEYS.includes(saved) ? saved : "inactive";
  els.templateInputs.forEach((input) => { input.checked = input.value === key; });
  state.delivery = state.deliveryByTemplate[currentTemplateKey()];
}

/* ---------- Sign-in ---------- */
const authEls = {
  screen: document.getElementById("loginScreen"),
  shell: document.getElementById("appShell"),
  form: document.getElementById("loginForm"),
  password: document.getElementById("loginPassword"),
  error: document.getElementById("loginError"),
  button: document.getElementById("loginBtn"),
  logout: document.getElementById("logoutBtn")
};

function showLogin(visible, message = "") {
  authEls.screen.classList.toggle("hidden", !visible);
  authEls.shell.toggleAttribute("inert", visible);
  authEls.error.textContent = message;
  if (visible) {
    authEls.password.value = "";
    authEls.password.focus();
  }
}

async function checkSession() {
  try {
    const response = await fetch("/api/session", { cache: "no-store" });
    const session = await response.json();
    if (!session.configured) {
      showLogin(true, "Sign-in is not set up yet. Ask the administrator to set APP_PASSWORD on the server.");
      authEls.button.disabled = true;
      return;
    }
    showLogin(!session.authenticated);
  } catch {
    showLogin(true, "Could not reach the server. Refresh to try again.");
  }
}

authEls.form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const password = authEls.password.value;
  if (!password) {
    authEls.error.textContent = "Enter the password.";
    return;
  }

  authEls.button.disabled = true;
  authEls.button.textContent = "Signing in...";
  try {
    const response = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      authEls.error.textContent = result.error || "Sign-in failed.";
      authEls.password.select();
      return;
    }
    showLogin(false);
    setStatus("Signed in.");
  } catch {
    authEls.error.textContent = "Could not reach the server. Try again.";
  } finally {
    authEls.button.disabled = false;
    authEls.button.textContent = "Sign in";
  }
});

authEls.logout.addEventListener("click", async () => {
  if (state.isSending) {
    setStatus("Stop sending before signing out.", "error");
    return;
  }
  await fetch("/api/logout", { method: "POST" }).catch(() => {});
  showLogin(true);
});

initTheme();
initTemplate();
loadSendConfig();
render();
checkSession();
