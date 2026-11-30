# Third-party asset attribution

AeroScope's own code is ISC-licensed (see `package.json`). The 3D models in
`public/models/web/` are **third-party works** under the licences listed below; they are
**not** covered by the code licence. The procedural models in `public/models/*.glb`
(built by `scripts/build-models.mjs`) are original to this project.

The interface uses IBM Plex Sans and IBM Plex Mono, copyright IBM Corp., under the
SIL Open Font License 1.1. The bundled webfonts are served locally from `public/fonts/`;
the original license texts are included alongside them.

The models are prepared by `scripts/import-models.mjs`. Unless a row says otherwise, these are
the **modifications** we made to every model: converted or re-packed as binary glTF (.glb);
node transforms baked into the vertices; rotated to the project convention (+Y up, nose/front
+Z); uniformly scaled to real-world metres (the target size is in the "Scale" column); origin
moved to the bounding-box centre (aircraft: fuselage centreline; vehicles: on the ground);
primitives merged per material, vertices welded and deduplicated, unused data pruned;
animations removed; provenance written into `asset.copyright`. We did not change any textures or
colours unless a row says so. For delivery, `scripts/optimize-models.mjs` then compresses every
file: vertex data quantized (KHR_mesh_quantization) and meshopt-compressed
(EXT_meshopt_compression), PNG textures re-encoded as lossless WebP (EXT_texture_webp).
At runtime the aircraft additionally get a livery UV set and procedurally generated moving parts
(landing gear where the mesh has none, flaps, spoilers, engine fan faces:
`src/render/aircraftRig.js`); gear and propellers that a model already has are animated.

CC BY licences require credit wherever the models are shown. Keep this file in the repository
and show a short credit line in the app's about/credits UI, for example:
*"3D aircraft: amvlab, Nobilis 2, Sofyan Kurniawan (Oyan3D), BlenderCommunityHead, Nobilis the Palaeovespa (CC BY 4.0); Zuujis, Kenney, kazuma (CC0); Poly by Google, KolosStudios, Eric Wilson (CC BY 3.0)"*.
None of the authors endorse this project.

Licence texts:
- CC BY 4.0: https://creativecommons.org/licenses/by/4.0/
- CC BY 3.0: https://creativecommons.org/licenses/by/3.0/
- CC0 1.0: https://creativecommons.org/publicdomain/zero/1.0/

## Aircraft (`public/models/web/*.glb`)

