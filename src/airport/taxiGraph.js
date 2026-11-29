// Taxi network graph (local airport meters) with Dijkstra routing.
export class TaxiGraph {
  constructor() {
    this.nodes = []; // {x, y, edges:[{to, len, cost}], twy:bool, rwy:bool}
    this.keyMap = new Map();
  }

  node(key, x, y) {
    let i = this.keyMap.get(key);
    if (i === undefined) {
      i = this.nodes.length;
      this.nodes.push({ x, y, edges: [], twy: false, rwy: false });
      this.keyMap.set(key, i);
    }
    return i;
  }

  edge(i, j, mul = 1) {
    if (i === j) return;
    const a = this.nodes[i], b = this.nodes[j];
    const len = Math.hypot(a.x - b.x, a.y - b.y);
    if (a.edges.some(e => e.to === j)) return;
    a.edges.push({ to: j, len, cost: len * mul });
    b.edges.push({ to: i, len, cost: len * mul });
  }

  addWay(ids, pts, kind) {
    let prev = -1;
    for (let k = 0; k < pts.length; k++) {
      const i = this.node(ids ? ids[k] : `${kind}:${pts[k][0].toFixed(1)},${pts[k][1].toFixed(1)}`, pts[k][0], pts[k][1]);
      if (kind === "rwy") this.nodes[i].rwy = true; else this.nodes[i].twy = true;
      if (prev >= 0) this.edge(prev, i, kind === "rwy" ? 25 : kind === "lane" ? 1.15 : 1);
      prev = i;
    }
  }

  /** connect nearly coincident nodes from different ways (imperfect OSM joins) */
  weld(tol = 5) {
    const cell = new Map();
    const key = (x, y) => `${Math.floor(x / tol)}:${Math.floor(y / tol)}`;
    this.nodes.forEach((n, i) => {
      const k = key(n.x, n.y);
      if (!cell.has(k)) cell.set(k, []);
      cell.get(k).push(i);
    });
    this.nodes.forEach((n, i) => {
      const cx = Math.floor(n.x / tol), cy = Math.floor(n.y / tol);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        for (const j of cell.get(`${cx + dx}:${cy + dy}`) || []) {
          if (j <= i) continue;
          const m = this.nodes[j];
          if (Math.hypot(n.x - m.x, n.y - m.y) <= tol) this.edge(i, j, 1);
        }
      }
    });
  }

  nearest(x, y, pred = n => n.twy, maxD = Infinity) {
    let best = -1, bd = maxD;
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      if (!n.edges.length || !pred(n, i)) continue;
      const d = Math.hypot(n.x - x, n.y - y);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  route(from, to) {
    if (from < 0 || to < 0) return null;
    if (from === to) return [from];
    const N = this.nodes.length;
    const dist = new Float64Array(N).fill(Infinity), prev = new Int32Array(N).fill(-1);
    const heap = [[0, from]];
    dist[from] = 0;
    const push = item => {
      heap.push(item);
      let i = heap.length - 1;
      while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; }
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === i) break;
          [heap[m], heap[i]] = [heap[i], heap[m]]; i = m;
        }
      }
      return top;
    };
    while (heap.length) {
      const [d, u] = pop();
      if (u === to) break;
      if (d > dist[u]) continue;
      for (const e of this.nodes[u].edges) {
        const nd = d + e.cost;
        if (nd < dist[e.to]) { dist[e.to] = nd; prev[e.to] = u; push([nd, e.to]); }
      }
    }
    if (!Number.isFinite(dist[to])) return null;
    const path = [];
    for (let u = to; u !== -1; u = prev[u]) path.push(u);
    return path.reverse();
  }

  /** size of the connected component containing node i */
  componentSize(i) {
    const seen = new Set([i]), stack = [i];
    while (stack.length) for (const e of this.nodes[stack.pop()].edges) if (!seen.has(e.to)) { seen.add(e.to); stack.push(e.to); }
    return seen.size;
  }
}
