import express from "express";
import dotenv from "dotenv";
import path from "node:path";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { BRAND_IMAGES } from "./lib/brand-images.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, ".env"), quiet: true });

const app = express();
const port = Number(process.env.PORT || 3000);
const maxRecipients = Number(process.env.MAX_RECIPIENTS_PER_REQUEST || 100);
const sendGapMs = Math.max(0, Number(process.env.SEND_GAP_MS || 30000));
const isVercel = Boolean(process.env.VERCEL);
let nodemailerModule;
let imapFlowModule;
let nextSendAt = 0;

app.set("trust proxy", true);
app.disable("x-powered-by");
app.use(express.json({ limit: "5mb" }));

// Static files live in public/. On Vercel the CDN serves public/ directly and
// this middleware is not used; locally it serves the same files.
// "no-cache" makes browsers revalidate, so updates load immediately.
app.use(express.static(path.join(__dirname, "public"), {
  etag: true,
  setHeaders: (res) => res.setHeader("Cache-Control", "no-cache")
}));
// Old bookmark URL.
app.get("/partner-weekly-inactive-update.html", (req, res) => res.redirect(301, "/"));

/* ---------------- Authentication ----------------
 * The send API can mail anyone from the company mailbox, so it must never be
 * open. Access needs APP_PASSWORD; a successful login sets a signed, HttpOnly
 * session cookie. Sessions are signed with a key derived from APP_PASSWORD,
 * so changing the password signs everyone out. Without APP_PASSWORD the API
 * refuses to send (fails closed).
 */
const SESSION_COOKIE = "pm_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const loginFailures = new Map();

function appPassword() {
  return process.env.APP_PASSWORD || "";
}

function sessionKey() {
  return createHash("sha256").update(`portalae-mailer-session:${appPassword()}`).digest();
}

function sign(value) {
  return createHmac("sha256", sessionKey()).update(value).digest("base64url");
}

function safeEqual(a, b) {
  const left = createHash("sha256").update(String(a)).digest();
  const right = createHash("sha256").update(String(b)).digest();
  return timingSafeEqual(left, right);
}

function readCookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) {
      return decodeURIComponent(part.slice(index + 1).trim());
    }
  }
  return "";
}

function setSessionCookie(req, res, value, maxAgeMs) {
  const secure = isVercel || req.secure ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure}`
  );
}

function isAuthenticated(req) {
  if (!appPassword()) return false;
  const [expires, signature] = readCookie(req, SESSION_COOKIE).split(".");
  if (!expires || !signature || Number(expires) < Date.now()) return false;
  return safeEqual(signature, sign(expires));
}

function requireAuth(req, res, next) {
  if (!appPassword()) {
    return res.status(503).json({ error: "Sending is disabled: APP_PASSWORD is not configured on the server." });
  }
  if (!isAuthenticated(req)) {
    return res.status(401).json({ error: "Please sign in to send mail.", code: "auth_required" });
  }
  // JSON-only API + SameSite=Strict cookie blocks cross-site form posts.
  if (!req.is("application/json")) {
    return res.status(415).json({ error: "Requests must be JSON." });
  }
  return next();
}

app.get("/api/session", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ configured: Boolean(appPassword()), authenticated: isAuthenticated(req) });
});

app.post("/api/login", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!appPassword()) {
    return res.status(503).json({ error: "Login is not configured. Set APP_PASSWORD on the server." });
  }

  // Best-effort brute-force limit (per server instance).
  const ip = req.ip || "unknown";
  const record = loginFailures.get(ip);
  if (record?.lockedUntil > Date.now()) {
    const minutes = Math.ceil((record.lockedUntil - Date.now()) / 60000);
    return res.status(429).json({ error: `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` });
  }

  if (!safeEqual(String(req.body?.password || ""), appPassword())) {
    const failures = (record?.lockedUntil > Date.now() ? record.failures : record?.failures || 0) + 1;
    loginFailures.set(ip, {
      failures: failures >= LOGIN_MAX_FAILURES ? 0 : failures,
      lockedUntil: failures >= LOGIN_MAX_FAILURES ? Date.now() + LOGIN_LOCK_MS : 0
    });
    return res.status(401).json({ error: "Incorrect password." });
  }

  loginFailures.delete(ip);
  const expires = String(Date.now() + SESSION_TTL_MS);
  setSessionCookie(req, res, `${expires}.${sign(expires)}`, SESSION_TTL_MS);
  return res.json({ ok: true });
});

app.post("/api/logout", (req, res) => {
  setSessionCookie(req, res, "", 0);
  res.json({ ok: true });
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "portalae-inactive-partner-mailer",
    maxRecipients,
    sendGapMs,
    templates: Object.keys(MAIL_TEMPLATES)
  });
});

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name} in .env`);
  }
  return value;
}

