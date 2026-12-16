const api = path => `/api${path}`;
let userLocation = null;
let allPlaces = [];
let userReviews = [];
let userFavorites = [];
let selectedCity = null;

// City coordinates for default view
const cityCenters = {
  'New York': { lat: 40.7128, lon: -74.0060, zoom: 13 },
  'Los Angeles': { lat: 34.0522, lon: -118.2437, zoom: 13 },
  'Chicago': { lat: 41.8781, lon: -87.6298, zoom: 13 },
  'Miami': { lat: 25.7617, lon: -80.1918, zoom: 13 },
  'Austin': { lat: 30.2672, lon: -97.7431, zoom: 13 },
  'Denver': { lat: 39.7392, lon: -104.9903, zoom: 13 },
  'Las Vegas': { lat: 36.1699, lon: -115.1398, zoom: 13 },
  'San Francisco': { lat: 37.7749, lon: -122.4194, zoom: 13 },
  'Seattle': { lat: 47.6062, lon: -122.3321, zoom: 13 },
  'Portland': { lat: 45.5152, lon: -122.6784, zoom: 13 },
  'Boston': { lat: 42.3601, lon: -71.0589, zoom: 13 },
  'Philadelphia': { lat: 39.9526, lon: -75.1652, zoom: 13 },
  'Washington DC': { lat: 38.9072, lon: -77.0369, zoom: 13 },
  'Atlanta': { lat: 33.7490, lon: -84.3880, zoom: 13 },
  'Dallas': { lat: 32.7767, lon: -96.7970, zoom: 13 },
  'Houston': { lat: 29.7604, lon: -95.3698, zoom: 13 },
  'New Orleans': { lat: 29.9511, lon: -90.2623, zoom: 13 },
  'Phoenix': { lat: 33.4484, lon: -112.0742, zoom: 13 },
  'Columbia': { lat: 34.0007, lon: -81.0348, zoom: 13 },
  'Nashville': { lat: 36.1627, lon: -86.7816, zoom: 13 },
  'San Diego': { lat: 32.7157, lon: -117.1611, zoom: 13 },
  'Minneapolis': { lat: 44.9778, lon: -93.2650, zoom: 13 },
  'Tampa': { lat: 27.9506, lon: -82.4572, zoom: 13 },
  'Pittsburgh': { lat: 40.4406, lon: -79.9959, zoom: 13 },
  'San Antonio': { lat: 29.4252, lon: -98.4946, zoom: 13 },
  'Long Island': { lat: 40.8320, lon: -73.4949, zoom: 12 }
};

function el(sel, parent=document) { return parent.querySelector(sel); }
function els(sel, parent=document) { return parent.querySelectorAll(sel); }

function getToken(){ return localStorage.getItem('vybe_token'); }
function setToken(t){ if (t) localStorage.setItem('vybe_token', t); else localStorage.removeItem('vybe_token'); }
function getUsername(){ const t = getToken(); if (!t) return null; try { return JSON.parse(atob(t.split('.')[1])).username; } catch(e) { return null; } }

async function authFetch(url, opts={}){
  opts.headers = opts.headers || {};
  const token = getToken();
  if (token) opts.headers['Authorization'] = `Bearer ${token}`;
  return fetch(url, opts);
}

async function fetchPlaces(){
  try {
    const res = await fetch(api('/places'));
    allPlaces = await res.json();
    return allPlaces;
  } catch(e) { console.error(e); return []; }
}

function renderStars(n){
  if (!n) return 'No ratings';
  const full = Math.round(n);
  return '★'.repeat(full) + '☆'.repeat(5-full) + ` (${n})`;
}

function getDistance(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2) * Math.sin(dLat/2) + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon/2) * Math.sin(dLon/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return (R * c).toFixed(1);
}



function renderPlaces(places, containerId) {
  const container = el(`#${containerId}`);
  if (!container) return;
  container.innerHTML = '';
  if (places.length === 0) {
    container.innerHTML = '<p style="text-align:center;color:#9ca3af">No places found</p>';
    return;
  }
  const tpl = el('#place-tpl');
  places.forEach(p => {
    const node = tpl.content.firstElementChild.cloneNode(true);
    node.querySelector('.name').textContent = p.address ? `${p.name} | ${p.address}` : p.name;
    node.querySelector('.category').textContent = p.category;
    node.querySelector('.rating').textContent = p.avgRating ? `${p.avgRating} / 5` : 'No ratings';
    node.querySelector('.description').textContent = p.description || '';
    const websiteEl = document.createElement('p');
    websiteEl.style.fontSize = '13px';
    websiteEl.style.margin = '6px 0';
    fillWebsite(websiteEl, p.website);
    const link = websiteEl.querySelector('a');
    if (link) link.style.color = '#60a5fa';
    node.appendChild(websiteEl);

    const rcont = node.querySelector('.reviews');
    if (p.reviews && p.reviews.length) {
      p.reviews.forEach(r => {
        rcont.appendChild(reviewItem(r));
      });
    } else {
      rcont.textContent = 'No reviews yet';
    }
    
    // Add star button
    const btnContainer = node.querySelector('.view').parentElement;
    const starBtn = document.createElement('button');
    starBtn.className = 'star-btn';
    starBtn.textContent = userFavorites.some(f => f.id === p.id) ? '★' : '☆';
    starBtn.style.background = 'none';
    starBtn.style.border = 'none';
    starBtn.style.color = userFavorites.some(f => f.id === p.id) ? '#fbbf24' : '#d1d5db';
    starBtn.style.cursor = 'pointer';
    starBtn.style.fontSize = '18px';
    starBtn.style.padding = '8px';
    starBtn.style.marginRight = '8px';
    starBtn.dataset.placeId = p.id;
    starBtn.addEventListener('click', (e) => {
      e.preventDefault();
      toggleStar(p.id);
    });
    btnContainer.insertBefore(starBtn, node.querySelector('.view'));
    
    node.querySelector('.view').addEventListener('click', () => showDetail(p));
    container.appendChild(node);
  });
}


