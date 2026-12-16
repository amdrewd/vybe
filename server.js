require('dotenv').config();
const path = require('path');
const fs = require('fs');
const express = require('express');
const bodyParser = require('body-parser');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const dns = require('dns').promises;
const multer = require('multer');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

// Media uploads — store images in public/uploads
const uploadsDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    // Extension comes from the checked MIME type, never the client's file name
    // (a "photo.html" sent as image/png must not be saved and served as HTML).
    const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' }[file.mimetype] || '.jpg';
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|png|gif|webp)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only image files are allowed'));
  }
});

const sendgrid = process.env.SENDGRID_API_KEY ? require('@sendgrid/mail') : null;
if (sendgrid) sendgrid.setApiKey(process.env.SENDGRID_API_KEY);
// Mailgun is called directly over HTTPS (the old mailgun-js package is unmaintained and pulls in vulnerable dependencies).
// EU-region domains: set MAILGUN_API_BASE=https://api.eu.mailgun.net
async function sendViaMailgun({ from, to, subject, text, html }) {
  const base = process.env.MAILGUN_API_BASE || 'https://api.mailgun.net';
  const res = await fetch(`${base}/v3/${encodeURIComponent(process.env.MAILGUN_DOMAIN)}/messages`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`api:${process.env.MAILGUN_API_KEY}`).toString('base64') },
    body: new URLSearchParams({ from, to, subject, text, html }),
  });
  if (!res.ok) throw new Error(`Mailgun error ${res.status}: ${await res.text()}`);
}

const app = express();
const PORT = process.env.PORT || 3000;
// Hosting providers (Render, Railway, Fly...) set PORT and route public traffic to it, so the app must listen
// on all interfaces there. On your own computer it stays private to this machine unless HOST says otherwise.
const isHosted = Boolean(process.env.RENDER || process.env.NODE_ENV === 'production');
const HOST = process.env.HOST || (isHosted ? '0.0.0.0' : '127.0.0.1');
// Public address of the app, used in reset links and the sitemap. Render provides RENDER_EXTERNAL_URL.
if (!process.env.BASE_URL && process.env.RENDER_EXTERNAL_URL) process.env.BASE_URL = process.env.RENDER_EXTERNAL_URL;

// Behind a reverse proxy / load balancer (Render, Fly, Nginx...) set TRUST_PROXY=1 so rate limits see real client IPs.
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);

// Security headers. The CSP allows only our own scripts plus the OpenFreeMap tile server used by the map.
const isProd = process.env.NODE_ENV === 'production';
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      'default-src': ["'self'"],
      'script-src': ["'self'"],
      'style-src': ["'self'", "'unsafe-inline'"],          // inline style attributes are used throughout the UI
      'img-src': ["'self'", 'data:', 'blob:', 'https://tiles.openfreemap.org'],
      'connect-src': ["'self'", 'https://tiles.openfreemap.org'],
      'worker-src': ["'self'", 'blob:'],
      'font-src': ["'self'", 'data:'],
      'object-src': ["'none'"],
      'frame-ancestors': ["'none'"],
      'upgrade-insecure-requests': isProd ? [] : null,    // only once served over HTTPS
    },
  },
  hsts: isProd,
}));

app.use(bodyParser.json({ limit: '100kb' }));

// Brute-force protection for login and other account endpoints: 10 attempts per 15 minutes per IP.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait 15 minutes and try again.' },
});
// General API limit to blunt scraping/spam: 300 requests per 15 minutes per IP.
const apiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false });
app.use('/api/', apiLimiter);

