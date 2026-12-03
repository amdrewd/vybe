#!/usr/bin/env node
/*
 * Venue coordinate audit for VYBE.
 *
 * Looks up every place in data/db.json with OpenStreetMap's Nominatim geocoder,
 * reports pins that are far from where the venue actually is, and (with --apply)
 * fixes the ones it can confirm.
 *
 *   node scripts/geocode-audit.js           # audit only → scripts/geocode-report.json
 *   node scripts/geocode-audit.js --apply   # also write confirmed fixes to data/db.json + server.js seed
 *
 * How a flagged venue is resolved (first rule that succeeds wins):
 *   venue          OSM found this venue at the stored address (name + nightlife type + street number agree)
 *                  → move the pin.
 *   venue-by-name  OSM found the venue by name in the same city, but at a different spot or street number
 *                  (our stored address is wrong) → move the pin AND correct the address.
 *   address-match  venue isn't in OSM, but the exact street address (same building number) is, in the
 *                  same city → move the pin to that address.
 *   unverified     none of the above → pin left as is, marked location_verified: false so the app can
 *                  say so. These need a human to check (venue may be closed, renamed or mis-entered).
 * Venues whose pin is already within FLAG_KM of the lookup are "ok".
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
const CITY_KM = 40;             // a lookup result must be within this distance of the city's venues
const APPLY = process.argv.includes('--apply');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const cache = fs.existsSync(CACHE_FILE) ? JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) : {};
let lastRequest = 0;

function toHit(r) {
  return {
    lat: Number(r.lat), lon: Number(r.lon), name: r.name || '',
    type: `${r.category}/${r.type}`, display: r.display_name, address: r.address || null,
  };
}

// Simple lookup: best single result. Cached under the bare query string.
async function search(q) {
  if (q in cache) return cache[q];
  const json = await request({ q, limit: '1' });
  cache[q] = json[0] ? toHit(json[0]) : null;
  saveCache();
  return cache[q];
}

// Detailed lookup: up to 5 results with structured address parts.
async function searchDetailed(q) {
  const key = `${q}||limit=5&addressdetails=1`;
  if (key in cache) return cache[key];
  const json = await request({ q, limit: '5', addressdetails: '1' });
  cache[key] = json.map(toHit);
  saveCache();
  return cache[key];
}

async function request(params) {
  const wait = lastRequest + DELAY_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequest = Date.now();
  const url = 'https://nominatim.openstreetmap.org/search?' + new URLSearchParams({ format: 'jsonv2', countrycodes: 'us', ...params });
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en' } });
  if (!res.ok) throw new Error(`Nominatim HTTP ${res.status} for "${params.q}"`);
  return res.json();
}

function saveCache() { fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2)); }

function km(lat1, lon1, lat2, lon2) {
  const R = 6371, rad = d => d * Math.PI / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const median = xs => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

// Names match when one is the start of the other and any extra words are generic
// ("LIV" ~ "LIV Nightclub Miami", "Freetail Brewing" ~ "Freetail Brewing Company"), but
// not when the shorter name is buried inside an unrelated one ("Drink" vs "LUCIE drink + dine",
// "Foundation" vs "ETA Creative Arts Foundation", "The Mansion" vs "The Mansion On O Street").
const GENERIC_WORDS = new Set(['nightclub', 'club', 'bar', 'lounge', 'pub', 'tavern', 'music', 'hall', 'drinks', 'drink',
  'supply', 'and', 'co', 'company', 'brewing', 'brewery', 'restaurant', 'grill', 'cafe', 'bistro', 'social', 'kitchen']);
const words = s => s.toLowerCase().replace(/\(.*?\)/g, ' ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
  .split(' ').filter(Boolean).filter((w, i) => !(i === 0 && w === 'the'));
function namesMatch(placeName, hitName, city = '') {
  const a = words(placeName), b = words(hitName || '');
  if (!a.length || !b.length) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (!short.every((w, i) => long[i] === w)) return false;
  const cityWords = new Set(words(city));
  return long.slice(short.length).every(w => GENERIC_WORDS.has(w) || cityWords.has(w));
}

// A name match only counts if OSM says the feature is a nightlife-type venue
// (otherwise "Omnia" matches "Omnia Pharmacy", "Foundation" matches a memorial, ...).
const VENUE_TYPES = /^(amenity\/(bar|pub|nightclub|restaurant|biergarten|cafe|theatre|events_venue|music_venue|casino|fast_food)|tourism\/hotel|craft\/brewery|leisure\/(dance|adult_gaming_centre))$/;

// Street-number tokens in a Nominatim display_name. It ends "..., <ZIP>, United States",
// so those are dropped first so the ZIP isn't read as a street number.
function numberTokens(display) {
  return display.split(',').map(t => t.trim()).slice(0, -2).filter(t => /^\d+[A-Za-z]?(-\d+[A-Za-z]?)?$/.test(t));
}
const storedNumber = address => (address.match(/^\s*(\d+)/) || [])[1];
function numberIn(tokens, n) {
  const s = parseInt(n, 10);
  return tokens.some(t => {
    const [lo, hi] = t.split('-').map(x => parseInt(x, 10));
    return hi ? s >= lo && s <= hi : s === lo;
  });
}
// Lenient: true unless both sides have a number and they disagree.
function houseNumbersAgree(address, display) {
  const n = storedNumber(address), tokens = numberTokens(display);
  return !n || !tokens.length || numberIn(tokens, n);
}
// Strict: both sides have a number and they agree.
function houseNumberConfirmed(address, display) {
  const n = storedNumber(address), tokens = numberTokens(display);
  return !!n && tokens.length > 0 && numberIn(tokens, n);
}

// Does the stored street ("1919 Westheimer Rd, Houston, TX") name a different road than OSM's ("Washington Avenue")?
// Compares the distinctive words, ignoring directions and street-type words/abbreviations.
const STREET_FILLER = new Set(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw', 'north', 'south', 'east', 'west', 'northeast', 'northwest',
  'southeast', 'southwest', 'st', 'street', 'ave', 'avenue', 'blvd', 'boulevard', 'rd', 'road', 'dr', 'drive', 'ln', 'lane',
  'way', 'pl', 'place', 'ct', 'court', 'hwy', 'highway', 'pkwy', 'parkway', 'ter', 'terrace', 'sq', 'square', 'mall']);
const streetWords = s => words(s).filter(w => !STREET_FILLER.has(w));
function streetDiffers(storedAddress, road) {
  if (!road) return false;
  const stored = streetWords(storedAddress.split(',')[0].replace(/^\s*[\dA-Za-z-]*\d[\dA-Za-z-]*\s+/, ''));
  const found = streetWords(road);
  if (!stored.length || !found.length) return false;
  return !found.every(w => stored.includes(w)) && !stored.every(w => found.includes(w));
}

// "123 Main Street, Springfield, IL" from Nominatim's structured address, or null.
function formatAddress(a) {
  if (!a || !a.road) return null;
  const locality = a.city || a.town || a.village || a.hamlet || a.suburb || a.municipality;
  const state = (a['ISO3166-2-lvl4'] || '').replace(/^US-/, '');
  if (!locality || !state) return null;
  return `${a.house_number ? a.house_number + ' ' : ''}${a.road}, ${locality}, ${state}`;
}

async function main() {
  const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));

  // Reference point per city: median of its venues' stored coordinates (robust to a few bad pins).
  const cityRef = {};
  for (const city of new Set(db.places.map(p => p.city))) {
    const ps = db.places.filter(p => p.city === city);
    cityRef[city] = { lat: median(ps.map(p => p.lat)), lon: median(ps.map(p => p.lon)) };
  }
  const inCity = (p, h) => km(cityRef[p.city].lat, cityRef[p.city].lon, h.lat, h.lon) <= CITY_KM;

  const rows = [];
  for (const [i, p] of db.places.entries()) {
    process.stdout.write(`\r[${i + 1}/${db.places.length}] ${p.name.slice(0, 40).padEnd(40)}`);
    const row = { id: p.id, name: p.name, city: p.city, address: p.address, stored: { lat: p.lat, lon: p.lon } };

    // 1. Venue at its stored address?
    const atAddress = await search(`${p.name}, ${p.address}`);
    const venueHit = atAddress && namesMatch(p.name, atAddress.name, p.city) && VENUE_TYPES.test(atAddress.type) && inCity(p, atAddress);
    if (venueHit && houseNumbersAgree(p.address, atAddress.display)) {
      const d = km(p.lat, p.lon, atAddress.lat, atAddress.lon);
      Object.assign(row, { result: d > FLAG_KM ? 'venue' : 'ok', distanceKm: +d.toFixed(2), fix: d > FLAG_KM ? pick(atAddress) : null, source: atAddress.display });
      rows.push(row);
      continue;
    }

    // Is the stored pin at least close to the stored street address? Then it's consistent: ok.
    const addr = await search(p.address);
    const addrPrecise = addr && houseNumberConfirmed(p.address, addr.display) && inCity(p, addr);
    // (Skipped when OSM already found the venue itself at a different street number: then the stored
    // address is what is wrong, and step 2 corrects both.)
    if (!venueHit && addrPrecise && km(p.lat, p.lon, addr.lat, addr.lon) <= FLAG_KM) {
      Object.assign(row, { result: 'ok', distanceKm: +km(p.lat, p.lon, addr.lat, addr.lon).toFixed(2), fix: null, source: addr.display });
      rows.push(row);
      continue;
    }

    // 2. Venue by name anywhere in the same city (catches wrong stored addresses).
    const locality = p.address.split(',').slice(1).join(',').trim() || p.city;
    const candidates = await searchDetailed(`${p.name}, ${locality}`);
    const byName = candidates.find(h => namesMatch(p.name, h.name, p.city) && VENUE_TYPES.test(h.type) && inCity(p, h));
    if (byName) {
      const d = km(p.lat, p.lon, byName.lat, byName.lon);
      const newAddress = formatAddress(byName.address);
      // Only rewrite to an address that has a street number; then do it when the number or street differs.
      const addressChanged = !!newAddress && !!(byName.address && byName.address.house_number)
        && (!houseNumbersAgree(p.address, byName.display) || streetDiffers(p.address, byName.address.road));
      Object.assign(row, {
        result: d > FLAG_KM || addressChanged ? 'venue-by-name' : 'ok',
        distanceKm: +d.toFixed(2),
        fix: d > FLAG_KM || addressChanged ? { ...pick(byName), address: addressChanged ? newAddress : null } : null,
        source: byName.display,
      });
      rows.push(row);
      continue;
    }

    // 3. Exact street address (same building number) in the same city. Decided after the loop,
    //    once we know where this city's confirmed venues are (see resolveAddressMatches).
    if (addrPrecise) {
      const d = km(p.lat, p.lon, addr.lat, addr.lon);
      Object.assign(row, { result: 'address-candidate', distanceKm: +d.toFixed(2), fix: pick(addr), source: addr.display });
      rows.push(row);
      continue;
    }

    // 4. Could not confirm anything.
    Object.assign(row, {
      result: 'unverified', distanceKm: null, fix: null,
      source: addr ? `closest lookup: ${addr.display}` : 'no lookup result',
    });
    rows.push(row);
  }
  process.stdout.write('\n');
  resolveAddressMatches(rows, cityRef);
  fs.writeFileSync(REPORT_FILE, JSON.stringify(rows, null, 2));

  const count = t => rows.filter(r => r.result === t).length;
  console.log(`\nChecked ${rows.length} places:`);
  console.log(`  ok (pin matches)            ${count('ok')}`);
  console.log(`  venue (pin fix)             ${count('venue')}`);
  console.log(`  venue-by-name (pin+address) ${count('venue-by-name')}`);
  console.log(`  address-match (pin fix)     ${count('address-match')}`);
  console.log(`  unverified (needs a human)  ${count('unverified')}\n`);
  const changes = rows.filter(r => r.result !== 'ok');
  console.table(changes.map(r => ({ id: r.id, name: r.name.slice(0, 26), city: r.city, km: r.distanceKm, result: r.result, newAddress: r.fix && r.fix.address ? r.fix.address.slice(0, 40) : '' })));
  console.log(`Full report: ${path.relative(ROOT, REPORT_FILE)}`);

  if (!APPLY) { console.log('\nRun with --apply to write these fixes.'); return; }
  apply(db, rows);
}

// A street address can match the same street name in the wrong part of town ("39 E 58th St, New York"
// → Brooklyn instead of Manhattan; "308 N 3rd Ave, Phoenix" → 20 km north of downtown). So an address
// match only counts if it lands where that city's *confirmed* venues are: within the 90th-percentile
// distance of those venues from their median point, plus 2 km (at least 3 km).
function resolveAddressMatches(rows, storedRef) {
  const confirmed = new Set(['ok', 'venue', 'venue-by-name']);
  for (const city of new Set(rows.map(r => r.city))) {
    const pts = rows.filter(r => r.city === city && confirmed.has(r.result)).map(r => r.fix || r.stored);
    let ref, radius;
    if (pts.length >= 3) {
      ref = { lat: median(pts.map(p => p.lat)), lon: median(pts.map(p => p.lon)) };
      const ds = pts.map(p => km(ref.lat, ref.lon, p.lat, p.lon)).sort((a, b) => a - b);
      radius = Math.max(3, ds[Math.min(ds.length - 1, Math.floor(ds.length * 0.9))] + 2);
    } else {
      ref = storedRef[city];
      radius = 10;
    }
    for (const r of rows.filter(r => r.city === city && r.result === 'address-candidate')) {
      const d = km(ref.lat, ref.lon, r.fix.lat, r.fix.lon);
      if (d <= radius) r.result = 'address-match';
      else Object.assign(r, {
        result: 'unverified', fix: null,
        source: `address lookup landed ${d.toFixed(1)} km from ${city}'s venue area (limit ${radius.toFixed(1)} km): ${r.source}`,
      });
    }
  }
}

function pick(h) { return { lat: Number(h.lat.toFixed(5)), lon: Number(h.lon.toFixed(5)) }; }

const jsQuote = s => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

function apply(db, rows) {
  const byId = new Map(rows.map(r => [r.id, r]));

  // Local data file
  for (const p of db.places) {
    const r = byId.get(p.id);
    if (!r) continue;
    if (r.fix) {
      p.lat = r.fix.lat; p.lon = r.fix.lon;
      if (r.fix.address) p.address = r.fix.address;
    }
    if (r.result === 'unverified') p.location_verified = false;
    else delete p.location_verified;
  }
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));

  // Seed in server.js: one place per line, `{ id: N, name: ..., address: '...', lat: X, lon: Y, ... }`
  const lines = fs.readFileSync(SERVER_FILE, 'utf8').split('\n');
  let patched = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*\{ id: (\d+), name: /);
    if (!m) continue;
    const r = byId.get(Number(m[1]));
    if (!r) continue;
    let line = lines[i];
    const before = line;
    if (r.fix) {
      line = line.replace(/lat: -?[\d.]+, lon: -?[\d.]+/, `lat: ${r.fix.lat}, lon: ${r.fix.lon}`);
      if (r.fix.address) line = line.replace(/address: '(?:\\.|[^'\\])*'/, `address: ${jsQuote(r.fix.address)}`);
    }
    line = line.replace(/, location_verified: false/, '');
    if (r.result === 'unverified') line = line.replace(/ \}(,?)\s*$/, ', location_verified: false }$1');
    if (line !== before) { lines[i] = line; patched++; }
  }
  fs.writeFileSync(SERVER_FILE, lines.join('\n'));

  const fixed = rows.filter(r => r.fix).length;
  console.log(`\nApplied: ${fixed} pin fixes (${rows.filter(r => r.fix && r.fix.address).length} with corrected addresses), ` +
    `${rows.filter(r => r.result === 'unverified').length} marked unverified. Seed lines changed: ${patched}.`);
}

main().catch(e => { console.error('\n' + e.message); process.exit(1); });
