# AeroScope

A real-time 3D flight radar for the whole planet. Live aircraft from FlightRadar24 and
community ADS-B networks (adsb.fi, adsb.lol, optionally airplanes.live) fly over a CesiumJS globe with satellite imagery. Real airports are built in 3D
from OpenStreetMap, with complete airfield lighting. You can ride along in follow, chase,
cockpit, tower or orbit views. With no live data at all, a built-in simulator fills the
sky with worldwide traffic and full ground operations.

![AeroScope: the globe with simulated worldwide traffic, NASA city lights on the night side and live satellite clouds](docs/screenshots/globe.png)

**Stack:** CesiumJS + Vite on the client. A small Node server (no framework, `ws` for the
WebSocket) does the polling, merging and caching.

## Contents

- [Screenshots](#screenshots)
- [Features](#features)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Deployment](#deployment)
- [Architecture](#architecture)
- [Data sources & licences](#data-sources--licences)
- [Known limitations](#known-limitations)
- [Troubleshooting](#troubleshooting)

## Screenshots

All captured in simulation mode (`FR24_ENABLED=false ADSB_ENABLED=false`) at 1440×860.

| | |
|---|---|
| ![London Heathrow by day: 3D terminals, taxiways and aircraft at the stands](docs/screenshots/heathrow-day.png) | ![London Heathrow at night: approach lights, runway edge and centreline lights, green taxiway centrelines, lit stands](docs/screenshots/heathrow-night.png) |
| **Heathrow by day.** OSM-built terminals, aprons and stands. The airport card shows METAR, active runways and the board. | **Heathrow at night.** Approach lighting systems, runway edge and centreline lights, stop bars and taxiway centrelines. |
| ![Flight card for a selected aircraft: livery preview, route, timeline, altitude, speed and phase](docs/screenshots/flight-card.png) | ![Follow camera orbiting a selected A320neo on approach over London, with its planned route](docs/screenshots/follow-aircraft.png) |
| **Flight card.** Livery preview, route and progress, live altitude, speed and vertical rate, squawk, phase, ATC transcript and flight timeline. | **Follow camera** on a selected aircraft (drag to orbit), with its planned route. |
| ![Chase camera behind a simulated airliner on approach to Heathrow](docs/screenshots/follow-chase.png) | ![A forced thunderstorm over Heathrow: dark sky, rain streaks, thunderstorm in the weather widget](docs/screenshots/weather-storm.png) |
| **Chase camera** behind the same flight, Heathrow ahead. | **Weather.** The `storm` preset (`__weather.force("storm")`): dark sky, rain and lightning. |
| ![Diorama mode at San Francisco: a hand-painted miniature of the airport and city seen through a hole in the clouds](docs/screenshots/diorama-ksfo.png) | ![Radar scope (PPI) and traffic explorer panels over Heathrow](docs/screenshots/radar-traffic.png) |
| **Diorama mode** at KSFO: the airport and its surroundings as a live miniature. | **Radar scope and traffic explorer** side by side, centred on EGLL. |

The gallery is captured by a headless Chrome on a GPU (`--use-angle=d3d11 --enable-gpu`) and
quantised to palette PNGs.

## Features

### Live data

- **Worldwide live traffic.** FlightRadar24 is the primary source. Community ADS-B networks
  add high-rate data where you are looking (adsb.fi, optionally airplanes.live), fill gaps,
  and take over automatically when FR24 is down. adsb.lol adds quota-paced extras and routes.
  Everything is merged into one de-duplicated picture and streamed to the browser over WebSocket at 1 Hz.
- **Smooth motion at 60 fps.** Each aircraft is dead-reckoned between reports (turns,
  climbs, ground roll) and cross-faded with continuous velocity. Nothing jumps or snaps
  back, heading follows the direction of motion, and bank and pitch come from the real
  turn and climb rates.
- **Flight details.** Route, airline, aircraft type, photo, flown trail and planned route
  for the selected aircraft. Each airport has arrival and departure boards and a live METAR.
- **3D aircraft with airline liveries.** Nearby traffic is drawn as 3D models (procedural
  plus openly licensed web models), painted at runtime with airline colours, titles and tail
  art. Nav lights, strobes, beacons, and landing, taxi and logo lights all work. Distant
  traffic shows as altitude-coloured icons.
- **Search** (`/`) by flight, callsign, registration or airport.

### 3D airports & lighting

- **Real layouts.** Taxiways, aprons, stands, terminals, hangars, towers, car parks and trees
  come from OpenStreetMap (Overpass). Runways come from OurAirports. Each layout is built on
  demand when you fly near it and cached on disk.
- **Runway paint and signage.** Thresholds, designators, touchdown zone and aiming-point
  markings, centrelines and painted ground text. Airfield signs are drawn into a single
  texture atlas.
- **Complete airfield lighting** based on FAA/ICAO layouts: approach lighting (ALSF-2 / MALSR),
  PAPI, touchdown zone, runway centreline and edge, taxiway lights and stop bars, all
  animated. Terminal windows light up at night.
- **Airfield furniture.** ILS localizer arrays, glideslope masts, equipment shelters,
  approach-light stanchions, and windsocks that point downwind from the real METAR.
- **Day/night cycle.** The globe is lit by the real sun, showing the true terminator and NASA
  city lights on the night side. Close to the ground at night, soft moonlight takes over.
  The time slider under *Layers & time* (or `N` for night preview) shifts the clock.
  Optional shadows.
- **Illustrated mode** (`Y`). Ink outlines, soft contact shading and a paper-like colour
  grade for close-up airport views. It is on by default and fades in below about 6 km near a
  built airport.

### Simulation

- **SIM mode** (the `SIM` switch in the top bar). Worldwide simulated traffic, about 1,300
  flights, so the app works with no live data at all. The app also falls back to SIM
  automatically when no live source answers, and offers to switch back once live data arrives.
- **Airport operations.** Wind-driven active runways, runway slot spacing, stand allocation
  and taxi routing over the OSM taxiway graph (or a procedural layout), plus pushback,
  takeoff, approach and landing.
- **Airport simulation in LIVE mode** (*Layers & time → Airport simulation*). Adds simulated
  departures and arrivals at the airport you are viewing, on top of the real traffic.

### Weather

- **Local weather where you look.** Open-Meteo and METAR (aviationweather.gov), plus
  OpenWeatherMap when a key is configured. The weather widget (`W`) shows current conditions.
- **3D clouds.** Cumulus puffs anchored to the world (they stay put while you fly around
  them) and drift with the wind aloft. Stratiform decks and cirrus are drawn as sheets: a
  grey ceiling from below, a sunlit blanket from above.
- **Precipitation and storms.** Rain streaks and snowflakes around the camera, fog and
  visibility, lightning flashes, and a sky and light mood that follows the conditions.
- **Global layers.** From space you see geostationary infrared clouds (NASA GIBS: GOES-East,
  GOES-West, Himawari) and the RainViewer radar mosaic. OpenWeatherMap tiles are the fallback.
- Demo presets from the console: `__weather.force("storm")` (`clear`, `cumulus`,
  `overcast`, `rain`, `storm`, `snow`, `fog`), `__weather.force(null)` returns to live weather.

### Diorama miniature mode

- **`D` turns the focused airport into a live miniature**, seen through a hole in the clouds
  in a "tiny SFO" style. The surrounding map (land use, water and coastlines, buildings with
  heights, roads and railways from OpenStreetMap, via `/api/airport/:icao/area`) is
  repainted in a hand-painted palette. Post-processing adds clouds, water, a colour grade and
  tilt-shift, and the tabletop camera has its own limits. Live traffic keeps moving.

### Ground life

- **Ground ops** (`G`). Pushback tugs under departing aircraft. Turnaround services: baggage
  train and belt loader, fuel, catering high-loader, apron bus. Follow-me cars on taxi-in and
  telescoping jet bridges at terminal stands. Vehicles are openly licensed models (see
  [ATTRIBUTION.md](ATTRIBUTION.md)) or procedural.
- **City life** (dock button). Road traffic and trains around the focused airport, with
  multi-car consists following a timetable, airport people movers, and headlights and lit
  windows at night. It is active within about 25 km of the airport.

### ATC / ATIS

- **ATC radio** (`A`). The focused airport "talks". ATIS is built from the live METAR and the
  active runways. The Tower, Ground and Approach transcript is generated from real movements:
  exact timelines in SIM, inferred events in LIVE. Callsigns use proper radiotelephony
  designators, and optional speech uses distinct controller, pilot and ATIS voices (Web
  Speech API).

### Radar scope

- **Classic ATC radar scope (PPI)** from its dock button. Range rings, compass rose, video
  map, rotating sweep, P7-phosphor blip fade with history trails, and data blocks colour-coded
  for climb, descent, ground, emergency and selected aircraft. Several themes. The panel can
  be dragged, resized and minimised.

### Traffic explorer

- **Traffic explorer** (`B`). A slide-out drawer with a virtualised live flight list that
  you can search, sort, filter and scope, plus a statistics dashboard. Click a row (or
  `↑`/`↓` then `Enter`) to select and follow that flight.

### Cinematic tour & spotter

- **Cinematic tour** (`K`). An auto-director scans the traffic for interesting moments: short
  finals, takeoff rolls, heavies at the gate, golden-hour cruise, airports at night. It flies
  the camera there and cuts between shot types with captions. `→` skips to the next moment.
- **Runway spotter** (`J`). The camera stands at a classic spotting position beside the
  active arrival runway and aims at the next arriving or departing aircraft. `←`/`→` change
  spot and `R` switches runway.
- **Screenshot** (`P`). Saves a PNG of the 3D view with a subtle watermark. `X` toggles a
  cinematic letterbox while a tour or spotter session runs.

### Logbook

- **Spotter's logbook** (`I`). Records the liveries, aircraft types, registrations and
  airports you have "spotted" (aircraft drawn as 3D models within 3 km of the camera, or
  selected), with achievements and XP levels. It is stored in this browser only. There are a
  few harmless easter eggs.

### Sound

- **Procedural spatial soundscape** (`M`), synthesised with Web Audio and no audio files.
  Nearby engines are HRTF-panned with Doppler and spool. Wind, rain and thunder follow the
  weather, and there is airport ambience and a cockpit hum. Sound starts **muted** and the
  audio context is only created after a user gesture.

## Keyboard shortcuts

Shortcuts are ignored while typing in a text field. `?` shows the same list in the app.

| Key | Action |
|---|---|
| `F` | Follow the selected aircraft |
| `C` | Chase camera |
| `V` | Cockpit view |
| `T` | Tower view (nearest airport) |
| `O` | Cinematic orbit around the open airport |
| `L` | Toggle flight labels |
| `N` | Night preview (jump the clock to darkness at the focus point) |
| `/` | Search flights, callsigns, registrations, airports |
| `Esc` | Release camera / deselect / close panel / stop tour |
| `?` | Help |
| `A` | ATC radio panel |
| `B` | Traffic explorer (`↑`/`↓`, `Enter` inside the list) |
| `D` | Diorama mode |
| `G` | Ground ops on/off |
| `I` | Spotter's logbook |
| `M` | Sound on/off |
| `W` | Weather widget |
| `Y` | Illustrated mode (ink outlines) on/off |
| `K` | Cinematic tour |
| `J` | Runway spotter mode |
| `P` | Screenshot (PNG) |
| `X` | Letterbox (while a tour or spotter session runs) |
| `←` / `→` | Previous / next spot (spotter); `→` = next moment (tour) |
| `R` | Other runway (spotter) |

Mouse: left-drag rotates, right-drag or the wheel zooms, and middle-drag (or `Ctrl`+drag)
tilts. Click an aircraft or airport to inspect it. In a tour, any click, drag or wheel hands
the camera back to you. The radar scope and city life have dock buttons only.

## Quick start

Requirements: Node.js 20+ (22/24 recommended) and a WebGL2-capable browser with hardware
acceleration.

```bash
npm install
npm run dev       # backend on :8787 + Vite dev server on :5173
```

Open **http://localhost:5173**. Vite proxies `/api` and `/ws` to the backend.

Production:

```bash
npm run build && npm start
```

Open **http://localhost:8787**. The backend serves the built client from `dist/`.

To try it fully offline from the flight feeds, run with `FR24_ENABLED=false ADSB_ENABLED=false`
and switch the top bar to **SIM**.

Other scripts:

| Command | What it does |
|---|---|
| `npm run data` | Regenerate `public/data/airports.json` (OurAirports) and the procedural aircraft models |
| `npm run check` | Fast offline sanity checks (no network, no build) |
| `npm test` | `check` + the flight-simulation test harness (`scripts/test-sim.mjs`) |
| `node scripts/e2e.mjs` | Headless end-to-end smoke suite (puppeteer-core + installed Chrome) |

## Configuration

Copy `.env.example` to `.env` and adjust. Every value is optional. `.env` is gitignored,
so never commit real keys.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | HTTP + WebSocket port (the Vite dev proxy targets it too) |
| `HOST` | `0.0.0.0` | Bind address (`127.0.0.1` = local only) |
| `BROADCAST_MS` | `1000` | WebSocket delta interval |
| `DIST_DIR` | `dist` | Built client served by `npm start` |
| `HTTP_USER_AGENT` | `radar3d/1.0 (3D flight radar; non-commercial)` | User-Agent for adsb.fi, airplanes.live, adsb.lol, Overpass, aviationweather.gov, OpenWeatherMap |
| `FR24_ENABLED` | `true` | Use FlightRadar24 |
| `FR24_MIN_GAP_MS` | `2500` | Fastest spacing between FR24 feed requests (adaptive pacer) |
| `FR24_START_GAP_MS` | `4000` | Initial spacing |
| `FR24_MAX_GAP_MS` | `20000` | Slowest spacing after repeated HTTP 429 |
| `FR24_SWEEP_SECONDS` | `30` | Minimum revisit interval of one world tile |
| `FR24_FOCUS_SECONDS` | `8` | Minimum refresh interval of the area users look at |
| `FR24_TILE_CAP` | `1100` | Target aircraft per world tile (each request is capped at 1500) |
| `FR24_USER` / `FR24_PASSWORD` | empty | Optional FR24 account (secret: set in `.env` or the host's dashboard) |
| `ADSB_ENABLED` | `true` | Master switch for all community ADS-B sources (adsb.fi, airplanes.live, adsb.lol) |
| `ADSB_FOCUS_SECONDS` | `5` | Refresh interval around the area users look at, shared (alternating) by adsb.fi and airplanes.live |
| `ADSB_SWEEP` | `auto` | Hotspot fill: `auto` (only where FR24 is stale, everywhere when FR24 is off or down), `always`, `off` |
| `ADSB_FILL_GAP_MS` | `4000` | Minimum spacing of fill requests, all fill sources together |
| `ADSB_FILL_SECONDS` | `60` | Minimum revisit interval of one stale hotspot |
| `ADSB_FR24_FRESH_SECONDS` | `150` | An FR24 tile younger than this needs no fill |
| `ADSB_IDLE_SECONDS` | `120` | The fill pauses this long after the last browser disconnects |
| `ADSBFI_ENABLED` | `true` | Use [adsb.fi](https://adsb.fi) open data (focus + fill) |
| `ADSBFI_BASE_URL` | `https://opendata.adsb.fi/api` | adsb.fi API base. `ADSBFI_POINT_PATH` (default `/v3/lat/{lat}/lon/{lon}/dist/{nm}`) is the radius query |
| `ADSBFI_MIN_GAP_MS` | `2000` | Minimum spacing between adsb.fi requests (documented limit: 1 request/s) |
| `AIRPLANESLIVE_ENABLED` | `false` | Use [airplanes.live](https://airplanes.live) (focus + fill). Off by default because the API currently answers HTTP 403 until your project is approved (contact@airplanes.live) |
| `AIRPLANESLIVE_BASE_URL` | `https://api.airplanes.live` | airplanes.live API base. `AIRPLANESLIVE_POINT_PATH` (default `/v2/point/{lat}/{lon}/{nm}`) is the radius query |
| `AIRPLANESLIVE_MIN_GAP_MS` | `2000` | Minimum spacing between airplanes.live requests (documented limit: 1 request/s) |
| `ADSBLOL_ENABLED` | `true` | Use [adsb.lol](https://adsb.lol) as a quota-paced extra (focus every few minutes + route lookups) |
| `ADSBLOL_BASE_URL` | `https://api.adsb.lol` | adsb.lol API base. Legacy alias: `ADSB_BASE_URL` |
| `ADSBLOL_API_KEY` | empty | Optional key, sent as the `api-auth` header (secret). Legacy alias: `ADSB_API_KEY` |
| `ADSBLOL_MIN_GAP_MS` | `1500` | Minimum spacing between adsb.lol requests. Legacy aliases: `ADSB_MIN_GAP_MS`, `ADSB_FALLBACK_GAP_MS` |
| `ADSBLOL_FOCUS_SECONDS` | `180` | adsb.lol focus poll at most this often (quota pacing can make it slower) |
| `ADSBLOL_QUOTA_SHARE` | `0.9` | Share of the daily quota that may be spent. The rest is kept back as a reserve |
| `ADSBLOL_DAILY_QUOTA` | `500` | Quota assumed until the first `x-ratelimit-*` headers arrive |
| `STALE_AIR_SECONDS` | `240` | Airborne aircraft dropped once a source re-checked the area without seeing it |
| `STALE_MAX_SECONDS` | `480` | Airborne aircraft dropped regardless |
| `STALE_GROUND_SECONDS` | `300` | Aircraft on the ground dropped |
| `OVERPASS_URLS` | 4 public mirrors | Comma-separated Overpass API endpoints, tried in order |
| `OPENWEATHER_API_KEY` | empty | **Optional.** Enables `/api/weather/*` (OpenWeatherMap), proxied server-side (secret) |
| `VITE_CESIUM_ION_TOKEN` | empty | Optional Cesium ion token, read by Vite at build/dev time. Imagery works without it |

### Weather key (optional)

The app runs fine without an OpenWeatherMap key. Local conditions then come from Open-Meteo
and METAR, and global layers from NASA GIBS and RainViewer. To add OpenWeatherMap, put a
[free key](https://openweathermap.org/api) in `.env`:

```
OPENWEATHER_API_KEY=
```

The server proxies and caches every OpenWeatherMap call, so the key never reaches the
browser. Without a key, `/api/weather/*` answers 404. A rejected key (HTTP 401, for example a
key that is not activated yet) is retried every 15 minutes and reported in `/api/health`.

## Deployment

The app is one long-lived Node process: HTTP, REST and the WebSocket `/ws` share a port.
Any host that supports WebSockets and a Docker image works.

### Docker

```bash
docker build -t aeroscope3d .
docker run --rm -p 8787:8787 -v aeroscope-cache:/app/data/cache aeroscope3d
```

The build has several stages: it builds the Vite/Cesium client, then runs `node server/index.js`
as the non-root `node` user under `tini`, with a `/api/health` health check. Pass
configuration with `-e NAME=value` or `--env-file .env`. The volume keeps the OSM layout,
diorama area and FR24 tile caches across restarts. Without it they are rebuilt on demand.

### Render

Choose *New → Blueprint* and pick this repository. `render.yaml` builds the Dockerfile and
runs one web service with health check `/api/health`. It deploys only after CI passes. Set
secrets (`OPENWEATHER_API_KEY`, `FR24_USER`/`FR24_PASSWORD`, `ADSB_API_KEY`) in the Render
dashboard, never in the file. Free instances sleep after about 15 minutes idle and cold-start
on the next request (about 30–60 s), and their cache is ephemeral. The Cloudflare Worker's cron
keep-alive (below) pings `/api/health` every 10 minutes so the instance stays awake: the free
plan's 750 instance-hours a month cover one always-on service. A paid Starter instance never
sleeps and needs no keep-alive. The startup screen still covers a cold start if a ping is missed.

### Fly.io

```bash
fly launch --no-deploy --copy-config   # pick a unique app name
fly secrets set OPENWEATHER_API_KEY=...  # optional
fly deploy
```

`fly.toml` uses the same Dockerfile, a `shared-cpu-1x` / 512 MB machine with auto-stop, and
health check `/api/health`. A persistent cache volume is commented out: Fly volumes mount
owned by root, so they only work together with an entrypoint that `chown`s the mount.

## Architecture

```mermaid
flowchart LR
  subgraph Server["Node server (server/)"]
    FR24["providers/fr24.js<br/>FlightRadar24 tiles, details, boards"]
    ADSB["providers/community.js + readsb.js<br/>adsb.fi · airplanes.live · adsb.lol<br/>focus, hotspot fill, quota, routes"]
    PACER["pacer.js<br/>adaptive AIMD pacer"]
    STORE["store.js<br/>merged aircraft store (by ICAO hex)"]
    OSM["osm.js / area.js<br/>Overpass layouts + area, disk cache"]
    WX["METAR + OpenWeatherMap proxy"]
    HTTP["index.js<br/>static + REST /api/*"]
    WS["WebSocket /ws<br/>snap + 1 Hz deltas"]
    PACER --> FR24
    PACER --> ADSB
    FR24 --> STORE
    ADSB --> STORE
    STORE --> WS
    STORE --> HTTP
    OSM --> HTTP
    WX --> HTTP
  end
  subgraph Client["Browser (src/)"]
    FEED["feed/liveFeed.js<br/>WS client + dead reckoning"]
    SIM["sim/*<br/>simulated world + airport ops"]
    MAIN["main.js<br/>app wiring, window.__radar API"]
    subgraph Cesium["CesiumJS scene"]
      CORE["core/*<br/>viewer, camera, sun / night"]
      AC["render/*<br/>aircraft, liveries, lights, trails"]
      APT["airport/*<br/>3D airports + lighting"]
    end
    LOADER["addons.js<br/>loads src/*/boot.js"]
    ADDONS["weather · atc · radarscope · traffic · tour<br/>collection · audio · groundfx · citylife<br/>diorama · illustrate"]
  end
  WS --> FEED
  HTTP --> MAIN
  FEED --> MAIN
  SIM --> MAIN
  MAIN --> CORE
  MAIN --> AC
  MAIN --> APT
  LOADER --> ADDONS
  ADDONS -- "window.__radar (ctx + api)" --> MAIN
```

**Add-ons.** Every folder with a `boot.js` (`src/<feature>/boot.js`) is bundled by
`src/addons.js` through `import.meta.glob` and starts by itself. Each add-on waits for
`window.__radar` (`{ state, ctx, Cesium, viewer, api }`) and then installs its UI and scene
hooks. `api` is the stable surface: `select`, `deselect`, `flyToAirport`, `setMode`,
`camera`, `toast`, and `on("focus" | "mode" | …)`. If an add-on fails, it logs an error and
leaves the rest of the app running. Most add-ons expose a debug handle (`__weather`,
`__atc`, `__radarScope`, `__trafficExplorer`, `__diorama`, `__groundfx`, `__collection`,
`__audio`, `__illustrate`, and `__radar.tour`).

### How the live picture is built

FlightRadar24's public feed returns at most 1500 aircraft per request and allows only a
handful of requests per minute per IP (bursts get HTTP 429). The server therefore:

1. **Tiles the world** with a k-d partition over all known aircraft: about 20–40 boxes of
   about 1100 aircraft each, with no requests wasted on empty ocean. Saturated boxes split
   immediately. The partition is re-planned every 15 minutes and cached in
   `data/cache/fr24-tiles.json`.
2. **Paces every request** through one adaptive pacer (AIMD). It speeds up slowly on success,
   and on a 429 it backs off ×1.5 and pauses. Tiles are refreshed stalest-first. Tiles that
   the community ADS-B sources already cover well age more slowly, so the FR24 budget goes where nobody else has
   fresh data. The area users are looking at jumps the queue, within a budget.
3. **Fills gaps with community ADS-B.** Every readsb-v2 source has its own pacer and reads
   `x-ratelimit-*` / `Retry-After` headers on every response (see
   [Community ADS-B sources](#community-ads-b-sources)). adsb.fi and airplanes.live take
   turns refreshing the area users look at every few seconds. At a modest rate they also fill
   about 100 busy-airspace hotspots wherever FR24 data is stale. If FR24 is down or disabled,
   the fill becomes the global source, and it stops by itself when FR24 recovers. adsb.lol
   has a daily quota, so it only adds a focus poll every few minutes and cached route lookups.
4. **Merges by ICAO hex.** FR24 records without a hex (FAA radar, FLARM, estimated) are
   linked to the hex record as soon as the same aircraft is recognised, so each aircraft
   keeps one id and does not flicker. While one source is actively tracking an aircraft,
   contradicting positions from a second source are ignored.
5. **Prunes on evidence.** An aircraft disappears once every source that tracked it has
   looked at its predicted position and not found it. Aircraft in areas nobody could refresh
   keep coasting (dimmed after 90 s) until `STALE_MAX_SECONDS`.

### Server API

| Endpoint | Returns |
|---|---|
| `GET /api/health` | Counts (also per source in `counts.bySrc`), per-source status (`sources.fr24`, `.adsbfi`, `.airplaneslive`, `.adsblol`, `.weather`: `name, ok, state, lastOk, lastErr, mode, quota?`), request rates, tile coverage |
| `GET /api/flights` | Full snapshot of the merged store |
| `GET /api/flight/:id` | Live metadata + FR24 details (or a cached, quota-aware adsb.lol route fallback) |
| `GET /api/airport/:code/board` | Arrivals / departures (FR24) |
| `GET /api/airport/:icao/layout?bbox=s,w,n,e` | OSM airport layout (cached in `data/cache/osm`) |
| `GET /api/airport/:icao/area?bbox=s,w,n,e` | Diorama / city-life area context (cached in `data/cache/area`) |
| `GET /api/metar/:icao` | Decoded METAR (aviationweather.gov, cached 5 min) |
| `GET /api/weather/owm?lat=&lon=` | OpenWeatherMap current conditions (needs key) |
| `GET /api/weather/tiles/:layer/:z/:x/:y.png` | OWM map tiles: `clouds_new`, `precipitation_new`, `wind_new`, `temp_new` |
| `WS /ws` | JSON protocol: one `snap` on connect, then `u` deltas every `BROADCAST_MS` and `status` every 5 s. Clients send `{type:"view", lat, lon, r}` |
| `WS /ws?v=2&z=1` | Compact binary protocol (what the browser uses), see below |

Large JSON responses (layouts, areas) are gzipped (`HTTP_BROTLI=1`: brotli for clients that accept it; only a few percent smaller on this JSON).

#### Live feed wire format

Render's proxy strips WebSocket compression (`permessage-deflate`), so the browser asks for a compact
binary feed instead (`server/wire.js` encodes, `src/feed/wire.js` decodes; the format is described at the top
of `server/wire.js`). Clients that don't ask for it (older cached bundles, test tools, `HISTORY_TEST_WS`)
keep getting the JSON protocol, and the browser falls back to JSON by itself when a server answers in JSON.

- **Snapshot**: one binary frame, columnar and sorted by ICAO hex, gzipped once and shared by clients that
  connect within a second (`z=1`: the browser inflates it with `DecompressionStream`). ~320 KB instead of
  ~1.9 MB of JSON for 12k aircraft.
- **Updates**: every aircraft has a per-connection index. Metadata (callsign, type, registration, route,
  squawk, category) is sent once, then only changed fields; repeated strings (types, airports, airlines)
  go through a per-connection dictionary. Positions are bit-packed at the JSON's precision (1e-5 deg, 1 ft,
  0.1 deg, 1 kt, 1 fpm, 10 ms), as deltas from the last position that client received (~10 B instead of
  ~65 B). The source tag travels with the position; `fr24Id` is not sent (the browser never uses it).
- **Pacing**: the view message also carries `cam: [lat, lon, heightKm]` (rounded to 0.2 deg), `keep: [ids]`
  (selected / followed / drone / watched flights), `pts: [[lat, lon, km]]` ("near me" area, same coarse
  grid), `bg` (replay) and `hid` (hidden tab: no lat / lon, so it is no fetch focus). A pending position goes
  out once the client's copy is older than ~1 s per 20 km of distance from the camera, at most 60 s inside
  the visible horizon (so nothing gets dimmed as stale that otherwise wouldn't) and 240 s behind it, in a
  hidden tab or during replay. `keep` / `pts` aircraft always get every update. The browser extrapolates
  in between as before.
- **Status**: only `sources` (per-source state, without counters), sent when a source changes state or
  once a minute.

Measured on a production-like model (12k aircraft, FR24 sweep every ~48 s):
JSON ~24 KB/s per tab; binary 2.7 KB/s at the globe view, 1.3 KB/s at an airport, 0.5 KB/s in a hidden tab.

## Data sources & licences

The code in this repository is ISC-licensed. Third-party data and models stay under their
own licences. **Third-party 3D models, their authors, licences (CC BY 4.0 / CC BY 3.0 / CC0)
and our modifications are listed in [ATTRIBUTION.md](ATTRIBUTION.md).** Keep that file, and
the in-app credits, when you redistribute.

- **FlightRadar24** via [FlightRadarAPI](https://github.com/JeanExtreme002/FlightRadarAPI)
  (unofficial SDK, MIT). This project is not affiliated with or endorsed by Flightradar24.
  FR24 data is © Flightradar24 and for personal, non-commercial use only. Respect the
  [FR24 terms](https://www.flightradar24.com/terms-and-conditions) and keep request rates low.
- **[adsb.fi](https://adsb.fi)**: community ADS-B/MLAT data from the
  [adsb.fi open data API](https://github.com/adsbfi/opendata), for personal, non-commercial
  use only. adsb.fi asks users to cite adsb.fi and link to its home page. Data provided by
  [adsb.fi](https://adsb.fi).
- **[airplanes.live](https://airplanes.live)** (optional, off by default): community ADS-B/MLAT
  data under the [airplanes.live terms](https://airplanes.live/terms-of-use) (proprietary;
  personal, non-commercial use; no SLA). The API now asks projects to contact
  contact@airplanes.live for access. Data provided by [airplanes.live](https://airplanes.live).
- **[adsb.lol](https://adsb.lol)**: community ADS-B/MLAT data under
  [ODbL 1.0](https://opendatacommons.org/licenses/odbl/). Routes come from the adsb.lol
  routeset API.

#### Community ADS-B sources

All three answer readsb-v2 JSON (`{ac:[...], now, ...}`) to radius queries of up to 250 NM.
The server is one generic provider (`server/providers/readsb.js`) with per-source settings.
Every request carries `HTTP_USER_AGENT`. Each source tags its observations (`adsbfi`,
`airplaneslive`, `adsblol`), so `/api/health` counts them separately.

| Source | Documented limit | Role here | Default rate |
|---|---|---|---|
| adsb.fi | 1 request/s per IP; 4xx/429 answers count toward a temporary IP ban | focus + fill | focus every `ADSB_FOCUS_SECONDS` (5 s, shared), fill every `ADSB_FILL_GAP_MS` (4 s, shared, only where FR24 is stale and someone is connected), never closer than 2 s |
| airplanes.live | 1 request/s; access now needs approval (HTTP 403 otherwise) | focus + fill (when enabled) | as adsb.fi, alternating with it |
| adsb.lol | daily per-IP quota, currently `x-ratelimit-limit: 500, 500;w=86400` | quota-aware extra | focus at most every 3 min, plus route lookups only for the flight card (cached 6 h) |

Rules for every source:

- `x-ratelimit-limit/-remaining/-reset` (and `ratelimit-*`) are read on every response, both
  successes and 429s.
- The spend is budgeted: (1 − `ADSBLOL_QUOTA_SHARE`), i.e. 10%, of the limit is kept back.
  The rest is spread evenly until the reset, one request every reset ÷ (remaining − reserve).
  At the reserve, or at `remaining: 0`, the source stops until the reset (no retries).
- The adsb.lol quota state survives restarts (`data/cache/quota-adsblol.json`).
- HTTP 429 without quota headers: `Retry-After` is honoured, with an escalating pause.
- HTTP 401/403: paused for 1 h, doubling up to 12 h.
- Other 4xx: paused for 10 min.
- 5xx: paused for 15 s.
- **[OurAirports](https://ourairports.com/data/)**: airports and runways, public domain.
- **[OpenStreetMap](https://www.openstreetmap.org/copyright)**: airport layouts and diorama
  area context via the Overpass API, © OpenStreetMap contributors, ODbL.
- **Esri World Imagery**: satellite basemap, © Esri, Maxar, Earthstar Geographics.
- **Esri World Dark Gray Canvas**: dark basemap, © Esri, HERE, Garmin, © OpenStreetMap contributors, and the GIS user community.
- **[NASA GIBS](https://earthdata.nasa.gov/gibs)**: VIIRS Black Marble night lights, and
  GOES-East/West ABI and Himawari AHI infrared clouds.
- **[NASA SVS Deep Star Maps 2020](https://svs.gsfc.nasa.gov/4851)**: starfield sky box
  (public domain; star data ESA/Gaia/DPAC).
- **[aviationweather.gov](https://aviationweather.gov/data/api/)**: METAR (NOAA / NWS).
- **[Open-Meteo](https://open-meteo.com/)**: current local weather (CC BY 4.0).
- **[RainViewer](https://www.rainviewer.com/)**: global precipitation radar mosaic.
- **[OpenWeather](https://openweathermap.org/)** (optional): current weather and map layers.
  Visible attribution is required: _"Weather data © OpenWeather"_.
- **[CesiumJS](https://cesium.com/platform/cesiumjs/)**: Apache-2.0.

## Known limitations

- **The FlightRadar24 API is unofficial.** It can change or break without notice, and it is
  rate-limited per IP (a handful of requests per minute, HTTP 429 on bursts). Global coverage
  therefore refreshes over tens of seconds, not every second. On a shared cloud IP (Render,
  Fly) expect more 429s. The community ADS-B sources then carry more of the load. Personal,
  non-commercial use only.
- **Community ADS-B coverage is volunteer-driven.** adsb.fi, airplanes.live and adsb.lol are
  dense over Europe and North America and sparse over oceans and parts of Africa and Asia.
  adsb.lol's daily quota is per IP. On a shared cloud IP it may already be used up, and
  `sources.adsblol.mode` then says when it resumes.
- **Overpass latency.** The first visit to an airport fetches its OSM layout (and, for the
  diorama or city life, its area context) from public Overpass mirrors. That can take from
  several seconds to a minute, or fail under load, in which case a procedural layout or
  "airfield only" is shown. Results are cached on disk, so later visits are instant.
- **Boards and flight details** (FR24) are not available in SIM mode or when FR24 is
  disabled. Board rows in SIM mode are simulated.
- **GPU-heavy.** Close-up airports with lighting, ground ops, city life, weather and diorama
  post-processing need a real GPU. In headless or VM browsers that fall back to SwiftShader
  (software WebGL), the app runs at about 1 fps. That is fine for smoke tests, not for use.
  For headless captures on a machine with a GPU, use
  `--use-angle=d3d11 --enable-gpu --ignore-gpu-blocklist` (Windows) instead of SwiftShader.
- **Speech and sound** depend on the browser: ATC voices use the Web Speech API voices that
  are installed, and audio only starts after a click or key press.
- **Logbook and settings** live in `localStorage`, so they are per browser and per device.

## Troubleshooting

| Symptom | What to check |
|---|---|
| Blank globe / "WebGL not supported" | Enable hardware acceleration in the browser; check `chrome://gpu`. WebGL2 is required. |
| Stuck on "Connecting to live traffic…" | Is the backend running on `PORT`? In dev, open the Vite URL (`:5173`), not the backend. Check `/api/health`. The app falls back to SIM automatically if no live source answers. |
| Few or no live aircraft | `/api/health` → `sources.fr24.lastErr` (429 = rate-limited; it backs off by itself), `sources.adsbfi` / `.airplaneslive` / `.adsblol` (`mode` explains pauses such as quota exhausted or access denied). Lower `FR24_MIN_GAP_MS` only if you are not being rate-limited. Check that the `ADSB_SWEEP` value is `auto`. |
| Airport stays flat / no taxiways | Overpass is slow or down. Wait, or set `OVERPASS_URLS` to a faster mirror. Delete `data/cache/osm/<ICAO>.json` to force a refetch. |
| Diorama shows "Map context unavailable — airfield only" | The `/api/airport/:icao/area` Overpass query failed. Retry later, or check `data/cache/area/`. |
| Weather widget shows no OpenWeatherMap data | `OPENWEATHER_API_KEY` is empty (expected: METAR/Open-Meteo still work) or not activated yet (`/api/health` → `sources.weather`). New keys can take up to a couple of hours to activate. |
| No sound | Press `M` (sound starts muted), then click once in the page so the browser allows audio. |
| Render: first request takes ~1 minute | A free instance is cold-starting after idling. |
| Docker / Fly: server fails to create `data/cache/osm` | The mounted volume is root-owned. `chown` it to `node` (uid 1000), or run without the volume. |
| Very low fps | Close the diorama, turn off ground ops (`G`) and shadows, zoom out from airports. Check that the browser is not using software rendering. |

## License

ISC for the code in this repository. Third-party data and models remain under the licences
above and in [ATTRIBUTION.md](ATTRIBUTION.md).

## Deploy: Cloudflare Worker in front, Node backend through cloudflared

The live backend (`server/index.js`) has to run continuously (WebSocket, polling, disk cache), so it
runs on any machine with Node (the Render service, or reached through a Cloudflare Tunnel). The Worker
(`worker/index.js`, `wrangler.jsonc`) serves the site and proxies `/api/*` and `/ws` to it. The
Worker deploys from GitHub through Cloudflare's Git integration (build `npm run build`, deploy
`npx wrangler deploy`). It also does two jobs of its own:

- **Terrain tile cache** — `/terrain/{z}/{x}/{y}.png` fetches AWS Terrain Tiles (Terrarium) and keeps
  them in the edge cache for a year (Cache API) and in the browser for 30 days (`immutable`). Only
  real tile coordinates are accepted (z 0–15, x/y < 2^z); anything else is 400. The terrain worker
  uses this route and falls back to the S3 bucket directly when it fails. `x-terrain-cache: HIT`
  shows edge cache hits. If every response says `MISS` on `*.workers.dev`, attach a custom domain.
  The Node server serves the same route from an in-memory LRU (`server/terrainProxy.js`,
  `TERRAIN_CACHE_MB`, default 64), so a direct Render URL and `npm start` get it too.
- **Keep-alive** — a Cron Trigger (`*/10 * * * *`) GETs `BACKEND_ORIGIN/api/health` so the free
  Render instance never sleeps. See the Render section above for the plan limits.

1. Backend machine: `npm ci && npm run build && npm start` (port 8787), then
   `cloudflared tunnel --url http://localhost:8787` (quick tunnel, prints a `https://….trycloudflare.com`
   URL that changes on every restart) - or a named tunnel on your own domain for a stable URL.
2. Worker: `npm run build && npx wrangler deploy` (or the dashboard's Git integration). Set the Worker
   variable `BACKEND_ORIGIN` to the tunnel URL (Settings -> Variables and Secrets); `keep_vars` keeps
   it across deploys. `https://<worker>.workers.dev/api/health` should then return JSON.
3. A frontend hosted elsewhere (e.g. Vercel) is built with `VITE_API_URL=https://<worker>.workers.dev`
   so its `/api` requests and the `/ws` socket go to the Worker.
