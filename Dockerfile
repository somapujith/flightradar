# AeroScope 3D — multi-stage image: build the Vite/Cesium client, then run the Node backend
# (serves dist/ + /api/* + WebSocket /ws) as a non-root user.
#
#   docker build -t aeroscope3d .
#   docker run --rm -p 8787:8787 -v aeroscope-cache:/app/data/cache aeroscope3d

ARG NODE_VERSION=24

# ---------------------------------------------------------------- deps: full install (dev deps needed for vite build)
FROM node:${NODE_VERSION}-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# ---------------------------------------------------------------- build: vite build -> /app/dist
FROM deps AS build
# whole build context (filtered by .dockerignore) so new top-level build inputs are picked up
COPY . .
RUN npm run build

# ---------------------------------------------------------------- prod-deps: runtime node_modules only
FROM node:${NODE_VERSION}-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
# cesium is only needed at build time (its static assets are already copied into dist/cesium),
# the server never imports it — drop it to save ~115 MB.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && rm -rf node_modules/cesium node_modules/@cesium

# ---------------------------------------------------------------- runtime
FROM node:${NODE_VERSION}-alpine AS runtime
# tini as PID 1 so SIGTERM from `docker stop` / the host stops node promptly
RUN apk add --no-cache tini
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DIST_DIR=/app/dist

# app code stays root-owned (read-only for the app user); only the cache dir is writable
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY server ./server
# dist/ already contains everything from public/ (data/airports.json, models/*.glb) + cesium assets
COPY --from=build /app/dist ./dist

# runtime cache: OSM airport layouts from Overpass (server/osm.js -> data/cache/osm) and the FR24
# tile split (server/providers/fr24.js -> data/cache/fr24-tiles.json); paths are relative to cwd
RUN mkdir -p /app/data/cache/osm && chown -R node:node /app/data
VOLUME ["/app/data/cache"]

USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server/index.js"]