function getPublicBaseUrl() {
  try {
    const url = new URL(process.env.BASE_URL || '');
    if (!['http:', 'https:'].includes(url.protocol) || ['localhost', '127.0.0.1', '::1'].includes(url.hostname)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

// Health check for the hosting provider: answers once the server is up.
app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));

app.get('/robots.txt', (req, res) => {
  const baseUrl = getPublicBaseUrl();
  res.type('text/plain');
  if (!baseUrl) return res.send('User-agent: *\nDisallow: /\n');
  return res.send(`User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${baseUrl}/sitemap.xml\n`);
});

app.get('/sitemap.xml', (req, res) => {
  const baseUrl = getPublicBaseUrl();
  if (!baseUrl) return res.sendStatus(404);
  res.type('application/xml');
  return res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${baseUrl}/</loc></url></urlset>`);
});

app.use(express.static(path.join(__dirname, 'public')));
// MapLibre GL JS (map renderer), served from the pinned npm package — no third-party CDN
app.use('/vendor/maplibre', express.static(path.join(__dirname, 'node_modules', 'maplibre-gl', 'dist')));

const dataDir = path.join(__dirname, 'data');
const dbFile = path.join(dataDir, 'db.json');

if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

let db = { places: [], reviews: [], users: [], media: [] };

// Earlier versions filled in a made-up website (vybenightlife.com/...) and the same default opening
// hours for every venue. Showing invented details for real businesses is misleading, so strip them:
// the UI shows "Website not available" / "Hours not available" until real data is added.
const LEGACY_DEFAULT_HOURS = JSON.stringify({
  monday: '17:00 - 02:00', tuesday: '17:00 - 02:00', wednesday: '17:00 - 02:00', thursday: '17:00 - 03:00',
  friday: '17:00 - 04:00', saturday: '15:00 - 04:00', sunday: '15:00 - 02:00',
});
function normalizePlacesMetadata() {
  let changed = false;
  for (const place of db.places) {
    if (place.website && place.website.startsWith('https://vybenightlife.com/')) { delete place.website; changed = true; }
    if (place.hours && JSON.stringify(place.hours) === LEGACY_DEFAULT_HOURS) { delete place.hours; changed = true; }
  }
  return changed;
}

function loadDb() {
  if (fs.existsSync(dbFile)) {
    try {
      db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
      if (normalizePlacesMetadata()) saveDb();
    } catch (e) {
      console.error('Error loading db:', e);
    }
  }
}

// Optional hosted database. Free hosts (e.g. Render's free plan) wipe local files on every restart, which
// would delete every account. With DATABASE_URL set (any PostgreSQL, e.g. a free Neon database) the whole
// app state is also stored in Postgres and loaded from there on start-up.
const pgPool = process.env.DATABASE_URL
  ? new (require('pg').Pool)({
      connectionString: process.env.DATABASE_URL,
      ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
    })
  : null;
let pgWrite = Promise.resolve();

async function loadDbFromPostgres() {
  await pgPool.query('CREATE TABLE IF NOT EXISTS app_state (id INTEGER PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const { rows } = await pgPool.query('SELECT data FROM app_state WHERE id = 1');
  if (rows.length) {
    db = rows[0].data;
    normalizePlacesMetadata();
    console.log(`Loaded data from PostgreSQL (${(db.users || []).length} accounts)`);
  }
}

function saveDb() {
  fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));
  if (pgPool) {
    const snapshot = JSON.stringify(db);
    // Writes run one after another so an older snapshot never overwrites a newer one.
    pgWrite = pgWrite
      .then(() => pgPool.query(
        'INSERT INTO app_state (id, data, updated_at) VALUES (1, $1, now()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
        [snapshot]))
      .catch(e => console.error('Error saving to PostgreSQL:', e.message));
  }
}

function seedDb() {
  if (db.places.length === 0) {
    db.places = [
      // NYC (5)
      { id: 1, name: 'Marquee', category: 'Club', description: 'Massive DJ club in Chelsea with rotating lineups', address: '289 10th Ave, New York, NY', lat: 40.748, lon: -74.0047, city: 'New York', website: 'https://www.marqueeny.com/', phone: '+16464730202', overture_id: '85fc6814-2227-4151-8c11-e50cabf9fcd9' },
      { id: 2, name: 'Lavo', category: 'Club', description: 'Italian nightclub with rooftop bar', address: '39 E 58th St, New York, NY', lat: 40.7394, lon: -73.9896, city: 'New York', website: 'https://www.lavony.com', hidden: true, location_verified: false },
      { id: 3, name: 'Gotham Rooftop Bar', category: 'Bar', description: 'Rooftop bar with Empire State Building views', address: '1 Libra Ln, New York, NY', lat: 40.7489, lon: -73.968, city: 'New York', website: 'https://www.gothambarandgrill.com', hidden: true, location_verified: false },
      { id: 4, name: 'Please Don\'t Tell (PDT)', category: 'Bar', description: 'Speakeasy hidden behind a phone booth', address: '113 St Marks Pl, New York, NY', lat: 40.72713, lon: -73.98373, city: 'New York', website: 'https://www.pdtnyc.com/', phone: '+12126140386', overture_id: '1f49a9e7-b8f6-4c69-a4af-69ed072420e0' },
      { id: 5, name: 'Juniper & Ivy', category: 'Bar', description: 'Craft cocktails and beer selection in Brooklyn', address: '60 Van Dyke St, Brooklyn, NY', lat: 40.67437, lon: -74.01264, city: 'New York', website: 'https://www.juniperandivy.com' },
      // LA (6)
      { id: 6, name: 'Academy LA', category: 'Club', description: 'State-of-the-art nightclub with A-list DJs', address: '6021 Hollywood Blvd, Los Angeles, CA', lat: 34.10174, lon: -118.32067, city: 'Los Angeles', website: 'https://academy.la/', phone: '+13237852680', overture_id: 'efac4cf0-30f0-432c-ac69-84a08dbd0953' },
      { id: 7, name: 'Catch', category: 'Club', description: 'Rooftop nightclub in West Hollywood', address: '8715 Melrose Ave, West Hollywood, CA', lat: 34.08134, lon: -118.38371, city: 'Los Angeles', website: 'https://www.catchrestaurants.com/location/catch-la/', phone: '+13233476060', location_source: 'overture', overture_id: '28433699-d6b7-457b-8a73-312642d725d7' },
      { id: 8, name: 'Skybar at Mondrian', category: 'Bar', description: 'Iconic rooftop lounge with pool', address: '8440 Sunset Blvd, Los Angeles, CA', lat: 34.0946, lon: -118.37424, city: 'Los Angeles', website: 'https://www.mondrianhotel.com/en/dining/skybar' },
      { id: 9, name: 'The Ritz-Carlton Bar', category: 'Bar', description: 'Luxury cocktail bar with city views', address: '900 W Olympic Blvd, Los Angeles, CA', lat: 34.04530, lon: -118.26696, city: 'Los Angeles', website: 'https://www.ritzcarlton.com/en/hotels/california/los-angeles/dining' },
      { id: 10, name: 'Perch', category: 'Bar', description: 'French restaurant and bar in Downtown LA', address: '558 S Spring St, Los Angeles, CA', lat: 34.04894, lon: -118.2514, city: 'Los Angeles', website: 'https://perchla.com/', phone: '+12138021770', overture_id: '6d32649c-69fa-41b6-afbc-2740cef57ae9' },
      { id: 11, name: 'Sound', category: 'Club', description: 'Intimate dance club with house music', address: '1642 N Las Palmas Ave, Los Angeles, CA', lat: 34.101, lon: -118.33594, city: 'Los Angeles', website: 'https://soundnightclub.com/', phone: '+13239629000', overture_id: 'e348e5d9-7212-400c-b75a-272699b4444d' },
      // Chicago (7)
      { id: 12, name: 'Cubic', category: 'Club', description: 'Ultra-modern nightclub in River North', address: '311 N Armitage Ave, Chicago, IL', lat: 41.8881, lon: -87.6298, city: 'Chicago', website: 'https://www.cubicclub.com', hidden: true, location_verified: false },
      { id: 13, name: 'Foundation', category: 'Club', description: 'High-energy dance club with live music', address: '69 E Lake St, Chicago, IL', lat: 41.88565, lon: -87.62574, city: 'Chicago', website: 'https://www.foundationchicago.com' },
      { id: 14, name: '161 Brewing Co.', category: 'Bar', description: 'Craft brewery bar with Chicago views', address: '161 N Canal St, Chicago, IL', lat: 41.88514, lon: -87.63972, city: 'Chicago', website: 'https://www.161brewing.com' },
      { id: 15, name: 'The Signature Lounge', category: 'Bar', description: '86th floor rooftop bar', address: '875 N Michigan Ave, Chicago, IL', lat: 41.89888, lon: -87.6231, city: 'Chicago', website: 'https://www.signatureroom.com' },
      { id: 16, name: 'Dive Bar', category: 'Bar', description: 'Casual dive bar with great vibe', address: '3445 N Halsted St, Chicago, IL', lat: 41.94503, lon: -87.64933, city: 'Chicago', website: 'https://chicagodivebar.com/', phone: '+17737704618', location_source: 'overture', overture_id: '6efc4bb4-548d-4051-a4d3-b0312db46ab4' },
      { id: 17, name: 'Green Door Tavern', category: 'Bar', description: 'Historic bar with craft cocktails', address: '678 N Orleans St, Chicago, IL', lat: 41.89462, lon: -87.6374, city: 'Chicago', website: 'https://www.greendoorchicago.com/', phone: '+13126645496', overture_id: 'beaa544b-82c4-4449-8eca-bbbac95a9a72', hours_text: 'Mo-Fr 11:30-02:00; Sa 11:30-03:00; Su 12:00-21:00', hours_source: 'openstreetmap' },
      { id: 18, name: 'Stereo Nightclub', category: 'Club', description: 'High-energy dance club in River North', address: '2040 N Milwaukee Ave, Chicago, IL', lat: 41.9187, lon: -87.6876, city: 'Chicago', website: 'https://www.stereonightclubchicago.com' },
      // Miami (6)
      { id: 19, name: 'Liv', category: 'Club', description: 'Ultra-premium nightclub in South Beach', address: '4441 Collins Ave, Miami Beach, FL', lat: 25.81772, lon: -80.12238, city: 'Miami', website: 'https://www.livnightclub.com/miami/', phone: '+13056744680', overture_id: '80bf84da-30c5-4e3a-bb62-eab52553353b', hours_text: 'Su,Th-Sa 23:00-05:00', hours_source: 'openstreetmap' },
      { id: 20, name: 'Story', category: 'Club', description: 'Multi-sensory nightclub with world-class DJs', address: '136 Collins Ave, Miami Beach, FL', lat: 25.77053, lon: -80.13421, city: 'Miami', website: 'https://www.storymiami.com/', phone: '+13054794426', overture_id: 'dc771f81-2e38-40c2-847d-39ebbf219438' },
      { id: 21, name: 'Broken Shaker', category: 'Bar', description: 'Award-winning craft cocktail bar', address: '2727 Indian Creek Drive, Miami Beach, FL', lat: 25.80463, lon: -80.1265, city: 'Miami', website: 'https://thefreehand.com/venues/the-broken-shaker/', overture_id: '7e41c8b1-1895-447e-98c0-f3d49882cac1' },
      { id: 22, name: 'Sweet Liberty', category: 'Bar', description: 'Speakeasy bar with vintage charm', address: '237 20th Street, Miami Beach, FL', lat: 25.79612, lon: -80.12978, city: 'Miami', website: 'https://mysweetliberty.com/', phone: '+13057638217', overture_id: '273f772d-8eb4-4df9-9add-77717c47e5ee' },
      { id: 23, name: 'Juvia', category: 'Bar', description: 'Pan-Latin rooftop lounge', address: '1111 Lincoln Road, Miami Beach, FL', lat: 25.79067, lon: -80.14014, city: 'Miami', website: 'https://www.juviamiami.com' },
      { id: 24, name: 'The Void', category: 'Club', description: 'Underground electronic music club', address: '50 NE 11th St, Miami, FL', lat: 25.768, lon: -80.1885, city: 'Miami', website: 'https://www.thevoidmiami.com', hidden: true, location_verified: false },
      // Austin (6)
      { id: 25, name: 'Nightcap', category: 'Club', description: 'Hip nightclub on Rainey Street', address: '405 Rainey St, Austin, TX', lat: 30.27376, lon: -97.76047, city: 'Austin', website: 'https://www.nightcapaustin.com/', phone: '+15126280144', overture_id: '20dfe79b-b37a-4aa7-b36c-be9670cb7057', hours_text: 'Tu-We 17:00-22:00; Th-Sa 17:00-00:00', hours_source: 'openstreetmap' },
      { id: 26, name: 'Rusty Tap', category: 'Club', description: 'Live music venue and dance club', address: '512 San Jacinto Blvd, Austin, TX', lat: 30.26716, lon: -97.74065, city: 'Austin' },
      { id: 27, name: 'Midnight Cowboy', category: 'Bar', description: 'Western-themed bar on 6th Street', address: '313 East 6th Street, Austin, TX', lat: 30.26711, lon: -97.73994, city: 'Austin', website: 'https://www.midnightcowboymodeling.com/', phone: '+15128432715', overture_id: 'd9b2cfd5-6273-4184-ae97-457be197068e' },
      { id: 28, name: 'The Carpenters', category: 'Bar', description: 'Craft beer bar in South Congress', address: '1110 S Congress Ave, Austin, TX', lat: 30.25291, lon: -97.74852, city: 'Austin', website: 'https://www.carpenterhotel.com/', phone: '+15126755020', overture_id: 'cfa8a19e-620f-48bc-a2d4-292ff7b9927f' },
      { id: 29, name: 'Paradox Bar', category: 'Bar', description: 'Craft cocktails near the river', address: '311 E 5th St, Austin, TX', lat: 30.2672, lon: -97.7405, city: 'Austin' },
      { id: 30, name: 'Sahara Lounge', category: 'Club', description: 'Exotic dance club with top DJs', address: '1413 Webberville Road, Austin, TX', lat: 30.2795, lon: -97.68162, city: 'Austin', website: 'https://saharalounge.com/', phone: '+15129270700', overture_id: 'bab774b2-4bf3-44d0-a602-7d122c4d4518' },
      // Denver (6)
      { id: 31, name: 'Beta Nightclub', category: 'Club', description: 'Premier electronic music venue', address: '1909 Blake St, Denver, CO', lat: 39.7528, lon: -104.9975, city: 'Denver', website: 'https://betanightclub.com/', overture_id: 'b863acfe-58a3-4180-80e2-81607a3131d6' },
      { id: 32, name: 'Foundation', category: 'Club', description: 'Industrial nightclub with live DJs', address: '1434 Larimer St, Denver, CO', lat: 39.74763, lon: -104.9993, city: 'Denver' },
      { id: 33, name: 'LoDo Wine Bar', category: 'Bar', description: 'Upscale wine and cocktail bar', address: '1430 Blake St, Denver, CO', lat: 39.74894, lon: -105.00076, city: 'Denver' },
      { id: 34, name: 'The Source Market Hall', category: 'Bar', description: 'Craft beer and food hall', address: '3350 Brighton Blvd, Denver, CO', lat: 39.7688, lon: -104.9803, city: 'Denver' },
      { id: 35, name: 'Steuben\'s Food Service', category: 'Bar', description: 'Elevated pub with craft cocktails', address: '17th Ave, Denver, CO', lat: 39.7391, lon: -104.9794, city: 'Denver', hidden: true, location_verified: false },
      { id: 36, name: 'Church', category: 'Club', description: 'Historic nightclub with great acoustics', address: '1160 Lincoln St, Denver, CO', lat: 39.73512, lon: -104.98582, city: 'Denver', website: 'https://churchnightclubco.com/', phone: '+17206040604', location_source: 'overture', overture_id: '80ef4eb5-d92c-42e1-9a95-69bfcc2be27e' },
      // Las Vegas (7)
      { id: 37, name: 'Omnia', category: 'Club', description: 'Ultra-premium nightclub with world-famous DJs', address: '3600 S Las Vegas Blvd, Las Vegas, NV', lat: 36.11232, lon: -115.17872, city: 'Las Vegas', website: 'https://omnianightclub.com/', phone: '+17027856200', overture_id: 'fa29c036-9cfb-4fb3-8edd-0adff89e96ab' },
      { id: 38, name: 'Hakkasan', category: 'Club', description: 'Asian-themed nightclub and restaurant', address: '3799 S Las Vegas Blvd, Las Vegas, NV', lat: 36.10279, lon: -115.1694, city: 'Las Vegas', website: 'https://www.taogroup.com/', phone: '+17028913838', overture_id: 'f537132c-9307-4284-aa71-d27f9d5a03d1' },
      { id: 39, name: 'Marquee', category: 'Club', description: 'Three-level nightclub with rooftop pool', address: '3930 S Las Vegas Blvd, Las Vegas, NV', lat: 36.10996, lon: -115.17578, city: 'Las Vegas', website: 'https://taogroup.com/venues/marquee-nightclub-las-vegas/', phone: '+17023339000', overture_id: '16949ae1-d42a-4ef3-8ce1-013d3fc37a3a' },
      { id: 40, name: 'Chandelier Bar', category: 'Bar', description: 'Luxurious lounge with cocktails', address: '3708 South Las Vegas Boulevard, Las Vegas, NV', lat: 36.10969, lon: -115.17391, city: 'Las Vegas', website: 'https://www.cosmopolitanlasvegas.com/lounges-bars/chandelier', phone: '+17026987000', overture_id: 'bcd86767-d671-4187-9327-91912656cd86' },
      { id: 41, name: 'The Peppermill Restaurant & Fireside Lounge', category: 'Bar', description: 'Classic Vegas bar with fireside seating', address: '2985 Las Vegas Blvd S, Las Vegas, NV', lat: 36.13375, lon: -115.16319, city: 'Las Vegas', website: 'https://www.peppermilllasvegas.com/', phone: '+17027354177', location_source: 'overture', overture_id: '3d1f67a9-2c9a-4f11-88d8-b385993f84dd' },
      { id: 42, name: 'Fremont Street Experience', category: 'Bar', description: 'Historic downtown Vegas nightlife district', address: 'Fremont Street, Las Vegas, NV', lat: 36.1656, lon: -115.1428, city: 'Las Vegas', hidden: true, location_verified: false },
      { id: 43, name: 'Commonwealth', category: 'Club', description: 'Downtown Vegas nightclub and bar', address: '525 E Fremont St, Las Vegas, NV', lat: 36.1676, lon: -115.1388, city: 'Las Vegas', website: 'https://commonwealthlv.com/', phone: '+17024456400', overture_id: '41f18c77-cab3-4a97-9baa-4fab94d485b2', hours_text: 'Tu-Sa 19:00-02:00', hours_source: 'openstreetmap' },
      // San Francisco (6)
      { id: 44, name: 'Top of the Mark', category: 'Bar', description: '19th floor bar with Golden Gate views', address: '999 California St, San Francisco, CA', lat: 37.79162, lon: -122.41041, city: 'San Francisco', website: 'https://www.opentable.com/top-of-the-mark-reservations-san-francisco?restref=2104&lang=en-US&ot_source=Restaurant+website', phone: '+14156166916', overture_id: '64395e5e-bffa-4c7f-bed5-116886c88a6a', hours_text: 'We-Sa 17:00-21:30 open "appetizers available" || We-Sa 16:30-23:30 open; Su,Mo-Tu off', hours_source: 'openstreetmap' },
      { id: 45, name: 'The Endup', category: 'Club', description: '24-hour dance club in SOMA', address: '401 6th St, San Francisco, CA', lat: 37.77727, lon: -122.40384, city: 'San Francisco', website: 'https://theendupsf.com/', overture_id: '9bbfaafe-c358-4861-b680-fec8b691c6a3' },
      { id: 46, name: 'Zeitgeist', category: 'Bar', description: 'Beer garden with outdoor seating', address: '199 Valencia St, San Francisco, CA', lat: 37.77004, lon: -122.42212, city: 'San Francisco', website: 'https://www.zeitgeistsf.com/', phone: '+14152557505', overture_id: 'e9332679-34fc-448b-9e19-f7e50cbfd190', hours_text: 'Mo-We 14:00-23:00; Th 14:00-24:00; Fr 14:00-25:00; Sa 13:00-25:00; Su 13:00-21:30', hours_source: 'openstreetmap' },
      { id: 47, name: 'The Irish Bank', category: 'Bar', description: 'Historic Irish pub', address: '10 Mark Ln, San Francisco, CA', lat: 37.7906, lon: -122.4038, city: 'San Francisco', website: 'https://theirishbank.com/', phone: '+14157887152', overture_id: '314e17cf-7c82-4e89-91cb-e1bd422ece4a' },
      { id: 48, name: 'Mighty', category: 'Club', description: 'Underground nightclub in SOMA', address: '119 Utah St, San Francisco, CA', lat: 37.76766, lon: -122.40652, city: 'San Francisco', website: 'https://www.mighty119.com/', phone: '+14156267001', overture_id: '749202a9-714c-4117-ac9a-17a69d3e06dd' },
      { id: 49, name: 'Vesuvio Cafe', category: 'Bar', description: 'Historic bar frequented by writers', address: '255 Columbus Ave, San Francisco, CA', lat: 37.79749, lon: -122.40645, city: 'San Francisco', website: 'https://www.vesuvio.com/', phone: '+14153623370', overture_id: 'a02eaa5c-fdb6-4402-96b2-07a96428fc11' },
      // Seattle (6)
      { id: 50, name: 'Q Nightclub', category: 'Club', description: 'Three-level dance club with multiple bars', address: '1426 Broadway, Seattle, WA', lat: 47.61375, lon: -122.32034, city: 'Seattle', website: 'https://www.qnightclub.com/', overture_id: '8a668631-c962-4126-8c90-26b4d86ced26', hours_text: 'Th 21:00-01:00; Fr,Sa 22:00-02:00', hours_source: 'openstreetmap' },
      { id: 51, name: 'Foundation', category: 'Club', description: 'Industrial nightclub in Capitol Hill', address: '2218 Western Ave Ste 100, Seattle, WA', lat: 47.61247, lon: -122.34638, city: 'Seattle', phone: '+12065357285', location_source: 'overture', overture_id: 'c2b07036-f338-4b06-988a-8d94bace6874' },
      { id: 52, name: 'Kremwerk', category: 'Club', description: 'Multi-venue nightclub complex', address: '1809 Minor Avenue, Seattle, WA', lat: 47.6169, lon: -122.33112, city: 'Seattle', website: 'https://kremwerk.com/', phone: '+12066822935', overture_id: '1f29222d-f890-48ed-8e7b-741b18bc96aa', hours_text: 'Fr,Sa 18:00-02:00', hours_source: 'openstreetmap' },
      { id: 53, name: 'The Crocodile', category: 'Club', description: 'Live music venue and nightclub', address: '2505 1st Avenue, Seattle, WA', lat: 47.61465, lon: -122.34907, city: 'Seattle', website: 'https://www.twitter.com/thecrocodile', phone: '+12064206351', overture_id: 'ead4fd26-61f1-401a-a59f-e200d39f53a0', hours_text: 'Mo-Su 17:00-02:00', hours_source: 'openstreetmap' },
      { id: 54, name: 'Monkey Loft', category: 'Bar', description: 'Upscale cocktail lounge', address: '2915 1st Avenue South, Seattle, WA', lat: 47.57719, lon: -122.33447, city: 'Seattle', overture_id: '447c8b65-46f1-4e05-82fa-7158fcd370d9', hours_text: 'Th 20:00-03:00; Fr-Sa 20:00-04:00', hours_source: 'openstreetmap' },
      { id: 55, name: 'Kremwerk Downstairs', category: 'Club', description: 'Underground dance club', address: '1912 E Olive Way, Seattle, WA', lat: 47.6189, lon: -122.313, city: 'Seattle', hidden: true, location_verified: false },
      // Portland (5)
      { id: 56, name: 'Holocene', category: 'Club', description: 'Industrial warehouse nightclub', address: '1001 Southeast Morrison Street, Portland, OR', lat: 45.51745, lon: -122.65538, city: 'Portland', website: 'https://www.holocene.org/', phone: '+15032397639', overture_id: '3bcf76d0-5b43-4891-a853-3640da321054' },
      { id: 57, name: 'The Breakglass', category: 'Bar', description: 'Craft cocktail bar in Old Town', address: '122 NW 10th Ave, Portland, OR', lat: 45.5243, lon: -122.6808, city: 'Portland' },
      { id: 58, name: 'Q Center', category: 'Club', description: 'Multi-venue nightclub complex', address: '309 SE Madison St, Portland, OR', lat: 45.51307, lon: -122.66257, city: 'Portland' },
      { id: 59, name: 'Sapphire Room', category: 'Bar', description: 'Upscale lounge with craft cocktails', address: '540 SW Alder St, Portland, OR', lat: 45.5148, lon: -122.6749, city: 'Portland', hidden: true, location_verified: false },
      { id: 60, name: 'Embers Avenue', category: 'Club', description: 'Dance club in downtown Portland', address: '110 NW 14th Ave, Portland, OR', lat: 45.52378, lon: -122.68506, city: 'Portland' },
      // Boston (6)
      { id: 161, name: 'Royale', category: 'Club', description: 'European-style nightclub in Back Bay', address: '279 Tremont St, Boston, MA', lat: 42.35008, lon: -71.0658, city: 'Boston', website: 'https://royaleboston.com/', phone: '+16173387699', overture_id: 'ca7441af-bb98-47e6-a32c-7ff83b95104e' },
      { id: 61, name: 'Foundation', category: 'Club', description: 'Industrial nightclub in downtown', address: '2 Lansdowne St, Boston, MA', lat: 42.34669, lon: -71.09549, city: 'Boston' },
      { id: 62, name: 'The Tavern at the End of the World', category: 'Bar', description: 'Historic bar with craft beers', address: '108 Cambridge St, Boston, MA', lat: 42.38225, lon: -71.07939, city: 'Boston', phone: '+16172414999', location_source: 'overture', overture_id: '28865d1e-fccc-4b65-b7b5-0d9e57d6537c' },
      { id: 63, name: 'Drink', category: 'Bar', description: 'Award-winning cocktail bar', address: '348 Congress St, Boston, MA', lat: 42.35055, lon: -71.04851, city: 'Boston', website: 'https://www.drinkfortpoint.com/', phone: '+16176951806', overture_id: '5a8c72ad-06e0-4810-9191-72da95b011b7' },
      { id: 64, name: 'Carrie Nation', category: 'Bar', description: 'Craft cocktail lounge in Beacon Hill', address: '11 Beacon Street, Boston, MA', lat: 42.35838, lon: -71.06171, city: 'Boston' },
      { id: 65, name: 'Oberon', category: 'Club', description: 'Live music and nightclub venue', address: '2 Arrow St, Cambridge, MA', lat: 42.37079, lon: -71.11459, city: 'Boston', phone: '+16175478300', overture_id: '2f07269a-e3fe-48f6-b006-d15033ec73b6' },
      // Philadelphia (6)
      { id: 66, name: 'Voyeur', category: 'Club', description: 'Multi-level nightclub in Old City', address: '1221 St James St, Philadelphia, PA', lat: 39.9484, lon: -75.16169, city: 'Philadelphia', website: 'https://www.voyeurnightclub.com/', phone: '+12157355772', overture_id: 'f42b4cb5-d347-49be-a4c9-aa56b67815a8' },
      { id: 67, name: 'The Rave', category: 'Club', description: 'Dance club with live performances', address: '1300 Arch St, Philadelphia, PA', lat: 39.95408, lon: -75.16118, city: 'Philadelphia' },
      { id: 68, name: 'Modo Lounge', category: 'Bar', description: 'Italian cocktail bar in Center City', address: '17 E Passyunk Ave, Philadelphia, PA', lat: 39.9445, lon: -75.1568, city: 'Philadelphia', hidden: true, location_verified: false },
      { id: 69, name: 'The Khyber', category: 'Club', description: 'Live music venue and nightclub', address: '56 S 2nd St, Philadelphia, PA', lat: 39.9493, lon: -75.1457, city: 'Philadelphia' },
      { id: 70, name: 'Walnut Room', category: 'Bar', description: 'Craft cocktails in historic building', address: '811 Walnut St, Philadelphia, PA', lat: 39.9474, lon: -75.1532, city: 'Philadelphia' },
      { id: 71, name: 'The Barbary', category: 'Club', description: 'Underground nightclub in Old City', address: '951 Frankford Ave, Philadelphia, PA', lat: 39.96555, lon: -75.13427, city: 'Philadelphia', website: 'https://thebarbaryphl.com/', location_source: 'overture', overture_id: '6a04260e-70ca-422e-bf95-897edc7d45ff' },
      // Washington DC (6)
      { id: 72, name: 'Flash', category: 'Club', description: 'Premier nightclub in Logan Circle', address: '645 Florida Ave NW, Washington, DC', lat: 38.91623, lon: -77.02141, city: 'Washington DC', website: 'https://www.flashdc.com/calendar', phone: '+12028278791', overture_id: 'feb5109c-832b-42d1-8fea-ab0a0a10890b' },
      { id: 73, name: 'The Mansion', category: 'Club', description: 'Multi-venue nightclub complex', address: '2001 11th St NW, Washington, DC', lat: 38.91718, lon: -77.02683, city: 'Washington DC' },
      { id: 74, name: 'Passenger', category: 'Bar', description: 'Craft cocktail bar in U Street corridor', address: '1539 7th Street Northwest, Washington, DC', lat: 38.91071, lon: -77.02171, city: 'Washington DC', website: 'https://passengerdc.com/', phone: '+12028533588', overture_id: '83fee9fc-1eff-40df-9d4e-58c6a96e6866', hours_text: 'Mo-Th 17:00-02:00, Fr 17:00-03:00, Sa 15:00-03:00, Su 14:00-24:00', hours_source: 'openstreetmap' },
      { id: 75, name: 'Bar Pilar', category: 'Bar', description: 'Neighborhood cocktail lounge', address: '1833 14th St NW, Washington, DC', lat: 38.91512, lon: -77.03154, city: 'Washington DC', website: 'https://www.barpilar.com/', phone: '+12022651751', location_source: 'overture', overture_id: 'e8a36292-760c-4634-be42-5f4d80041bd1' },
      { id: 76, name: 'Gypsy Sally\'s', category: 'Club', description: 'Live music venue and dance club', address: '3401 K St NW, Washington, DC', lat: 38.90409, lon: -77.06801, city: 'Washington DC', website: 'https://www.gypsysallys.com/', phone: '+12023337700', location_source: 'overture', overture_id: '10c5d1c0-717b-4a6a-ad11-05493573f48a' },
      { id: 77, name: 'Wonderland Ballroom', category: 'Club', description: 'Rooftop venue with nightclub', address: '1101 Kenyon Street Northwest, Washington, DC', lat: 38.92993, lon: -77.02798, city: 'Washington DC', website: 'https://www.thewonderlandballroom.com/', overture_id: 'c8701756-7cb2-4db2-a8ba-ecabe54818c9' },
      // Atlanta (6)
      { id: 78, name: 'Compound', category: 'Club', description: 'Upscale nightclub in Midtown', address: '1008 Brady Ave NW, Atlanta, GA', lat: 33.78229, lon: -84.41472, city: 'Atlanta', website: 'https://www.compoundatl.com/', location_source: 'overture', overture_id: 'e45544a7-f27e-40f5-87e6-87f2e4e52171' },
      { id: 79, name: 'Center Club', category: 'Club', description: 'Premier nightclub in downtown', address: '220 Peachtree St NW, Atlanta, GA', lat: 33.75993, lon: -84.38768, city: 'Atlanta' },
      { id: 80, name: 'Gravity', category: 'Club', description: 'Multi-level nightclub with rooftop', address: '657 Spring St NW, Atlanta, GA', lat: 33.7707, lon: -84.3880, city: 'Atlanta' },
      { id: 81, name: 'The Rec Room', category: 'Bar', description: 'Games and drinks bar in Old Fourth Ward', address: '485 Pryor St SW, Atlanta, GA', lat: 33.74284, lon: -84.3946, city: 'Atlanta' },
      { id: 82, name: 'Flux', category: 'Club', description: 'Industrial-style nightclub', address: '1575 Ellsworth Industrial Blvd NW, Atlanta, GA', lat: 33.79773, lon: -84.42693, city: 'Atlanta' },
      { id: 83, name: 'Mary\'s', category: 'Bar', description: 'Craft cocktails and wine bar', address: '1279 Glenwood Avenue Southeast, Atlanta, GA', lat: 33.74003, lon: -84.34556, city: 'Atlanta', website: 'https://www.marysatlanta.com/', phone: '+14046244411', overture_id: '99420764-1279-49fe-ad38-f853cd8a6958' },
      // Dallas (6)
      { id: 84, name: 'Foundation', category: 'Club', description: 'Industrial nightclub in Deep Ellum', address: '2910 Main St, Dallas, TX', lat: 32.78417, lon: -96.7819, city: 'Dallas' },
      { id: 85, name: 'Lizard Lounge', category: 'Club', description: 'Live music venue and dance club', address: '2424 Swiss Ave, Dallas, TX', lat: 32.78486, lon: -96.79025, city: 'Dallas', website: 'https://www.thelizardlounge.com/', phone: '+12148264768', overture_id: '34208015-6a07-4adb-ac43-16d83130389c' },
      { id: 86, name: 'Bowood Barbershop & Bar', category: 'Bar', description: 'Craft cocktail bar with barber shop', address: '2628 Main St, Dallas, TX', lat: 32.78344, lon: -96.78565, city: 'Dallas' },
      { id: 87, name: 'The Rustic', category: 'Club', description: 'Live music venue in Uptown', address: '3656 Howell St, Dallas, TX', lat: 32.80502, lon: -96.79415, city: 'Dallas', website: 'https://therustic.com/', phone: '+12147300596', overture_id: '336fa2a9-2d36-4de5-8ed9-ab5be43713c4', hours_text: 'Mo-Th 11:00-24:00, Fr 11:00-02:00, Sa 10:00-02:00, Su 10:00-24:00', hours_source: 'openstreetmap' },
      { id: 88, name: 'Club Wynnstay', category: 'Club', description: 'Multi-venue nightclub in Oak Lawn', address: '2915 Worthington St, Dallas, TX', lat: 32.7871, lon: -96.8139, city: 'Dallas', hidden: true, location_verified: false },
      { id: 89, name: 'The Joule', category: 'Bar', description: 'Luxury rooftop bar in downtown', address: '1530 Main St, Dallas, TX', lat: 32.7787, lon: -96.7977, city: 'Dallas', website: 'https://www.lhw.com/hotel/The-Joule-Dallas-TX', overture_id: '401c15ea-05f3-48c3-8470-0112ec4afb41' },
      // Houston (6)
      { id: 90, name: 'XJ Club', category: 'Club', description: 'Premier nightclub in Midtown', address: '2417 Portsmouth St, Houston, TX', lat: 29.7334, lon: -95.41661, city: 'Houston' },
      { id: 91, name: 'Concrete Cowboy', category: 'Club', description: 'Country club and nightlife venue', address: '5317 Washington Avenue, Houston, TX', lat: 29.77028, lon: -95.41516, city: 'Houston', phone: '+17133034920', overture_id: '5b9f0de1-6724-462e-b76e-f9fa5044c28d' },
      { id: 92, name: 'Bar Bar', category: 'Bar', description: 'Craft cocktails and wine bar', address: '407 Main St, Houston, TX', lat: 29.76116, lon: -95.3614, city: 'Houston' },
      { id: 93, name: 'The Rustic', category: 'Club', description: 'Live music venue', address: '1121 Uptown Park Boulevard, Houston, TX', lat: 29.75704, lon: -95.45666, city: 'Houston', website: 'https://therustic.com/', phone: '+18323217775', overture_id: '37e0af65-4167-4333-9661-64777e2225ef', hours_text: 'Mo-Tu 11:00-22:00; Th 11:00-23:00; Fr 11:00-24:00; Sa 10:00-24:00; Su 10:00-20:00', hours_source: 'openstreetmap' },
      { id: 94, name: 'South Beach', category: 'Club', description: 'High-energy dance club', address: '810 Pacific Street, Houston, TX', lat: 29.74709, lon: -95.39056, city: 'Houston', website: 'https://www.sobehouston.com/', phone: '+17135210107', overture_id: 'b669987c-a3e2-4c53-ba22-ac07034ad39b' },
      { id: 95, name: 'Julep', category: 'Bar', description: 'Upscale cocktail bar in Heights', address: '1919 Washington Avenue, Houston, TX', lat: 29.76753, lon: -95.3779, city: 'Houston', website: 'https://www.julephouston.com/', phone: '+17138694383', overture_id: '9de81c39-c98e-42a7-b187-4b3d44e55f61', hours_text: 'Su-Th 16:00-24:00; Fr-Sa 16:00-02:00', hours_source: 'openstreetmap' },
      // New Orleans (6)
      { id: 96, name: 'Howl at the Moon', category: 'Club', description: 'High-energy dueling piano bar', address: '625 Bourbon St, New Orleans, LA', lat: 29.9573, lon: -90.0646, city: 'New Orleans' },
      { id: 97, name: 'Bourbon Pub', category: 'Club', description: 'Video bar and nightclub', address: '801 Bourbon Street, New Orleans, LA', lat: 29.9596, lon: -90.06491, city: 'New Orleans', hours_text: '24/7', hours_source: 'openstreetmap' },
      { id: 98, name: 'Frenchmen Street', category: 'Bar', description: 'Live music and bar district', address: 'Frenchmen St, New Orleans, LA', lat: 29.9602, lon: -90.0577, city: 'New Orleans', hidden: true, location_verified: false },
      { id: 99, name: 'The Spotted Cat', category: 'Bar', description: 'Live music venue on Frenchmen', address: '623 Frenchmen St, New Orleans, LA', lat: 29.96408, lon: -90.05763, city: 'New Orleans', website: 'https://www.spottedcatmusicclub.com/', phone: '+15049433887', overture_id: 'a6350b5c-fe11-45a6-bbe7-baeed8d09b52' },
      { id: 100, name: 'Preservation Hall', category: 'Bar', description: 'Historic jazz venue', address: '726 Saint Peter Street, New Orleans, LA', lat: 29.9583, lon: -90.06543, city: 'New Orleans', website: 'https://www.preservationhall.com/', phone: '+15045222841', overture_id: '27a9968c-23cb-4efe-9160-4f4440ddc997', hours_text: 'Mo-Su 17:00-22:00', hours_source: 'openstreetmap' },
      { id: 101, name: 'The Dungeon', category: 'Club', description: 'Underground dance club', address: '738 Toulouse St, New Orleans, LA', lat: 29.9568, lon: -90.0649, city: 'New Orleans', website: 'https://www.thedungeonneworleans.com/', phone: '+15045235530', overture_id: '3d9a803e-2f61-4a8a-96d1-73fbc31edf1a' },
      // Phoenix (5)
      { id: 102, name: 'Foundation', category: 'Club', description: 'Premier nightclub in downtown', address: '101 W Jefferson St, Phoenix, AZ', lat: 33.44655, lon: -112.07652, city: 'Phoenix' },
      { id: 103, name: 'Club Red', category: 'Club', description: 'Live music and dance venue', address: '1520 S Mill Ave, Tempe, AZ', lat: 33.4263, lon: -111.9345, city: 'Phoenix', hidden: true, location_verified: false },
      { id: 104, name: 'Crescent Ballroom', category: 'Club', description: 'Live music venue in downtown', address: '308 N 2nd Ave, Phoenix, AZ', lat: 33.45178, lon: -112.07684, city: 'Phoenix', website: 'https://www.crescentphx.com/', location_source: 'overture', overture_id: 'be0666b8-eaae-417f-a929-5c3acd939728' },
      { id: 105, name: 'The Rebel Lounge', category: 'Bar', description: 'Cocktail bar and music venue', address: '2303 E Indian School Rd, Phoenix, AZ', lat: 33.4946, lon: -112.0321, city: 'Phoenix', website: 'https://www.therebellounge.com/', phone: '+16022967013', location_source: 'overture', overture_id: '5cd520a9-c816-46f7-b2dc-92050798a6bb' },
      { id: 106, name: 'Cabin Bar', category: 'Bar', description: 'Neighborhood bar with craft cocktails', address: '5001 East Washington Street, Phoenix, AZ', lat: 33.44617, lon: -111.97562, city: 'Phoenix' },
      // Columbia SC (16)
      { id: 107, name: 'Rumours Nightclub', category: 'Club', description: 'High-energy dance club in downtown', address: '1320 Main St, Columbia, SC', lat: 34.00335, lon: -81.03393, city: 'Columbia' },
      { id: 108, name: 'Assembly Bar', category: 'Club', description: 'Live music venue and EDM club', address: '1305 Main St, Columbia, SC', lat: 34.0010, lon: -81.0353, city: 'Columbia' },
      { id: 109, name: 'Gervais Grille & Bar', category: 'Bar', description: 'Upscale rooftop bar downtown', address: '1314 Main St, Columbia, SC', lat: 34.0015, lon: -81.0335, city: 'Columbia' },
      { id: 110, name: 'Art Bar', category: 'Bar', description: 'Craft cocktails in a trendy setting', address: '1211 Park Street, Columbia, SC', lat: 34.00065, lon: -81.03742, city: 'Columbia', website: 'https://www.artbarsc.com/', phone: '+18039290198', overture_id: '312a2310-b37d-4e21-8791-4d273421e341' },
      { id: 111, name: 'Quinn\'s Irish Pub', category: 'Bar', description: 'Lively Irish pub with great crowd', address: '1313 Main St, Columbia, SC', lat: 34.0020, lon: -81.0360, city: 'Columbia' },
      { id: 112, name: 'The Whig', category: 'Bar', description: 'Historic tavern with craft beers', address: '1200 Main St, Columbia, SC', lat: 34.00147, lon: -81.03342, city: 'Columbia', website: 'https://www.thewhig.org/', phone: '+18039318852', closed: true, location_source: 'overture', overture_id: 'c880b0c9-3da5-4e6c-a305-08851f653b5d' },
      { id: 113, name: 'Pawmetto Brewing', category: 'Bar', description: 'Dog-friendly brewery', address: '2106 Taylor St, Columbia, SC', lat: 34.01108, lon: -81.02119, city: 'Columbia' },
      { id: 114, name: 'Taco Craft', category: 'Bar', description: 'Craft beer bar with taco food truck', address: '2009 Greene St, Columbia, SC', lat: 34.00044, lon: -81.01751, city: 'Columbia' },
      { id: 115, name: 'Hunter Tavern', category: 'Bar', description: 'Casual bar with killer cocktails', address: '2014 Greene St, Columbia, SC', lat: 34.00012, lon: -81.01686, city: 'Columbia' },
      { id: 116, name: 'Cosmic Cantina', category: 'Bar', description: 'Party spot with margaritas', address: '2016 Devine St, Columbia, SC', lat: 34.0075, lon: -81.0455, city: 'Columbia', hidden: true, location_verified: false },
      { id: 117, name: 'Harlan\'s on Main', category: 'Bar', description: 'Upscale bar with craft cocktails', address: '2010 Main St, Columbia, SC', lat: 34.01223, lon: -81.03825, city: 'Columbia' },
      { id: 118, name: 'Group Therapy', category: 'Bar', description: 'Popular bar in Five Points', address: '2107 Greene St, Columbia, SC', lat: 34.00068, lon: -81.01635, city: 'Columbia', website: 'https://www.grouptherapybar.com/', phone: '+18032561203', location_source: 'overture', overture_id: 'edb0d0f7-7781-4ec3-b4f2-d8ca4076d1d5' },
      { id: 119, name: 'CB18', category: 'Bar', description: 'Nightlife spot in Five Points', address: '801 Harden St, Columbia, SC', lat: 34.00047, lon: -81.01683, city: 'Columbia', website: 'https://www.breakersbarandgrill.com/', phone: '+18037716360', location_source: 'overture', overture_id: '4d5c9fdd-03bd-41e4-be84-46414b57ea90' },
      { id: 120, name: 'The Saloon', category: 'Bar', description: 'Historic bar in Five Points', address: '812 Harden St, Columbia, SC', lat: 34.0008, lon: -81.01659, city: 'Columbia', website: 'https://www.australsalon.com/', phone: '+18039313033', location_source: 'overture', overture_id: '1df05e69-9f68-4ac3-a173-de8e424781fb' },
      { id: 121, name: 'Moosehead', category: 'Bar', description: 'Bar in Five Points area', address: '1213 Main St, Columbia, SC', lat: 34.0007, lon: -81.0348, city: 'Columbia' },
      { id: 122, name: 'Breakers', category: 'Bar', description: 'Nightlife venue in Five Points', address: '1211 Main St, Columbia, SC', lat: 34.0007, lon: -81.0348, city: 'Columbia' },
      // Nashville (5)
      { id: 123, name: 'Tootsie\'s Orchid Lounge', category: 'Bar', description: 'Iconic honky tonk bar on Broadway', address: '422 Broadway, Nashville, TN', lat: 36.1603, lon: -86.7767, city: 'Nashville', website: 'https://www.tootsies.net/', phone: '+16157260463', overture_id: '7c815a7d-b8a1-4e1f-b04f-e437032892cf' },
      { id: 124, name: 'The Stage on Broadway', category: 'Club', description: 'Live music venue with multiple stages', address: '412 Broadway, Nashville, TN', lat: 36.1605, lon: -86.7765, city: 'Nashville', website: 'https://www.thestageonbroadway.com/', phone: '+16157260504', overture_id: '9c039896-52b0-4acd-88eb-faa3425031ac', hours_text: 'Mo-Su 10:00-02:30', hours_source: 'openstreetmap' },
      { id: 125, name: 'Honky Tonk Central', category: 'Bar', description: 'Rowdy honky tonk with live bands', address: '329 Broadway, Nashville, TN', lat: 36.161, lon: -86.776, city: 'Nashville', website: 'https://www.honkytonkcentral.com/', phone: '+16157429095', overture_id: 'ac4e04a7-294c-43e2-bd86-29357fd02420', hours_text: 'Su-Th 11:00-03:00; Fr-Sa 10:00-03:00', hours_source: 'openstreetmap' },
      { id: 126, name: 'Layla\'s Honky Tonk', category: 'Bar', description: 'Bluegrass and country music venue', address: '418 Broadway, Nashville, TN', lat: 36.1604, lon: -86.7766, city: 'Nashville', hours_text: 'Mo-Fr 13:00-02:30; Sa-Su 11:00-02:30', hours_source: 'openstreetmap' },
      { id: 127, name: 'Robert\'s Western World', category: 'Bar', description: 'Historic honky tonk with pedal steel', address: '416 Broadway, Nashville, TN', lat: 36.1604, lon: -86.7766, city: 'Nashville', website: 'https://www.robertswesternworld.com/', phone: '+16152449552', overture_id: 'dc9626ae-702e-4268-bc5f-c3f8fd78835f', hours_text: 'Mo-Su 10:00-03:00', hours_source: 'openstreetmap' },
      // San Diego (5)
      { id: 128, name: 'The Tipsy Crow', category: 'Bar', description: 'Craft beer bar in downtown', address: '770 5th Ave, San Diego, CA', lat: 32.713, lon: -117.159, city: 'San Diego', website: 'https://thetipsycrow.com/', phone: '+16197172769', overture_id: 'a9f133c2-65c1-4a16-a7d3-f83e7f80a278' },
      { id: 129, name: 'Stone Brewing World Bistro', category: 'Bar', description: 'Brewery with craft beers', address: '1999 Citracado Pkwy, Escondido, CA', lat: 33.124, lon: -117.086, city: 'San Diego', hidden: true, location_verified: false },
      { id: 130, name: 'Ballast Point Brewing', category: 'Bar', description: 'Craft brewery in Little Italy', address: '2215 India St, San Diego, CA', lat: 32.726, lon: -117.171, city: 'San Diego', website: 'https://www.ballastpoint.com/', phone: '+16192557213', overture_id: '4b0a39b6-67f5-41df-a68a-dafec30add1b' },
      { id: 131, name: 'The Local Eatery & Drinking Hole', category: 'Bar', description: 'Neighborhood bar with craft cocktails', address: '1065 4th Ave, San Diego, CA', lat: 32.715, lon: -117.161, city: 'San Diego', website: 'https://thelocalsandiego.com/', phone: '+16192314447', overture_id: 'c47eb69f-3bba-43df-82d4-118511c29f5d' },
      { id: 132, name: 'The Blind Burro', category: 'Bar', description: 'Latin fusion bar and restaurant', address: '639 J St, San Diego, CA', lat: 32.7092, lon: -117.15839, city: 'San Diego', website: 'https://www.theblindburro.com/', phone: '+16197957880', location_source: 'overture', overture_id: 'fbaf551f-0536-44c6-bd4f-21b3d2bd3740' },
      // Minneapolis (5)
      { id: 133, name: 'Triple Rock Social Club', category: 'Club', description: 'Iconic live music venue', address: '629 Cedar Ave S, Minneapolis, MN', lat: 44.9673, lon: -93.24714, city: 'Minneapolis' },
      { id: 134, name: 'First Avenue', category: 'Club', description: 'Historic music venue', address: '701 1st Ave N, Minneapolis, MN', lat: 44.9790, lon: -93.2730, city: 'Minneapolis' },
      { id: 135, name: 'Babe\'s', category: 'Bar', description: 'Cocktail bar in downtown', address: '800 W Broadway, Minneapolis, MN', lat: 44.99946, lon: -93.28996, city: 'Minneapolis' },
      { id: 136, name: 'The Local', category: 'Bar', description: 'Craft beer bar', address: '931 Nicollet Mall, Minneapolis, MN', lat: 44.975, lon: -93.272, city: 'Minneapolis', website: 'https://www.the-local.com/', phone: '+16124522222', overture_id: '600fad1b-bd6b-48a0-8886-652a27ebdf11', hours_text: 'Mo-Fr 11:00-02:00, Sa-Su 09:00-02:00', hours_source: 'openstreetmap' },
      { id: 137, name: 'Brit\'s Pub', category: 'Bar', description: 'English pub with live music', address: '1110 Nicollet Mall, Minneapolis, MN', lat: 44.97266, lon: -93.2761, city: 'Minneapolis', website: 'https://www.britspub.com/', phone: '+16123323908', overture_id: '1ff6eedb-f761-4259-821b-bc736d84bdf6', hours_text: 'Su-Th 11:30-23:00, Fr 11:30-01:00, Sa 11:00-01:00', hours_source: 'openstreetmap' },
      // Tampa (5)
      { id: 138, name: 'The Ritz Ybor', category: 'Club', description: 'Nightclub in Ybor City', address: '1503 E 7th Ave, Tampa, FL', lat: 27.96007, lon: -82.44276, city: 'Tampa', website: 'https://www.theritzybor.com/events/', phone: '+18132484050', overture_id: '9e4c220a-0d28-4dfb-b6de-6c4a0e2a4207' },
      { id: 139, name: 'Club Prana', category: 'Club', description: 'Dance club', address: '1619 East 7th Avenue, Tampa, FL', lat: 27.96016, lon: -82.44083, city: 'Tampa', website: 'https://www.clubprana.com/', phone: '+18132414139', overture_id: '82cbff22-0879-4351-8e18-ef5ec8377cff', hours_text: 'Th-Sa 21:00-03:00', hours_source: 'openstreetmap' },
      { id: 140, name: 'The Side Bar', category: 'Bar', description: 'Cocktail bar in Ybor', address: '1500 E 7th Ave, Tampa, FL', lat: 27.96037, lon: -82.44283, city: 'Tampa' },
      { id: 141, name: 'The Garage Arcade Bar', category: 'Bar', description: 'Arcade and bar', address: '907 N Franklin St, Tampa, FL', lat: 27.9500, lon: -82.4580, city: 'Tampa' },
      { id: 142, name: 'Cigar City Brewing', category: 'Bar', description: 'Craft brewery', address: '3924 W Spruce St, Tampa, FL', lat: 27.95862, lon: -82.50937, city: 'Tampa', website: 'https://www.cigarcitybrewing.com/', phone: '+18133486363', overture_id: '07d3872c-6dea-4f00-bc0e-c05e45971a72' },
      // Pittsburgh (5)
      { id: 143, name: 'The Smiling Moose', category: 'Bar', description: 'Downtown bar', address: '1306 E Carson St, Pittsburgh, PA', lat: 40.428, lon: -79.984, city: 'Pittsburgh', website: 'https://www.smiling-moose.com/', phone: '+14124314668', overture_id: '941d5aef-28e1-475d-95ce-44125a212bca' },
      { id: 144, name: 'Fat Head\'s Saloon', category: 'Bar', description: 'Craft beer bar', address: '1805 E Carson St, Pittsburgh, PA', lat: 40.428, lon: -79.982, city: 'Pittsburgh', website: 'https://fatheads.com/pittsburgh.html', phone: '+14124317433', overture_id: '4c2eca34-23fa-4a72-84f5-829329882d57' },
      { id: 145, name: 'Church Brew Works', category: 'Bar', description: 'Brewery in historic church', address: '3525 Liberty Ave, Pittsburgh, PA', lat: 40.461, lon: -79.962, city: 'Pittsburgh', website: 'https://www.churchbrew.com/', phone: '+14126888200', overture_id: 'dbcb8a46-fa43-458f-9549-372253b28719', hours_text: 'Mo-Th 11:30-23:45; Fr-Sa 11:30-01:00; Su 12:00-21:45', hours_source: 'openstreetmap' },
      { id: 146, name: 'The Porch at Schenley', category: 'Bar', description: 'Outdoor bar', address: '221 Schenley Dr, Pittsburgh, PA', lat: 40.44275, lon: -79.95306, city: 'Pittsburgh' },
      { id: 147, name: 'Piper\'s Pub', category: 'Bar', description: 'Irish pub', address: '1828 E Carson St, Pittsburgh, PA', lat: 40.428, lon: -79.982, city: 'Pittsburgh', website: 'https://piperspub.com/', phone: '+14123813977', overture_id: '8b4bee74-c259-4a8d-a988-fac73a7e07b9' },
      // San Antonio (5)
      { id: 148, name: 'The Root Cellar Cafe', category: 'Bar', description: 'Craft beer bar', address: '2615 McCullough Ave, San Antonio, TX', lat: 29.45458, lon: -98.4919, city: 'San Antonio' },
      { id: 149, name: 'The Taproom', category: 'Bar', description: 'Beer bar', address: '1709 N Loop 1604 W, San Antonio, TX', lat: 29.589, lon: -98.618, city: 'San Antonio', hidden: true, location_verified: false },
      { id: 150, name: 'Freetail Brewing', category: 'Bar', description: 'Brewery', address: '4035 N Loop 1604 W, San Antonio, TX', lat: 29.60174, lon: -98.56123, city: 'San Antonio', website: 'https://www.freetailbrewing.com/', phone: '+12106256000', overture_id: 'e2771cc4-9be8-47b5-b64b-7e89b37bbc6b', hours_text: 'Mo-Sa 11:00-24:00, Su 12:00-24:00', hours_source: 'openstreetmap' },
      { id: 151, name: 'Blue Dahlia Bistro', category: 'Bar', description: 'Bistro bar', address: '4090 McCullough Ave, San Antonio, TX', lat: 29.46807, lon: -98.4917, city: 'San Antonio' },
      { id: 152, name: 'The Root Cellar', category: 'Bar', description: 'Craft beer', address: '2615 McCullough Ave, San Antonio, TX', lat: 29.45458, lon: -98.4919, city: 'San Antonio' },
      // Long Island (13)
      { id: 162, name: 'The Paramount', category: 'Club', description: 'Premier nightclub and concert venue', address: '370 New York Ave, Huntington, NY', lat: 40.86976, lon: -73.42562, city: 'Long Island', website: 'https://linkin.bio/theparamountny/', phone: '+16316737300', overture_id: '10da7a6c-e406-4b58-b40e-c923493fc870' },
      { id: 163, name: 'Mulcahy\'s Pub & Concert Hall', category: 'Bar', description: 'Live music venue and Irish pub', address: '3232 Railroad Ave, Wantagh, NY', lat: 40.67254, lon: -73.50996, city: 'Long Island', website: 'https://mulcahyslongisland.com/', phone: '+15167837500', location_source: 'overture', overture_id: 'd9be5c6b-506e-4c44-86e3-017e1641b39b' },
      { id: 164, name: 'Crazy Legs', category: 'Club', description: 'Dance club with Latin music', address: '1 Sunrise Mall, Massapequa, NY', lat: 40.68264, lon: -73.43455, city: 'Long Island', website: 'https://www.crazylegsli.com' },
      { id: 165, name: 'Eastside Bar & Grill', category: 'Bar', description: 'Sports bar and lounge', address: '315 Robbins Lane, Syosset, NY', lat: 40.79721, lon: -73.51454, city: 'Long Island', website: 'https://www.eastsideli.com' },
      { id: 166, name: 'Lotus Nightclub', category: 'Club', description: 'Premium nightclub with VIP lounge', address: '2625 Merrick Rd, Bellmore, NY', lat: 40.66308, lon: -73.52852, city: 'Long Island', website: 'https://www.lotusnightclubli.com' },
      // Rockville Center bars
      { id: 153, name: 'The Ballroom', category: 'Bar', description: 'Upscale bar with craft cocktails', address: '196 Long Beach Rd, Rockville Centre, NY', lat: 40.6605, lon: -73.62948, city: 'Long Island', website: 'https://www.theballroomrc.com' },
      { id: 154, name: 'Gatsby United Social Club', category: 'Bar', description: 'Speakeasy-style lounge', address: '235 Maple Ave, Rockville Centre, NY', lat: 40.65861, lon: -73.63419, city: 'Long Island', website: 'https://www.gatsbyunited.com' },
      { id: 155, name: 'The Rigs Bar & Grill', category: 'Bar', description: 'Sports bar with craft beers', address: '198 Long Beach Rd, Rockville Centre, NY', lat: 40.66048, lon: -73.62972, city: 'Long Island', website: 'https://www.therigsli.com' },
      { id: 156, name: 'Taco Dive', category: 'Bar', description: 'Casual bar with tacos and drinks', address: '218 Maple Ave, Rockville Centre, NY', lat: 40.65839, lon: -73.63527, city: 'Long Island', website: 'https://www.tacodiverc.com' },
      { id: 157, name: 'The Cider House', category: 'Bar', description: 'Craft cider and beer bar', address: '250 Long Beach Rd, Rockville Centre, NY', lat: 40.66224, lon: -73.62867, city: 'Long Island', website: 'https://www.theciderhouserc.com' },
      { id: 158, name: 'Tap Room', category: 'Bar', description: 'Craft beer tap room with local brews', address: '220 North Village Ave, Rockville Centre, NY', lat: 40.65473, lon: -73.656, city: 'Long Island', website: 'https://taproomofny.com/locations/rockville-centre/', phone: '+15165944000', overture_id: 'a71bc930-f41a-4d69-aa38-13a61fb353c4' },
      { id: 159, name: 'Center Station', category: 'Bar', description: 'Upscale cocktail lounge', address: '265 Long Beach Rd, Rockville Centre, NY', lat: 40.66237, lon: -73.62808, city: 'Long Island', website: 'https://www.centerstationrc.com' },
      { id: 160, name: 'Dark Horse', category: 'Bar', description: 'Intimate bar with craft cocktails', address: '240 Maple Ave, Rockville Centre, NY', lat: 40.65572, lon: -73.64569, city: 'Long Island', website: 'https://darkhorservc.com/', phone: '+15164425477', overture_id: 'f56c85f6-8b27-42b3-9404-17fe8d90d5f7' }
    ];
    db.reviews = []; // reviews come only from real users — no made-up sample reviews
    db.users = [];
    db.media = [];
    normalizePlacesMetadata();
    saveDb();
  }
}

loadDb();

// Login tokens are signed with JWT_SECRET. A missing, placeholder or short secret would let anyone forge
// logins, so production refuses to start; development uses a random per-run secret (logins reset on restart).
let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET === 'change-this-secret' || JWT_SECRET.length < 32) {
  if (isProd) {
    console.error('FATAL: set JWT_SECRET to a random string of at least 32 characters (e.g. node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))").');
    process.exit(1);
  }
  JWT_SECRET = crypto.randomBytes(48).toString('hex');
  console.warn('WARNING: JWT_SECRET is missing or weak; using a temporary random secret. Set a strong JWT_SECRET in .env.');
}

function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < 8) return 'Password must be at least 8 characters';
  if (Buffer.byteLength(pw, 'utf8') > 72) return 'Password is too long (max 72 bytes)'; // bcrypt ignores anything longer
  return null;
}
const sameName = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const USERNAME_RULE = 'Username must be 3-30 characters: letters, numbers, _ and .';
const NEW_USERNAME_RE = /^[A-Za-z0-9_.]{3,30}$/;

// Email: a sensible format, and a domain that can actually receive mail (has MX or A records).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;
const normalizeEmail = e => String(e || '').trim().toLowerCase();
async function emailProblem(email) {
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return 'Enter a valid email address';
  const domain = email.split('@')[1];
  const lookup = fn => Promise.race([fn(domain), new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), 4000))]);
  try {
    const mx = await lookup(d => dns.resolveMx(d));
    if (mx.length) return null;
  } catch (e) {
    if (!['ENOTFOUND', 'ENODATA'].includes(e.code)) return null; // DNS trouble on our side: don't block sign-up
  }
  try {
    await lookup(d => dns.resolve4(d));
    return null;
  } catch (e) {
    if (!['ENOTFOUND', 'ENODATA'].includes(e.code)) return null;
  }
  // Before rejecting, make sure our own DNS works (a well-known domain must resolve); otherwise don't block sign-up.
  try {
    await Promise.race([dns.resolveMx('gmail.com'), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000))]);
  } catch {
    return null;
  }
  return `"${domain}" can't receive email. Check the address for typos.`;
}
const findUserByEmail = email => db.users.find(u => u.email && u.email === normalizeEmail(email));
const findUserByLogin = login => {
  const value = String(login || '').trim();
  return value.includes('@') ? (findUserByEmail(value) || db.users.find(u => u.username && sameName(u.username, value)))
                             : db.users.find(u => u.username && sameName(u.username, value));
};
const publicUser = u => ({ id: u.id, username: u.username || null, email: u.email || null });

// Everything that refers to a user by name, updated when they rename.
function renameUserEverywhere(oldName, newName) {
  for (const r of db.reviews) if (r.author === oldName) r.author = newName;
  for (const m of db.media || []) {
    if (m.author === oldName) m.author = newName;
    m.likes = (m.likes || []).map(u => (u === oldName ? newName : u));
    m.tagged_users = (m.tagged_users || []).map(u => (u === oldName ? newName : u));
    for (const c of m.comments || []) if (c.author === oldName) c.author = newName;
  }
}

// Accounts are created with email + password first; these are the only endpoints usable before a username is picked.
const ALLOWED_WITHOUT_USERNAME = new Set(['/api/account/username', '/api/settings', '/api/settings/change-password']);

function generateToken(user){
  return jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: '7d' });
}