| File | Title | Author | Source | Licence | Scale / notes |
|---|---|---|---|---|---|
| `narrow.glb` | A320 (no-logo variant) | amvlab | [amvlab/aircraft-models `models/A320_nologo.glb`](https://github.com/amvlab/aircraft-models) | CC BY 4.0 | length 37.57 m |
| `narrow_b737.glb` | B737 (no-logo variant) | amvlab | [amvlab/aircraft-models `models/B737_nologo.glb`](https://github.com/amvlab/aircraft-models) | CC BY 4.0 | length 39.5 m |
| `regional.glb` | B737 (no-logo variant) | amvlab | [amvlab/aircraft-models `models/B737_nologo.glb`](https://github.com/amvlab/aircraft-models) | CC BY 4.0 | **Scaled down to 31.7 m (E175 size)** as a stand-in regional jet |
| `wide.glb` | A350 (no-logo variant) | amvlab | [amvlab/aircraft-models `models/A350_nologo.glb`](https://github.com/amvlab/aircraft-models) | CC BY 4.0 | length 66.8 m |
| `wide_b787.glb` | B787 (no-logo variant) | amvlab | [amvlab/aircraft-models `models/B787_nologo.glb`](https://github.com/amvlab/aircraft-models) | CC BY 4.0 | length 56.7 m |
| `heavy.glb` | A380 (no-logo variant) | amvlab | [amvlab/aircraft-models `models/A380_nologo.glb`](https://github.com/amvlab/aircraft-models) | CC BY 4.0 | source was about 2.4× too large; scaled to 72.72 m |
| `wide_b789.glb` | Boeing 787-9 | [Nobilis 2](https://sketchfab.com/nobilishornet2) | [Sketchfab](https://sketchfab.com/3d-models/boeing-787-9-b6711e2e698e4e469675c1154a50b7a3), copy taken from [gods-eye-view](https://github.com/bilawalsidhu/gods-eye-view/tree/880a672b5e16ad3e41d318801d3a5203f9201923/public/models) | CC BY 4.0 | length 62.8 m. Upstream changes (gods-eye-view): simplified, textures cut to 256 px WebP, re-oriented, centred |
| `bizjet.glb` | 1990 Cessna Citation, Texture Detailed, Exterior | [BlenderCommunityHead](https://sketchfab.com/maximgad) | [Sketchfab](https://sketchfab.com/3d-models/1990-cessna-citation-texture-detailed-exterior-a78839624fe64900a8352cb23462350a), copy taken from gods-eye-view (link above) | CC BY 4.0 | native size kept (15.8 m). Same upstream changes as above |
| `turboprop.glb` | ATR 72 - 600 | [Sofyan Kurniawan (Oyan3D)](https://sketchfab.com/sofyankurniawan) | [Sketchfab](https://sketchfab.com/3d-models/atr-72-600-1e1a7186f7444d288675262fcee44744), copy taken from gods-eye-view | CC BY 4.0 | length 27.17 m. Upstream changes: textures removed and their main colours baked into the material factors |
| `light.glb` | Cessna 172 | [Nobilis the Palaeovespa (nobilishornet)](https://sketchfab.com/nobilishornet) (credited as "e737" in the mirror) | [Sketchfab](https://sketchfab.com/3d-models/cessna-172-64cddaee5aff470682659a8c08525046), copy taken from gods-eye-view | CC BY 4.0 | length 8.28 m. Same upstream changes as above |
| `heavy_b744.glb` | B744 | Zuujis | [zuujis-cc0/free-game-assets release v1.0.0](https://github.com/zuujis-cc0/free-game-assets/releases/tag/v1.0.0) | CC0 1.0 | length 70.66 m |
| `bizjet_lj45.glb` | LJ45 | Zuujis | same release | CC0 1.0 | length 17.68 m |
| `bizjet_g650.glb` | G650 | Zuujis | same release | CC0 1.0 | length 30.41 m |
| `light_c208.glb` | C208B | Zuujis | same release | CC0 1.0 | length 12.67 m |
| `heli_cc0.glb` | Helicopter | kazuma | [Poly Pizza](https://poly.pizza/m/EQJ2MECUbx) | CC0 1.0 | length 12.1 m |

The Sketchfab licences were checked on 2026-11-29 with Sketchfab's public model-metadata API.
Every page reports "CC Attribution". (A Bell 206 model was evaluated but not shipped because its licence could not be verified at the source.) We downloaded nothing from Sketchfab
itself: these files come from the public GitHub mirror, which records the licence and source
of each one.

## Airport vehicles (`public/models/web/props/*.glb`)

| File | Title | Author | Source | Licence | Scale / notes |
|---|---|---|---|---|---|
| `follow_me.glb` | taxi | Kenney | [Car Kit 3.1](https://kenney.nl/assets/car-kit) | CC0 1.0 | 4.6 m, used as a follow-me car. Texture now embedded |
| `catering_truck.glb` | delivery | Kenney | Car Kit 3.1 | CC0 1.0 | 7.2 m |
| `fire_truck.glb` | firetruck | Kenney | Car Kit 3.1 | CC0 1.0 | 10.5 m |
| `ambulance.glb` | ambulance | Kenney | Car Kit 3.1 | CC0 1.0 | 6.2 m |
| `police.glb` | police | Kenney | Car Kit 3.1 | CC0 1.0 | 4.9 m |
| `service_van.glb` | van | Kenney | Car Kit 3.1 | CC0 1.0 | 5.0 m |
| `pickup.glb` | truck | Kenney | Car Kit 3.1 | CC0 1.0 | 5.3 m |
| `cone.glb` | cone | Kenney | Car Kit 3.1 | CC0 1.0 | ×1.15 |
| `apron_bus.glb` | Bus | Poly by Google | [Poly Pizza](https://poly.pizza/m/4CPpvEmrMoF) | CC BY 3.0 | 13.5 m |
| `fuel_truck.glb` | Truck Tank | KolosStudios | [Poly Pizza](https://poly.pizza/m/64ayx6pW3O) | CC BY 3.0 | 9.5 m. **Recoloured**: cab and tank changed from military green and red to white and grey |
| `baggage_tractor.glb` | Golf cart | Eric Wilson | [Poly Pizza](https://poly.pizza/m/cHsYy--qKC0) | CC BY 3.0 | 2.9 m, used as a baggage tractor |
| `forklift.glb` | Forklift | KolosStudios | [Poly Pizza](https://poly.pizza/m/DTQBuenKJY) | CC BY 3.0 | 3.3 m |

Several of these vehicles are stylised or toy-like, so they were also **narrowed** to a realistic
width (follow-me 1.95 m, catering 2.4 m, fire truck 2.6 m, ambulance 2.3 m, police 1.95 m,
van 2.1 m, pickup 2.05 m, bus 3.0 m, fuel truck 2.55 m, baggage tractor 1.5 m). Only the
side-to-side axis is scaled, so the wheels stay round.

No openly licensed models with a direct download were found for these, so the app keeps its
procedural versions: pushback tug, baggage carts, jet bridge, control tower, windsock, and a
dedicated regional jet (CRJ or E-Jet).

## Star field sky box (`public/sky/{2048,1024}/*.{avif,webp}`)

| Files | Source | Author / credit | Licence | Changes |
|---|---|---|---|---|
| `2048/` and `1024/`: `px` `nx` `py` `ny` `pz` `nz` (`.avif`, `.webp`) | [NASA SVS "Deep Star Maps 2020"](https://svs.gsfc.nasa.gov/4851), file `starmap_2020_8k.exr` (8192×4096, celestial ICRF/J2000 coordinates) | NASA/Goddard Space Flight Center Scientific Visualization Studio. Star data: Gaia DR2 (ESA/Gaia/DPAC), Hipparcos, Tycho-2 | Public domain ("All of our content is in the public domain (unless otherwise noted)", [SVS help/FAQ](https://svs.gsfc.nasa.gov/help/)); no exception is noted on the page. Credit is given as requested | Converted by `scripts/build-sky.mjs`: equirectangular → six 2048 px cube faces in Cesium's sky-box (TEME/ICRF) orientation, 3×3 supersampled, tone-mapped from linear HDR (exposure 0.75, soft shoulder, black clip), saturation ×0.85; 2048 px (desktop) and 1024 px (phones / low tier) faces, AVIF q62 4:4:4 with WebP q85 fallback |

The app also shows this credit in Cesium's credit display. The source EXR is not in the
repository; to rebuild, download it from the page above and run
`node scripts/build-sky.mjs <starmap_2020_8k.exr> public/sky`.

## Night lights (streamed at run time, `src/nightlights/`)

Nothing is stored in the repository and no API key is used; both sources are credited in Cesium's
credit display while their layer is on screen.

- **NASA Black Marble**: NASA GIBS `VIIRS_Black_Marble` (2016 composite, WMTS
  `GoogleMapsCompatible_Level8`), courtesy NASA Earth Observatory / NASA GIBS, public domain. It is
  shown as imagery from orbit (only where its ~500 m texels are not magnified), soft-keyed so that
  only the lights overlay the ground at regional scale, and used as a smooth (B-spline resampled)
  brightness field that modulates the procedural lights.
- **OpenStreetMap / OpenMapTiles / OpenFreeMap**: vector tiles from
  [OpenFreeMap](https://openfreemap.org) (`https://tiles.openfreemap.org/planet`, OpenMapTiles
  schema). Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), ODbL;
  schema/tiles © [OpenMapTiles](https://openmaptiles.org). Roads, land use, buildings, points of
  interest and aeroways are painted in the browser into procedural city-light imagery (a derived
  rendering, not a copy of the data).

## 3D terrain (streamed at run time, `src/terrain/`)

Elevation comes from the [Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) open dataset
on AWS (Terrarium PNG encoding, originally produced by Mapzen, now maintained on the AWS Registry of
Open Data). Tiles are fetched directly by the browser from the public S3 bucket
`elevation-tiles-prod`; nothing is stored in the repository and no API key is used. The app credits
"AWS Terrain Tiles (Mapzen; SRTM, EU-DEM, GMTED, ETOPO1 & national DEMs)" in Cesium's credit display.

Changes: heights are resampled onto Cesium's geographic tile grid, oceans are clamped to sea level,
the airport-relative height model is applied (airports flattened to the field elevation, heights
near an airport expressed relative to it) and per-vertex normals are derived for relief shading.

The Terrain Tiles are composited from these sources, whose notices are reproduced as required
(see the dataset's [attribution page](https://github.com/tilezen/joerd/blob/master/docs/attribution.md)):

- ArcticDEM: DEM(s) were created from DigitalGlobe, Inc., imagery and funded under National Science
  Foundation awards 1043681, 1559691, and 1542736.
- Australia: © Commonwealth of Australia (Geoscience Australia) 2017.
- Austria: © offene Daten Österreichs – Digitales Geländemodell (DGM) Österreich.
- Canada: contains information licensed under the Open Government Licence – Canada.
- Europe: produced using Copernicus data and information funded by the European Union – EU-DEM layers.
- Global ETOPO1: Amante, C. and B. W. Eakins, 2009. ETOPO1 1 Arc-Minute Global Relief Model:
  Procedures, Data Sources and Analysis. NOAA Technical Memorandum NESDIS NGDC-24. National
  Geophysical Data Center, NOAA. doi:10.7289/V5C8276M.
- Mexico: Fuente: INEGI, Continental relief, 2016.
- New Zealand: Copyright 2011 Crown copyright (c) Land Information New Zealand and the New Zealand
  Government (All rights reserved).
- Norway: © Kartverket.
- United Kingdom: © Environment Agency copyright and/or database right 2015. All rights reserved.
- United States 3DEP (formerly NED), GMTED2010 and SRTM: released as public domain (USGS / NASA).

## 3D city buildings (streamed at run time, `src/cities/`)

Building footprints and heights come from [OpenFreeMap](https://openfreemap.org/) vector tiles
(free, no API key; `https://tiles.openfreemap.org/planet`), which follow the
[OpenMapTiles](https://openmaptiles.org/) schema (`building` layer: `render_height`,
`render_min_height`, `colour`, `hide_3d`) and are built from [OpenStreetMap](https://www.openstreetmap.org/copyright)
data. Tiles are fetched directly by the browser; nothing is stored in the repository. The app
credits "OpenFreeMap © OpenMapTiles © OpenStreetMap contributors" in Cesium's credit display
whenever buildings are shown.

- Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), available under the
  [Open Database License (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/).
- Vector tile schema and generation © [OpenMapTiles](https://www.openmaptiles.org/) (schema: CC-BY 4.0;
  data in the tiles: ODbL). Tile hosting by OpenFreeMap (MIT-licensed project).

Changes: footprints are clipped to their tile, simplified and extruded in the browser; buildings
whose height is not mapped get an estimated height (local built-up density, footprint size, nearby
mapped heights, regional prior); facades, roofs, rooftop plant and window lighting are procedural.
The vector tiles are decoded by a small built-in decoder (no third-party code added).

## Weather, clouds and snow (streamed at run time, `src/weather/`)

Live conditions come from [Open-Meteo](https://open-meteo.com/) (weather API, data
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), "Weather data by Open-Meteo.com"), METAR
observations from the NOAA Aviation Weather Center (US Government work, public domain), satellite
clouds from NASA GIBS (GOES-East/West ABI and Himawari AHI clean IR, public domain) and the radar
mosaic from [RainViewer](https://www.rainviewer.com/); the imagery credits are shown in Cesium's credit
display. The volumetric clouds, fog banks and rain shafts use procedural noise generated in the
browser (no third-party assets). The snow-cover overlay is painted at run time from the same
Esri World Imagery tiles the globe already shows (credited there); nothing is stored.
