#!/usr/bin/env node
/*
 * Venue enrichment from Overture Maps (https://overturemaps.org) — free, open place data that may be
 * stored and used commercially. Places are licensed CDLA-Permissive-2.0, or Apache-2.0 for records
 * sourced from Foursquare Open Source Places; see licenses/ and NOTICE.md.
 *
 *   node scripts/overture-enrich.js            # fetch (cached) + report → scripts/overture-report.json
 *   node scripts/overture-enrich.js --apply    # also write the changes to data/db.json + server.js seed
 *   node scripts/overture-enrich.js --refresh  # re-download from Overture instead of using the cache
 *
 * Needs the dev dependency @duckdb/node-api (npm install). Queries Overture's public GeoParquet files on
 * AWS (no account or key) for each city's area, keeping only places whose names resemble our venues.
 */
const fs = require('fs');
const path = require('path');
const { km, median, words, namesMatch, GENERIC_WORDS } = require('./lib/match');

const ROOT = path.join(__dirname, '..');
const DB_FILE = path.join(ROOT, 'data', 'db.json');
const SERVER_FILE = path.join(ROOT, 'server.js');
const CACHE_FILE = path.join(__dirname, '.overture-cache.json');
const REPORT_FILE = path.join(__dirname, 'overture-report.json');
const RELEASE = process.env.OVERTURE_RELEASE || '2026-11-18.0';
const APPLY = process.argv.includes('--apply');
const REFRESH = process.argv.includes('--refresh');
const INSPECT = process.argv.includes('--inspect');

// ── Fetch ────────────────────────────────────────────────────────────────────

// Area to search per city: the venues' bounding box (ignoring pins > 60 km from the city's median) + ~5 km.
function cityAreas(places) {
  const areas = {};
  for (const city of new Set(places.map(p => p.city))) {
    const ps = places.filter(p => p.city === city);
    const ref = { lat: median(ps.map(p => p.lat)), lon: median(ps.map(p => p.lon)) };
    const near = ps.filter(p => km(ref.lat, ref.lon, p.lat, p.lon) <= 60);
    const pad = 0.05;
    areas[city] = {
      xmin: Math.min(...near.map(p => p.lon)) - pad, xmax: Math.max(...near.map(p => p.lon)) + pad,
      ymin: Math.min(...near.map(p => p.lat)) - pad, ymax: Math.max(...near.map(p => p.lat)) + pad,
    };
  }
  return areas;
}

// A cheap SQL pre-filter: place names containing the first distinctive word of one of the city's venues.
function namePattern(names) {
  const keys = new Set();
  for (const n of names) {
    const w = words(n);
    const first = w.findIndex(x => !GENERIC_WORDS.has(x) && x.length >= 3);
    keys.add(first === -1 ? w.join(' ') : w[first]);
  }
  return `(^| )(${[...keys].map(k => k.replace(/[^a-z0-9 ]/g, '')).filter(Boolean).join('|')})( |$)`;
}

