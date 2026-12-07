// Keeps the coach's work in this browser: loaded match files in IndexedDB (about 1 MB each), the draft
// series in localStorage. Nothing leaves the computer. Storage can be missing or full (private
// windows, quotas): every function then reports failure and the app works on without saving.
const DB = "argus-data"; // separate from the background image's database
const STORE = "matches";
const SERIES_KEY = "argus.series.v1";

function open() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: "id" });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function run(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** `[{ id, text }]`; `replace` drops what was stored before. All or nothing. Returns false if it could not be saved. */
export async function saveMatches(list, { replace = false } = {}) {
  try {
    await run("readwrite", (s) => {
      if (replace) s.clear();
      for (const m of list) s.put(m);
    });
    return true;
  } catch (e) {
    console.warn("matches not saved:", e);
    return false;
  }
}

export async function storedMatches() {
  try {
    return (await run("readonly", (s) => s.getAll())) ?? [];
  } catch {
    return [];
  }
}

export async function clearMatches() {
  try {
    await run("readwrite", (s) => s.clear());
  } catch (e) {
    console.warn("stored matches not removed:", e);
  }
}

export function saveSeries(series, link) {
  try {
    localStorage.setItem(SERIES_KEY, JSON.stringify({ series, link }));
  } catch (e) {
    console.warn("draft not saved:", e);
  }
}

const DISCARDED_KEY = "argus.series.discarded";
export const discardedSeries = () => localStorage.getItem(DISCARDED_KEY);
/** The draft that was thrown away last, so that it can be brought back; null: there is none. */
export function keepDiscarded(series) {
  try {
    if (series) localStorage.setItem(DISCARDED_KEY, series);
    else localStorage.removeItem(DISCARDED_KEY);
  } catch (e) {
    console.warn("discarded draft not kept:", e);
  }
}

/** `{ series: string, link: boolean }` or null. The engine validates the series when it is restored. */
export function storedSeries() {
  try {
    const v = JSON.parse(localStorage.getItem(SERIES_KEY));
    return typeof v?.series === "string" ? v : null;
  } catch {
    return null;
  }
}
