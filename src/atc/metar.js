// Raw METAR decoder (ICAO + US formats) -> structured fields used by the ATIS generator.
// Falls back to the backend's decoded JSON fields (wdir, wspd, visib, clouds, ...) when the raw text is absent.

const WX_DESC = { MI: "shallow", BC: "patches of", PR: "partial", DR: "low drifting", BL: "blowing", SH: "showers of", TS: "thunderstorm", FZ: "freezing" };
const WX_PHEN = {
  DZ: "drizzle", RA: "rain", SN: "snow", SG: "snow grains", IC: "ice crystals", PL: "ice pellets", GR: "hail", GS: "small hail",
  UP: "precipitation", BR: "mist", FG: "fog", FU: "smoke", VA: "volcanic ash", DU: "dust", SA: "sand", HZ: "haze",
  PO: "dust whirls", SQ: "squalls", FC: "funnel cloud", SS: "sandstorm", DS: "duststorm",
};

/** "-SHRA" -> "light showers of rain", "+TSRA" -> "thunderstorm with heavy rain", "VCSH" -> "showers in the vicinity" */
export function wxPhrase(tok) {
  const m = tok.match(/^([-+]|VC)?((?:MI|BC|PR|DR|BL|SH|TS|FZ)?)((?:DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|VA|DU|SA|HZ|PO|SQ|FC|SS|DS)*)$/);
  if (!m || (!m[2] && !m[3])) return null;
  const [, int, desc, phenAll] = m;
  const phen = (phenAll.match(/../g) || []).map(p => WX_PHEN[p]);
  const intW = int === "-" ? "light " : int === "+" ? "heavy " : "";
  let s;
  if (desc === "TS") s = `thunderstorm${phen.length ? ` with ${intW}${phen.join(" and ")}` : ""}`;
  else if (desc === "SH") s = `${intW}${phen.length ? `showers of ${phen.join(" and ")}` : "showers"}`;
  else s = `${intW}${desc ? WX_DESC[desc] + " " : ""}${phen.join(" and ")}`;
  if (int === "VC") s = `${s.trim()} in the vicinity`;
  return s.trim();
}

const COVER = { FEW: "few", SCT: "scattered", BKN: "broken", OVC: "overcast" };

export function parseMetar(m) {
  if (!m) return null;
  const out = {
    raw: m.raw || "", time: null, wind: null, vis: null, wx: [], clouds: [], cavok: false, nsc: false, skc: false,
    temp: Number.isFinite(m.temp) ? Math.round(m.temp) : null, dewp: Number.isFinite(m.dewp) ? Math.round(m.dewp) : null,
    qnh: Number.isFinite(m.altim) ? Math.round(m.altim) : null, inhg: null, nosig: false, cat: m.cat || "",
  };
  const body = (out.raw.split(/\s(?:RMK|TEMPO|BECMG)\s/)[0] || "").trim();
  const toks = body ? body.split(/\s+/) : [];
  let sawVis = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    let x;
    if ((x = t.match(/^\d{2}(\d{4})Z$/))) out.time = x[1];
    else if ((x = t.match(/^(\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?(KT|MPS|KMH)$/))) {
      const f = x[4] === "MPS" ? 1.94384 : x[4] === "KMH" ? 0.539957 : 1;
      out.wind = { dir: x[1] === "VRB" ? "VRB" : +x[1], spd: Math.round(+x[2] * f), gst: x[3] ? Math.round(+x[3] * f) : 0 };
    } else if ((x = t.match(/^(\d{3})V(\d{3})$/)) && out.wind) { out.wind.from = +x[1]; out.wind.to = +x[2]; }
    else if (t === "CAVOK") { out.cavok = true; out.vis = { m: 10000, ge10: true }; sawVis = true; }
    else if (!sawVis && (x = t.match(/^(\d{4})(NDV)?$/)) && i > 1) { const v = +x[1]; out.vis = { m: v >= 9999 ? 10000 : v, ge10: v >= 9999 }; sawVis = true; }
    else if (!sawVis && (x = t.match(/^(P|M)?(?:(\d+)|(\d+)\/(\d+))SM$/))) {
      // "10SM", "P6SM", "1/2SM", "M1/4SM" — and "1 1/2SM" (whole part in the previous token)
      let sm = x[2] ? +x[2] : +x[3] / +x[4];
      if (x[3] && /^\d$/.test(toks[i - 1] || "")) sm += +toks[i - 1];
      out.vis = { sm, plus: x[1] === "P", minus: x[1] === "M" };
      sawVis = true;
    } else if (/^(NSC|NCD)$/.test(t)) out.nsc = true;
    else if (/^(SKC|CLR)$/.test(t)) out.skc = true;
    else if ((x = t.match(/^(FEW|SCT|BKN|OVC)(\d{3}|\/\/\/)(CB|TCU)?$/))) out.clouds.push({ cover: x[1], base: x[2] === "///" ? null : +x[2] * 100, type: x[3] || "" });
    else if ((x = t.match(/^VV(\d{3}|\/\/\/)$/))) out.clouds.push({ cover: "VV", base: x[1] === "///" ? null : +x[1] * 100, type: "" });
    else if ((x = t.match(/^(M?\d{2})\/(M?\d{2})?$/))) {
      const n = s => (s ? (s[0] === "M" ? -+s.slice(1) : +s) : null);
      out.temp = n(x[1]); if (x[2]) out.dewp = n(x[2]);
    } else if ((x = t.match(/^Q(\d{4})$/))) out.qnh = +x[1];
    else if ((x = t.match(/^A(\d{4})$/))) out.inhg = +x[1] / 100;
    else if (t === "NOSIG") out.nosig = true;
    else if (i > 1 && !/^(AUTO|COR|METAR|SPECI|\d{4}V\d{4}|R\d+.*|\/+)$/.test(t)) { const w = wxPhrase(t); if (w) out.wx.push(w); }
  }
  // fall back to decoded JSON fields
  if (!out.wind && m.wdir != null && m.wspd != null) out.wind = { dir: m.wdir === "VRB" ? "VRB" : +m.wdir, spd: +m.wspd || 0, gst: +m.wgst || 0 };
  if (!out.vis && m.visib != null) {
    const v = String(m.visib);
    out.vis = { sm: parseFloat(v) || 0, plus: v.includes("+") };
  }
  if (!out.clouds.length && Array.isArray(m.clouds)) {
    for (const c of m.clouds) if (COVER[c.cover]) out.clouds.push({ cover: c.cover, base: c.base ?? null, type: "" });
    if (m.clouds.some(c => /CAVOK/.test(c.cover))) out.cavok = true;
    if (m.clouds.some(c => /SKC|CLR/.test(c.cover))) out.skc = true;
  }
  if (out.qnh == null && out.inhg) out.qnh = Math.round(out.inhg * 33.8639);
  if (out.inhg == null && out.qnh) out.inhg = Math.round(out.qnh * 0.0295300 * 100) / 100;
  if (out.wind && out.wind.dir === 0 && out.wind.spd === 0) out.wind.calm = true;
  return out;
}

export { COVER };
