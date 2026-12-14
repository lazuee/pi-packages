import { randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

import { cleanupPaths, tryCleanupLock } from "./session-pruning-state.mjs";

/** @typedef {import("@earendil-works/pi-coding-agent").SessionEntry} SessionEntry */
/** @typedef {import("@earendil-works/pi-coding-agent").SessionHeader & {notesPruning?:{version:number;sessionId:string;generation:string}}} Header */

/** A finite complete source, never a live SessionManager.
 * @param {string} path @param {number} size
 * @param {(entry:SessionEntry|Header, raw:string)=>void|Promise<void>} visit
 */
async function scanSparseSource(path, size, visit) {
  if (!size) throw new Error("Session file is empty.");
  const input = createReadStream(path, { start: 0, end: size - 1 });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let bytes = 0;
  try {
    for await (const raw of lines) {
      bytes += Buffer.byteLength(raw) + 1;
      const entry = JSON.parse(raw);
      if (
        !entry ||
        typeof entry.id !== "string" ||
        typeof entry.timestamp !== "string" ||
        typeof entry.type !== "string" ||
        (entry.type !== "session" &&
          entry.parentId !== null &&
          typeof entry.parentId !== "string")
      )
        throw new Error("Session contains an invalid record.");
      await visit(entry, raw);
    }
    if (bytes !== size)
      throw new Error("Session requires complete LF-delimited records.");
  } finally {
    lines.close();
    input.destroy();
  }
}

/** Remove only existing retired tombstones; retention/content decisions stay with
 * live Notes pruning. Keep navigation anchors and supported structured references.
 * @param {string} path @param {number} size
 */
async function planSparsePruning(path, size) {
  /** @type {Map<string,string|null>} */
  const parents = new Map();
  /** @type {Map<string,number>} */
  const children = new Map();
  const removed = new Set();
  const anchors = new Set();
  /** @type {Header|undefined} */
  let header;
  let last;
  await scanSparseSource(path, size, (entry) => {
    if (entry.type === "session") {
      if (header || parents.size || entry.version !== 3)
        throw new Error("Session requires a single version 3 header first.");
      header = entry;
      return;
    }
    if (
      !header ||
      parents.has(entry.id) ||
      (entry.parentId !== null && !parents.has(entry.parentId))
    )
      throw new Error(
        "Session has duplicate IDs or invalid source-order ancestry."
      );
    last = entry.id;
    parents.set(entry.id, entry.parentId);
    if (entry.parentId === null) anchors.add(entry.id);
    else children.set(entry.parentId, (children.get(entry.parentId) ?? 0) + 1);
    if (
      entry.type === "custom" &&
      entry.customType === "notes-compaction:pruned:v1"
    )
      removed.add(entry.id);
    for (const id of sparseReferences(entry)) anchors.add(id);
  });
  if (!header) throw new Error("Session header is missing.");
  const marker = header.notesPruning;
  if (
    marker !== undefined &&
    (!marker ||
      marker.version !== 1 ||
      marker.sessionId !== header.id ||
      typeof marker.generation !== "string")
  )
    throw new Error(
      "The saved session has an invalid pruning generation. Session cleanup was skipped."
    );
  if (last) anchors.add(last);
  for (const id of parents.keys()) {
    if (children.get(id) !== 1) anchors.add(id);
  }
  for (const id of anchors) removed.delete(id);
  /** @type {Map<string,string|null>} */
  const nearest = new Map();
  for (const [id, parent] of parents) {
    // Source-order ancestry makes this a linear pass, including long chains.
    const ancestor = parent === null ? null : (nearest.get(parent) ?? null);
    nearest.set(id, removed.has(id) ? ancestor : id);
    parents.set(id, ancestor);
  }
  return { removed, parents, header };
}

/** @param {SessionEntry} entry @returns {string[]} */
function sparseReferences(entry) {
  if (entry.type === "compaction") return [entry.firstKeptEntryId];
  if (entry.type === "branch_summary") return [entry.fromId];
  if (entry.type === "label" || entry.type === "context_edit")
    return [entry.targetId];
  return [];
}

/** @param {string} path @param {import("node:fs").Stats} source */
function checkSource(path, source) {
  const current = lstatSync(path);
  if (
    !current.isFile() ||
    current.nlink !== 1 ||
    current.dev !== source.dev ||
    current.ino !== source.ino ||
    current.size !== source.size ||
    current.mtimeMs !== source.mtimeMs ||
    current.ctimeMs !== source.ctimeMs
  )
    throw new Error(
      "Session changed during cleanup. Nothing was replaced. Cleanup will retry on the next normal Pi exit."
    );
}

/** Open descriptors supplement the registered session owners, not replace them.
 * @param {import("node:fs").Stats} source
 */
function checkHolders(source) {
  if (process.platform !== "linux")
    throw new Error(
      "Automatic session cleanup is unavailable on this platform. Retired payloads remain pruned."
    );
  const holders = new Set();
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    const dir = `/proc/${pid}`;
    try {
      if (statSync(dir).uid !== process.getuid?.()) continue;
      for (const fd of readdirSync(`${dir}/fd`)) {
        try {
          const file = statSync(`${dir}/fd/${fd}`);
          if (file.dev === source.dev && file.ino === source.ino)
            holders.add(pid);
        } catch (error) {
          if (!vanished(error)) throw error;
        }
      }
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "EACCES" || error.code === "EPERM")
      )
        continue;
      else if (!vanished(error))
        throw new Error(
          `Cannot inspect open holders for PID ${pid}: ${String(error)}`,
          { cause: error }
        );
    }
  }
  if (holders.size)
    throw new Error(
      `Session record cleanup was skipped because process(es) ${[...holders].join(", ")} still hold it open. It will retry on the next normal Pi exit.`
    );
}