function authenticateToken(req, res, next){
  const auth = req.headers.authorization;
  if (!auth) return res.status(401).json({ error: 'Missing Authorization' });
  const parts = auth.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') return res.status(401).json({ error: 'Invalid Authorization' });
  const token = parts[1];
  try{
    const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    // Use the account's current name (it may have changed since the token was issued) and reject deleted accounts.
    const user = db.users.find(u => u.id === payload.id);
    if (!user) return res.status(401).json({ error: 'Invalid token' });
    req.user = { id: user.id, username: user.username };
    if (!user.username && !ALLOWED_WITHOUT_USERNAME.has(req.path)) {
      return res.status(403).json({ error: 'Pick a username to finish creating your account', needsUsername: true });
    }
    next();
  }catch(e){
    return res.status(401).json({ error: 'Invalid token' });
  }
}

// Step 1 of sign-up: email + password. The account is created and logged in right away;
// step 2 (POST /api/account/username) picks the public username.
app.post('/api/register', authLimiter, async (req, res) => {
  const email = normalizeEmail(req.body.email);
  const { password, confirmPassword } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });
  const emailErr = await emailProblem(email);
  if (emailErr) return res.status(400).json({ error: emailErr });
  const pwErr = passwordProblem(password);
  if (pwErr) return res.status(400).json({ error: pwErr });
  if (confirmPassword !== undefined && confirmPassword !== password) return res.status(400).json({ error: 'Passwords do not match' });
  if (findUserByEmail(email)) return res.status(409).json({ error: 'An account with this email already exists. Log in instead.' });

  const hash = await bcrypt.hash(password, 10);
  const userId = db.users.length > 0 ? Math.max(...db.users.map(u => u.id)) + 1 : 1;
  // Email verification is off until an email provider is configured, so the account works immediately.
  const user = { id: userId, email, username: null, password_hash: hash, verified: 1, verification_token: null, reset_token: null, reset_expires: null, favorites: [], created_at: new Date().toISOString() };
  db.users.push(user);
  saveDb();

  res.status(201).json({ token: generateToken(user), user: publicUser(user), needsUsername: true });
});

