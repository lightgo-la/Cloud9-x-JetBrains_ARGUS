// The files that come with ARGUS: beside this one, or inside the program when it runs as a single executable (build-exe.mjs).
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import sea from "node:sea";
import { fileURLToPath } from "node:url";

/** Running as the packed program, without the project around it. */
export const packed = sea.isSea();
const ROOT = packed ? null : path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = process.env.ARGUS_WEB_ROOT ? path.resolve(process.env.ARGUS_WEB_ROOT) : ROOT && path.join(ROOT, "web");

/** A file of the server, e.g. `server/pkg/argus_import.js`, or null. */
export async function own(name) {
  try {
    return packed ? Buffer.from(sea.getAsset(name)) : await readFile(path.join(ROOT, name));
  } catch {
    return null;
  }
}

/**
 * A file of the page by its path in the address: `{ name, version, size, read() }`, null if there is none, or `false` if it is outside the page.
 * `version` changes with the content.
 */
export async function page(rel) {
  if (!WEB) {
    const name = path.posix.join("/", rel.replaceAll("\\", "/"));
    try {
      const data = Buffer.from(sea.getRawAsset(`web${name}`));
      return { name, version: 1, size: data.length, read: async () => data };
    } catch {
      return null;
    }
  }
  const file = path.resolve(WEB, "." + rel);
  if (file !== WEB && !file.startsWith(WEB + path.sep)) return false;
  try {
    const st = await stat(file);
    return st.isFile() ? { name: file, version: st.mtimeMs, size: st.size, read: () => readFile(file) } : null;
  } catch {
    return null;
  }
}
