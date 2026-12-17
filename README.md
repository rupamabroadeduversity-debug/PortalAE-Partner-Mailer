# PortalAE Partner Mailer

Internal tool for importing partner sheets, previewing partner emails, and sending selected messages through SMTP.

## Adding recipients

- **Upload Sheet**: import `.xlsx`, `.xls` or `.csv` (see *Sample Format*). A new upload replaces the previous sheet's partners. A bad file shows an error and leaves the current list unchanged.
- **Add Manually**: enter the partner name and email, then press **Add** or Enter. Manual partners are tagged *Manual*, stay in the list when you upload a sheet, and can be removed with ×. Duplicate emails are rejected.

With no partner selected, the preview shows a sample of the chosen mail type. In manual mode the sample uses the name as you type it.

## Mail types

Pick the mail type in step 1 (**Choose mail type**) before sending:

| Mail type | Subject | Notes |
| --- | --- | --- |
| 10-Day Inactive Reminder | PortalAE Weekly Activity Reminder - Inactive for N Days | Uses the **Inactive Days** field. Sent from `MAIL_FROM`. |
| MOU Submission Reminder | Important Reminder: Pending MOU Submission – Action Required Within 7 Days | Links to https://mou.aeglobal.study. Sent from `MOU_MAIL_FROM` (falls back to `MAIL_FROM`). |

- The same partner sheet works for both types. `{Partner Name}` is filled from the company column.
- Sent / failed status is tracked separately for each mail type, so sending MOU reminders does not mark partners as sent for inactivity reminders (and the other way round).
- MOU logos (AE Global Group, British Council, ICEF) live in `public/assets/brand/`. The server attaches them as inline (CID) images, so they display without the recipient loading remote images. The server reads them from the generated `lib/brand-images.js`; after changing a logo run `npm run build:brand`.

## Setup

1. Install dependencies:

```powershell
npm install
```

2. Create `.env` from `.env.example`. Set `APP_PASSWORD` (required: sign-in and sending are disabled without it) and the SMTP settings.

3. Start the app:

```powershell
npm start
```

Open `http://localhost:3000` and sign in with `APP_PASSWORD`.

## Project layout

- `public/`: everything the browser loads (page, `assets/`, sample sheet). Nothing else is served.
- `server.js`: Express API (sign-in, sending). Exported as the default for Vercel; listens on `PORT` locally.
- `lib/brand-images.js`: generated, embedded MOU logos for mail attachments.

## Security

- Sending requires sign-in. `POST /api/login` checks `APP_PASSWORD` and sets a signed, HttpOnly, SameSite=Strict session cookie (12 hours). Changing `APP_PASSWORD` signs everyone out.
- Five wrong passwords lock that IP out for 15 minutes (per server instance).
- The send API only accepts JSON, which, with the SameSite cookie, blocks cross-site form posts.

## Deploying to Vercel

1. In the Vercel project, open **Settings → Environment Variables** and add `APP_PASSWORD`, the SMTP settings (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`, optional `MOU_MAIL_FROM`) and `SEND_GAP_MS`.
2. Redeploy. Vercel serves `public/` from its CDN and runs `server.js` as a function.
3. Keep `SAVE_TO_SENT=false` unless IMAP is configured.

## Useful Commands

```powershell
npm start
npm run check
npm run build:brand   # after changing a logo
```

## API

`POST /api/send-mails` (requires sign-in)

```json
{ "template": "inactive" | "mou", "recipients": [{ "company": "", "to": "", "subject": "", "html": "", "text": "" }] }
```

`template` defaults to `inactive`; unknown values are rejected. The server decides the sender and inline attachments per template. `POST /api/send-inactive-reminders` is kept as an alias for older clients.

## Notes

- Required sheet columns: partner company name and partner email.
- The tool accepts close column names such as `Company Name`, `Company`, `Partners Email`, or `Email`.
- Set `SAVE_TO_SENT=true` only if IMAP settings are configured.