function showDetail(place) {
  const modal = el('#detail-modal');
  const container = el('#detail-content');
  container.innerHTML = '';
  
  const h = document.createElement('h2');
  h.textContent = place.name;
  
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = `${place.category} • ${renderStars(place.avgRating)}`;
  
  const address = document.createElement('p');
  address.style.fontSize = '13px';
  address.style.color = '#d1d5db';
  address.style.marginBottom = '8px';
  address.textContent = `📍 ${place.address || 'Address not available'}`;
  if (place.location_verified === false) {
    const unverified = document.createElement('span');
    unverified.className = 'detail-unverified';
    unverified.textContent = '  ⚠️ location not yet verified';
    address.appendChild(unverified);
  }
  
  const desc = document.createElement('p');
  desc.textContent = place.description || '';
  
  const website = document.createElement('p');
  website.style.marginTop = '8px';
  fillWebsite(website, place.website, '🔗 Website: ');

  const hoursBlock = document.createElement('div');
  hoursBlock.style.marginTop = '8px';
  hoursBlock.innerHTML = '<h3>Hours</h3>';
  const hoursList = document.createElement('ul');
  hoursList.style.paddingLeft = '18px';

  if (place.hours_text) {
    formatOsmHours(place.hours_text).forEach(line => {
      const li = document.createElement('li');
      li.style.fontSize = '13px';
      li.textContent = line;
      hoursList.appendChild(li);
    });
    const src = document.createElement('li');
    src.className = 'data-source';
    src.textContent = place.hours_source === 'openstreetmap' ? 'Hours from OpenStreetMap — may change; check with the venue' : 'Hours may change; check with the venue';
    hoursList.appendChild(src);
  } else if (place.hours) {
    Object.entries(place.hours).forEach(([day, range]) => {
      const li = document.createElement('li');
      li.style.fontSize = '13px';
      li.textContent = `${day.slice(0, 1).toUpperCase()}${day.slice(1)}: ${range}`;
      hoursList.appendChild(li);
    });
  } else {
    const li = document.createElement('li');
    li.style.fontSize = '13px';
    li.textContent = 'Hours not available';
    hoursList.appendChild(li);
  }

  hoursBlock.appendChild(hoursList);

  const reviews = document.createElement('div');
  reviews.innerHTML = '<h3>Reviews</h3>';
  (place.reviews || []).forEach(r => {
    reviews.appendChild(reviewItem(r));
  });

  const form = document.createElement('form');
  form.className = 'review-form';
  form.innerHTML = `<h3>Add a review</h3><select name="rating"><option value="5">5</option><option value="4">4</option><option value="3">3</option><option value="2">2</option><option value="1">1</option></select><textarea name="text" placeholder="Write about your experience"></textarea><div><button type="submit">Submit review</button> <button type="button" id="close-detail">Close</button></div>`;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = getToken();
    if (!token) { alert('You must be logged in to post a review.'); openAuth('login'); return; }
    const data = new FormData(form);
    const body = { rating: Number(data.get('rating')), text: data.get('text') }; // author = your account name (set by the server)
    const res = await authFetch(api(`/places/${place.id}/reviews`), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) return alert('Error posting review');
    const updated = await fetch(api(`/places/${place.id}`)).then(r => r.json());
    place.reviews = updated.reviews;
    place.avgRating = updated.avgRating;
    showDetail(place);
  });

  container.appendChild(h);
  container.appendChild(meta);
  container.appendChild(address);
  container.appendChild(desc);
  container.appendChild(website);
  if (place.phone) {
    const phone = document.createElement('p');
    phone.style.margin = '4px 0';
    phone.append('📞 ');
    const tel = document.createElement('a');
    tel.href = 'tel:' + String(place.phone).replace(/[^+\d]/g, '');
    tel.textContent = formatPhone(place.phone);
    phone.append(tel);
    container.appendChild(phone);
  }
  if (place.closed) {
    const closed = document.createElement('p');
    closed.className = 'detail-closed';
    closed.textContent = '⛔ Permanently closed (reported by Overture Maps)';
    container.insertBefore(closed, container.children[1] || null);
  }
  container.appendChild(hoursBlock);
  container.appendChild(reviews);
  container.appendChild(form);
  container.appendChild(dataCredit(place));

  modal.classList.remove('hidden');
  el('#close-detail').addEventListener('click', () => modal.classList.add('hidden'));
  modal.addEventListener('click', (ev) => { if (ev.target === modal) modal.classList.add('hidden'); });
}

function showNearby() {
  const distKm = Number(el('#distance-range').value);
  el('#distance-text').textContent = `${distKm} km`;
  
  let nearby;
  
  if (selectedCity) {
    // City selected: show ALL venues from that city (no distance filter)
    nearby = allPlaces.filter(p => p.city === selectedCity).sort((a, b) => {
      const dA = getDistance(userLocation.lat, userLocation.lon, a.lat || 0, a.lon || 0);
      const dB = getDistance(userLocation.lat, userLocation.lon, b.lat || 0, b.lon || 0);
      return dA - dB;
    });
  } else if (userLocation) {
    // GPS location used: apply distance filter
    nearby = allPlaces.filter(p => {
      const d = getDistance(userLocation.lat, userLocation.lon, p.lat || 0, p.lon || 0);
      return d <= distKm;
    });
  } else {
    el('#nearby-places').innerHTML = '<p style="text-align:center;color:#9ca3af">Select a city or enter your location to see nearby places</p>';
    return;
  }
  
  renderPlaces(nearby, 'nearby-places');
}

function updateProfile() {
  const username = getUsername();
  const content = el('#profile-content');
  if (!username) {
    content.innerHTML = '<p>Log in to see your profile.</p>';
    return;
  }
  content.innerHTML = `
    <div style="display:flex;align-items:center;gap:14px;margin-bottom:18px">
      <div class="profile-avatar">${escHtml(username[0]).toUpperCase()}</div>
      <div>
        <div style="font-size:18px;font-weight:700;color:var(--neon-yellow)">@${escHtml(username)}</div>
        <div id="profile-post-count" style="font-size:13px;color:var(--muted)">Loading posts…</div>
      </div>
    </div>
    <button id="logout-profile-btn" style="width:100%;margin-bottom:20px">Logout</button>
    <h3 style="margin:0 0 12px;color:var(--neon-cyan);font-size:16px">My Gallery</h3>
    <div id="profile-gallery" class="profile-gallery"><p style="color:var(--muted);font-size:13px">Loading…</p></div>
  `;
  el('#logout-profile-btn').addEventListener('click', () => {
    setToken(null);
    userFavorites = [];
    updateAuthUI();
    updateProfile();
    switchTab('media');
  });
  loadGallery(username);
}

