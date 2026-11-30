// Snow lying on the ground at the weather location (0..1): from the model's snow depth, while it
// snows, or below freezing after recent snow (METAR RESN). Published as
// window.__weatherState.snowCover, which feeds
//   - the ground snow drawn by the globe shader (src/terrain/snow.js + shading.js): fresh snow below
//     the snowline around the weather point, on top of the snowline / climatology snow
//   - the airport surfaces / buildings, which draw their own snow
//
// The old imagery overlay (a second, procedurally painted copy of the satellite map) is retired:
// its tiles re-fetched and repainted the base imagery a few at a time, so while they streamed in
// the ground showed hard-edged rectangular tile patches, the partial-alpha paint read as a beige
// wash, and it cost a worker plus a second download of every base tile. The shader snow covers
// the same ground (fields, forest partly, no water) seamlessly, so an opt-in copy would only paint
// a second, mismatched layer of snow on top. (Its tile painter and worker were removed.)

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const fin = (v, d = 0) => (Number.isFinite(v) ? v : d);

export class SnowCover {
  constructor(viewer) {
    this.viewer = viewer;
    this.cover = 0;
    this.target = 0;
    this.hidden = false;
  }

  /** snow lying on the ground at the weather location (0..1) */
  setWeather(wx) {
    if (!wx) { this.target = 0; return; }
    const temp = fin(wx.tempC, 5);
    let t = clamp(fin(wx.snowDepthM, 0) / 0.05, 0, 1);
    if (wx.precipType === "snow") t = Math.max(t, clamp(0.55 + fin(wx.precipRate, 0) * 0.15, 0, 1) * (temp <= 1.5 ? 1 : 0.45));
    if (/\bRE(?:SH)?SN\b/.test(wx.metar?.raw || "") && temp <= 1) t = Math.max(t, 0.6);
    if (wx.forced && wx.precipType === "snow") t = Math.max(t, 0.9);
    if (temp > 5) t *= 0.35; // thawing: only patches
    this.target = t;
  }

  /** eases the cover towards the target (~6 s), so a weather change doesn't pop the ground white */
  update({ dt }) {
    const d = clamp(fin(dt, 0), 0, 1);
    this.cover += (this.target - this.cover) * Math.min(1, d / 6);
    if (this.cover < 0.004) this.cover = 0;
  }

  setHidden(v) { this.hidden = !!v; }
  owns() { return false; }
  info() { return { cover: +this.cover.toFixed(2), target: +this.target.toFixed(2), ground: window.__snow?.info?.() ?? null }; }
  destroy() { this.cover = 0; this.target = 0; }
}
