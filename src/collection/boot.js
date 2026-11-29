// AeroScope add-on: Spotter's Logbook — collection of liveries / types / airports / registrations,
// achievements with XP levels, and hidden easter eggs. Toggle with the dock button or "I".
import "./collection.css";
import { Logbook } from "./tracker.js";
import { LogbookUI } from "./ui.js";
import { Eggs } from "./eggs.js";

let tries = 0;
function install() {
  const R = window.__radar;
  if (!R?.ctx?.layer || !R.viewer) { if (++tries < 2000) setTimeout(install, 400); return; }
  if (window.__collection) return; // HMR / double import guard
  try {
    const book = new Logbook(R);
    const ui = new LogbookUI(R, book);
    const eggs = new Eggs(R, book, ui);
    window.__collection = {
      book, ui, eggs,
      open: tab => { ui.toggle(true); if (tab) ui.setTab(tab); },
      close: () => ui.toggle(false),
      get data() { return book.book; },
    };
  } catch (e) { console.error("[collection] install failed", e); }
}
if (typeof window !== "undefined") setTimeout(install, 400);
