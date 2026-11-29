import { initStartup, setStartupLoading } from "./ui/startup.js";

// Show the lightweight entry screen before downloading and evaluating the globe.
initStartup();
import("./main.js").catch(error => {
  console.error("[startup]", error);
  setStartupLoading("We couldn’t start your radar. Please try again.", true);
});