// Step 2 of sign-up: choose the username shown on reviews and posts. The password stays the same.
app.post('/api/account/username', authenticateToken, (req, res) => {
  const username = String(req.body.username || '').trim();
  if (!NEW_USERNAME_RE.test(username)) return res.status(400).json({ error: USERNAME_RULE });
  if (db.users.find(u => u.username && sameName(u.username, username) && u.id !== req.user.id)) return res.status(409).json({ error: 'That username is taken' });
  const user = db.users.find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.username) return res.status(400).json({ error: 'Your account already has a username. Change it in Settings.' });
  user.username = username;
  saveDb();
  res.json({ token: generateToken(user), user: publicUser(user) });
});

// Log in with email (or username) + password.
app.post('/api/login', authLimiter, async (req, res) => {
  const login = req.body.email || req.body.login || req.body.username;
  const { password } = req.body;
  if (!login || !password) return res.status(400).json({ error: 'Email and password are required' });

  const user = findUserByLogin(login);
  const ok = user ? await bcrypt.compare(password, user.password_hash) : false;
  if (!ok) return res.status(401).json({ error: 'Wrong email or password' });
  if (!user.verified) return res.status(403).json({ error: 'Email not verified' });

  res.json({ token: generateToken(user), user: publicUser(user), needsUsername: !user.username });
});