async function getNodemailer() {
  nodemailerModule ||= import("nodemailer");
  const module = await nodemailerModule;
  return module.default || module;
}

async function getImapFlow() {
  imapFlowModule ||= import("imapflow");
  return imapFlowModule;
}

async function createTransporter() {
  const nodemailer = await getNodemailer();
  return nodemailer.createTransport({
    host: requiredEnv("SMTP_HOST"),
    port: Number(process.env.SMTP_PORT || 465),
    secure: String(process.env.SMTP_SECURE || "true").toLowerCase() === "true",
    auth: {
      user: requiredEnv("SMTP_USER"),
      pass: requiredEnv("SMTP_PASS")
    }
  });
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

function buildMessageId() {
  const domain = String(process.env.SMTP_USER || "localhost").split("@")[1] || "localhost";
  return `<${randomUUID()}@${domain}>`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForSendSlot() {
  const waitMs = Math.max(0, nextSendAt - Date.now());
  if (waitMs) {
    await sleep(waitMs);
  }
  nextSendAt = Date.now() + sendGapMs;
  return waitMs;
}

async function createMessageBuilder() {
  const nodemailer = await getNodemailer();
  return nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: "unix"
  });
}

async function findSentFolder(client) {
  if (process.env.IMAP_SENT_FOLDER) {
    return process.env.IMAP_SENT_FOLDER;
  }

  const mailboxes = await client.list();
  const sentMailbox = mailboxes.find((mailbox) => mailbox.specialUse === "\\Sent")
    || mailboxes.find((mailbox) => /(^|[./])sent($|[./])/i.test(mailbox.path))
    || mailboxes.find((mailbox) => /sent/i.test(mailbox.name));

  return sentMailbox?.path || "Sent";
}

async function saveToSentFolder(mailOptions) {
  if (String(process.env.SAVE_TO_SENT || "false").toLowerCase() !== "true") {
    return null;
  }

  const { ImapFlow } = await getImapFlow();
  const client = new ImapFlow({
    host: requiredEnv("IMAP_HOST"),
    port: Number(process.env.IMAP_PORT || 993),
    secure: String(process.env.IMAP_SECURE || "true").toLowerCase() === "true",
    auth: {
      user: process.env.IMAP_USER || requiredEnv("SMTP_USER"),
      pass: process.env.IMAP_PASS || requiredEnv("SMTP_PASS")
    },
    logger: false
  });

  await client.connect();
  try {
    const sentFolder = await findSentFolder(client);
    const builder = await createMessageBuilder();
    const rawMessage = await builder.sendMail(mailOptions);
    await client.append(sentFolder, rawMessage.message, ["\\Seen"], new Date());
    return sentFolder;
  } finally {
    await client.logout().catch(() => {});
  }
}


