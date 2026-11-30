// Off-main-thread generation of the volumetric cloud noise (see noiseGen.js), ~1.5 s once per session.
import { makeShape, makeDetail, makeWeather } from "./noiseGen.js";

self.onmessage = ev => {
  const { S = 64, D = 32, N = 512 } = ev.data || {};
  try {
    const shape = makeShape(S), detail = makeDetail(D), weather = makeWeather(N);
    self.postMessage({ S, D, N, shape, detail, weather }, [shape.buffer, detail.buffer, weather.buffer]);
  } catch (e) {
    self.postMessage({ error: String(e?.message || e) });
  }
};