app.get('/api/verify-email', (req, res) => {
  const token = req.query.token;
  if (!token) return res.status(400).json({ error: 'Missing token' });

  const user = db.users.find(u => u.verification_token === token);
  if (!user) return res.status(400).json({ error: 'Invalid token' });

  user.verified = 1;
  user.verification_token = null;
  saveDb();

  res.json({ message: 'Email verified. You can now log in.' });
});

app.post('/api/request-password-reset', authLimiter, (req, res) => {
  const login = req.body.email || req.body.username;
  if (!login) return res.status(400).json({ error: 'Email required' });

  const user = findUserByLogin(login);
  if (user && user.email) {
    const token = crypto.randomBytes(24).toString('hex');
    const expires = new Date(Date.now() + 3600 * 1000).toISOString();
    user.reset_token = token;
    user.reset_expires = expires;
    saveDb();

    const resetUrl = `${process.env.BASE_URL || 'http://localhost:3000'}/reset-password?token=${token}`;
    sendEmail(user.email, 'VYBE password reset', `Reset link: ${resetUrl}`, `<p>Reset link: <a href="${resetUrl}">${resetUrl}</a></p>`).catch(console.error);
  }

  res.json({ message: 'If an account uses that email, a reset link has been sent to it.' });
});

app.post('/api/reset-password', authLimiter, async (req, res) => {
  const { token, newPassword } = req.body;
  if (!token || !newPassword) return res.status(400).json({ error: 'token and newPassword required' });
  const pwErr = passwordProblem(newPassword);
  if (pwErr) return res.status(400).json({ error: pwErr });

  const user = db.users.find(u => u.reset_token === token);
  if (!user) return res.status(400).json({ error: 'Invalid token' });
  if (!user.reset_expires || new Date(user.reset_expires) < new Date()) return res.status(400).json({ error: 'Token expired' });

  const hash = await bcrypt.hash(newPassword, 10);
  user.password_hash = hash;
  user.reset_token = null;
  user.reset_expires = null;
  saveDb();

  res.json({ message: 'Password updated. You can now log in.' });
});

