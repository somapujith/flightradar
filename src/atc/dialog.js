// Radio exchanges (controller call + pilot readback) built from the phraseology toolkit.
// Every function returns [{ unit, who: "atc" | "pilot", t, s, cs }]. Timing is decided by the caller.
import { L, RWY, FREQ, ALT, LEVEL, REF, REFS, DIGITS, LETTER, WIND, HDG, SPD, unitCall, variant, tok, finish } from "./phrase.js";

const A = (unit, line) => finish({ unit, who: "atc", ...line });
const P = (unit, line) => finish({ unit, who: "pilot", ...line });
const station = (C, unit) => tok(unitCall(C.ap, unit));
const facingWord = h => ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"][Math.round(((h % 360) + 360) % 360 / 45) % 8];

/** context: { ap, us, freqs, letter, wind, qnh, inhg, ta } */
const pressure = C => (C.us ? L`altimeter ${DIGITS(String(Math.round((C.inhg || 29.92) * 100)))}` : L`QNH ${DIGITS(String(C.qnh || 1013))}`);

export function clearance(C, F) {
  const u = "DEL", cs = F.cs, rw = RWY(F.rwy);
  const climb = ALT(C.us ? 5000 : C.initAlt || 6000);
  const v = variant(F.id + "clr", [0, 1]);
  return [
    P(u, L`${station(C, u)}, ${F.csW}, ${F.stand ? L`stand ${REF(F.stand)}, ` : ""}information ${LETTER(C.letter)}, request clearance to ${F.other}`),
    C.us
      ? A(u, L`${cs}, cleared to ${F.other} airport as filed, maintain ${climb}, expect ${ALT(10000)} one zero minutes after departure, departure frequency ${FREQ(C.freqs.dep)}, squawk ${DIGITS(F.squawk)}`)
      : A(u, L`${cs}, cleared to ${F.other} via flight planned route, runway ${rw}, climb ${climb}, squawk ${DIGITS(F.squawk)}${v ? ", information " : ""}${v ? LETTER(C.letter) : ""}${v ? " is current" : ""}`),
    P(u, L`Cleared to ${F.other}, ${C.us ? "as filed" : L`runway ${rw}`}, ${C.us ? "maintain" : "climb"} ${climb}, squawk ${DIGITS(F.squawk)}, ${cs}`),
    A(u, L`${cs}, readback correct${C.us ? "" : L`, contact Ground ${FREQ(C.freqs.gnd)} when ready`}`),
  ];
}

export function push(C, F, { facing, pushback = true }) {
  const u = "GND", cs = F.cs;
  if (!pushback) return [
    P(u, L`${station(C, u)}, ${F.csW}, ${F.stand ? L`stand ${REF(F.stand)}, ` : ""}request start-up`),
    A(u, L`${cs}, start-up approved${C.us ? "" : L`, ${pressure(C)}`}`),
    P(u, L`Start-up approved, ${cs}`),
  ];
  const f = facingWord(facing);
  return [
    P(u, L`${station(C, u)}, ${F.csW}, ${F.stand ? L`${C.us ? "gate" : "stand"} ${REF(F.stand)}, ` : ""}request push${C.us ? "back" : " and start"}`),
    C.us ? A(u, L`${cs}, push back approved, tail ${facingWord(facing + 180)}`)
      : A(u, L`${cs}, push and start approved, facing ${f}`),
    P(u, C.us ? L`Push back approved, ${cs}` : L`Push and start approved, facing ${f}, ${cs}`),
  ];
}

export function taxiOut(C, F, { rwy, route }) {
  const u = "GND", cs = F.cs, rw = RWY(rwy);
  const via = route?.length ? L` via ${REFS(route)}` : "";
  return C.us ? [
    P(u, L`${station(C, u)}, ${cs}, ready to taxi${F.letter !== false ? L` with ${LETTER(C.letter)}` : ""}`),
    A(u, L`${cs}, runway ${rw}, taxi${via || " via the parallel taxiway"}${route?.length > 1 ? L`, hold short of runway ${rw}` : ""}`),
    P(u, L`Runway ${rw}, taxi${via}, ${cs}`),
  ] : [
    P(u, L`${cs}, request taxi`),
    A(u, L`${cs}, taxi to holding point runway ${rw}${via}${variant(F.id + "tx", ["", L`, ${pressure(C)}`])}`),
    P(u, L`Taxi to holding point runway ${rw}${via}, ${cs}`),
  ];
}