async function loadGallery(username) {
  const grid = el('#profile-gallery');
  const countEl = el('#profile-post-count');
  if (!grid) return;
  try {
    const res = await authFetch(api(`/media/user/${encodeURIComponent(username)}`));
    if (!res.ok) { grid.innerHTML = '<p style="color:#ef4444;font-size:13px">Could not load gallery</p>'; return; }
    const posts = await res.json();
    if (countEl) countEl.textContent = `${posts.length} post${posts.length !== 1 ? 's' : ''}`;
    if (!posts.length) {
      grid.innerHTML = '<p style="color:var(--muted);font-size:13px">No posts yet — share your first night out! 📸</p>';
      return;
    }
    grid.innerHTML = '';
    posts.forEach(post => {
      const thumb = document.createElement('div');
      thumb.className = 'gallery-thumb';
      thumb.innerHTML = `
        <img src="${escHtml(post.image_url)}" alt="post" loading="lazy" />
        <div class="gallery-thumb-overlay">
          <span>❤️ ${post.likeCount}</span>
          <span>💬 ${post.commentCount}</span>
        </div>
      `;
      thumb.addEventListener('click', () => openPostModal(post.id));
      grid.appendChild(thumb);
    });
  } catch(e) {
    if (grid) grid.innerHTML = '<p style="color:#ef4444;font-size:13px">Error loading gallery</p>';
  }
}

function updateMyReviews() {
  const token = getToken();
  const container = el('#my-reviews');
  
  if (!token) {
    container.innerHTML = '<p style="text-align:center;color:#9ca3af">Log in to see your reviews</p>';
    return;
  }

  const username = getUsername();
  userReviews = [];
  allPlaces.forEach(place => {
    (place.reviews || []).forEach(review => {
      if (review.author === username) {
        userReviews.push({ ...review, placeName: place.name, placeAddress: place.address, place_id: place.id });
      }
    });
  });

  container.innerHTML = '';
  if (userReviews.length === 0) {
    container.innerHTML = '<p style="text-align:center;color:#9ca3af">You haven\'t posted any reviews yet</p>';
    return;
  }

  const tpl = el('#review-item-tpl');
  userReviews.forEach(r => {
    const node = tpl.content.firstElementChild.cloneNode(true);
    node.querySelector('.place-name').textContent = r.placeAddress ? `${r.placeName} | ${r.placeAddress}` : r.placeName;
    node.querySelector('.rating').innerHTML = '★'.repeat(r.rating) + '☆'.repeat(5 - r.rating);
    node.querySelector('.text').textContent = r.text || '';
    node.querySelector('.date').textContent = new Date(r.created_at).toLocaleDateString();
    container.appendChild(node);
  });
}

async function updateFavorites() {
  const token = getToken();
  const container = el('#favorites-list');
  
  if (!token) {
    container.innerHTML = '<p style="text-align:center;color:#9ca3af">Log in to see your favorites</p>';
    return;
  }

  try {
    const res = await authFetch(api('/favorites'));
    if (!res.ok) {
      container.innerHTML = '<p style="text-align:center;color:#9ca3af">Error loading favorites</p>';
      return;
    }
    
    const favorites = await res.json();
    container.innerHTML = '';
    
    if (favorites.length === 0) {
      container.innerHTML = '<p style="text-align:center;color:#9ca3af">No favorites yet. Star your favorite places!</p>';
      return;
    }

    favorites.forEach(fav => {
      const article = document.createElement('article');
      article.className = 'place favorite-card';
      article.innerHTML = `
        <div class="favorite-header">
          <h3 class="name" style="flex: 1">${escHtml(fav.address ? `${fav.name} | ${fav.address}` : fav.name)}</h3>
          <button class="unstar-btn" data-place-id="${fav.id}" style="background:none;border:none;color:#ef4444;cursor:pointer;font-size:16px;padding:0;">✕</button>
        </div>
        <div class="category" style="color:#9ca3af;font-size:13px">${escHtml(fav.category)}</div>
        <div class="rating">${fav.avgRating ? `${fav.avgRating} / 5` : 'No ratings'}</div>
        <div class="description">${escHtml(fav.description)}</div>
        <div style="margin-top:8px;display:flex;align-items:center;gap:8px;">
          <label for="rank-${fav.id}" style="font-size:12px;color:#d1d5db;">Rank:</label>
          <input type="number" id="rank-${fav.id}" class="rank-input" data-place-id="${fav.id}" value="${fav.rank}" min="1" max="999" style="width:60px;padding:4px;border:1px solid #4b5563;border-radius:4px;background:#1e293b;color:#e2e8f0;">
        </div>
        <div class="reviews" style="margin-top:8px;font-size:12px"></div>
      `;
      
      const rcont = article.querySelector('.reviews');
      (fav.reviews || []).forEach(r => {
        rcont.appendChild(reviewItem(r));
      });
      if (!fav.reviews || fav.reviews.length === 0) rcont.textContent = 'No reviews yet';
      
      article.querySelector('.unstar-btn').addEventListener('click', () => toggleStar(fav.id));
      article.querySelector('.rank-input').addEventListener('change', (e) => updateRank(fav.id, Number(e.target.value)));
      
      container.appendChild(article);
    });
  } catch(e) {
    console.error(e);
    container.innerHTML = '<p style="text-align:center;color:#9ca3af">Error loading favorites</p>';
  }
}