app.get('/api/settings', authenticateToken, (req, res) => {
  const user = db.users.find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ username: user.username, email: user.email || null, created_at: user.created_at });
});

app.post('/api/settings/change-username', authenticateToken, async (req, res) => {
  const { newUsername } = req.body;
  if (!newUsername) return res.status(400).json({ error: 'newUsername required' });
  if (!NEW_USERNAME_RE.test(newUsername)) return res.status(400).json({ error: USERNAME_RULE });
  if (db.users.find(u => u.username && sameName(u.username, newUsername) && u.id !== req.user.id)) return res.status(409).json({ error: 'That username is taken' });

  const user = db.users.find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const oldName = user.username;
  user.username = newUsername;
  renameUserEverywhere(oldName, newUsername);
  saveDb();

  // Generate new token with updated username
  const token = generateToken({ id: user.id, username: user.username });
  res.json({ message: 'Username updated', token });
});

app.post('/api/settings/change-password', authLimiter, authenticateToken, async (req, res) => {
  const { currentPassword, newPassword, confirmPassword } = req.body;
  if (!currentPassword || !newPassword || !confirmPassword) return res.status(400).json({ error: 'All password fields required' });
  if (newPassword !== confirmPassword) return res.status(400).json({ error: 'Passwords do not match' });
  const pwErr = passwordProblem(newPassword);
  if (pwErr) return res.status(400).json({ error: pwErr });

  const user = db.users.find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const ok = await bcrypt.compare(currentPassword, user.password_hash);
  if (!ok) return res.status(401).json({ error: 'Current password is incorrect' });

  const hash = await bcrypt.hash(newPassword, 10);
  user.password_hash = hash;
  saveDb();

  res.json({ message: 'Password updated successfully' });
});

