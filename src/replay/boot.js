// AeroScope add-on: traffic replay. Scrub back through the last 60 minutes of real traffic around
// the airport you are looking at (a go-around, the morning arrival rush), at 1x / 4x / 16x, then
// return to live. History comes from the server's recorder (server/history.js, /api/history).
//  - controller.js: replay clock, history loading, the hooks into the aircraft layer / selection /
//    sun (the live feed keeps running untouched underneath)
//  - track.js: one aircraft's recorded samples, Hermite-interpolated, drawn like a live track
//  - ui.js: the compact scrubber, shown only while an airport is open (no dock button / panel)
// Automation / other add-ons: window.__radar.replay
//   .enter(minutesAgo) .live() .seek(minutesAgo) .speed(x) .pause(on) .state() .controller
import "./replay.css";
import { Replay } from "./controller.js";
import { ReplayBar } from "./ui.js";

let installed = false;
const poll = setInterval(() => {
  const R = window.__radar;
  const c = R?.ctx;
  if (installed || !R?.viewer || !R.state || !c?.live?.aircraftValues || !c.layer?.setTrail || !c.env || !c.heights || !c.sim) return;
  installed = true;
  clearInterval(poll);
  try { install(R); } catch (e) { console.error("[replay] install failed", e); }
}, 300);

function install(R) {
  const replay = new Replay(R);
  const bar = new ReplayBar(R, replay);
  const ago = m => replay.serverNow() - Number(m) * 60e3;
  R.replay = {
    controller: replay, bar,
    enter: minsAgo => replay.enter(ago(minsAgo)),
    seek: minsAgo => (replay.active ? (replay.seek(ago(minsAgo)), true) : replay.enter(ago(minsAgo))),
    live: () => replay.goLive(replay.lagMs() < 20e3),
    speed: x => replay.setSpeed(x),
    pause: on => replay.setPaused(on !== false),
    state: () => replay.snapshot(),
  };
}
