#!/usr/bin/env node
/*
 * Opening hours from OpenStreetMap for VYBE venues.
 *
 *   node scripts/osm-hours.js           # report → scripts/osm-hours-report.json
 *   node scripts/osm-hours.js --apply   # write hours_text / hours_source to data/db.json + server.js seed
 *
 * For each listed venue, asks Nominatim for the venue by name (with OSM "extratags"). Hours are taken only
 * when OSM's feature matches the venue's name, is a nightlife-type venue, and sits within 300 m of our pin.
 * The OSM opening_hours value (e.g. "Mo-Th 16:00-02:00; Fr,Sa 16:00-03:00") is stored as-is in hours_text.
 *
 * Nominatim usage policy: max 1 request/second, identifying User-Agent, cached results.
 * Data © OpenStreetMap contributors, ODbL.
 */
const fs = require('fs');
const path = require('path');
const { km, namesMatch } = require('./lib/match');

const ROOT = path.join(__dirname, '..');
const DB_FILE = path.join(ROOT, 'data', 'db.json');
const SERVER_FILE = path.join(ROOT, 'server.js');
const CACHE_FILE = path.join(__dirname, '.osm-hours-cache.json');
const REPORT_FILE = path.join(__dirname, 'osm-hours-report.json');
const USER_AGENT = 'VYBE-coordinate-audit/1.0 (+https://github.com/amdrewd/vybe)';
const DELAY_MS = 1100;
const NEAR_KM = 0.3;
const APPLY = process.argv.includes('--apply');
const VENUE_TYPES = /^(amenity\/(bar|pub|nightclub|restaurant|biergarten|cafe|theatre|events_venue|music_venue|casino|fast_food)|tourism\/hotel|craft\/brewery|leisure\/(dance|adult_gaming_centre))$/;

const cache = fs.existsSync(CACHE_FILE) ? JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) : {};
let last = 0;
async function lookup(q) {
  if (q in cache) return cache[q];
  const wait = last + DELAY_MS - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  last = Date.now();
  const url = 'https://nominatim.openstreetmap.org/search?' + new URLSearchParams({ format: 'jsonv2', countrycodes: 'us', limit: '5', extratags: '1', q });
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en' } });
  if (!res.ok) throw new Error(`Nominatim HTTP ${res.status} for "${q}"`);
  cache[q] = (await res.json()).map(r => ({
    name: r.name || '', type: `${r.category}/${r.type}`, lat: Number(r.lat), lon: Number(r.lon),
    osm: `${r.osm_type}/${r.osm_id}`, hours: (r.extratags || {}).opening_hours || null,
  }));
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
  return cache[q];
}

async function main() {
  const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  const listed = db.places.filter(p => !p.hidden && !p.closed);
  const rows = [];
  for (const [i, p] of listed.entries()) {
    process.stdout.write(`\r[${i + 1}/${listed.length}] ${p.name.slice(0, 40).padEnd(40)}`);
    const locality = p.address.split(',').slice(1).join(',').trim() || p.city;
    let hit = null;
    for (const q of [`${p.name}, ${p.address}`, `${p.name}, ${locality}`]) {
      const results = await lookup(q);
      hit = results.find(r => namesMatch(p.name, r.name, p.city) && VENUE_TYPES.test(r.type) && km(p.lat, p.lon, r.lat, r.lon) <= NEAR_KM);
      if (hit) break;
    }
    rows.push({ id: p.id, name: p.name, city: p.city, osm: hit ? hit.osm : null, hours: hit ? hit.hours : null });
  }
  process.stdout.write('\n');
  fs.writeFileSync(REPORT_FILE, JSON.stringify(rows, null, 2));
  const withHours = rows.filter(r => r.hours);
  console.log(`\n${listed.length} listed venues: ${rows.filter(r => r.osm).length} found in OpenStreetMap, ${withHours.length} with opening hours.`);
  for (const r of withHours) console.log(`  ${r.id} ${r.name} (${r.city}): ${r.hours}`);
  if (!APPLY) { console.log('\nRun with --apply to write these hours.'); return; }

  const byId = new Map(withHours.map(r => [r.id, r.hours]));
  for (const p of db.places) {
    if (byId.has(p.id)) { p.hours_text = byId.get(p.id); p.hours_source = 'openstreetmap'; }
  }
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));

  // server.js seed: append/replace hours_text + hours_source on each venue's line
  const jsString = s => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  const raw = fs.readFileSync(SERVER_FILE, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  let patched = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*\{ id: (\d+), name: /);
    if (!m || !byId.has(Number(m[1]))) continue;
    let line = lines[i].replace(/, hours_text: '(?:\\.|[^'\\])*'/, '').replace(/, hours_source: '[^']*'/, '');
    line = line.replace(/ \}(,?)\s*$/, `, hours_text: ${jsString(byId.get(Number(m[1])))}, hours_source: 'openstreetmap' }$1`);
    if (line !== lines[i]) { lines[i] = line; patched++; }
  }
  fs.writeFileSync(SERVER_FILE, lines.join(eol));
  console.log(`\nApplied hours to ${byId.size} venues; ${patched} seed lines changed.`);
}

main().catch(e => { console.error('\n' + e.message); process.exit(1); });