// Server-side allowlist of mail templates. The client chooses a template by key;
// the server alone decides the sender and which inline images get attached.
const MAIL_TEMPLATES = {
  inactive: {
    from: () => process.env.MAIL_FROM || requiredEnv("SMTP_USER"),
    attachments: []
  },
  mou: {
    from: () => process.env.MOU_MAIL_FROM || process.env.MAIL_FROM || requiredEnv("SMTP_USER"),
    attachments: [
      { filename: "ae-global-logo.jpg", cid: "ae-global-logo" },
      { filename: "british-council.png", cid: "british-council" },
      { filename: "icef-badge.jpg", cid: "icef-badge" }
    ]
  }
};

// Logos come from lib/brand-images.js (generated) so they are always bundled.
function templateAttachments(template) {
  return template.attachments.map((attachment) => {
    const image = BRAND_IMAGES[attachment.cid];
    return {
      filename: image.filename,
      content: Buffer.from(image.base64, "base64"),
      contentType: image.contentType,
      cid: attachment.cid,
      contentDisposition: "inline"
    };
  });
}

function normalizeRecipient(recipient) {
  return {
    company: String(recipient.company || "").trim(),
    to: String(recipient.to || recipient.email || "").trim(),
    subject: String(recipient.subject || "").trim(),
    html: String(recipient.html || "").trim(),
    text: String(recipient.text || "").trim()
  };
}

async function sendMailHandler(req, res) {
  const templateKey = String(req.body?.template || "inactive").trim().toLowerCase();
  const template = Object.hasOwn(MAIL_TEMPLATES, templateKey) ? MAIL_TEMPLATES[templateKey] : null;

  if (!template) {
    return res.status(400).json({ error: `Unknown mail template "${templateKey}".` });
  }

  const recipients = Array.isArray(req.body?.recipients)
    ? req.body.recipients.map(normalizeRecipient)
    : [];

  if (!recipients.length) {
    return res.status(400).json({ error: "At least one recipient is required." });
  }

  if (recipients.length > maxRecipients) {
    return res.status(400).json({ error: `You can send up to ${maxRecipients} recipients per request.` });
  }

  const invalid = recipients.find((recipient) => {
    return !recipient.company || !isValidEmail(recipient.to) || !recipient.subject || !recipient.html;
  });

  if (invalid) {
    return res.status(400).json({
      error: `Missing or invalid mail details for ${invalid.company || invalid.to || "one recipient"}.`
    });
  }

  try {
    const transporter = await createTransporter();
    const results = [];

    for (const recipient of recipients) {
      const throttledMs = await waitForSendSlot();
      const mailOptions = {
        from: template.from(),
        to: recipient.to,
        subject: recipient.subject,
        html: recipient.html,
        text: recipient.text,
        attachments: templateAttachments(template),
        messageId: buildMessageId()
      };

      const info = await transporter.sendMail(mailOptions);
      let sentFolder = null;
      try {
        sentFolder = await saveToSentFolder(mailOptions);
      } catch (error) {
        results.push({
          company: recipient.company,
          to: recipient.to,
          ok: true,
          messageId: info.messageId,
          throttledMs,
          sentSaved: false,
          warning: error.message
        });
        continue;
      }

      results.push({
        company: recipient.company,
        to: recipient.to,
        ok: true,
        messageId: info.messageId,
        throttledMs,
        sentSaved: Boolean(sentFolder),
        sentFolder
      });
    }

    return res.json({ ok: true, sent: results.length, results });
  } catch (error) {
    return res.status(500).json({ error: error.message || "Email could not be sent." });
  }
}

app.post("/api/send-mails", requireAuth, sendMailHandler);
// Kept for backward compatibility with older clients.
app.post("/api/send-inactive-reminders", requireAuth, sendMailHandler);

// Vercel imports the app as a function; locally we start a server.
if (!isVercel) {
  app.listen(port, () => {
    console.log(`PortalAE partner mailer running at http://localhost:${port}`);
    if (!appPassword()) {
      console.warn("APP_PASSWORD is not set: sign-in and sending are disabled until you add it to .env.");
    }
  });
}

export default app;
