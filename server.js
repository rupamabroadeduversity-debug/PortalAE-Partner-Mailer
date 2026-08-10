import express from "express";
import dotenv from "dotenv";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, ".env"), quiet: true });

const app = express();
const port = Number(process.env.PORT || 3000);
const maxRecipients = Number(process.env.MAX_RECIPIENTS_PER_REQUEST || 100);
const sendGapMs = Math.max(0, Number(process.env.SEND_GAP_MS || 30000));
const appPage = "partner-weekly-inactive-update.html";
let nodemailerModule;
let imapFlowModule;
let nextSendAt = 0;

app.use(express.json({ limit: "5mb" }));
app.use(express.static(__dirname, {
  etag: true,
  cacheControl: false,
  maxAge: 0,
  extensions: ["html"]
}));

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "portalae-inactive-partner-mailer",
    maxRecipients,
    sendGapMs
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

function normalizeRecipient(recipient) {
  return {
    company: String(recipient.company || "").trim(),
    to: String(recipient.to || recipient.email || "").trim(),
    subject: String(recipient.subject || "").trim(),
    html: String(recipient.html || "").trim(),
    text: String(recipient.text || "").trim()
  };
}

app.post("/api/send-inactive-reminders", async (req, res) => {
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
        from: process.env.MAIL_FROM || requiredEnv("SMTP_USER"),
        to: recipient.to,
        subject: recipient.subject,
        html: recipient.html,
        text: recipient.text,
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
});

app.listen(port, () => {
  console.log(`PortalAE inactive partner mailer running at http://localhost:${port}`);
  console.log(`Open http://localhost:${port}/${appPage}`);
});
