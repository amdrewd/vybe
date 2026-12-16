# VYBE — Simple 18+ Places & Reviews App

Quick local prototype combining an Express backend with a static frontend.

Requirements
- Node.js (16+)

Install and run

```bash
git clone https://github.com/amdrewd/vybe.git
cd vybe
npm install
npm start
```

Open http://localhost:3000 in your browser.

> **"This site can't be reached"?** `localhost` only works on the same computer, and only while `npm start` is running in a terminal. To get a link that opens the app from anywhere (phone included), put it online as below.

## Put it online (free public link)

The repo includes [`render.yaml`](render.yaml), so [Render](https://render.com) can host it straight from GitHub:

1. Sign in to Render with your GitHub account.
2. Click **New > Blueprint**, pick the `vybe` repo and click **Apply**.
3. After the first build (a few minutes) your link is shown at the top of the service page, e.g. `https://vybe.onrender.com`. Every push to `main` redeploys it.

Render's free plan sleeps the app after 15 minutes without visitors, so the first visit after that takes about a minute to load.

**Keep accounts after restarts (important).** Render's free disk is wiped every time the app sleeps, restarts or redeploys, which deletes every account and review. Give the app a free PostgreSQL database so they are kept:

1. Create a free database at [neon.tech](https://neon.tech) and copy its connection string (`postgresql://...`).
2. In Render, open the `vybe` service > **Environment**, set `DATABASE_URL` to that string, and save. Render redeploys.

With `DATABASE_URL` set, the server stores its data in a table named `app_state` and loads it on start-up. Without it, data lives only in `data/db.json`. Uploaded photos are still stored on disk, so they are lost on restart either way.

What it includes
- Express server; data is stored in a local JSON file (`data/db.json`, created and seeded on first run, not committed)
- Full-screen venue map (Map tab) — see [Map](#map) below
- API: `GET /api/places`, `GET /api/places/:id`, `POST /api/places/:id/reviews`
- Accounts (sign-up is two steps):
	1. `POST /api/register` — body `{ email, password, confirmPassword }`. The email must be a valid address on a domain that can receive mail (checked with a DNS MX/A lookup). The account is saved and logged in right away; the response has a `token` and `needsUsername: true`.
	2. `POST /api/account/username` — body `{ username }` with that token. Picks the public name shown on reviews and posts (3-30 letters, numbers, `_`, `.`). The password stays the same. Until this is done, the token only works for this step and the settings endpoints.
	- `POST /api/login` — body `{ email, password }`. The username also works in place of the email.
	- `POST /api/settings/change-password` — body `{ currentPassword, newPassword, confirmPassword }` (logged in). Also in the app under Menu > Settings.
	- Posting reviews requires the Bearer token returned from login.
Auth notes:
- Email verification is currently **turned off**: new accounts can log in immediately. The verify endpoint below stays in place for when an email provider is configured.
- Endpoints:
	- `GET /api/verify-email?token=...` — verify a newly registered account.
	- `POST /api/request-password-reset` — body `{ email }`. Sends a reset token link.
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

## Security

- **Login tokens:** signed with `JWT_SECRET`. With `NODE_ENV=production` the server **refuses to start** unless `JWT_SECRET` is a random string of at least 32 characters. In development a missing secret is replaced by a temporary random one, so logins reset on restart.
- **Rate limits:** login, registration, password reset and password change allow 10 attempts per 15 minutes per IP. The rest of the API allows 300 requests per 15 minutes. Behind a proxy or load balancer, set `TRUST_PROXY=1` so the limits see real client IPs.
- **Headers:** `helmet` sets a Content-Security-Policy allowing only this site's scripts plus the OpenFreeMap tile server, and adds HSTS in production. Do not add inline `onclick=""` handlers or inline `<script>`: the policy blocks them.
- **User content:** reviews, comments, captions and venue fields are rendered as text, never as HTML. A review's author is always the logged-in account.
- **Uploads:** only JPEG, PNG, GIF and WebP up to 8 MB. The saved file extension comes from the checked file type, never from the uploaded file name.
- **Accounts:** passwords need 8–72 characters. Usernames are 3–64 characters and unique regardless of capitalization. Renaming an account updates the name on its reviews, posts, likes, comments and tags.

Production checklist: `NODE_ENV=production`, a strong `JWT_SECRET`, HTTPS, `TRUST_PROXY=1` behind a proxy, and a configured email provider before re-enabling email verification.

## Map

The Map tab ([public/map.js](public/map.js)) uses free, commercially usable services. No API key, account or billing is required.

- **Renderer:** [MapLibre GL JS](https://maplibre.org) (BSD-3-Clause), installed from npm and served by the app at `/vendor/maplibre`. There is no third-party CDN.
- **Map tiles:** [OpenFreeMap](https://openfreemap.org) has no usage limits and allows commercial use. Its [terms](https://openfreemap.org/tos/) require attribution, which MapLibre adds automatically. Do not hide the attribution control.
- **Directions:** a plain [Google Maps URLs](https://developers.google.com/maps/documentation/urls/get-started) link, which needs no API key.
- **Switching provider:** OpenFreeMap has no uptime guarantee. To move to self-hosted tiles or a paid provider, change `MAP_STYLE_URL` in `public/map.js`.

Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL). Tiles © [OpenMapTiles](https://www.openmaptiles.org/), hosted by [OpenFreeMap](https://openfreemap.org).

## Checking venue coordinates

`scripts/geocode-audit.js` looks up every venue with OpenStreetMap's [Nominatim](https://nominatim.org) and reports any pin more than 300 m from where OpenStreetMap places it. It follows the [Nominatim usage policy](https://operations.osmfoundation.org/policies/nominatim/): at most 1 request a second, an identifying User-Agent, and cached results.

```bash
node scripts/geocode-audit.js           # report only → scripts/geocode-report.json (about 3–6 min the first time)
node scripts/geocode-audit.js --apply   # write the confirmed fixes to data/db.json and the server.js seed
```

Each venue ends up as one of:

| Result | Meaning | What `--apply` does |
|---|---|---|
| `ok` | The pin already matches the venue or its listed address | nothing |
| `venue` / `venue-by-name` | OpenStreetMap found the venue itself, by name and venue type, in the same city | moves the pin, and corrects the address if ours was wrong |
| `address-match` | The venue isn't in OpenStreetMap, but its exact street address is, inside the city's venue area | moves the pin to that address |
| `unverified` | Nothing could be confirmed | leaves the pin and sets `location_verified: false`; the app shows a "location not yet verified" note |

The rules err on the side of caution: when in doubt, a venue is marked `unverified` rather than moved. An `address-match` confirms the *address*, not that the venue still operates there; the Overture step below checks that.

## Venue details from open data

Two more scripts fill in venue details from openly licensed sources. Both write a report first and change nothing until you add `--apply`, which updates `data/db.json` and the `server.js` seed.

```bash
npm install                                  # includes the dev-only @duckdb/node-api used below
node scripts/overture-enrich.js [--apply]    # Overture Maps places: website, phone, closed, pin check
node scripts/osm-hours.js [--apply]          # OpenStreetMap opening hours (Nominatim, 1 request/second)
```

- **`overture-enrich.js`** queries the free [Overture Maps](https://overturemaps.org) places release (no account needed) directly from its public S3 bucket with DuckDB. Venues match by name, a nightlife-type category, confidence ≥ 0.5 and distance. It adds `overture_id`, and fills `website`/`phone` when missing. It marks `closed: true` when Overture reports the place permanently closed, and fixes or confirms unverified pins. Set `OVERTURE_RELEASE=<release>` to use a newer Overture release.
- **`osm-hours.js`** stores OpenStreetMap's `opening_hours` as `hours_text`. The detail view turns it into readable lines ("Mon-Thu 17:00-02:00") with a note that the hours come from OpenStreetMap.

Last run (Overture `2026-11-18.0`): 88 venues linked to Overture, 18 pins confirmed or corrected, 25 venues given hours, **1 marked closed** (The Whig, Columbia), and **15 hidden**.

**Hidden and closed venues.** `/api/places` leaves out venues with `hidden: true` or `closed: true`, so they disappear from lists and the map, but they stay in the data (and their reviews are kept). A venue is hidden when OpenStreetMap could not confirm its location *and* Overture has no matching place. That usually means it has closed or the name is wrong. To bring one back after checking it yourself, remove `hidden: true` from its line in the `server.js` seed and in `data/db.json` (or fix its name/address and re-run the scripts).

**Why not Google Places or Foursquare?** Their API terms don't allow storing results (only place IDs), and Google Places content may only be shown on a Google map. Overture data (CDLA-Permissive-2.0 / Apache-2.0 / CC0) and OpenStreetMap data (ODbL) may be stored and used commercially with attribution. See [NOTICE.md](NOTICE.md) for the credits and license texts. Keep the "Venue data" credit line in the detail view.

## Publish for Google
- Deploy the app to a public hosting provider and point your domain's DNS to that host. A local `localhost` address is not reachable by Google.
- In production, set `HOST=0.0.0.0` and `BASE_URL=https://your-domain` (use your real HTTPS domain). Keep the local `.env` values for development.
- Once the domain opens publicly, verify it in Google Search Console and submit `https://your-domain/sitemap.xml`. Google decides when and whether pages are indexed.

## Next steps (ideas)
- Add user accounts and persistent moderation
- Add photos, search ranking, and filters by neighborhood
- Replace the JSON file with a hosted database (e.g. PostgreSQL) for production
- Review the 15 hidden venues and the remaining `location_verified: false` pins
