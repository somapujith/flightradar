// Statistics dashboard for the traffic explorer: one cheap pass over the scoped rows (~1 Hz),
// rendered as small HTML/SVG widgets. Clicks are handled by the explorer via data-* attributes.
import { AIRLINE_NAMES, TYPE_NAMES } from "../data/aircraftTypes.js";
import { CATS, CAT_SHORT, CAT_COLOR, EMERG, FPM, catIcon, catName, esc, fmtAlt, fmtN, rampCss } from "./util.js";

const BIN_FT = 2000, BINS = 23; // 0 .. 46,000 ft
const GROUND_LOOKUPS = 3000; // max nearest-airport queries per refresh

export function computeStats(rows, airports) {
  const st = {
    total: rows.length, air: 0, gnd: 0, hist: new Array(BINS).fill(0), cats: Object.fromEntries(CATS.map(c => [c, 0])),
    emerg: [], high: null, fast: null, climb: null, desc: null, airlines: [], types: [], airports: [], sumKt: 0,
  };
  const al = new Map(), ty = new Map(), ap = new Map();
  const apKey = new Map(); // raw code -> canonical key (or "")
  const key = code => {
    if (!code) return "";
    let k = apKey.get(code);
    if (k === undefined) { const a = airports?.get(code); k = a ? a.iata || a.icao : ""; apKey.set(code, k); }
    return k;
  };
  const bump = (k, f) => {
    if (!k) return;
    let o = ap.get(k);
    if (!o) ap.set(k, (o = { code: k, out: 0, in: 0, gnd: 0 }));
    o[f]++;
  };
  let lookups = 0;
  for (const r of rows) {
    if (r.gnd) {
      st.gnd++;
      if (airports && lookups < GROUND_LOOKUPS && r.e) {
        lookups++;
        const n = airports.nearest(r.e.lat, r.e.lon, 5000);
        if (n) bump(n.ap.iata || n.ap.icao, "gnd");
      }
    } else {
      st.air++;
      const ft = r.altFt || 0;
      st.hist[Math.min(BINS - 1, Math.max(0, Math.floor(ft / BIN_FT)))]++;
      if (ft < 65000 && r.kt < 800) {
        st.sumKt += r.kt;
        if (!st.high || ft > st.high.altFt) st.high = r;
        if (!st.fast || r.kt > st.fast.kt) st.fast = r;
        if (!st.climb || r.vs > st.climb.vs) st.climb = r;
        if (!st.desc || r.vs < st.desc.vs) st.desc = r;
      }
    }
    if (st.cats[r.cat] !== undefined) st.cats[r.cat]++;
    if (r.emerg) st.emerg.push(r);
    if (r.al) al.set(r.al, (al.get(r.al) || 0) + 1);
    if (r.type) ty.set(r.type, (ty.get(r.type) || 0) + 1);
    bump(key(r.from), "out");
    bump(key(r.to), "in");
  }
  const top = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n);
  st.airlines = top(al, 7);
  st.types = top(ty, 7);
  st.airports = [...ap.values()].map(o => ((o.t = o.out + o.in + o.gnd), o)).sort((a, b) => b.t - a.t).slice(0, 6)
    .map(o => ((o.ap = airports?.get(o.code)), o));
  // snapshot record values so the cards don't drift between refreshes
  for (const k of ["high", "fast", "climb", "desc"]) {
    const r = st[k];
    st[k] = r && { id: r.id, cs: r.cs, type: r.type, altFt: r.altFt, kt: r.kt, vs: r.vs, alName: r.alName };
  }
  return st;
}

function histogram(hist) {
  const max = Math.max(1, ...hist);
  if (!hist.some(Boolean)) return `<div class="trx-none">No airborne traffic in this scope</div>`;
  const W = 230, H = 74, bw = W / hist.length;
  const bars = hist.map((n, i) => {
    const h = n ? Math.max(2, (n / max) * (H - 4)) : 0;
    const lo = i * BIN_FT, hi = lo + BIN_FT;
    return `<rect x="${(i * bw + 0.6).toFixed(1)}" y="${(H - h).toFixed(1)}" width="${(bw - 1.2).toFixed(1)}" height="${h.toFixed(1)}" rx="1.4" fill="${rampCss(lo + BIN_FT / 2)}"><title>${fmtN(lo)}–${fmtN(hi)} ft: ${fmtN(n)} aircraft</title></rect>`;
  }).join("");
  const grid = [0.25, 0.5, 0.75].map(f => `<line x1="0" x2="${W}" y1="${(H - f * (H - 4)).toFixed(1)}" y2="${(H - f * (H - 4)).toFixed(1)}" />`).join("");
  return `<svg class="trx-hist" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Altitude histogram"><g class="grid">${grid}</g>${bars}</svg>
    <div class="trx-axis"><span>0</span><span>10k</span><span>20k</span><span>30k</span><span>40k ft</span></div>
    <div class="trx-axis-note">peak ${fmtN(max)} / 2,000 ft band</div>`;
}

function barList(items, max, attr, label) {
  if (!items.length) return `<div class="trx-none">No data</div>`;
  return items.map(([k, n]) => `<button class="trx-bar" ${attr}="${esc(k)}" title="Show in list">
      <span class="lbl">${label(k)}</span><span class="n">${fmtN(n)}</span>
      <i style="width:${((n / max) * 100).toFixed(1)}%"></i></button>`).join("");
}