// Favorites endpoints
app.post('/api/favorites/:placeId', authenticateToken, (req, res) => {
  const placeId = Number(req.params.placeId);
  const { rank } = req.body;

  if (!db.places.find(p => p.id === placeId)) return res.status(404).json({ error: 'Place not found' });

  const user = db.users.find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  
  // Initialize favorites array if it doesn't exist
  if (!user.favorites) user.favorites = [];

  // Check if already favorited
  if (user.favorites.find(f => f.placeId === placeId)) return res.status(409).json({ error: 'Already favorited' });

  user.favorites.push({ placeId, rank: rank || user.favorites.length + 1 });
  saveDb();

  res.status(201).json({ message: 'Added to favorites', favorite: { placeId, rank: rank || user.favorites.length } });
});

app.delete('/api/favorites/:placeId', authenticateToken, (req, res) => {
  const placeId = Number(req.params.placeId);

  const user = db.users.find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  
  // Initialize favorites array if it doesn't exist
  if (!user.favorites) user.favorites = [];

  const idx = user.favorites.findIndex(f => f.placeId === placeId);
  if (idx === -1) return res.status(404).json({ error: 'Not in favorites' });

  user.favorites.splice(idx, 1);
  saveDb();

  res.json({ message: 'Removed from favorites' });
});