async function fetchFromOverture(places) {
  const { DuckDBInstance } = await import('@duckdb/node-api');
  const inst = await DuckDBInstance.create(':memory:');
  const con = await inst.connect();
  await con.run(`INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2';`);
  const src = `read_parquet('s3://overturemaps-us-west-2/release/${RELEASE}/theme=places/type=place/*', hive_partitioning=1)`;
  const areas = cityAreas(places);
  const out = { release: RELEASE, fetchedAt: new Date().toISOString(), byCity: {} };

  for (const [city, a] of Object.entries(areas)) {
    const pattern = namePattern(places.filter(p => p.city === city).map(p => p.name)).replace(/'/g, "''");
    const t0 = Date.now();
    process.stdout.write(`  ${city.padEnd(16)} `);
    const reader = await con.runAndReadAll(`
      SELECT id, names."primary" AS name, basic_category, taxonomy."primary" AS taxonomy, taxonomy.hierarchy AS hierarchy,
             confidence, operating_status, websites, phones,
             addresses[1].freeform AS street, addresses[1].locality AS locality, addresses[1].region AS region,
             addresses[1].postcode AS postcode,
             (bbox.xmin + bbox.xmax) / 2 AS lon, (bbox.ymin + bbox.ymax) / 2 AS lat,
             list_distinct(list_transform(sources, lambda s: s.dataset)) AS datasets,
             list_distinct(list_transform(sources, lambda s: s.license)) AS licenses
      FROM ${src}
      WHERE bbox.xmin >= ${a.xmin} AND bbox.xmax <= ${a.xmax} AND bbox.ymin >= ${a.ymin} AND bbox.ymax <= ${a.ymax}
        AND regexp_matches(trim(regexp_replace(lower(regexp_replace(names."primary", '[''’]', '', 'g')), '[^a-z0-9]+', ' ', 'g')), '${pattern}')`);
    out.byCity[city] = reader.getRowObjectsJson();
    console.log(`${String(out.byCity[city].length).padStart(4)} candidates  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  }
  return out;
}

async function main() {
  const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  let cache = !REFRESH && fs.existsSync(CACHE_FILE) ? JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) : null;
  if (!cache || cache.release !== RELEASE) {
    console.log(`Fetching Overture places (release ${RELEASE})...`);
    cache = await fetchFromOverture(db.places);
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
  }
  if (INSPECT) {
    const all = Object.values(cache.byCity).flat();
    const count = key => Object.entries(all.reduce((m, c) => { const k = String(c[key]); m[k] = (m[k] || 0) + 1; return m; }, {}))
      .sort((a, b) => b[1] - a[1]).slice(0, 40);
    console.log('basic_category:', JSON.stringify(count('basic_category')));
    console.log('operating_status:', JSON.stringify(count('operating_status')));
    console.log('licenses:', JSON.stringify(count('licenses')));
    return;
  }

  const rows = db.places.map(p => matchPlace(p, cache.byCity[p.city] || []));
  fs.writeFileSync(REPORT_FILE, JSON.stringify(rows, null, 2));
  summarize(rows);
  if (APPLY) apply(db, rows, cache.release);
  else console.log('\nRun with --apply to write these changes.');
}

// ── Match ────────────────────────────────────────────────────────────────────

// Overture categories that can be a nightlife venue (hotel bars and music venues included).
const PLAUSIBLE_ROOTS = new Set(['food_and_drink', 'arts_and_entertainment', 'lodging']);
const plausible = c => (c.hierarchy || []).some(h => PLAUSIBLE_ROOTS.has(h)) ||
  ['bar', 'dance_club', 'nightlife_venue', 'music_venue', 'brewery', 'restaurant', 'hotel'].includes(c.basic_category);

const MIN_CONFIDENCE = 0.5;   // Overture's own 0-1 confidence that the place exists as described
const NEAR_KM = 1.5;          // for venues whose pin is confirmed: the match must be this close

function matchPlace(p, candidates) {
  const row = { id: p.id, name: p.name, city: p.city, verifiedBefore: p.location_verified !== false };
  const named = candidates.filter(c => namesMatch(p.name, c.name, p.city) && plausible(c) && (c.confidence || 0) >= MIN_CONFIDENCE)
    .map(c => ({ ...c, dist: km(p.lat, p.lon, c.lat, c.lon) }))
    .sort((a, b) => a.dist - b.dist);

  let best = named.find(c => c.dist <= NEAR_KM) || null;
  // A venue whose pin we couldn't confirm may be far off, so accept a match anywhere in the city area,
  // but only if it is the one and only plausible match (avoids picking the wrong branch of a chain).
  if (!best && !row.verifiedBefore && named.length === 1) best = named[0];
  // If OpenStreetMap only confirmed our *street address* (not the venue itself), the address may be the
  // wrong part of the listing. A single, high-confidence Overture match for the venue then wins — unless
  // the name only matches by adding food words ("Foundation" vs "Foundation Kitchen" is another business).
  if (!best && row.verifiedBefore && osmLevel(p) === 'address' && named.length === 1 && named[0].confidence >= 0.9
      && !extraWords(p.name, named[0].name).some(w => FOOD_WORDS.has(w))) {
    best = named[0];
    row.overrideAddressLevel = true;
  }

  if (!best) {
    row.result = named.length ? 'ambiguous' : 'no-match';
    row.candidates = named.slice(0, 3).map(c => `${c.name} (${c.basic_category}, ${c.dist.toFixed(1)} km)`);
    return row;
  }
  row.result = 'match';
  row.overture = {
    id: best.id, name: best.name, category: best.basic_category, confidence: +(best.confidence || 0).toFixed(2),
    status: best.operating_status, distKm: +best.dist.toFixed(2), lat: +best.lat.toFixed(5), lon: +best.lon.toFixed(5),
    website: (best.websites || [])[0] || null, phone: (best.phones || [])[0] || null,
    address: formatAddress(best), licenses: best.licenses || [], datasets: best.datasets || [],
  };
  return row;
}

const FOOD_WORDS = new Set(['kitchen', 'restaurant', 'cafe', 'bistro', 'eatery', 'diner', 'pizza', 'grille']);
const extraWords = (a, b) => { const x = words(a), y = words(b); return (x.length > y.length ? x.slice(y.length) : y.slice(x.length)); };

// How OpenStreetMap confirmed a venue's pin in the last geocode audit: 'venue' (OSM found the venue
// itself by name) or 'address' (only the street address matched). Without a report, assume 'venue'
// (the conservative choice: never override).
let geocodeReport = null;
function osmLevel(p) {
  if (geocodeReport === null) {
    const f = path.join(__dirname, 'geocode-report.json');
    geocodeReport = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : [];
  }
  const r = geocodeReport.find(x => x.id === p.id);
  if (!r || r.result !== 'ok' || !r.source) return 'venue';
  const firstPart = r.source.split(',')[0];
  return /^\s*\d/.test(firstPart) || !namesMatch(p.name, firstPart, p.city) ? 'address' : 'venue';
}

function formatAddress(c) {
  if (!c.street || !c.locality) return null;
  const region = String(c.region || '').replace(/^US-/, '');
  return `${c.street}, ${c.locality}${region ? ', ' + region : ''}`.replace(/\s+/g, ' ').trim();
}

const host = u => { try { return new URL(/^https?:/i.test(u) ? u : 'https://' + u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };
// https, lower-case host ("http://WWW.THEWHIG.ORG/" → "https://www.thewhig.org/")
const normalizeWebsite = u => {
  const s = (/^https?:\/\//i.test(u) ? u : 'https://' + u).replace(/^http:\/\//i, 'https://');
  try { return new URL(s).href; } catch { return s; }
};

// What --apply will change for one venue, given its current record.
function plannedChanges(p, row) {
  const ch = {};
  const o = row.overture;
  if (!o) {
    // Not confirmed by OpenStreetMap (location_verified: false) AND not found in Overture: most likely the
    // listing is wrong (closed, renamed or never existed). Hide it from lists/map until a human checks it.
    if (p.location_verified === false && !p.hidden) ch.hidden = true;
    return ch;
  }
  if (p.overture_id !== o.id) ch.overture_id = o.id;
  if (o.website && host(o.website) && (host(o.website) !== host(p.website || '') || p.website !== normalizeWebsite(p.website)))
    ch.website = normalizeWebsite(o.website);
  if (o.phone && o.phone !== p.phone) ch.phone = o.phone;
  if (o.status === 'permanently_closed' && !p.closed) ch.closed = true;
  if (p.location_verified === false || row.overrideAddressLevel) {
    // Overture confirms where this venue is: take its location (and address, when it has one).
    ch.lat = o.lat; ch.lon = o.lon;
    if (o.address && o.address !== p.address) ch.address = o.address;
    ch.location_verified = undefined;   // → verified (flag removed)
    ch.location_source = 'overture';
    if (p.hidden) ch.hidden = undefined;
  }
  return ch;
}

function summarize(rows) {
  const by = t => rows.filter(r => r.result === t);
  console.log(`\nMatched ${by('match').length} of ${rows.length} venues in Overture (${by('ambiguous').length} ambiguous, ${by('no-match').length} not found).`);
  const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  const changes = rows.map(r => ({ r, ch: plannedChanges(db.places.find(p => p.id === r.id), r) })).filter(x => Object.keys(x.ch).length);
  const n = k => changes.filter(x => k in x.ch).length;
  console.log(`Planned: ${n('overture_id')} linked, ${n('website')} websites, ${n('phone')} phone numbers, ${n('closed')} marked closed, ` +
    `${changes.filter(x => x.ch.location_source).length} unverified locations confirmed, ${changes.filter(x => x.ch.hidden === true).length} hidden.`);
  const show = (label, f) => { const xs = changes.filter(f); if (xs.length) console.log(`\n${label}:\n` + xs.map(({ r, ch }) => `  ${r.id} ${r.name} (${r.city})${ch.address ? ' → ' + ch.address : ''}${r.overture ? ` [${r.overture.name}, ${r.overture.category}, conf ${r.overture.confidence}]` : ''}`).join('\n')); };
  show('Marked permanently closed', x => x.ch.closed);
  show('Unverified locations confirmed by Overture', x => x.ch.location_source && !x.r.overrideAddressLevel);
  show('Wrong stored address corrected (OSM had only confirmed the address; Overture found the venue)', x => x.r.overrideAddressLevel);
  show('Hidden (not confirmed by OpenStreetMap or Overture)', x => x.ch.hidden === true);
  show('Website changed', x => x.ch.website);
  console.log(`\nFull report: ${path.relative(ROOT, REPORT_FILE)}`);
}

// ── Apply ────────────────────────────────────────────────────────────────────

const jsString = s => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const SEED_FIELD_ORDER = ['id', 'name', 'category', 'description', 'address', 'lat', 'lon', 'city', 'website', 'phone',
  'closed', 'hidden', 'location_verified', 'location_source', 'overture_id', 'hours_text', 'hours_source'];
function toSeedLiteral(p) {
  const keys = [...SEED_FIELD_ORDER.filter(k => k in p), ...Object.keys(p).filter(k => !SEED_FIELD_ORDER.includes(k))];
  return '{ ' + keys.filter(k => p[k] !== undefined).map(k => `${k}: ${typeof p[k] === 'string' ? jsString(p[k]) : JSON.stringify(p[k])}`).join(', ') + ' }';
}

function apply(db, rows, release) {
  const changed = new Set();
  for (const p of db.places) {
    const row = rows.find(r => r.id === p.id);
    const ch = plannedChanges(p, row);
    if (!Object.keys(ch).length) continue;
    for (const [k, v] of Object.entries(ch)) { if (v === undefined) delete p[k]; else p[k] = v; }
    changed.add(p.id);
  }
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));

  // Rewrite each changed venue's line in the server.js seed from the updated record.
  const raw = fs.readFileSync(SERVER_FILE, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  let patched = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)\{ id: (\d+), name: .*\}(,?)\s*$/);
    if (!m || !changed.has(Number(m[2]))) continue;
    const p = db.places.find(x => x.id === Number(m[2]));
    const { hours, ...seedable } = p; // runtime-only fields stay out of the seed
    lines[i] = `${m[1]}${toSeedLiteral(seedable)}${m[3]}`;
    patched++;
  }
  fs.writeFileSync(SERVER_FILE, lines.join(eol));
  console.log(`\nApplied changes to ${changed.size} venues (Overture release ${release}); ${patched} seed lines rewritten.`);
}

main().catch(e => { console.error(e); process.exit(1); });