export function toTower(C, F) {
  const u = "GND", cs = F.cs;
  return [
    A(u, L`${cs}, ${C.us ? "monitor" : "contact"} Tower ${FREQ(C.freqs.twr)}${variant(F.id + "tt", [", good day", ", bye bye", ""])}`),
    P(u, L`${C.us ? "Monitor" : ""} Tower ${FREQ(C.freqs.twr)}, ${cs}`),
  ];
}

export function holdReady(C, F, { rwy, number, lineupNow, wind }) {
  const u = "TWR", cs = F.cs, rw = RWY(rwy);
  const out = [P(u, L`${station(C, u)}, ${F.csW}, ${C.us ? "holding short" : "holding point"} runway ${rw}, ready for departure`)];
  if (lineupNow === "takeoff") out.push(...takeoff(C, F, { rwy, wind }));
  else if (lineupNow) out.push(...lineUp(C, F, { rwy }));
  else {
    out.push(A(u, L`${cs}, ${station(C, u)}, ${C.us ? L`hold short runway ${rw}` : "hold position"}${number > 1 ? `, number ${number} for departure` : ""}`));
    out.push(P(u, C.us ? L`Holding short ${rw}, ${cs}` : L`Holding, ${cs}`));
  }
  return out;
}

export function lineUp(C, F, { rwy }) {
  const u = "TWR", cs = F.cs, rw = RWY(rwy);
  return [A(u, L`${cs}, runway ${rw}, line up and wait`), P(u, L`Line up and wait runway ${rw}, ${cs}`)];
}

export function takeoff(C, F, { rwy, wind }) {
  const u = "TWR", cs = F.cs, rw = RWY(rwy);
  return C.us ? [
    A(u, L`${cs}, ${variant(F.id + "rh", ["", "fly runway heading, ", ""])}wind ${WIND(wind, true)}, runway ${rw}, cleared for takeoff`),
    P(u, L`Cleared for takeoff ${rw}, ${cs}`),
  ] : [
    A(u, L`${cs}, wind ${WIND(wind, false)}, runway ${rw}, cleared for take-off`),
    P(u, L`Cleared for take-off runway ${rw}, ${cs}`),
  ];
}

export function toDeparture(C, F) {
  const u = "TWR", cs = F.cs;
  return [
    A(u, L`${cs}, contact ${station(C, "DEP")} ${FREQ(C.freqs.dep)}${variant(F.id + "gd", [", good day", ", goodbye", ""])}`),
    P(u, L`${FREQ(C.freqs.dep)}, ${cs}${variant(F.id + "pg", [", good day", ""])}`),
  ];
}

export function depCheckIn(C, F, { altFt, climbFt }) {
  const u = "DEP", cs = F.cs;
  return [
    P(u, L`${station(C, u)}, ${F.csW}, passing ${LEVEL(altFt, C.ta)}, climbing ${LEVEL(climbFt, C.ta)}`),
    A(u, L`${cs}, ${station(C, u)}, ${C.us ? "radar contact" : "identified"}, climb ${LEVEL(climbFt + (C.us ? 12000 : 9000), C.ta)}`),
    P(u, L`Climb ${LEVEL(climbFt + (C.us ? 12000 : 9000), C.ta)}, ${cs}`),
  ];
}

export function appCheckIn(C, F, { altFt, rwy }) {
  const u = "APP", cs = F.cs, rw = RWY(rwy);
  const lvl = Math.max(4000, Math.round(altFt / 1000) * 1000);
  const to = Math.min(lvl - 1000, C.us ? 5000 : 4000);
  return [
    P(u, L`${station(C, u)}, ${F.csW}, ${lvl > altFt + 300 ? "level" : "descending"} ${LEVEL(lvl, C.ta)}, information ${LETTER(C.letter)}`),
    C.us
      ? A(u, L`${cs}, ${station(C, u)}, descend and maintain ${ALT(to)}, ${pressure(C)}, expect ILS runway ${rw}`)
      : A(u, L`${cs}, ${station(C, u)}, descend altitude ${ALT(to)}, ${pressure(C)}, expect ILS approach runway ${rw}`),
    P(u, C.us ? L`Down to ${ALT(to)}, expect ILS ${rw}, ${cs}` : L`Descend altitude ${ALT(to)}, ${pressure(C)}, ${cs}`),
  ];
}

