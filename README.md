# VYBE — Simple 18+ Places & Reviews App

Quick local prototype combining an Express backend with a static frontend.

Requirements
- Node.js (16+)

Install and run

```bash
cd "c:\Users\Datoa\.vscode\nightout-app"
npm install
npm start
```

Open http://localhost:3000 in your browser.

What it includes
- Express server + SQLite (better-sqlite3)
- API: `GET /api/places`, `GET /api/places/:id`, `POST /api/places/:id/reviews`
- Auth: `POST /api/register` (username, password) and `POST /api/login` (username, password). Posting reviews requires a Bearer token returned from login/register.
Auth notes:
- Registration requires email verification. The server will send a verification link to the supplied username (treated as email). In development, if no SMTP is configured, the verification link is logged to the console.
- Endpoints:
	- `GET /api/verify-email?token=...` — verify a newly registered account.
	- `POST /api/request-password-reset` — body `{ username }`. Sends a reset token link.
	- `POST /api/reset-password` — body `{ token, newPassword }` to set a new password.

Environment variables for email sending (optional):
- `HOST` — server bind address (default `127.0.0.1` to keep access private to your machine). Set `0.0.0.0` only if you intentionally want LAN/public access.
- `SMTP_HOST` — SMTP server host (if omitted, emails are logged to console)
- `SENDGRID_API_KEY` — If provided, SendGrid will be used instead of SMTP (preferred). Set this to your SendGrid API key.
- Example SendGrid usage: set `SENDGRID_API_KEY` and `SMTP_FROM`, and `BASE_URL`.
 - `MAILGUN_API_KEY` and `MAILGUN_DOMAIN` — If provided, Mailgun will be used when SendGrid is not configured.
 - `dotenv` support: create a `.env` file at the project root or set environment variables in your environment. See `.env.example` for fields.
- `SMTP_PORT` — SMTP port (default 587)
- `SMTP_USER` / `SMTP_PASS` — SMTP credentials (optional)
- `SMTP_SECURE` — set to `true` to use TLS on connect
- `SMTP_FROM` — from address used in messages
- `BASE_URL` — base URL used when composing verification/reset links (default `http://localhost:3000`)
- Simple age gate (client-side) that requires 18+
- Seeded sample data on first run

Publish for Google
- Deploy the app to a public hosting provider and point your domain's DNS to that host. A local `localhost` address is not reachable by Google.
- In production, set `HOST=0.0.0.0` and `BASE_URL=https://your-domain` (use your real HTTPS domain). Keep the local `.env` values for development.
- Once the domain opens publicly, verify it in Google Search Console and submit `https://your-domain/sitemap.xml`. Google decides when and whether pages are indexed.

Next steps (ideas)
- Add user accounts and persistent moderation
- Add photos, search ranking, and filters by neighborhood
- Replace SQLite with hosted DB for production