function record(r, title, value, cls) {
  if (!r) return `<div class="trx-rec empty"><label>${title}</label><b>—</b></div>`;
  return `<button class="trx-rec ${cls}" data-id="${esc(r.id)}" title="Select & follow ${esc(r.cs)}">
    <label>${title}</label><b>${value}</b><span>${esc(r.cs)}<small>${esc(r.type || "")}</small></span></button>`;
}

export function renderStats(el, st, scopeLabel) {
  const pct = n => (st.total ? Math.round((n / st.total) * 100) : 0);
  const avgKt = st.air ? st.sumKt / st.air : 0;
  const catTotal = Math.max(1, CATS.reduce((s, c) => s + st.cats[c], 0));
  const cats = CATS.filter(c => st.cats[c]);
  const emerg = st.emerg.length
    ? `<div class="trx-alert"><div class="hd"><i></i>Emergency squawks</div>${st.emerg.slice(0, 6).map(r =>
      `<button data-id="${esc(r.id)}"><b>${esc(r.cs)}</b><span class="sq">${r.sq}</span><span>${esc(EMERG[r.sq])}</span><em>${fmtAlt(r.altFt, r.gnd)}</em></button>`).join("")}</div>`
    : "";
  const apMax = Math.max(1, ...st.airports.map(a => a.t));
  el.innerHTML = `
  <div class="trx-scope-note">${esc(scopeLabel)} · refreshed every second</div>
  ${emerg}
  <div class="trx-kpis">
    <div class="trx-kpi"><label>Tracked</label><b>${fmtN(st.total)}</b><small>aircraft</small></div>
    <div class="trx-kpi air"><label>Airborne</label><b>${fmtN(st.air)}</b><small>${pct(st.air)}% · ${fmtN(avgKt)} kt avg</small></div>
    <div class="trx-kpi gnd"><label>On ground</label><b>${fmtN(st.gnd)}</b><small>${pct(st.gnd)}%</small></div>
    <button class="trx-kpi sq ${st.emerg.length ? "hot" : ""}" data-act="emerg" title="Filter emergency squawks"><label>Squawk 7x00</label><b>${st.emerg.length}</b><small>${st.emerg.length ? "active" : "none"}</small></button>
  </div>
  <section class="trx-card"><h4>Altitude profile <span>airborne</span></h4>${histogram(st.hist)}</section>
  <section class="trx-card"><h4>Fleet mix <span>by category</span></h4>
    <div class="trx-stack">${cats.map(c => `<i style="width:${((st.cats[c] / catTotal) * 100).toFixed(2)}%;background:${CAT_COLOR[c]}" title="${esc(catName(c))}: ${fmtN(st.cats[c])}"></i>`).join("")}</div>
    <div class="trx-catlegend">${cats.map(c => `<button data-cat="${c}" title="Show ${esc(catName(c))} in list">
      <i class="ico" style="--c:${CAT_COLOR[c]};-webkit-mask-image:url(${catIcon(c)});mask-image:url(${catIcon(c)})"></i>${CAT_SHORT[c]}<b>${fmtN(st.cats[c])}</b></button>`).join("")}</div>
  </section>
  <div class="trx-two">
    <section class="trx-card"><h4>Top airlines</h4>${barList(st.airlines, st.airlines[0]?.[1] || 1, "data-al",
      k => `${esc(AIRLINE_NAMES[k] || k)}<em>${esc(k)}</em>`)}</section>
    <section class="trx-card"><h4>Top types</h4>${barList(st.types, st.types[0]?.[1] || 1, "data-type",
      k => `${esc(TYPE_NAMES[k] || k)}${TYPE_NAMES[k] ? `<em>${esc(k)}</em>` : ""}`)}</section>
  </div>
  <section class="trx-card"><h4>Busiest airports <span>by traffic routed / parked nearby</span></h4>
    ${st.airports.length ? `<div class="trx-aps">${st.airports.map(a => `<button data-ap="${esc(a.code)}" title="Fly to ${esc(a.ap?.name || a.code)}">
      <b>${esc(a.code)}</b><span class="city">${esc(a.ap?.city || a.ap?.name || "")}</span>
      <span class="io"><em class="o" title="Departures (routed from)">↗ ${a.out}</em><em class="i" title="Arrivals (routed to)">↘ ${a.in}</em><em class="g" title="On the ground nearby">● ${a.gnd}</em></span>
      <i style="width:${((a.t / apMax) * 100).toFixed(1)}%"></i></button>`).join("")}</div>` : `<div class="trx-none">No route information in this scope</div>`}
  </section>
  <section class="trx-card"><h4>Records <span>click to follow</span></h4>
    <div class="trx-recs">
      ${record(st.high, "Highest", st.high ? fmtAlt(st.high.altFt, false) : "", "hi")}
      ${record(st.fast, "Fastest", st.fast ? `${fmtN(st.fast.kt)} kt` : "", "fa")}
      ${record(st.climb && st.climb.vs > 0.5 ? st.climb : null, "Best climb", st.climb ? `+${fmtN(st.climb.vs * FPM)} fpm` : "", "up")}
      ${record(st.desc && st.desc.vs < -0.5 ? st.desc : null, "Steepest descent", st.desc ? `${fmtN(st.desc.vs * FPM)} fpm` : "", "dn")}
    </div>
  </section>`;
}
