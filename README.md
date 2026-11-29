# AeroScope 3D

A real-time 3D flight radar for the whole planet. Live aircraft from FlightRadar24 and
adsb.lol fly over a CesiumJS globe with satellite imagery, real airports are built in 3D
from OpenStreetMap, and you can ride along in follow, chase, cockpit, tower or orbit views.

## Features

- **Worldwide live traffic** — FlightRadar24 (primary) merged with adsb.lol (high-rate
  regional data, gap filler and automatic fallback) into one de-duplicated picture,
  streamed to the browser over WebSocket at 1 Hz.
- **Smooth motion at 60 fps** — per-aircraft dead reckoning (turns, climbs, ground
  roll) with velocity-continuous cross-fading between reports: no jumps, no snapbacks,
  heading always follows the direction of motion, bank and pitch from the real turn and
  climb rates.
- **3D airports** — taxiways, aprons, stands, terminals, hangars and towers from
  OpenStreetMap, runways from OurAirports, generated on demand and cached on disk.
- **Flight details** — route, airline, aircraft model, photo and track history for a
  selected aircraft; arrival / departure boards per airport; live METAR.
- **Cameras** — free globe, follow, chase, cockpit, tower and orbit.
- **Day / night** — sun-lit globe with NASA city lights at night, aircraft lights,
  optional shadows.
- **Airport simulation** — optional simulated traffic at the focused airport, or a full
  simulation mode when you want to play without live data.
- **Weather** — METAR from aviationweather.gov; optional OpenWeatherMap conditions and
  map layers through the server (the API key never reaches the browser).

### Add-ons

Optional modules that plug into the app at start-up (`src/addons.js`):

| Add-on | Folder | Key | What it does |
|---|---|---|---|
| Weather | `src/weather` | `W` | Weather widget: METAR + OpenWeatherMap conditions and map layers |
| ATC | `src/atc` | `A` | Simulated tower/approach radio with ATIS, phraseology and speech |
| Radar scope | `src/radarscope` | dock button | Classic ATC radar scope (PPI) overlay with sweep and data blocks |
| Traffic explorer | `src/traffic` | `B` | Searchable, sortable list of live traffic; click to follow, `↑`/`↓` step |
| Tour / spotter | `src/tour` | `K` tour, `J` spotter, `P` screenshot | Cinematic tour and runway spotter mode (`X` letterbox, `←`/`→` skip, `R` runway, `Esc` stop) |
| Logbook | `src/collection` | `I` | Collect airlines, types and airports you have seen (stored on this device) |
| Audio | `src/audio` | `M` mute | Synthesised engine / airport ambience |
| Ground ops | `src/groundfx` | `G` | Ground vehicles, pushback and stand activity at airports |
| Diorama | `src/diorama` | `D` | Detailed airport surroundings (buildings, terrain) from `/api/airport/:icao/area` |
| City life | `src/citylife` | — | Road and rail traffic animated around airports |

## Screenshots

> _Placeholder — add screenshots to `docs/` and reference them here._
>
> | Globe | Airport | Cockpit |
> |---|---|---|
> | `docs/globe.png` | `docs/airport.png` | `docs/cockpit.png` |

## Quick start

Requirements: Node.js 20+ (22/24 recommended) and a WebGL2-capable browser.

```bash
npm install
npm run data      # optional: regenerate public/data/airports.json + aircraft models
npm run dev       # backend on :8787 + Vite dev server
```

Open **http://localhost:5173** (Vite proxies `/api` and `/ws` to the backend).

Production:

```bash
npm run build && npm start
```

Open **http://localhost:8787** (the backend serves the built client from `dist/`).

### Weather key (optional)

