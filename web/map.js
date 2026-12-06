// Schematic Summoner's Rift renderer (no game art). Riot coordinates: blue base
// bottom-left (0,0), red base top-right (15000,15000).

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
  constructor(canvas) {
    this.c = canvas;
    this.ctx = canvas.getContext("2d");
    this.heatCanvas = document.createElement("canvas");
    this.heatCanvas.width = GRID;
    this.heatCanvas.height = GRID;
    this.base = null;
  }

  get w() { return this.c.width; }

  toPx(x, y) {
    const s = this.w / MAP;
    return [x * s, this.c.height - y * s];
  }

  toWorld(px, py) {
    const s = MAP / this.w;
    return [px * s, (this.c.height - py) * s];
  }

  buildBase() {
    const b = document.createElement("canvas");
    b.width = this.c.width;
    b.height = this.c.height;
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
    // Lanes.
    g.strokeStyle = "#343434";
    g.lineCap = "round";
    g.lineJoin = "round";
    g.lineWidth = 900 * u;
    const lane = (pts) => {
      g.beginPath();
      pts.forEach(([x, y], i) => (i ? g.lineTo(...P(x, y)) : g.moveTo(...P(x, y))));
      g.stroke();
    };
    lane([[1150, 3600], [1150, 13750], [11300, 13750]]);
    lane([[3600, 1150], [13750, 1150], [13750, 11300]]);
    lane([[3300, 3300], [11600, 11600]]);
    // Camps and pits.
    g.font = `${Math.max(9, Math.round(this.w / 64))}px system-ui, sans-serif`;
    g.textAlign = "center";
    for (const side of [0, 1]) {
      for (const [name, x0, y0] of BLUE_CAMPS) {
        const [x, y] = side ? [RIVER_SUM - x0, RIVER_SUM - y0] : [x0, y0];
        const [px, py] = P(x, y);
        g.fillStyle = side ? "#6b4141" : "#3f5571";
        g.beginPath();
        g.arc(px, py, Math.max(3, this.w / 160), 0, Math.PI * 2);
        g.fill();
        g.fillStyle = "#7a7a7a";
        g.fillText(name, px, py - this.w / 90);
      }
    }
    for (const [name, x, y] of [["Dragon", 9866, 4414], ["Baron", 5007, 10471]]) {
      const [px, py] = P(x, y);
      g.strokeStyle = "#8a8a8a";
      g.lineWidth = 1.5;
      g.beginPath();
      g.arc(px, py, 600 * u, 0, Math.PI * 2);
      g.stroke();
      g.fillStyle = "#9c9c9c";
      g.fillText(name, px, py + 600 * u + this.w / 55);
    }
    this.base = b;
  }

  // heat: Float32Array view over Wasm memory (length GRID*GRID, row 0 = top).
  render({ heat = null, peak = 0, ramp = RAMP_BLUE, tracks = [] } = {}) {
    if (!this.base || this.base.width !== this.c.width) this.buildBase();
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
  }

  drawTrack({ pts, color, width = 2, alpha = 1, ticks = false }) {
    const g = this.ctx;
    const n = pts.length / 2;
    if (n < 2) return;
    g.save();
    g.globalAlpha = alpha;
    g.lineJoin = "round";
    g.lineCap = "round";
    // 2px surface ring keeps overlapping paths separable.
    for (const [stroke, w] of [["#191919", width + 3], [color, width]]) {
      g.strokeStyle = stroke;
      g.lineWidth = w;
      g.beginPath();
      for (let i = 0; i < n; i++) {
        const [x, y] = this.toPx(pts[2 * i], pts[2 * i + 1]);
        i ? g.lineTo(x, y) : g.moveTo(x, y);
      }
      g.stroke();
    }
    if (ticks) {
      // Dot every 30 s (6 samples at 5 s); start ring and end arrow.
      g.fillStyle = color;
      for (let i = 6; i < n - 1; i += 6) {
        const [x, y] = this.toPx(pts[2 * i], pts[2 * i + 1]);
        g.beginPath();
        g.arc(x, y, 3, 0, Math.PI * 2);
        g.fill();
      }
      const [sx, sy] = this.toPx(pts[0], pts[1]);
      g.strokeStyle = color;
      g.lineWidth = 2;
      g.beginPath();
      g.arc(sx, sy, 6, 0, Math.PI * 2);
      g.stroke();
      const [ax, ay] = this.toPx(pts[2 * n - 4], pts[2 * n - 3]);
      const [bx, by] = this.toPx(pts[2 * n - 2], pts[2 * n - 1]);
      const ang = Math.atan2(by - ay, bx - ax);
      if (Math.hypot(bx - ax, by - ay) > 0.5) {
        g.beginPath();
        g.moveTo(bx, by);
        g.lineTo(bx - 10 * Math.cos(ang - 0.45), by - 10 * Math.sin(ang - 0.45));
        g.lineTo(bx - 10 * Math.cos(ang + 0.45), by - 10 * Math.sin(ang + 0.45));
        g.closePath();
        g.fill();
      }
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
