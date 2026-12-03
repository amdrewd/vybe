# Third-party data and software notices

VYBE's own code is in this repository. Some of the venue data and the map come from third parties under
the licenses below. The app shows a short credit line in each venue's details and on the map, and links here.

## Venue data

The venue list (the seed in `server.js`, copied into `data/db.json` on first run) was written by the VYBE
authors and then checked and filled in from two open datasets.

### Overture Maps Foundation — places theme

- Source: Overture Maps places, release `2026-11-18.0` (<https://overturemaps.org>, attribution guide:
  <https://docs.overturemaps.org/attribution/>).
- Used for: `overture_id`, and for some venues `website`, `phone`, a corrected pin/address
  (`location_source: 'overture'`), `closed` and the decision to set `hidden`.
- Licenses of the records we matched (from each record's `sources[].license`):
  - **CDLA-Permissive-2.0**: 88 venues (sources Meta, BrightQuery, Microsoft, AllThePlaces, Overture).
    Text: [licenses/CDLA-Permissive-2.0.txt](licenses/CDLA-Permissive-2.0.txt).
  - **Apache-2.0**: 6 venues, from records that include Foursquare Open Source Places data.
    Text: [licenses/Apache-2.0.txt](licenses/Apache-2.0.txt).
  - **CC0-1.0**: 1 venue (no conditions).
- Credit: "© Overture Maps Foundation". Foursquare-sourced records: "Contains data from Foursquare Open
  Source Places, licensed under Apache-2.0."

**Changes we made (Apache-2.0 §4(b) / CDLA-Permissive-2.0 §3):** in December 2026 we matched Overture
places to our venues by name, category and distance (`scripts/overture-enrich.js`) and copied only the
fields listed above. Websites were normalised to `https://` with a lowercase host and phone numbers kept
as given. We did not redistribute Overture data beyond those fields.

### OpenStreetMap (via Nominatim)

- Source: © OpenStreetMap contributors (<https://www.openstreetmap.org/copyright>), looked up through the
  OSMF Nominatim service in December 2026 in line with its usage policy (≤1 request/second, identifying
  User-Agent, cached results).
- Used for: checking every venue pin and address (`scripts/geocode-audit.js`), correcting some pins and
  addresses, and opening hours for 25 venues (`hours_text` with `hours_source: 'openstreetmap'`,
  `scripts/osm-hours.js`).
- License: **Open Database License (ODbL) 1.0**, <https://opendatacommons.org/licenses/odbl/1-0/>.
  The OpenStreetMap-derived values in this repository (the corrected coordinates/addresses and the
  `hours_text` values) are made available under the ODbL 1.0. Any other venue fields are not covered by
  it.

## Map

- Map tiles and style: **OpenFreeMap** (<https://openfreemap.org>), built from **OpenMapTiles**
  (<https://openmaptiles.org>) and OpenStreetMap data. The map's attribution control (filled in
  automatically from the tile source) must stay visible.
- Map renderer: **MapLibre GL JS** (BSD-3-Clause), served from `node_modules/maplibre-gl`.

## Data we chose not to use

Google Places and Foursquare Places API data are **not** used: their terms do not allow storing the
results (only place IDs), and Google Places content may only be shown on a Google map.
