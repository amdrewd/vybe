#!/usr/bin/env node
/*
 * Venue coordinate audit for VYBE.
 *
 * Looks up every place in data/db.json with OpenStreetMap's Nominatim geocoder
 * and reports pins that are far from where the venue actually is.
 *
 *   node scripts/geocode-audit.js           # audit only → scripts/geocode-report.json
 *   node scripts/geocode-audit.js --apply   # also write high-confidence fixes
 *
 * Match types in the report:
 *   venue                  OSM found this venue (name + nightlife type + street number agree) → auto-fixable
 *   venue-address-differs  OSM found the venue at a different street number → our address is wrong; review
 *   other-feature          lookup hit something else with a similar name (pharmacy, parking...) → review
 *   address-only           venue not in OSM; result is just the street address → review
 *   not-found              nothing found → review (venue may be closed or the address wrong)
 *
 * Nominatim usage policy (https://operations.osmfoundation.org/policies/nominatim/):
 * max 1 request/second, identifying User-Agent, cache results. All three are honoured here.
 * Results are © OpenStreetMap contributors, ODbL.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DB_FILE = path.join(ROOT, 'data', 'db.json');
const SERVER_FILE = path.join(ROOT, 'server.js');
const CACHE_FILE = path.join(__dirname, '.geocode-cache.json');
const REPORT_FILE = path.join(__dirname, 'geocode-report.json');

const USER_AGENT = 'VYBE-coordinate-audit/1.0 (+https://github.com/amdrewd/vybe)';
const DELAY_MS = 1100;          // stay under 1 request/second
const FLAG_KM = 0.3;            // pins further than this from the lookup are flagged
const APPLY = process.argv.includes('--apply');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const cache = fs.existsSync(CACHE_FILE) ? JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) : {};
let lastRequest = 0;

async function nominatim(q) {
  if (q in cache) return cache[q];
  const wait = lastRequest + DELAY_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequest = Date.now();
  const url = 'https://nominatim.openstreetmap.org/search?' + new URLSearchParams({ format: 'jsonv2', limit: '1', countrycodes: 'us', q });
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en' } });
  if (!res.ok) throw new Error(`Nominatim HTTP ${res.status} for "${q}"`);
  const json = await res.json();
  const hit = json[0] ? { lat: Number(json[0].lat), lon: Number(json[0].lon), name: json[0].name || '', type: `${json[0].category}/${json[0].type}`, display: json[0].display_name } : null;
  cache[q] = hit;
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
  return hit;
}

function km(lat1, lon1, lat2, lon2) {
  const R = 6371, rad = d => d * Math.PI / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const norm = s => s.toLowerCase().replace(/\(.*?\)/g, '').replace(/^the\s+/, '').replace(/[^a-z0-9]/g, '');
function namesMatch(placeName, hitName) {
  const a = norm(placeName), b = norm(hitName || '');
  return !!a && !!b && (a.includes(b) || b.includes(a));
}

// A name match only counts if OSM says the feature is a nightlife-type venue
// (otherwise "Omnia" matches "Omnia Pharmacy", "Foundation" matches a memorial, ...).
const VENUE_TYPES = /^(amenity\/(bar|pub|nightclub|restaurant|biergarten|cafe|theatre|events_venue|music_venue|casino)|tourism\/hotel|craft\/brewery|leisure\/(dance|adult_gaming_centre))$/;

// The street number must agree too; if it doesn't, the venue was found but our stored
// address is wrong, so moving only the pin would leave the address text out of step.
function houseNumbersAgree(address, display) {
  const stored = (address.match(/^\s*(\d+)/) || [])[1];
  if (!stored) return true;
  // display_name ends "..., <ZIP>, United States"; drop those so the ZIP isn't read as a street number
  const parts = display.split(',').map(t => t.trim());
  const tokens = parts.slice(0, -2).filter(t => /^\d+[A-Za-z]?(-\d+[A-Za-z]?)?$/.test(t));
  if (!tokens.length) return true; // OSM has no number for it; can't disagree
  return tokens.some(t => {
    const [lo, hi] = t.split('-').map(n => parseInt(n, 10));
    const s = parseInt(stored, 10);
    return hi ? s >= lo && s <= hi : s === lo;
  });
}

function classify(place, hit) {
  if (!namesMatch(place.name, hit.name) || !VENUE_TYPES.test(hit.type)) return 'other-feature';
  return houseNumbersAgree(place.address, hit.display) ? 'venue' : 'venue-address-differs';
}

async function main() {
  const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  const rows = [];

  for (const [i, p] of db.places.entries()) {
    process.stdout.write(`\r[${i + 1}/${db.places.length}] ${p.name.slice(0, 40).padEnd(40)}`);
    let hit = await nominatim(`${p.name}, ${p.address}`);
    let match = hit ? classify(p, hit) : null;
    if (!hit) {
      hit = await nominatim(p.address);
      match = hit ? 'address-only' : 'not-found';
    }
    const dist = hit ? km(p.lat, p.lon, hit.lat, hit.lon) : null;
    rows.push({
      id: p.id, name: p.name, city: p.city, address: p.address,
      stored: { lat: p.lat, lon: p.lon },
      found: hit ? { lat: hit.lat, lon: hit.lon, name: hit.name, type: hit.type, display: hit.display } : null,
      distanceKm: dist === null ? null : Number(dist.toFixed(2)),
      match,
      flagged: match === 'not-found' || dist > FLAG_KM,
    });
  }
  process.stdout.write('\n');

  fs.writeFileSync(REPORT_FILE, JSON.stringify(rows, null, 2));
  const flagged = rows.filter(r => r.flagged);
  const fixable = flagged.filter(r => r.match === 'venue');
  const review = flagged.filter(r => r.match !== 'venue');

  console.log(`\nChecked ${rows.length} places — ${flagged.length} flagged (> ${FLAG_KM} km or not found).`);
  console.log(`  High-confidence fixes (name + venue type + street number agree): ${fixable.length}`);
  console.log(`  Need manual review: ${review.length}\n`);
  console.table(flagged.map(r => ({ id: r.id, name: r.name.slice(0, 28), city: r.city, km: r.distanceKm, match: r.match })));
  console.log(`Full report: ${path.relative(ROOT, REPORT_FILE)}`);

  if (!APPLY) { console.log('\nRun with --apply to write the high-confidence fixes.'); return; }

  // Apply to local db.json
  const byId = new Map(fixable.map(r => [r.id, r.found]));
  for (const p of db.places) {
    const f = byId.get(p.id);
    if (f) { p.lat = Number(f.lat.toFixed(5)); p.lon = Number(f.lon.toFixed(5)); }
  }
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));

  // Apply to the seed in server.js (one place per line: `{ id: N, ... lat: X, lon: Y, ...`)
  let src = fs.readFileSync(SERVER_FILE, 'utf8');
  let patched = 0;
  for (const [id, f] of byId) {
    const lineRe = new RegExp(`(\\{ id: ${id}, name: [^\\n]*?lat: )-?[\\d.]+(, lon: )-?[\\d.]+`);
    if (lineRe.test(src)) {
      src = src.replace(lineRe, `$1${f.lat.toFixed(5)}$2${f.lon.toFixed(5)}`);
      patched++;
    }
  }
  fs.writeFileSync(SERVER_FILE, src);
  console.log(`\nApplied ${byId.size} fixes to data/db.json and ${patched} to the server.js seed.`);
}

main().catch(e => { console.error('\n' + e.message); process.exit(1); });