app.get('/api/favorites', authenticateToken, (req, res) => {
  const user = db.users.find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  
  // Initialize favorites array if it doesn't exist
  if (!user.favorites) user.favorites = [];

  // Get full place details with ratings and reviews for each favorite
  const favorites = user.favorites.map(fav => {
    const place = db.places.find(p => p.id === fav.placeId);
    if (!place) return null;

    const placeReviews = db.reviews.filter(r => r.place_id === fav.placeId);
    const avg = placeReviews.length > 0 ? (placeReviews.reduce((sum, r) => sum + r.rating, 0) / placeReviews.length).toFixed(2) : null;

    return {
      ...place,
      rank: fav.rank,
      avgRating: avg ? Number(avg) : null,
      reviews: placeReviews.slice(0, 3),
      reviewCount: placeReviews.length
    };
  }).filter(f => f !== null).sort((a, b) => a.rank - b.rank);

  res.json(favorites);
});

app.put('/api/favorites/:placeId/rank', authenticateToken, (req, res) => {
  const placeId = Number(req.params.placeId);
  const { rank } = req.body;

  if (rank === undefined || rank === null) return res.status(400).json({ error: 'rank required' });

  const user = db.users.find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  
  // Initialize favorites array if it doesn't exist
  if (!user.favorites) user.favorites = [];

  const fav = user.favorites.find(f => f.placeId === placeId);
  if (!fav) return res.status(404).json({ error: 'Not in favorites' });

  fav.rank = Number(rank);
  saveDb();

  res.json({ message: 'Rank updated', favorite: fav });
});

async function sendEmail(to, subject, text, html){
  // Prefer SendGrid if configured
  if (process.env.SENDGRID_API_KEY && sendgrid){
    await sendgrid.send({ to, from: process.env.SMTP_FROM || 'no-reply@vybe.local', subject, text, html });
    return;
  }

  // Next prefer Mailgun
  if (process.env.MAILGUN_API_KEY && process.env.MAILGUN_DOMAIN){
    await sendViaMailgun({ from: process.env.SMTP_FROM || `no-reply@${process.env.MAILGUN_DOMAIN}`, to, subject, text, html });
    return;
  }

  // Fallback to SMTP if configured
  const host = process.env.SMTP_HOST;
  if (host){
    const transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
    await transport.sendMail({ from: process.env.SMTP_FROM || 'no-reply@vybe.local', to, subject, text, html });
    return;
  }

  // Last resort: log to console (dev)
  console.log('Email fallback — to:', to, 'subject:', subject, 'text:', text);
}

app.get('/api/places', (req, res) => {
  const q = req.query.q ? req.query.q.toLowerCase() : '';
  const category = req.query.category;

  // Hidden venues (listing not confirmed by OpenStreetMap or Overture) and permanently closed ones are left
  // out of lists, search and the map; /api/places/:id still returns them (e.g. for existing favorites).
  let results = db.places.filter(p => !p.hidden && !p.closed).map(p => {
    const placeReviews = db.reviews.filter(r => r.place_id === p.id);
    const avg = placeReviews.length > 0 ? (placeReviews.reduce((sum, r) => sum + r.rating, 0) / placeReviews.length).toFixed(2) : null;
    return { ...p, avgRating: avg ? Number(avg) : null, reviews: placeReviews.slice(0, 3), reviewCount: placeReviews.length };
  });

  const allCities = [...new Set(db.places.map(p => p.city.toLowerCase()))];

  if (q && allCities.includes(q)) {
    results = results.filter(p => p.city.toLowerCase() === q);
  } else if (q) {
    results = results.filter(p => p.name.toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q));
  }
  if (category) results = results.filter(p => p.category.toLowerCase() === category.toLowerCase());

  res.json(results);
});

app.get('/api/places/:id', (req, res) => {
  const id = Number(req.params.id);
  const place = db.places.find(p => p.id === id);
  if (!place) return res.status(404).json({ error: 'Not found' });

  const reviews = db.reviews.filter(r => r.place_id === id).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const avg = reviews.length > 0 ? (reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length).toFixed(2) : null;

  res.json({ ...place, reviews, avgRating: avg ? Number(avg) : null, reviewCount: reviews.length });
});

app.post('/api/places/:id/reviews', authenticateToken, (req, res) => {
  const id = Number(req.params.id);
  const { text } = req.body;
  const rating = Number(req.body.rating);

  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: 'Rating must be a whole number from 1 to 5' });
  if (text !== undefined && typeof text !== 'string') return res.status(400).json({ error: 'Review text must be text' });
  if (text && text.length > 1000) return res.status(400).json({ error: 'Review text is limited to 1000 characters' });
  if (!db.places.find(p => p.id === id)) return res.status(404).json({ error: 'Place not found' });

  const reviewId = db.reviews.length > 0 ? Math.max(...db.reviews.map(r => r.id)) + 1 : 1;
  const review = { id: reviewId, place_id: id, author: req.user.username, rating, text: (text || '').trim(), created_at: new Date().toISOString() };
  db.reviews.push(review);
  saveDb();

  res.status(201).json(review);
});

// ── Media / Feed ──────────────────────────────────────────────────────────────

// GET /api/media — list all posts, newest first (login required)
app.get('/api/media', authenticateToken, (req, res) => {
  if (!db.media) db.media = [];
  const feed = db.media
    .slice()
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .map(post => ({
      ...post,
      likeCount: (post.likes || []).length,
      commentCount: (post.comments || []).length
    }));
  res.json(feed);
});

// GET /api/media/user/:username — gallery for a specific user (login required)
app.get('/api/media/user/:username', authenticateToken, (req, res) => {
  if (!db.media) db.media = [];
  const posts = db.media
    .filter(m => m.author === req.params.username)
    .slice()
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .map(post => ({
      ...post,
      likeCount: (post.likes || []).length,
      commentCount: (post.comments || []).length
    }));
  res.json(posts);
});

// POST /api/media — create a post with an image
app.post('/api/media', authenticateToken, upload.single('image'), (req, res) => {
  if (!db.media) db.media = [];
  if (!req.file) return res.status(400).json({ error: 'Image required' });

  const { caption, place_id, tagged_users } = req.body;

  // Validate place exists when provided
  const placeId = place_id ? Number(place_id) : null;
  if (placeId && !db.places.find(p => p.id === placeId)) {
    return res.status(400).json({ error: 'Invalid place' });
  }

  // Validate tagged users exist
  let tags = [];
  if (tagged_users) {
    try {
      const raw = JSON.parse(tagged_users);
      tags = raw.filter(u => db.users.find(dbU => dbU.username === u));
    } catch (_) {}
  }

  const place = placeId ? db.places.find(p => p.id === placeId) : null;
  const id = db.media.length > 0 ? Math.max(...db.media.map(m => m.id)) + 1 : 1;
  const post = {
    id,
    author: req.user.username,
    image_url: `/uploads/${req.file.filename}`,
    caption: (caption || '').slice(0, 300),
    place_id: placeId,
    place_name: place ? place.name : null,
    place_city: place ? place.city : null,
    tagged_users: tags,
    likes: [],
    comments: [],
    created_at: new Date().toISOString()
  };
  db.media.push(post);
  saveDb();
  res.status(201).json({ ...post, likeCount: 0, commentCount: 0 });
});

// POST /api/media/:id/like — toggle like
app.post('/api/media/:id/like', authenticateToken, (req, res) => {
  if (!db.media) db.media = [];
  const post = db.media.find(m => m.id === Number(req.params.id));
  if (!post) return res.status(404).json({ error: 'Not found' });
  if (!post.likes) post.likes = [];
  const idx = post.likes.indexOf(req.user.username);
  if (idx === -1) post.likes.push(req.user.username);
  else post.likes.splice(idx, 1);
  saveDb();
  res.json({ liked: idx === -1, likeCount: post.likes.length });
});

// POST /api/media/:id/comments — add a comment
app.post('/api/media/:id/comments', authenticateToken, (req, res) => {
  if (!db.media) db.media = [];
  const post = db.media.find(m => m.id === Number(req.params.id));
  if (!post) return res.status(404).json({ error: 'Not found' });
  const { text } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ error: 'Comment text required' });
  if (!post.comments) post.comments = [];
  const comment = { id: Date.now(), author: req.user.username, text: text.trim().slice(0, 200), created_at: new Date().toISOString() };
  post.comments.push(comment);
  saveDb();
  res.status(201).json(comment);
});

// DELETE /api/media/:id — delete own post
app.delete('/api/media/:id', authenticateToken, (req, res) => {
  if (!db.media) db.media = [];
  const idx = db.media.findIndex(m => m.id === Number(req.params.id));
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  if (db.media[idx].author !== req.user.username) return res.status(403).json({ error: 'Forbidden' });
  // Remove uploaded file
  const filename = path.basename(db.media[idx].image_url);
  const filePath = path.join(uploadsDir, filename);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  db.media.splice(idx, 1);
  saveDb();
  res.json({ ok: true });
});

// GET /api/users/search — search users for tag autocomplete
app.get('/api/users/search', authenticateToken, (req, res) => {
  const q = (req.query.q || '').toLowerCase().trim();
  if (!q) return res.json([]);
  const results = db.users
    .filter(u => u.username && u.username.toLowerCase().includes(q) && u.username !== req.user.username)
    .slice(0, 10)
    .map(u => ({ username: u.username }));
  res.json(results);
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

async function start() {
  if (pgPool) await loadDbFromPostgres();
  db.users = db.users || [];
  db.reviews = db.reviews || [];
  db.media = db.media || [];
  seedDb();
  if (pgPool) saveDb();
  app.listen(PORT, HOST, onListening);
}

start().catch(e => {
  console.error('FATAL: could not start:', e.message);
  process.exit(1);
});

function onListening() {
  const displayHost = ['127.0.0.1', '0.0.0.0'].includes(HOST) ? 'localhost' : HOST;
  console.log(`Server listening on http://${displayHost}:${PORT}`);
  if (getPublicBaseUrl()) console.log(`Public link: ${getPublicBaseUrl()}`);
}