async function toggleStar(placeId) {
  const token = getToken();
  if (!token) {
    alert('You must be logged in to add favorites');
    return;
  }
  
  try {
    // Check if already favorited
    const favRes = await authFetch(api('/favorites'));
    if (!favRes.ok) {
      alert('Error loading favorites');
      return;
    }
    const favorites = await favRes.json();
    const isFavorited = favorites.some(f => f.id === placeId);
    
    if (isFavorited) {
      // Remove from favorites
      const res = await authFetch(api(`/favorites/${placeId}`), { method: 'DELETE' });
      if (!res.ok) {
        const j = await res.json();
        console.error('Delete error:', j);
        alert(j.error || 'Error removing from favorites');
        return;
      }
    } else {
      // Add to favorites
      const res = await authFetch(api(`/favorites/${placeId}`), { 
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rank: favorites.length + 1 })
      });
      if (!res.ok) {
        const j = await res.json();
        console.error('Post error:', j);
        alert(j.error || 'Error adding to favorites');
        return;
      }
    }
    
    // Reload favorites from server
    const updatedRes = await authFetch(api('/favorites'));
    if (updatedRes.ok) {
      userFavorites = await updatedRes.json();
    }
    
    // Update the UI
    if (el(`#tab-favorites`).classList.contains('active')) {
      updateFavorites();
    }
  } catch(e) {
    console.error('toggleStar error:', e);
    alert('Error updating favorites: ' + e.message);
  }
}

async function updateRank(placeId, newRank) {
  const token = getToken();
  if (!token) return;
  
  try {
    const res = await authFetch(api(`/favorites/${placeId}/rank`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rank: newRank })
    });
    if (!res.ok) {
      const j = await res.json();
      alert(j.error || 'Error');
      return;
    }
    updateFavorites(); // Refresh the list to show new order
  } catch(e) {
    console.error(e);
    alert('Error updating rank');
  }
}

function switchTab(tabName) {
  els('.tab-content').forEach(t => t.classList.remove('active'));
  el(`#tab-${tabName}`).classList.add('active');
  els('.tab-button').forEach(b => b.classList.remove('active'));
  el(`[data-tab="${tabName}"]`).classList.add('active');

  if (tabName === 'media') loadMediaFeed();
  if (tabName === 'nearby') showNearby();
  if (tabName === 'map' && window.showMap) window.showMap(); // defined in map.js (ES module)
  if (tabName === 'reviews') updateMyReviews();
  if (tabName === 'profile') updateProfile();
  if (tabName === 'favorites') updateFavorites();
}

// Auth modal has three steps: 'login', 'register' (email + password) and 'username' (finish sign-up).
const AUTH_STEPS = {
  login:    { form: '#login-form',    title: 'Log in',             subtitle: 'Welcome back. Use your email and password.' },
  register: { form: '#register-form', title: 'Create your account', subtitle: 'Step 1 of 2: your email and a password.' },
  username: { form: '#username-form', title: 'Pick a username',     subtitle: 'Step 2 of 2: almost done!' },
};

function authMessage(text, ok = false) {
  const m = el('#auth-msg');
  m.textContent = text || '';
  m.classList.toggle('ok', ok);
}

function openAuth(mode) {
  const step = AUTH_STEPS[mode] || AUTH_STEPS.login;
  el('#auth-modal').classList.remove('hidden');
  el('#auth-modal').dataset.mode = mode;
  for (const [name, s] of Object.entries(AUTH_STEPS)) el(s.form).classList.toggle('hidden', name !== mode);
  el('#auth-title').textContent = step.title;
  el('#auth-subtitle').textContent = step.subtitle;
  el('#auth-close').style.display = mode === 'username' ? 'none' : ''; // finish sign-up before closing
  authMessage('');
  const first = el(`${step.form} input`);
  if (first) setTimeout(() => first.focus(), 50);
}

// After log in / sign-up: store the token and load the user's data.
async function completeLogin(token) {
  setToken(token);
  updateAuthUI();
  if (!getUsername()) return; // favorites load once sign-up is finished
  try {
    const favRes = await authFetch(api('/favorites'));
    if (favRes.ok) userFavorites = await favRes.json();
  } catch (e) { console.error('Error loading favorites:', e); }
}

function updateAuthUI() {
  const t = getToken();
  const menuBadge = el('#menu-user-badge');
  if (t) {
    el('#login-btn').style.display = 'none';
    el('#register-btn').style.display = 'none';
    el('#logout-btn').style.display = 'block';
    el('#settings-btn').style.display = 'block';
    const username = getUsername();
    menuBadge.textContent = username ? '👤 ' + username : '👤 Finish signing up';
    menuBadge.style.display = 'block';
  } else {
    el('#login-btn').style.display = 'block';
    el('#register-btn').style.display = 'block';
    el('#logout-btn').style.display = 'none';
    el('#settings-btn').style.display = 'none';
    menuBadge.textContent = '';
    menuBadge.style.display = 'none';
  }
}

async function loadSettings() {
  const res = await authFetch(api('/settings'));
  if (!res.ok) return;
  const data = await res.json();
  el('#settings-email').textContent = data.email || 'Not set';
  el('#settings-username').textContent = data.username || 'Not set';
  el('#settings-joined').textContent = new Date(data.created_at).toLocaleDateString();
  el('#new-username').value = data.username || '';
}

function openSettings() {
  loadSettings();
  el('#settings-modal').classList.remove('hidden');
}

