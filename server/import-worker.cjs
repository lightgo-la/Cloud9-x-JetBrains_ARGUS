// A thread of the import (import.mjs), started from its source, because the packed program has no files. `workerData`: the Wasm module, its glue
// code and what to do: "read" turns feeds into games, "collect" makes the library of them.
const { readFileSync, writeFileSync, mkdirSync } = process.getBuiltinModule("node:fs");
const path = process.getBuiltinModule("node:path");
const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");

/** A new instance: one that crashed cannot be used again. */
function start() {
  const lib = new Function(`${workerData.glue}; return wasm_bindgen;`)();
  lib.initSync({ module: workerData.module });
  return lib;
}
let lib = start();

function read({ feed, name, file }) {
  try {
    const games = lib.read_feed(name, readFileSync(file));
    parentPort.postMessage({ feed, games }, [games.buffer]);
  } catch (e) {
    if (e instanceof WebAssembly.RuntimeError) lib = start();
    parentPort.postMessage({ feed, error: `${name}: ${e.code === "ENOENT" ? "missing" : e.message}` });
  }
}

let importer = null;
function collect(m) {
  if (m.lists) {
    importer = new lib.Importer(...m.lists);
    parentPort.postMessage({ feeds: importer.feeds() });
  } else if (m.games) {
    importer.add(m.feed, m.games);
  } else if (m.error) {
    importer.skip(m.feed, m.error);
  } else {
    mkdirSync(path.join(m.out, "games"), { recursive: true });
    let failed = null;
    const put = (name, text) => {
      try {
        writeFileSync(path.join(m.out, name), text);
      } catch (e) {
        failed = e;
        throw e;
      }
    };
    try {
      parentPort.postMessage({ result: JSON.parse(importer.finish({ put })) });
    } catch (e) {
      parentPort.postMessage({ failed: { kind: failed ? "disk" : "empty", message: (failed ?? e).message } });
    }
  }
}
parentPort.on("message", workerData.job === "read" ? read : collect);
