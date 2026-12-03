// VYBE — full-screen venue map.
//
// Renderer: MapLibre GL JS (BSD-3), served locally from node_modules at /vendor/maplibre.
// Tiles:    OpenFreeMap (free, no API key, commercial use allowed). Attribution to
//           OpenFreeMap / OpenMapTiles / OpenStreetMap is added automatically by MapLibre
//           from the tile source and must stay visible.
//
// To switch provider later (e.g. self-hosted tiles, MapTiler, Mapbox), change MAP_STYLE_URL only.
//
// Uses globals from app.js (classic script, loaded first): allPlaces, cityCenters,
// fetchPlaces(), showDetail(place), renderStars(n).
import * as maplibregl from '/vendor/maplibre/maplibre-gl.mjs';

const MAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';
const US_VIEW = { center: [-98.5, 39.8], zoom: 3.3 };
const COLORS = { Club: '#ff006e', Bar: '#00f5ff', other: '#ffbe0b', cluster: '#8338ec' };

let map = null;
let mapReady = null;          // Promise resolved once the style + venue layers are loaded
let categoryFilter = '';

function placesToGeoJSON() {
  const features = allPlaces
    .filter(p => typeof p.lat === 'number' && typeof p.lon === 'number')
    .filter(p => !categoryFilter || p.category === categoryFilter)
    .map(p => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [p.lon, p.lat] }, // GeoJSON is [lon, lat]
      properties: { id: p.id, name: p.name, category: p.category, verified: p.location_verified !== false },
    }));
  return { type: 'FeatureCollection', features };
}

function buildPopup(place) {
  // Built with textContent (never innerHTML) so venue text can't inject markup.
  const root = document.createElement('div');
  root.className = 'map-popup';

  const title = document.createElement('h3');
  title.textContent = place.name;

  const meta = document.createElement('div');
  meta.className = 'map-popup-meta';
  meta.textContent = `${place.category} • ${renderStars(place.avgRating)}`;

  const addr = document.createElement('div');
  addr.className = 'map-popup-addr';
  addr.textContent = place.address || '';

  root.append(title, meta, addr);
  if (place.location_verified === false) {
    const warn = document.createElement('div');
    warn.className = 'map-popup-unverified';
    warn.textContent = '⚠️ Location not yet verified — pin may be off';
    root.append(warn);
  }

  const actions = document.createElement('div');
  actions.className = 'map-popup-actions';

  const view = document.createElement('button');
  view.type = 'button';
  view.textContent = 'View details';
  view.addEventListener('click', () => showDetail(place));

  // Google Maps URLs: plain link, no API key or billing involved.
  const directions = document.createElement('a');
  directions.textContent = 'Directions';
  directions.target = '_blank';
  directions.rel = 'noopener noreferrer';
  directions.href = 'https://www.google.com/maps/dir/?' + new URLSearchParams({ api: '1', destination: `${place.lat},${place.lon}` });

  actions.append(view, directions);
  root.append(actions);
  return root;
}

function addVenueLayers() {
  map.addSource('venues', {
    type: 'geojson',
    data: placesToGeoJSON(),
    cluster: true,
    clusterRadius: 50,
    clusterMaxZoom: 14,
  });

  map.addLayer({
    id: 'venue-clusters',
    type: 'circle',
    source: 'venues',
    filter: ['has', 'point_count'],
    paint: {
      'circle-color': COLORS.cluster,
      'circle-opacity': 0.85,
      'circle-radius': ['step', ['get', 'point_count'], 16, 10, 22, 30, 28],
      'circle-stroke-width': 2,
      'circle-stroke-color': '#ff006e',
    },
  });

  map.addLayer({
    id: 'venue-cluster-count',
    type: 'symbol',
    source: 'venues',
    filter: ['has', 'point_count'],
    layout: {
      'text-field': ['get', 'point_count_abbreviated'],
      'text-font': ['Noto Sans Regular'], // font provided by the OpenFreeMap style's glyphs
      'text-size': 13,
    },
    paint: { 'text-color': '#ffffff' },
  });

  map.addLayer({
    id: 'venue-points',
    type: 'circle',
    source: 'venues',
    filter: ['!', ['has', 'point_count']],
    paint: {
      'circle-color': ['match', ['get', 'category'], 'Club', COLORS.Club, 'Bar', COLORS.Bar, COLORS.other],
      'circle-radius': 8,
      'circle-stroke-width': 2,
      'circle-stroke-color': '#ffffff',
      // Venues whose location couldn't be confirmed (location_verified: false) are drawn dimmer.
      'circle-opacity': ['case', ['get', 'verified'], 1, 0.45],
      'circle-stroke-opacity': ['case', ['get', 'verified'], 1, 0.5],
    },
  });

  // Clusters: zoom in to split them.
  map.on('click', 'venue-clusters', async (e) => {
    const feature = e.features[0];
    const zoom = await map.getSource('venues').getClusterExpansionZoom(feature.properties.cluster_id);
    map.easeTo({ center: feature.geometry.coordinates, zoom });
  });

  // Single venue: popup.
  map.on('click', 'venue-points', (e) => {
    const feature = e.features[0];
    const place = allPlaces.find(p => p.id === feature.properties.id);
    if (!place) return;
    new maplibregl.Popup({ offset: 12, maxWidth: '280px' })
      .setLngLat(feature.geometry.coordinates)
      .setDOMContent(buildPopup(place))
      .addTo(map);
  });

  for (const layer of ['venue-clusters', 'venue-points']) {
    map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
  }
}