Put an [OpenWeatherMap](https://openweathermap.org/api) key into `.env`:

```
OPENWEATHER_API_KEY=your-key
```

The server proxies and caches all OpenWeatherMap calls, so the key never reaches the
browser or git (`.env` is gitignored). Without a key the weather endpoints answer 404 and
the app falls back to METAR; a rejected key (HTTP 401, e.g. not yet activated) is retried
every 15 min and reported in `/api/health`.

## Deployment

**Docker**

```bash
docker build -t aeroscope3d .
docker run --rm -p 8787:8787 -v aeroscope-cache:/app/data/cache aeroscope3d
```

Pass configuration with `-e NAME=value` or `--env-file .env`. The volume keeps the OSM
layout and FR24 tile caches across restarts.

**Render** — *New → Blueprint* and pick this repository: `render.yaml` builds the
Dockerfile and runs one web service (HTTP + WebSocket on the same port, health check
`/api/health`). Set secrets (`OPENWEATHER_API_KEY`, `FR24_USER`/`FR24_PASSWORD`, …) in
the Render dashboard, never in the file. Free instances sleep after ~15 min idle and
cold-start on the next request (~30–60 s). A `fly.toml` is included for Fly.io as well.

## Configuration

Copy `.env.example` to `.env` and adjust. Everything is optional.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | HTTP + WebSocket port |
| `HOST` | `0.0.0.0` | Bind address |
| `BROADCAST_MS` | `1000` | WebSocket delta interval |
| `DIST_DIR` | `dist` | Built client served by `npm start` |
| `HTTP_USER_AGENT` | `radar3d/1.0 (…)` | User-Agent for adsb.lol, Overpass, aviationweather.gov, OpenWeatherMap |
| `FR24_ENABLED` | `true` | Use FlightRadar24 |
| `FR24_MIN_GAP_MS` | `2500` | Fastest spacing between FR24 feed requests (adaptive pacer) |
| `FR24_START_GAP_MS` | `4000` | Initial spacing |
| `FR24_MAX_GAP_MS` | `20000` | Slowest spacing after repeated HTTP 429 |
| `FR24_SWEEP_SECONDS` | `30` | Minimum revisit interval of one world tile |
| `FR24_FOCUS_SECONDS` | `8` | Minimum refresh interval of the area users look at |
| `FR24_TILE_CAP` | `1100` | Target aircraft per world tile (each request is capped at 1500) |
| `FR24_USER` / `FR24_PASSWORD` | — | Optional FR24 account |
| `ADSB_ENABLED` | `true` | Use adsb.lol |
| `ADSB_BASE_URL` | `https://api.adsb.lol` | adsb.lol API base |
| `ADSB_API_KEY` | — | Optional key (sent as `api-auth`) |
| `ADSB_FOCUS_SECONDS` | `3` | Refresh interval around the area users look at |
| `ADSB_MIN_GAP_MS` | `1500` | Minimum spacing between adsb.lol requests (Retry-After is honoured) |
| `ADSB_SWEEP` | `auto` | Hotspot sweep: `auto` (where FR24 is stale/down), `always`, `off` |
| `ADSB_FR24_FRESH_SECONDS` | `150` | FR24 tile age below which no adsb.lol sweep is needed |
| `STALE_AIR_SECONDS` | `240` | Airborne aircraft dropped once a source re-checked the area without seeing it |
| `STALE_MAX_SECONDS` | `480` | Airborne aircraft dropped regardless |
| `STALE_GROUND_SECONDS` | `300` | Aircraft on ground dropped |
| `OVERPASS_URLS` | 4 public mirrors | Comma-separated Overpass API endpoints (tried in order) |
| `OPENWEATHER_API_KEY` | — | Enables `/api/weather/*` (OpenWeatherMap), proxied server-side |
| `VITE_CESIUM_ION_TOKEN` | — | Optional Cesium ion token (read by Vite at build/dev time) |

## How the live picture is built

FlightRadar24's public feed returns at most 1500 aircraft per request and only allows a
handful of requests per minute per IP (bursts get HTTP 429). The server therefore:

1. **Tiles the world** with a k-d partition over all known aircraft (~20–40 boxes of
   ≈1100 aircraft each, no requests wasted on empty ocean). Saturated boxes split
   immediately; the partition is re-planned every 15 min and cached in
   `data/cache/fr24-tiles.json`.
2. **Paces every request** through one adaptive pacer (AIMD: speeds up slowly on
   success, backs off ×1.5 and pauses on 429). Tiles are refreshed stalest-first; tiles
   that adsb.lol already covers well age slower, so the FR24 budget goes where nobody
   else has fresh data. The area users look at jumps the queue (budgeted).
3. **Fills gaps with adsb.lol**: high-rate point queries around what users look at, plus
   a sweep over ~100 busy-airspace hotspots wherever FR24 data is stale. If FR24 is down
   or disabled the sweep becomes the global source; when FR24 recovers it backs off by
   itself. adsb.lol's own `Retry-After` is honoured.
4. **Merges by ICAO hex**. FR24 records without a hex (FAA radar, FLARM, estimated) are
   linked to the hex record as soon as the same aircraft is recognised (hex attached
   later, or same callsign close by) — one aircraft, one id, no flicker. Contradicting
   positions from a second source are ignored while the first one is actively tracking.
5. **Prunes on evidence**: an aircraft disappears once every source that tracked it has
   looked at its predicted position and not found it; aircraft in areas nobody could
   refresh keep coasting (dimmed after 90 s) until `STALE_MAX_SECONDS`.

`GET /api/health` shows counts, per-source request rates, 429s, tile coverage and mode.

## Architecture

```
browser (Vite / CesiumJS)                      server (Node)
├─ src/main.js            app wiring          ├─ server/index.js        HTTP static + REST + WebSocket /ws
├─ src/feed/liveFeed.js   WS client +         ├─ server/store.js        merged aircraft store (by ICAO hex)
│                         dead reckoning      ├─ server/pacer.js        adaptive request pacer (AIMD, Retry-After)
├─ src/render/*           aircraft, trails    ├─ server/providers/fr24.js    FlightRadar24 tiles + details + boards
├─ src/airport/*          3D airports         ├─ server/providers/adsblol.js adsb.lol focus + hotspot sweep + routes
├─ src/sim/*              simulated traffic   ├─ server/osm.js          Overpass airport layouts + disk cache
├─ src/<add-on>/*         see Add-ons         ├─ server/area.js         diorama area data
├─ src/core/*             viewer, camera,     └─ server/config.js       .env configuration
│                         geo, heights
└─ src/ui/*               HUD, search, boards
```

REST endpoints: `/api/health`, `/api/flights`, `/api/flight/:id`,
`/api/airport/:code/board`, `/api/airport/:icao/layout?bbox=s,w,n,e`,
`/api/airport/:icao/area?bbox=s,w,n,e` (diorama), `/api/metar/:icao`,
`/api/weather/owm?lat=&lon=`, `/api/weather/tiles/:layer/:z/:x/:y.png`
(`clouds_new`, `precipitation_new`, `wind_new`, `temp_new`).
WebSocket `/ws`: one `snap` on connect, then `u` deltas every second (positions, metadata,
removals) and `status` every 5 s; clients send `{type:"view", lat, lon, r}` so the server
knows where to refresh at high rate.

## Controls

| Key | Action |
|---|---|
| `F` | Follow selected aircraft |
| `C` | Chase camera |
| `V` | Cockpit view |
| `T` | Tower view (nearest airport) |
| `O` | Orbit |
| `L` | Toggle labels |
| `N` | Toggle night |
| `/` | Search flights / airports |
| `?` | Help |
| `Esc` | Release camera / deselect / stop tour |
| `W` | Weather widget |
| `A` | ATC panel |
| `B` | Traffic explorer |
| `K` / `J` / `P` | Tour / spotter / screenshot (`X` letterbox, `←`/`→` skip, `R` runway) |
| `I` | Logbook |
| `M` | Mute audio |
| `G` | Ground ops |
| `D` | Diorama |

Mouse: left-drag rotate, right-drag / wheel zoom, middle-drag tilt; click an aircraft or
airport to inspect it.

## Data sources & attribution

Third-party 3D models and their licences are listed in [ATTRIBUTION.md](ATTRIBUTION.md).

- **FlightRadar24** via [FlightRadarAPI](https://github.com/JeanExtreme002/FlightRadarAPI)
  (unofficial SDK, MIT). Not affiliated with or endorsed by Flightradar24. FR24 data is
  © Flightradar24 — for personal, non-commercial use only; respect the
  [FR24 terms](https://www.flightradar24.com/terms-and-conditions) and keep request rates low.
- **[adsb.lol](https://adsb.lol)** — community ADS-B/MLAT data, licensed
  [ODbL 1.0](https://opendatacommons.org/licenses/odbl/); routes from the adsb.lol
  routeset API.
- **[OurAirports](https://ourairports.com/data/)** — airports and runways, public domain.
- **[OpenStreetMap](https://www.openstreetmap.org/copyright)** — airport layouts via the
  Overpass API, © OpenStreetMap contributors, ODbL.
- **Esri World Imagery** — satellite basemap, © Esri, Maxar, Earthstar Geographics.
- **[NASA GIBS](https://earthdata.nasa.gov/gibs)** — VIIRS night lights.
- **[CARTO](https://carto.com/attributions)** — dark basemap, © OpenStreetMap contributors © CARTO.
- **[aviationweather.gov](https://aviationweather.gov/data/api/)** — METAR (NOAA / NWS).
- **[OpenWeather](https://openweathermap.org/)** (optional) — current weather and map
  layers. Self-service plans are provided under the
  [ODbL](https://openweathermap.org/full-price); visible attribution required:
  _"Weather data © OpenWeather"_.
- **[CesiumJS](https://cesium.com/platform/cesiumjs/)** — Apache-2.0.

## License

ISC for the code in this repository. Third-party data remains under the licenses above.
