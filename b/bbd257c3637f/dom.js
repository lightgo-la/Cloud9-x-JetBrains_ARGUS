// Small helpers every module uses. No state but the copy of what this browser refuses to store.
import { escapeHtml } from "./md.js";

export const $ = (id) => document.getElementById(id);
export const esc = escapeHtml;
/** Gold with its sign: +1,200 or −350; signed after rounding, so what rounds to nothing is 0, not −0. */
export const goldText = (g) => {
  const r = Math.round(g);
  return `${r > 0 ? "+" : r < 0 ? "−" : ""}${Math.abs(r).toLocaleString()}`;
};

/** YYYY-MM-DD of a moment, on the reader's calendar. */
export const localDay = (at = new Date()) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

/** `<option>` with an escaped value and label. */
export const option = (value, label, selected) => `<option value="${escapeHtml(value)}"${selected ? " selected" : ""}>${escapeHtml(label)}</option>`;

/** Seconds as m:ss; 179.6 is 3:00, not 2:60. */
export const mmss = (s) => {
  const n = Math.round(s);
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
};

/**
 * localStorage that cannot fail: blocked (cookies off, some private windows) or full, the app goes on with a copy in memory that lasts
 * until the page is closed. `set` tells whether the value was really stored.
 */
const memory = new Map();
export const local = {
  get(key) {
    if (memory.has(key)) return memory.get(key);
    try { return localStorage.getItem(key); } catch { return null; }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
      memory.delete(key);
      return true;
    } catch {
      memory.set(key, String(value));
      return false;
    }
  },
  remove(key) {
    memory.delete(key);
    try { localStorage.removeItem(key); } catch { memory.set(key, null); }
  },
};

/** Events of a `text/event-stream` answer. */
export async function* sseEvents(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let cut;
    while ((cut = buf.indexOf("\n\n")) >= 0) {
      const ev = /^event: (\w+)\ndata: (.*)$/s.exec(buf.slice(0, cut));
      buf = buf.slice(cut + 2);
      if (ev) yield { event: ev[1], data: JSON.parse(ev[2]) };
    }
  }
}

/** Runs `render`, which rebuilds `box`, and gives the keyboard focus back to the same control (or the first one, if it is gone). */
export function keepFocus(box, render) {
  const a = document.activeElement;
  if (!a || a === box || !box.contains(a)) return render();
  const name = (e) => {
    const data = [...e.attributes].filter((x) => /^data-(id|act|field|role|value|apply|fill|which)$/.test(x.name)).map((x) => `[${x.name}="${CSS.escape(x.value)}"]`).join("");
    return e.id ? `#${CSS.escape(e.id)}` : data && e.tagName.toLowerCase() + data;
  };
  const card = a.parentElement?.closest("[data-id]");
  const own = name(a);
  const selector = own && `${card && box.contains(card) ? `${name(card)} ` : ""}${own}`;
  render();
  ((selector && box.querySelector(selector)) || box.querySelector("button:not(:disabled), input:not(:disabled)"))?.focus({ preventScroll: true });
}
