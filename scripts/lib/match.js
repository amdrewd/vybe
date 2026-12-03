// Shared helpers for the venue-data scripts (geocode-audit.js, overture-enrich.js).

function km(lat1, lon1, lat2, lon2) {
  const R = 6371, rad = d => d * Math.PI / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const median = xs => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

// Lower-case words, apostrophes dropped, parentheses removed, leading "the" dropped, and "&"/"and"
// ignored ("Restaurant & Fireside Lounge" = "Restaurant and Fireside Lounge").
const words = s => String(s || '').toLowerCase().replace(/\(.*?\)/g, ' ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
  .split(' ').filter(Boolean).filter((w, i) => !(i === 0 && w === 'the')).filter(w => w !== 'and');

// Names match when one is the start of the other and any extra words are generic
// ("LIV" ~ "LIV Nightclub Miami", "Freetail Brewing" ~ "Freetail Brewing Company"), but
// not when the shorter name is buried inside an unrelated one ("Drink" vs "LUCIE drink + dine",
// "Foundation" vs "ETA Creative Arts Foundation", "The Mansion" vs "The Mansion On O Street").
const GENERIC_WORDS = new Set(['nightclub', 'club', 'bar', 'lounge', 'pub', 'tavern', 'music', 'hall', 'drinks', 'drink',
  'supply', 'and', 'co', 'company', 'brewing', 'brewery', 'restaurant', 'grill', 'cafe', 'bistro', 'social', 'kitchen']);
function namesMatch(placeName, otherName, city = '') {
  const a = words(placeName), b = words(otherName);
  if (!a.length || !b.length) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (!short.every((w, i) => long[i] === w)) return false;
  const cityWords = new Set(words(city));
  return long.slice(short.length).every(w => GENERIC_WORDS.has(w) || cityWords.has(w));
}

module.exports = { km, median, words, namesMatch, GENERIC_WORDS };