document.addEventListener('DOMContentLoaded', async () => {
  // Age gate
  const ageGate = el('#age-gate');
  const agreed = localStorage.getItem('vybe_age_ok');
  ageGate.style.display = agreed ? 'none' : 'flex'; // .modal is visible by default, so hide it for returning users
  el('#age-yes').addEventListener('click', () => { localStorage.setItem('vybe_age_ok', '1'); ageGate.style.display = 'none'; });
  el('#age-no').addEventListener('click', () => { alert('This site is for 18+ users.'); window.location.href = 'about:blank'; });

  // Load places
  await fetchPlaces();
  
  // Load favorites if user is logged in
  const token = getToken();
  if (token) {
    try {
      const favRes = await authFetch(api('/favorites'));
      if (favRes.ok) {
        userFavorites = await favRes.json();
      }
    } catch(e) { console.error('Error loading favorites:', e); }
  }
  
  // Tab navigation
  els('.tab-button').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // City selector
  el('#city-select').addEventListener('change', (e) => {
    selectedCity = e.target.value || null;
    if (selectedCity && cityCenters[selectedCity]) {
      const center = cityCenters[selectedCity];
      userLocation = { lat: center.lat, lon: center.lon };
      el('#location-input').value = `${center.lat.toFixed(4)}, ${center.lon.toFixed(4)}`;
    }
    showNearby();
  });

  // Geolocation
  el('#location-btn').addEventListener('click', () => {
    const input = el('#location-input').value;
    if (input) {
      const parts = input.split(',').map(s => parseFloat(s.trim()));
      if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
        userLocation = { lat: parts[0], lon: parts[1] };
        selectedCity = null;
        el('#city-select').value = '';
        showNearby();
        return;
      }
    }
    
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(pos => {
        userLocation = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        el('#location-input').value = `${userLocation.lat.toFixed(4)}, ${userLocation.lon.toFixed(4)}`;
        selectedCity = null;
        el('#city-select').value = '';
        showNearby();
      }, err => alert('Could not get location: ' + err.message));
    } else {
      alert('Geolocation not supported');
    }
  });

  el('#distance-range').addEventListener('input', showNearby);

  // Header search
  async function runHeaderSearch() {
    const q = el('#header-search-input').value.trim();
    const c = el('#header-category').value;
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (c) params.set('category', c);
    const res = await fetch(api('/places?' + params.toString()));
    const results = await res.json();
    switchTab('search');         // show the search-results section
    renderPlaces(results, 'search-places');
  }
  el('#header-search-input').addEventListener('keypress', (e) => { if (e.key === 'Enter') runHeaderSearch(); });
  el('#header-category').addEventListener('change', () => {
    if (el('#header-search-input').value.trim()) runHeaderSearch();
  });

  // Hamburger menu toggle
  const hamburgerMenu = el('#hamburger-menu');
  el('#hamburger-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    const open = hamburgerMenu.classList.toggle('hidden');
    el('#hamburger-btn').setAttribute('aria-expanded', String(!open));
  });
  document.addEventListener('click', (e) => {
    if (!hamburgerMenu.classList.contains('hidden') && !hamburgerMenu.contains(e.target)) {
      hamburgerMenu.classList.add('hidden');
      el('#hamburger-btn').setAttribute('aria-expanded', 'false');
    }
  });

  // Auth UI
  const authModal = el('#auth-modal');
  const resetModal = el('#reset-modal');

  function closeHamburger() {
    hamburgerMenu.classList.add('hidden');
    el('#hamburger-btn').setAttribute('aria-expanded', 'false');
  }

  el('#login-btn').addEventListener('click', () => { closeHamburger(); openAuth('login'); });
  el('#register-btn').addEventListener('click', () => { closeHamburger(); openAuth('register'); });
  el('#settings-btn').addEventListener('click', () => { closeHamburger(); openSettings(); });
  el('#logout-btn').addEventListener('click', () => { 
    setToken(null); 
    userFavorites = [];
    closeHamburger();
    updateAuthUI(); 
  });
  el('#auth-close').addEventListener('click', () => authModal.classList.add('hidden'));
  el('#reset-close').addEventListener('click', () => resetModal.classList.add('hidden'));
  els('[data-auth-mode]').forEach(a => a.addEventListener('click', (e) => { e.preventDefault(); openAuth(a.dataset.authMode); }));

  // POST JSON and show the server's error in the modal. Returns the parsed body, or null on failure.
  async function submitAuth(form, url, body, useToken = false) {
    const btn = el('button[type=submit]', form);
    btn.disabled = true;
    authMessage('');
    try {
      const res = await (useToken ? authFetch : fetch)(api(url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { authMessage(j.error || 'Something went wrong. Please try again.'); return null; }
      return j;
    } catch (err) {
      console.error(err);
      authMessage("Can't reach the server. Check your connection and try again.");
      return null;
    } finally {
      btn.disabled = false;
    }
  }

  el('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = new FormData(e.target);
    const email = String(data.get('email') || '').trim();
    const password = data.get('password') || '';
    if (!email || !password) return authMessage('Enter your email and password.');
    const j = await submitAuth(e.target, '/login', { email, password });
    if (!j) return;
    e.target.reset();
    await completeLogin(j.token);
    if (j.needsUsername) return openAuth('username');
    authModal.classList.add('hidden');
  });

  el('#register-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = new FormData(e.target);
    const email = String(data.get('email') || '').trim();
    const password = data.get('password') || '';
    const confirmPassword = data.get('confirmPassword') || '';
    if (!/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(email)) return authMessage('Enter a valid email address.');
    if (password.length < 8) return authMessage('Password must be at least 8 characters.');
    if (password !== confirmPassword) return authMessage("Passwords don't match.");
    const j = await submitAuth(e.target, '/register', { email, password, confirmPassword });
    if (!j) return;
    e.target.reset();
    await completeLogin(j.token);   // logged in right away
    openAuth('username');          // step 2
  });

  el('#username-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = String(new FormData(e.target).get('username') || '').trim();
    if (!/^[A-Za-z0-9_.]{3,30}$/.test(username)) return authMessage('Username must be 3-30 characters: letters, numbers, _ and .');
    const j = await submitAuth(e.target, '/account/username', { username }, true);
    if (!j) return;
    e.target.reset();
    await completeLogin(j.token);
    authModal.classList.add('hidden');
    alert(`Welcome to VYBE, ${j.user.username}! You're logged in.`);
  });

  el('#forgot-password-link').addEventListener('click', (e) => { e.preventDefault(); authModal.classList.add('hidden'); resetModal.classList.remove('hidden'); });
  el('#reset-request-form').addEventListener('submit', async (e) => { e.preventDefault(); const data = new FormData(e.target); const email = data.get('email'); const res = await fetch(api('/request-password-reset'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) }); const j = await res.json(); alert(j.message || j.error || 'Requested'); });
  el('#reset-perform-form').addEventListener('submit', async (e) => { e.preventDefault(); const data = new FormData(e.target); const token = data.get('token'); const newPassword = data.get('newPassword'); const res = await fetch(api('/reset-password'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, newPassword }) }); const j = await res.json(); if (!res.ok) return alert(j.error || 'Error'); alert(j.message || 'Password reset'); resetModal.classList.add('hidden'); });

  // Settings
  const settingsModal = el('#settings-modal');
  el('#settings-close').addEventListener('click', () => settingsModal.classList.add('hidden'));
  
  el('#change-username-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const newUsername = el('#new-username').value;
    const res = await authFetch(api('/settings/change-username'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ newUsername }) });
    const j = await res.json();
    if (!res.ok) return alert(j.error || 'Error');
    setToken(j.token);
    alert('Username updated!');
    updateAuthUI();
    loadSettings();
  });

  el('#change-password-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const currentPassword = el('#current-password').value;
    const newPassword = el('#new-password').value;
    const confirmPassword = el('#confirm-password').value;
    const res = await authFetch(api('/settings/change-password'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword, newPassword, confirmPassword }) });
    const j = await res.json();
    if (!res.ok) return alert(j.error || 'Error');
    alert('Password updated successfully!');
    el('#change-password-form').reset();
  });

  settingsModal.addEventListener('click', (ev) => { if (ev.target === settingsModal) settingsModal.classList.add('hidden'); });

  updateAuthUI();
  // Someone who signed up but closed the app before picking a username finishes that first.
  if (getToken() && !getUsername()) openAuth('username');
  switchTab('media');
});