function refreshVenues() {
  const source = map && map.getSource('venues');
  if (source) source.setData(placesToGeoJSON());
}

function setupOverlay() {
  const citySelect = document.getElementById('map-city');
  Object.keys(cityCenters).sort().forEach(city => {
    const opt = document.createElement('option');
    opt.value = city;
    opt.textContent = city;
    citySelect.appendChild(opt);
  });
  citySelect.addEventListener('change', () => {
    const city = citySelect.value;
    if (!city) { map.flyTo({ ...US_VIEW, essential: true }); return; }
    // Frame that city's venues; fall back to the city's centre if it has none.
    const pts = allPlaces.filter(p => p.city === city && typeof p.lat === 'number');
    if (pts.length) {
      const bounds = new maplibregl.LngLatBounds();
      pts.forEach(p => bounds.extend([p.lon, p.lat]));
      map.fitBounds(bounds, { padding: { top: 80, bottom: 40, left: 40, right: 60 }, maxZoom: 14, essential: true });
    } else if (cityCenters[city]) {
      const c = cityCenters[city];
      map.flyTo({ center: [c.lon, c.lat], zoom: c.zoom - 1, essential: true });
    }
  });

  document.querySelectorAll('.map-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.map-chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      categoryFilter = chip.dataset.category;
      refreshVenues();
    });
  });
}

function createMap() {
  map = new maplibregl.Map({
    container: 'map',
    style: MAP_STYLE_URL,
    ...US_VIEW,
    attributionControl: { compact: true },
  });
  window.vybeMap = map; // handle for debugging in the browser console / automated tests
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: false }), 'top-right');
  map.addControl(new maplibregl.GeolocateControl({
    positionOptions: { enableHighAccuracy: true },
    trackUserLocation: false,
  }), 'top-right');

  setupOverlay();

  mapReady = new Promise((resolve) => {
    map.on('load', async () => {
      if (!allPlaces.length) await fetchPlaces();
      addVenueLayers();
      resolve();
    });
  });
  map.on('error', (e) => console.error('Map error:', e.error || e));
}

// Pin the map between the header and the bottom tab bar, whatever their heights.
function fitToViewport() {
  const header = document.querySelector('.app-header');
  const nav = document.querySelector('.tab-nav');
  const root = document.documentElement.style;
  if (header) root.setProperty('--map-top', `${Math.max(0, header.getBoundingClientRect().bottom)}px`);
  if (nav) root.setProperty('--map-bottom', `${nav.offsetHeight}px`);
  if (map) map.resize();
}
window.addEventListener('resize', fitToViewport);

// Called by switchTab('map') in app.js.
window.showMap = async function showMap() {
  window.scrollTo(0, 0); // header must be in view for the measurement
  fitToViewport();
  if (!map) createMap();
  // The tab was hidden (display:none) until now, so the canvas must re-measure.
  requestAnimationFrame(() => map.resize());
  await mapReady;
  refreshVenues(); // pick up any places/ratings that changed since the last visit
};

// If the Map tab is already active when this module finishes loading, draw it.
if (document.getElementById('tab-map').classList.contains('active')) window.showMap();
