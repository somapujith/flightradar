import "./flightPreview.css";

const number = value => typeof value === "number" && Number.isFinite(value);
const format = value => Math.round(value).toLocaleString("en-US");

/** Pointer-only preview. The selected flight card provides the same data for touch/keyboard. */
export class FlightPreview {
  constructor(root = document.body) {
    this.el = document.createElement("aside");
    this.el.id = "flight-preview";
    this.el.className = "flight-preview";
    this.el.hidden = true;
    this.el.setAttribute("aria-hidden", "true");
    this.el.innerHTML = `<div class="fp-heading"><strong class="fp-callsign"></strong><span class="fp-type"></span></div>
      <div class="fp-route"><span class="fp-from"></span><span class="fp-route-line" aria-hidden="true">→</span><span class="fp-to"></span></div>
      <div class="fp-readings"><div><span>Altitude</span><b class="fp-alt"></b></div><div><span>Ground speed</span><b class="fp-speed"></b></div></div>
      <div class="fp-footer"><span class="fp-status"></span><span>Click to explore</span></div>`;
    this.fields = {};
    for (const name of ["callsign", "type", "from", "to", "alt", "speed", "status"]) this.fields[name] = this.el.querySelector(`.fp-${name}`);
    root.appendChild(this.el);
    this.key = "";
  }

  show(entry, point) {
    if (!entry?.ac || !number(point?.x) || !number(point?.y)) { this.hide(); return; }
    const { ac } = entry, meta = ac.meta || {};
    const values = {
      callsign: meta.cs || meta.fl || meta.reg || String(ac.id || "Unknown aircraft").toUpperCase(),
      type: meta.type || "Type unavailable",
      from: meta.from || ac.origin?.iata || ac.origin?.icao || "Unknown origin",
      to: meta.to || ac.dest?.iata || ac.dest?.icao || "Unknown destination",
      alt: entry.gnd ? "On ground" : number(entry.altFt) ? `${format(entry.altFt)} ft` : "Unavailable",
      speed: number(entry.gs) ? `${format(entry.gs / 0.514444)} kt` : "Unavailable",
      status: entry.gnd === true ? "On ground" : entry.gnd === false ? "Airborne" : "Position available",
    };
    const key = Object.values(values).join("\u0000");
    const resized = this.viewportWidth !== innerWidth || this.viewportHeight !== innerHeight;
    if (key !== this.key) {
      for (const name of Object.keys(values)) this.fields[name].textContent = values[name];
      this.key = key;
    }
    const measure = this.el.hidden || key !== this.measuredKey || resized;
    this.el.hidden = false;
    if (measure) {
      this.width = this.el.offsetWidth;
      this.height = this.el.offsetHeight;
      this.measuredKey = key;
      this.viewportWidth = innerWidth;
      this.viewportHeight = innerHeight;
    }
    const margin = 12, gap = 18;
    let x = point.x + gap, y = point.y + gap;
    if (x + this.width > innerWidth - margin) x = point.x - this.width - gap;
    if (y + this.height > innerHeight - margin) y = point.y - this.height - gap;
    x = Math.round(Math.max(margin, Math.min(x, innerWidth - this.width - margin)));
    y = Math.round(Math.max(margin, Math.min(y, innerHeight - this.height - margin)));
    if (x !== this.x) { this.el.style.left = `${x}px`; this.x = x; }
    if (y !== this.y) { this.el.style.top = `${y}px`; this.y = y; }
  }

  hide() { this.el.hidden = true; }

  destroy() { this.el.remove(); }
}
