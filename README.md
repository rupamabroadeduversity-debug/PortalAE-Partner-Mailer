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
- MOU logos (AE Global Group, British Council, ICEF) live in `assets/brand/`. They are attached to the mail as inline (CID) images by the server, so they display without the recipient loading remote images.

## Setup

1. Install dependencies:

```powershell
npm install
```

2. Create `.env` from `.env.example` and add the SMTP settings.

3. Start the app:

```powershell
npm start
```

Open `http://localhost:3000` (redirects to the mailer page).

Only the mailer page, `assets/` and the sample sheet are served publicly. Server code, `node_modules` and `.env` are never served.

## Useful Commands

```powershell
npm start
npm run check
```

## API

`POST /api/send-mails`

```json
{ "template": "inactive" | "mou", "recipients": [{ "company": "", "to": "", "subject": "", "html": "", "text": "" }] }
```

`template` defaults to `inactive`; unknown values are rejected. The server decides the sender and inline attachments per template. `POST /api/send-inactive-reminders` is kept as an alias for older clients.

## Notes

- Required sheet columns: partner company name and partner email.
- The tool accepts close column names such as `Company Name`, `Company`, `Partners Email`, or `Email`.
- Set `SAVE_TO_SENT=true` only if IMAP settings are configured.
