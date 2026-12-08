// Schematic Summoner's Rift renderer (no game art). Riot coordinates: blue base
// bottom-left (0,0), red base top-right (15000,15000).

import { getLang, t } from "./i18n.js";

/** Camps and objectives come from the engine in English: `enemy Raptors › Blue`. */
export const campText = (names) => names.split(" › ").map((n) => (n.startsWith("enemy ") ? t("camp_enemy", { c: t(`camp_${n.slice(6)}`) }) : t(`camp_${n}`))).join(" › ");

export const MAP = 15000;
export const GRID = 64;

// Dark-mode sequential ramps, low -> high (low recedes into the dark surface).
export const RAMP_BLUE = ["#0e3d7e", "#1757ac", "#2370cd", "#338ced", "#6aabf1", "#9dc8f7", "#cce3fd"];
export const RAMP_ORANGE = ["#4a200b", "#7a3412", "#b14d1c", "#e76624", "#f39a6b", "#f8c4a4", "#fde3d2"];

const BLUE_CAMPS = [
  ["Blue", 3821, 8101], ["Gromp", 2288, 8448], ["Wolves", 3783, 6495],
  ["Raptors", 7061, 5325], ["Red", 7762, 4011], ["Krugs", 8394, 2641],
];
const RIVER_SUM = 14900;