export function ilsClear(C, F, { rwy, hdg, spd }) {
  const u = "APP", cs = F.cs, rw = RWY(rwy);
  const turn = hdg != null ? L`turn ${hdg.dir} heading ${HDG(hdg.h)}, ` : "";
  return [
    A(u, L`${cs}, ${turn}${spd ? L`reduce speed ${SPD(spd)}, ` : ""}cleared ILS approach runway ${rw}${C.us ? "" : ", report established"}`),
    P(u, L`${hdg ? L`${hdg.dir === "left" ? "Left" : "Right"} heading ${HDG(hdg.h)}, ` : ""}${spd ? L`speed ${SPD(spd)}, ` : ""}cleared ILS runway ${rw}, ${cs}`),
  ];
}

export function appToTower(C, F) {
  const u = "APP", cs = F.cs;
  return [
    A(u, L`${cs}, contact ${station(C, "TWR")} ${FREQ(C.freqs.twr)}`),
    P(u, L`Tower ${FREQ(C.freqs.twr)}, ${cs}`),
  ];
}

export function towerCheckIn(C, F, { rwy, number, clearNow, wind }) {
  const u = "TWR", cs = F.cs, rw = RWY(rwy);
  const out = [P(u, L`${station(C, u)}, ${F.csW}, ${C.us ? L`ILS runway ${rw}` : L`established ILS runway ${rw}`}`)];
  if (clearNow) out.push(...landClear(C, F, { rwy, wind }));
  else {
    out.push(A(u, L`${cs}, ${station(C, u)}, ${C.us ? L`runway ${rw}, continue` : "continue approach"}${number > 1 ? `, number ${number}` : ""}`));
    out.push(P(u, L`Continue${number > 1 ? `, number ${number}` : ""}, ${cs}`));
  }
  return out;
}

export function landClear(C, F, { rwy, wind }) {
  const u = "TWR", cs = F.cs, rw = RWY(rwy);
  return C.us ? [
    A(u, L`${cs}, runway ${rw}, cleared to land, wind ${WIND(wind, true)}`),
    P(u, L`Cleared to land ${rw}, ${cs}`),
  ] : [
    A(u, L`${cs}, wind ${WIND(wind, false)}, runway ${rw}, cleared to land`),
    P(u, L`Cleared to land runway ${rw}, ${cs}`),
  ];
}

export function vacate(C, F, { exit, side }) {
  const u = "TWR", cs = F.cs;
  const how = exit ? L`vacate ${side ? `${side} ` : ""}via ${REF(exit)}` : L`vacate ${side || "next available"}${side ? " when able" : ""}`;
  return C.us ? [
    A(u, L`${cs}, turn ${side || "off"} ${exit ? L`at ${REF(exit)}` : "next available"}, contact Ground ${FREQ(C.freqs.gnd)}`),
    P(u, L`${exit ? L`${REF(exit)}, ` : ""}Ground ${FREQ(C.freqs.gnd)}, ${cs}`),
  ] : [
    A(u, L`${cs}, ${how}, contact Ground ${FREQ(C.freqs.gnd)}`),
    P(u, L`${exit ? L`Via ${REF(exit)}, ` : ""}Ground ${FREQ(C.freqs.gnd)}, ${cs}`),
  ];
}

export function gndCheckIn(C, F, { rwy, exit, stand, route }) {
  const u = "GND", cs = F.cs, rw = RWY(rwy);
  const via = route?.length ? L` via ${REFS(route)}` : "";
  const dest = stand ? L`${C.us ? "gate" : "stand"} ${REF(stand)}` : tok(C.us ? "the ramp" : "the apron");
  return [
    P(u, C.us ? L`${station(C, u)}, ${cs}, clear of ${rw}${exit ? L` at ${REF(exit)}` : ""}${stand ? L`, to ${dest}` : ""}`
      : L`${station(C, u)}, ${cs}, runway ${rw} vacated${exit ? L` via ${REF(exit)}` : ""}${stand ? L`, for ${dest}` : ""}`),
    A(u, L`${cs}, ${station(C, u)}, taxi to ${dest}${via}`),
    P(u, L`Taxi to ${dest}${via}, ${cs}`),
  ];
}

export function goAround(C, F, { rwy, alt }) {
  const u = "TWR", cs = F.cs;
  return [
    P(u, L`${cs}, going around`),
    A(u, L`${cs}, roger, ${C.us ? "fly runway heading" : "climb straight ahead"}, ${C.us ? "climb and maintain" : "altitude"} ${ALT(alt || 3000)}, contact ${station(C, "APP")} ${FREQ(C.freqs.app)}`),
    P(u, L`${C.us ? "Runway heading" : "Straight ahead"}, ${ALT(alt || 3000)}, ${FREQ(C.freqs.app)}, ${cs}`),
  ];
}
