// Add-on loader: every feature folder with a boot.js (src/<feature>/boot.js) is bundled and
// started automatically. Add-ons self-install by waiting for window.__radar (see main.js).
const mods = import.meta.glob("./*/boot.js", { eager: true });
if (import.meta.env.DEV) console.debug("[addons]", Object.keys(mods));