function hexToRgb(h) {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rampColor(ramp, v) {
  const x = Math.min(1, Math.max(0, v)) * (ramp.length - 1);
  const i = Math.min(ramp.length - 2, Math.floor(x));
  const f = x - i;
  const a = hexToRgb(ramp[i]), b = hexToRgb(ramp[i + 1]);
  return [0, 1, 2].map((k) => Math.round(a[k] + (b[k] - a[k]) * f));
}

export class Minimap {
  /** Walls, lanes and buildings from the engine (argus-domain/terrain.rs), set once at the start. */
  static ground = { lanes: [], walls: [], buildings: [] };

  /** `shown`: the width in CSS pixels at which the map will be seen, if the canvas itself is not on the page. */
  constructor(canvas, shown = 0) {
    this.shown = shown;
    this.c = canvas;
    this.ctx = canvas.getContext("2d");
    this.heatCanvas = document.createElement("canvas");
    this.heatCanvas.width = GRID;
    this.heatCanvas.height = GRID;
    this.base = null;
    this.labels = null;
  }

  get w() { return this.c.width; }
  /** Text and marks are given for a map seen at 640 px. They keep their size on a smaller one, down to 400 px. */
  get k() { return this.w / Math.min(640, Math.max(400, this.shown || this.c.clientWidth || 640)); }

  toPx(x, y) {
    const s = this.w / MAP;
    return [x * s, this.c.height - y * s];
  }

  toWorld(px, py) {
    const s = MAP / this.w;
    return [px * s, (this.c.height - py) * s];
  }

  layer() {
    const b = document.createElement("canvas");
    b.width = this.c.width;
    b.height = this.c.height;
    return b;
  }

  /** The ground, and the names that are drawn over paths and heat. */
  buildBase() {
    const b = this.layer();
    const names = this.layer();
    const n = names.getContext("2d");
    const g = b.getContext("2d");
    const P = (x, y) => this.toPx(x, y);
    const u = this.w / MAP;
    g.fillStyle = "#1d1d1d";
    g.fillRect(0, 0, b.width, b.height);
    // River band (x + y ≈ 14900).
    g.fillStyle = "#252b33";
    g.beginPath();
    g.moveTo(...P(0, RIVER_SUM - 1100));
    g.lineTo(...P(RIVER_SUM - 1100, 0));
    g.lineTo(...P(RIVER_SUM + 1100, 0));
    g.lineTo(...P(0, RIVER_SUM + 1100));
    g.closePath();
    g.fill();
    // Bases.
    for (const [cx, cy, col] of [[0, 0, "rgba(51,140,237,0.16)"], [MAP, MAP, "rgba(235,98,99,0.16)"]]) {
      g.fillStyle = col;
      g.beginPath();
      g.arc(...P(cx, cy), 4300 * u, 0, Math.PI * 2);
      g.fill();
    }
    const trace = (pts) => {
      g.beginPath();
      pts.forEach((c, i) => (i ? g.lineTo(...P(c.x, c.y)) : g.moveTo(...P(c.x, c.y))));
    };
    const { lanes, walls, buildings } = Minimap.ground;
    g.lineCap = g.lineJoin = "round";
    g.strokeStyle = "#333";
    g.lineWidth = 900 * u;
    for (const line of lanes) {
      trace(line);
      g.stroke();
    }
    // Walls: a wide edge of the same colour rounds the corners, a thin lighter one sets them off.
    for (const [color, width, fill] of [["#4a4a4a", 170, false], ["#0f0f0f", 110, true]]) {
      g.strokeStyle = g.fillStyle = color;
      g.lineWidth = width * u;
      for (const w of walls) {
        trace(w);
        g.closePath();
        g.stroke();
        if (fill) g.fill();
      }
    }
    // Buildings: towers as squares, inhibitors as rings, the nexus as a larger one.
    for (const b of buildings) {
      const color = b.side === "blue" ? "#4f7fb5" : "#b35a5a", r = 4 * this.k;
      g.fillStyle = g.strokeStyle = color;
      for (const c of b.towers) {
        const [x, y] = P(c.x, c.y);
        g.fillRect(x - r, y - r, 2 * r, 2 * r);
      }
      g.lineWidth = 2 * this.k;
      for (const [c, size] of [...b.inhibitors.map((c) => [c, 4.5]), [b.nexus, 9]]) {
        g.beginPath();
        g.arc(...P(c.x, c.y), size * this.k, 0, Math.PI * 2);
        g.stroke();
      }
    }
    // Camps and pits.
    n.font = `600 ${11.5 * this.k}px system-ui, sans-serif`;
    n.textAlign = "center";
    n.lineJoin = "round";
    n.lineWidth = 4 * this.k;
    n.strokeStyle = "rgba(20, 20, 20, 0.85)";
    const label = (text, x, y, color) => {
      n.strokeText(text, x, y);
      n.fillStyle = color;
      n.fillText(text, x, y);
    };
    for (const side of [0, 1]) {
      for (const [name, x0, y0] of BLUE_CAMPS) {
        const [x, y] = side ? [RIVER_SUM - x0, RIVER_SUM - y0] : [x0, y0];
        const [px, py] = P(x, y);
        g.fillStyle = side ? "#6b4141" : "#3f5571";
        g.beginPath();
        g.arc(px, py, Math.max(3, this.w / 160), 0, Math.PI * 2);
        g.fill();
        label(campText(name), px, py - 10.5 * this.k, side ? "#d9a3a3" : "#a3c0e2");
      }
    }
    for (const [name, x, y] of [["Dragon", 9866, 4414], ["Baron", 5007, 10471]]) {
      const [px, py] = P(x, y);
      g.strokeStyle = "#8a8a8a";
      g.lineWidth = 1.5 * this.k;
      g.beginPath();
      g.arc(px, py, 600 * u, 0, Math.PI * 2);
      g.stroke();
      label(campText(name), px, py + 600 * u + 14 * this.k, "#c9c9c9");
    }
    this.base = b;
    this.labels = names;
    this.builtFor = this.k;
    this.builtIn = getLang();
  }

  // heat: Float32Array view over Wasm memory (length GRID*GRID, row 0 = top).
  render({ heat = null, peak = 0, ramp = RAMP_BLUE, tracks = [], wards = [], rings = [], players = [] } = {}) {
    if (!this.base || this.base.width !== this.w || this.builtFor !== this.k || this.builtIn !== getLang()) this.buildBase();
    const g = this.ctx;
    g.drawImage(this.base, 0, 0);
    if (heat && peak > 0) {
      const hc = this.heatCanvas.getContext("2d");
      const img = hc.createImageData(GRID, GRID);
      for (let i = 0; i < GRID * GRID; i++) {
        const v = heat[i] / peak;
        if (v <= 0) continue;
        const [r, gg, b] = rampColor(ramp, v);
        img.data[i * 4] = r;
        img.data[i * 4 + 1] = gg;
        img.data[i * 4 + 2] = b;
        img.data[i * 4 + 3] = Math.round(255 * (0.35 + 0.6 * Math.sqrt(v)));
      }
      hc.putImageData(img, 0, 0);
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = "high";
      g.drawImage(this.heatCanvas, 0, 0, this.w, this.c.height);
    }
    for (const tr of tracks) this.drawTrack(tr);
    g.drawImage(this.labels, 0, 0);
    for (const tr of tracks) if (tr.ticks) this.drawMinutes(tr);
    for (const w of wards) this.drawWard(w);
    for (const r of rings) this.drawRing(r);
    for (const p of [...players].sort((a, b) => b.dead - a.dead)) this.drawPlayer(p);
  }

  drawWard({ x, y, color }) {
    const g = this.ctx, r = 5.5 * this.k, [px, py] = this.toPx(x, y);
    g.save();
    g.fillStyle = color;
    g.strokeStyle = "#111";
    g.lineWidth = 1.5 * this.k;
    g.beginPath();
    g.moveTo(px, py - r);
    g.lineTo(px + r, py);
    g.lineTo(px, py + r);
    g.lineTo(px - r, py);
    g.closePath();
    g.fill();
    g.stroke();
    g.restore();
  }

  /** Something happens here: a ring that grows with its age (-1 just coming, 0 now, 1 over). */
  drawRing({ x, y, color, age }) {
    const g = this.ctx, k = this.k, [px, py] = this.toPx(x, y);
    g.save();
    g.globalAlpha = 0.9 * (1 - Math.abs(age));
    g.strokeStyle = color;
    g.lineWidth = 4 * k;
    g.beginPath();
    g.arc(px, py, (age < 0 ? 46 : 46 + 22 * age) * k, 0, Math.PI * 2);
    g.stroke();
    g.restore();
  }

  /** A player: the side's colour, three letters, and a white edge for our own. */
  drawPlayer({ x, y, color, short, us, dead }) {
    const g = this.ctx, k = this.k, [px, py] = this.toPx(x, y);
    g.save();
    g.globalAlpha = dead ? 0.35 : 1;
    g.fillStyle = dead ? "#555" : color;
    g.strokeStyle = us ? "#fff" : "#141414";
    g.lineWidth = 2 * k;
    g.beginPath();
    g.arc(px, py, 11.5 * k, 0, Math.PI * 2);
    g.fill();
    g.stroke();
    g.font = `700 ${8.5 * k}px system-ui, sans-serif`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillStyle = "#0b0b0b";
    g.fillText(short, px, py + 0.5 * k);
    g.restore();
  }

  drawTrack({ pts, color, width = 2, alpha = 1, ticks = false }) {
    const g = this.ctx, k = this.k;
    const n = pts.length / 2;
    if (n < 2) return;
    g.save();
    g.globalAlpha = alpha;
    g.lineJoin = "round";
    g.lineCap = "round";
    // A dark ring keeps overlapping paths separable.
    for (const [stroke, w] of [["#191919", width + 3], [color, width]]) {
      g.strokeStyle = stroke;
      g.lineWidth = w * k;
      g.beginPath();
      for (let i = 0; i < n; i++) {
        const [x, y] = this.toPx(pts[2 * i], pts[2 * i + 1]);
        i ? g.lineTo(x, y) : g.moveTo(x, y);
      }
      g.stroke();
    }
    if (ticks) {
      const [sx, sy] = this.toPx(pts[0], pts[1]);
      g.lineWidth = 2.5 * k;
      g.beginPath();
      g.arc(sx, sy, 7 * k, 0, Math.PI * 2);
      g.stroke();
      // The arrow points where the path last moved: a jungler often stands still at the end.
      const [bx, by] = this.toPx(pts[2 * n - 2], pts[2 * n - 1]);
      for (let i = n - 2; i >= 0; i--) {
        const [ax, ay] = this.toPx(pts[2 * i], pts[2 * i + 1]);
        if (Math.hypot(bx - ax, by - ay) < 6 * k) continue;
        const ang = Math.atan2(by - ay, bx - ax), len = 16 * k;
        g.fillStyle = color;
        g.strokeStyle = "#191919";
        g.lineWidth = 2 * k;
        g.beginPath();
        g.moveTo(bx, by);
        g.lineTo(bx - len * Math.cos(ang - 0.45), by - len * Math.sin(ang - 0.45));
        g.lineTo(bx - len * Math.cos(ang + 0.45), by - len * Math.sin(ang + 0.45));
        g.closePath();
        g.stroke();
        g.fill();
        break;
      }
    }
    g.restore();
  }

  /** 1, 2, 3: where the path is after that many minutes. */
  drawMinutes({ pts, color, step }) {
    const g = this.ctx, k = this.k;
    g.save();
    g.font = `700 ${11 * k}px system-ui, sans-serif`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.lineWidth = 2 * k;
    const minute = 60 / step;
    for (let m = 1; minute * m < pts.length / 2 - 1; m++) {
      const [x, y] = this.toPx(pts[2 * minute * m], pts[2 * minute * m + 1]);
      g.fillStyle = "#191919";
      g.strokeStyle = color;
      g.beginPath();
      g.arc(x, y, 8 * k, 0, Math.PI * 2);
      g.fill();
      g.stroke();
      g.fillStyle = "#fff";
      g.fillText(String(m), x, y + 0.5 * k);
    }
    g.restore();
  }

  cellAt(px, py) {
    const gx = Math.floor((px / this.w) * GRID);
    const gy = Math.floor((py / this.c.height) * GRID);
    if (gx < 0 || gy < 0 || gx >= GRID || gy >= GRID) return -1;
    return gy * GRID + gx;
  }
}