/** @param {unknown} error */
function vanished(error) {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ESRCH")
  );
}

/** Called only by the after-exit worker.
 * @param {string} file @param {string} sessionId @param {()=>void} checkOwners
 */
export async function cleanSparseSession(file, sessionId, checkOwners) {
  const path = resolve(file);
  const source = lstatSync(path);
  if (!source.isFile() || source.nlink !== 1)
    throw new Error(
      "Session record cleanup requires a regular session file without symbolic or hard links. Retired payloads remain pruned."
    );
  checkOwners();
  checkHolders(source);
  const { lock } = cleanupPaths(path);
  let releaseLock;
  const temp = `${path}.notes-prune-${randomUUID()}.tmp`;
  /** @type {Awaited<ReturnType<typeof open>>|undefined} */
  let output;
  try {
    releaseLock = tryCleanupLock(path);
    if (!releaseLock)
      throw new Error(
        `Another session cleanup may be running. Only after verifying that none is active, remove the stale lock ${JSON.stringify(lock)}. Cleanup will retry on the next normal Pi exit. Do not remove an active cleanup's lock.`
      );
    checkOwners();
    const plan = await planSparsePruning(path, source.size);
    if (plan.header.id !== sessionId)
      throw new Error("Session identity changed. Cleanup was skipped.");
    checkSource(path, source);
    if (!plan.removed.size)
      return { removed: 0, before: source.size, after: source.size };
    output = await open(temp, "wx", source.mode & 0o777);
    const target = output;
    const generation = randomUUID();
    await scanSparseSource(path, source.size, async (entry, raw) => {
      if (plan.removed.has(entry.id)) return;
      const parentId = plan.parents.get(entry.id) ?? null;
      const replacement =
        entry.type === "session"
          ? {
              ...entry,
              notesPruning: { version: 1, sessionId: entry.id, generation },
            }
          : entry.parentId === parentId
            ? entry
            : { ...entry, parentId };
      await target.writeFile(
        `${replacement === entry ? raw : JSON.stringify(replacement)}\n`
      );
    });
    await output.sync();
    await output.close();
    output = undefined;
    // No await from final holder/source validation through atomic replacement.
    checkOwners();
    checkHolders(source);
    checkSource(path, source);
    const after = statSync(temp).size;
    renameSync(temp, path);
    const directory = openSync(resolve(path, ".."), "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
    return { removed: plan.removed.size, before: source.size, after };
  } finally {
    await output?.close();
    try {
      unlinkSync(temp);
    } catch (error) {
      // oxlint-disable-next-line no-unsafe-finally -- Cleanup failure must remain visible, even when the primary operation failed.
      if (!vanished(error)) throw error;
    } finally {
      releaseLock?.();
    }
  }
}