// ─────────────────────────────────────────────────────────────────────────────
// MEDIA / FEED
// ─────────────────────────────────────────────────────────────────────────────

let currentPostId = null;   // tracks which post the comment modal is open for
let pendingTags  = [];       // tagged usernames for compose

function escHtml(str) {
  return String(str ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// Only http(s) URLs may become links (blocks javascript:, data: etc.).
function safeUrl(url) {
  try {
    const u = new URL(String(url), window.location.origin);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}

// "🔗 <a>url</a>" built with DOM APIs so venue data can't inject markup.
function fillWebsite(el, url, label = '🔗 ') {
  el.textContent = '';
  const href = safeUrl(url);
  if (!href) { el.textContent = '🔗 Website not available'; return el; }
  el.append(label);
  const a = document.createElement('a');
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = url;
  el.append(a);
  return el;
}

// OpenStreetMap opening_hours ("Mo-Th 16:00-02:00; Fr,Sa 16:00-03:00") → readable lines.
function formatOsmHours(text) {
  const DAYS = { Mo: 'Mon', Tu: 'Tue', We: 'Wed', Th: 'Thu', Fr: 'Fri', Sa: 'Sat', Su: 'Sun', PH: 'Holidays' };
  if (String(text).trim() === '24/7') return ['Open 24 hours, every day'];
  return String(text)
    .split(/;\s*|(?<=\d|\boff|")\s*,\s*(?=(?:Mo|Tu|We|Th|Fr|Sa|Su|PH)\b)|\s*\|\|\s*/)
    .map(part => part.trim()).filter(Boolean)
    .map(part => part
      .replace(/\b(Mo|Tu|We|Th|Fr|Sa|Su|PH)\b/g, d => DAYS[d])
      .replace(/\boff\b/g, 'closed')
      .replace(/\b(2[4-9]):(\d\d)\b/g, (m, h, mm) => `${String(h - 24).padStart(2, '0')}:${mm}`) // 25:00 → 01:00 (next day)
      .replace(/"([^"]*)"/g, '($1)')
      .replace(/,(?=\S)/g, ', '));
}

// "+18039318852" → "(803) 931-8852"; other formats are shown as given.
function formatPhone(p) {
  const d = String(p).replace(/\D/g, '');
  const us = d.length === 11 && d[0] === '1' ? d.slice(1) : d.length === 10 ? d : null;
  return us ? `(${us.slice(0, 3)}) ${us.slice(3, 6)}-${us.slice(6)}` : String(p);
}

// Credit line for venue data (required by the OpenStreetMap ODbL and Overture licenses). Every pin was
// checked against OpenStreetMap; Overture is credited when the venue is linked to an Overture place.
function dataCredit(place) {
  const p = document.createElement('p');
  p.className = 'data-source data-credit';
  const link = (href, text) => { const a = document.createElement('a'); a.href = href; a.target = '_blank'; a.rel = 'noopener'; a.textContent = text; return a; };
  p.append('Venue data: ');
  if (place.overture_id || place.location_source === 'overture') {
    p.append(link('https://docs.overturemaps.org/attribution/', 'Overture Maps Foundation'), ' · ');
  }
  p.append(link('https://www.openstreetmap.org/copyright', '© OpenStreetMap contributors'), ' · ');
  p.append(link('https://github.com/amdrewd/vybe/blob/main/NOTICE.md', 'licenses'));
  return p;
}

// One review, rendered with textContent (review author/text are user input).
function reviewItem(r) {
  const d = document.createElement('div');
  d.className = 'review-item';
  const who = document.createElement('strong');
  who.textContent = r.author;
  const body = document.createElement('div');
  body.textContent = r.text || '';
  const stars = Math.max(0, Math.min(5, Math.round(Number(r.rating) || 0)));
  d.append(who, ` — ${'★'.repeat(stars)}`, body);
  return d;
}

async function loadMediaFeed() {
  const container = el('#media-feed');
  if (!container) return;

  if (!getToken()) {
    container.innerHTML = `
      <div class="feed-login-gate">
        <div style="font-size:48px;margin-bottom:12px">📸</div>
        <h3 style="margin:0 0 8px;color:var(--neon-pink)">Log in to see the feed</h3>
        <p style="color:var(--muted);margin:0 0 16px;font-size:14px">Create an account or sign in to browse and post photos.</p>
        <div style="display:flex;gap:10px;justify-content:center">
          <button data-auth="login">Log In</button>
          <button data-auth="register" style="background:linear-gradient(135deg,var(--neon-purple),var(--neon-cyan))">Register</button>
        </div>
      </div>`;
    // Handlers attached here, not via onclick="" attributes, which the Content-Security-Policy blocks.
    container.querySelectorAll('[data-auth]').forEach(btn => btn.addEventListener('click', () => openAuth(btn.dataset.auth)));
    return;
  }

  container.innerHTML = '<p style="text-align:center;color:#9ca3af;padding:32px">Loading…</p>';
  try {
    const res = await authFetch(api('/media'));
    if (res.status === 401) { loadMediaFeed(); return; } // token expired — re-show gate next call
    const posts = await res.json();
    if (!posts.length) {
      container.innerHTML = '<p style="text-align:center;color:#9ca3af;padding:32px">No posts yet — be the first to share your night! 🎉</p>';
      return;
    }
    container.innerHTML = '';
    posts.forEach(p => container.appendChild(buildPostCard(p)));
  } catch(e) {
    container.innerHTML = '<p style="text-align:center;color:#ef4444;padding:32px">Could not load feed</p>';
  }
}

function buildPostCard(post) {
  const me = getUsername();
  const liked = me && (post.likes || []).includes(me);
  const card = document.createElement('article');
  card.className = 'media-card';
  card.dataset.postId = post.id;

  const tags = (post.tagged_users || []).map(u => `<span class="media-tag">@${escHtml(u)}</span>`).join(' ');
  const venue = post.place_name
    ? `<span class="media-venue">📍 ${escHtml(post.place_name)}${post.place_city ? `, ${escHtml(post.place_city)}` : ''}</span>`
    : '';

  card.innerHTML = `
    <div class="media-card-header">
      <div class="media-avatar">${escHtml((post.author||'?')[0]).toUpperCase()}</div>
      <div class="media-meta">
        <strong class="media-author">@${escHtml(post.author)}</strong>
        <span class="media-time">${timeAgo(post.created_at)}</span>
      </div>
      ${me === post.author ? `<button class="media-delete-btn" data-id="${post.id}" title="Delete post">🗑️</button>` : ''}
    </div>
    <img class="media-img" src="${escHtml(post.image_url)}" alt="post photo" loading="lazy" />
    <div class="media-body">
      ${venue}
      ${tags ? `<div class="media-tags">${tags}</div>` : ''}
      ${post.caption ? `<p class="media-caption"><strong>@${escHtml(post.author)}</strong> ${escHtml(post.caption)}</p>` : ''}
      <div class="media-actions">
        <button class="media-like-btn ${liked ? 'liked' : ''}" data-id="${post.id}">
          ${liked ? '❤️' : '🤍'} <span class="like-count">${post.likeCount || 0}</span>
        </button>
        <button class="media-comment-btn" data-id="${post.id}">
          💬 <span>${post.commentCount || 0}</span>
        </button>
      </div>
    </div>
  `;

  // Like
  card.querySelector('.media-like-btn').addEventListener('click', async () => {
    if (!getToken()) { alert('Log in to like posts'); return; }
    const r = await authFetch(api(`/media/${post.id}/like`), { method: 'POST' });
    if (!r.ok) return;
    const d = await r.json();
    const btn = card.querySelector('.media-like-btn');
    btn.classList.toggle('liked', d.liked);
    btn.innerHTML = `${d.liked ? '❤️' : '🤍'} <span class="like-count">${d.likeCount}</span>`;
  });

  // Open comments
  card.querySelector('.media-comment-btn').addEventListener('click', () => openPostModal(post.id));

  // Delete
  const delBtn = card.querySelector('.media-delete-btn');
  if (delBtn) delBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!confirm('Delete this post?')) return;
    const r = await authFetch(api(`/media/${post.id}`), { method: 'DELETE' });
    if (r.ok) { card.remove(); } else { alert('Error deleting post'); }
  });

  return card;
}

async function openPostModal(postId) {
  currentPostId = postId;
  const modal = el('#post-modal');
  const body  = el('#post-detail-body');
  const commentsList = el('#post-comments-list');
  modal.classList.remove('hidden');

  // Re-fetch full post
  try {
    const res = await authFetch(api('/media'));
    if (!res.ok) return;
    const posts = await res.json();
    const post = posts.find(p => p.id === postId);
    if (!post) return;

    const venue = post.place_name
      ? `<div class="media-venue" style="margin-bottom:8px">📍 ${escHtml(post.place_name)}${post.place_city ? `, ${escHtml(post.place_city)}` : ''}</div>`
      : '';
    const tags = (post.tagged_users||[]).map(u => `<span class="media-tag">@${escHtml(u)}</span>`).join(' ');
    body.innerHTML = `
      <div class="media-card-header" style="margin-bottom:10px">
        <div class="media-avatar">${escHtml((post.author||'?')[0]).toUpperCase()}</div>
        <div class="media-meta"><strong>@${escHtml(post.author)}</strong></div>
      </div>
      <img src="${escHtml(post.image_url)}" style="width:100%;border-radius:10px;max-height:320px;object-fit:cover" />
      ${venue}
      ${tags ? `<div class="media-tags" style="margin-top:6px">${tags}</div>` : ''}
      ${post.caption ? `<p class="media-caption" style="margin-top:8px"><strong>@${escHtml(post.author)}</strong> ${escHtml(post.caption)}</p>` : ''}
    `;

    // Render comments
    commentsList.innerHTML = '';
    (post.comments || []).forEach(c => {
      const d = document.createElement('div');
      d.className = 'post-comment';
      d.innerHTML = `<strong>@${escHtml(c.author)}</strong> ${escHtml(c.text)} <small style="color:#6b7280">${timeAgo(c.created_at)}</small>`;
      commentsList.appendChild(d);
    });
    if (!post.comments || !post.comments.length) {
      commentsList.innerHTML = '<p style="color:#6b7280;font-size:13px;margin:0">No comments yet</p>';
    }
  } catch(e) { body.innerHTML = '<p style="color:#ef4444">Could not load post</p>'; }
}

function timeAgo(isoString) {
  const diff = Math.floor((Date.now() - new Date(isoString)) / 1000);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff/60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff/3600)}h ago`;
  return `${Math.floor(diff/86400)}d ago`;
}

// ── Compose ───────────────────────────────────────────────────────────────────

function openCompose() {
  if (!getToken()) { alert('Log in to post'); openAuth('login'); return; }
  pendingTags = [];
  el('#tagged-chips').innerHTML = '';
  el('#post-caption').value = '';
  el('#post-image').value = '';
  el('#image-preview').style.display = 'none';
  el('#image-placeholder').style.display = 'flex';
  el('#tag-search').value = '';
  el('#tag-suggestions').innerHTML = '';
  populatePlaceSelect();
  el('#compose-modal').classList.remove('hidden');
}

async function populatePlaceSelect() {
  const sel = el('#post-place');
  if (sel.options.length > 1) return; // already populated
  try {
    const res = await fetch(api('/places'));
    const places = await res.json();
    places.forEach(p => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = `${p.name} — ${p.city}`;
      sel.appendChild(opt);
    });
  } catch(_) {}
}

async function submitPost() {
  const imageFile = el('#post-image').files[0];
  if (!imageFile) { alert('Please choose a photo first'); return; }
  const caption  = el('#post-caption').value.trim();
  const placeId  = el('#post-place').value;

  const fd = new FormData();
  fd.append('image', imageFile);
  if (caption) fd.append('caption', caption);
  if (placeId) fd.append('place_id', placeId);
  if (pendingTags.length) fd.append('tagged_users', JSON.stringify(pendingTags));

  const btn = el('#submit-post-btn');
  btn.disabled = true;
  btn.textContent = 'Uploading…';

  try {
    const res = await authFetch(api('/media'), { method: 'POST', body: fd });
    if (!res.ok) { const j = await res.json(); throw new Error(j.error || 'Upload failed'); }
    el('#compose-modal').classList.add('hidden');
    switchTab('media');
  } catch(e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Share Post';
  }
}

// ── Tag autocomplete ──────────────────────────────────────────────────────────

function addTag(username) {
  if (!pendingTags.includes(username)) {
    pendingTags.push(username);
    renderTagChips();
  }
  el('#tag-search').value = '';
  el('#tag-suggestions').innerHTML = '';
}

function renderTagChips() {
  const chips = el('#tagged-chips');
  chips.innerHTML = '';
  pendingTags.forEach(u => {
    const chip = document.createElement('span');
    chip.className = 'tag-chip';
    chip.textContent = `@${u}`;
    const x = document.createElement('button');
    x.type = 'button';
    x.textContent = '×';
    x.className = 'tag-chip-remove';
    x.addEventListener('click', () => { pendingTags = pendingTags.filter(t => t !== u); renderTagChips(); });
    chip.appendChild(x);
    chips.appendChild(chip);
  });
}

// ── Wire up all media events on DOMContentLoaded ──────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  // Open compose
  const newPostBtn = el('#new-post-btn');
  if (newPostBtn) newPostBtn.addEventListener('click', openCompose);

  // Image picker
  const dropZone = el('#image-drop-zone');
  if (dropZone) {
    dropZone.addEventListener('click', () => el('#post-image').click());
    dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('drag-over'); });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
    dropZone.addEventListener('drop', e => {
      e.preventDefault();
      dropZone.classList.remove('drag-over');
      const file = e.dataTransfer.files[0];
      if (file) previewImage(file);
    });
  }

  const postImageInput = el('#post-image');
  if (postImageInput) {
    postImageInput.addEventListener('change', () => {
      if (postImageInput.files[0]) previewImage(postImageInput.files[0]);
    });
  }

  function previewImage(file) {
    const reader = new FileReader();
    reader.onload = ev => {
      el('#image-preview').src = ev.target.result;
      el('#image-preview').style.display = 'block';
      el('#image-placeholder').style.display = 'none';
    };
    reader.readAsDataURL(file);
  }

  // Close compose
  const composeClose = el('#compose-close');
  if (composeClose) composeClose.addEventListener('click', () => el('#compose-modal').classList.add('hidden'));
  const composeModal = el('#compose-modal');
  if (composeModal) composeModal.addEventListener('click', e => { if (e.target === composeModal) composeModal.classList.add('hidden'); });

  // Submit post
  const submitBtn = el('#submit-post-btn');
  if (submitBtn) submitBtn.addEventListener('click', submitPost);

  // Tag search
  let tagTimer;
  const tagSearch = el('#tag-search');
  if (tagSearch) {
    tagSearch.addEventListener('input', () => {
      clearTimeout(tagTimer);
      const q = tagSearch.value.trim();
      if (!q) { el('#tag-suggestions').innerHTML = ''; return; }
      tagTimer = setTimeout(async () => {
        try {
          const res = await authFetch(api(`/users/search?q=${encodeURIComponent(q)}`));
          if (!res.ok) return;
          const users = await res.json();
          const sug = el('#tag-suggestions');
          sug.innerHTML = '';
          users.forEach(u => {
            const item = document.createElement('div');
            item.className = 'tag-suggestion-item';
            item.textContent = `@${u.username}`;
            item.addEventListener('click', () => addTag(u.username));
            sug.appendChild(item);
          });
        } catch(_) {}
      }, 300);
    });
    tagSearch.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); const q = tagSearch.value.trim(); if (q) addTag(q); } });
  }

  const tagAddBtn = el('#tag-add-btn');
  if (tagAddBtn) tagAddBtn.addEventListener('click', () => { const q = el('#tag-search').value.trim(); if (q) addTag(q); });

  // Post modal / comments
  const postModal = el('#post-modal');
  const postModalClose = el('#post-modal-close');
  if (postModalClose) postModalClose.addEventListener('click', () => postModal.classList.add('hidden'));
  if (postModal) postModal.addEventListener('click', e => { if (e.target === postModal) postModal.classList.add('hidden'); });

  const addCommentForm = el('#add-comment-form');
  if (addCommentForm) {
    addCommentForm.addEventListener('submit', async e => {
      e.preventDefault();
      if (!getToken()) { alert('Log in to comment'); return; }
      const text = el('#comment-input').value.trim();
      if (!text) return;
      const res = await authFetch(api(`/media/${currentPostId}/comments`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text })
      });
      if (!res.ok) return;
      el('#comment-input').value = '';
      openPostModal(currentPostId); // refresh
    });
  }
});
