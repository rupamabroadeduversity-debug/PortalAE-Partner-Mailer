# PortalAE Partner Activity Mailer

Internal tool for importing partner sheets, previewing inactivity reminder emails, and sending selected messages through SMTP.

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

Open `http://localhost:3000/partner-weekly-inactive-update.html`.

## Useful Commands

```powershell
npm start
npm run check
```

## Notes

- Required sheet columns: partner company name and partner email.
- The tool accepts close column names such as `Company Name`, `Company`, `Partners Email`, or `Email`.
- Set `SAVE_TO_SENT=true` only if IMAP settings are configured.
# partner-inactive-10day
# partner-inactive-10day
# partner-inactive-10day
