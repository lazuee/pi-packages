import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import type { HistorySearch } from "./history-search.js";
import {
  recordCleanupFailure,
  scheduleSessionCleanup,
} from "./session-pruning-exit.mjs";
import {
  planSessionPruning,
  pruningContext,
  scanSession,
  transformPruningEntry,
} from "./session-pruning-plan.js";
import type { PruningPlan } from "./session-pruning-plan.js";
import { cleanupStatus } from "./session-pruning-state.mjs";
import { RESTART_NOTICE } from "./store.js";
import type { NotesStore } from "./store.js";
import { windowDetails } from "./windows.js";

const bytes = (value: number) => `${(value / 1024 / 1024).toFixed(1)} MiB`;
const MAX_COMMIT_TAIL = 4 * 1024 * 1024;

function sameSource(plan: PruningPlan): Stats {
  const current = lstatSync(plan.path);
  if (
    !current.isFile() ||
    current.dev !== plan.source.dev ||
    current.ino !== plan.source.ino ||
    current.size < plan.source.size ||
    (current.size === plan.source.size &&
      current.mtimeMs !== plan.source.mtimeMs)
  )
    throw new Error(
      "Session changed while pruning was prepared. Run now again."
    );
  return current;
}

/** SDK writes to this already-flushed path are synchronous appends. No await from
 * final identity check through rename: extension/monitor appends cannot interleave.
 */
async function commitSessionPruning(
  pi: Pick<ExtensionAPI, "appendEntry">,
  ctx: Pick<ExtensionContext, "sessionManager">,
  plan: PruningPlan,
  checkPolicy: () => void = () => {
    /* empty */
  }
): Promise<{ before: number; after: number }> {
  const valid = () => {
    checkPolicy();
    if (
      ctx.sessionManager.getSessionId() !== plan.sessionId ||
      ctx.sessionManager.getSessionFile() !== plan.path
    )
      throw new Error("Active session changed. Run now again.");
    for (const id of pruningContext(ctx.sessionManager).protectedIds)
      if (plan.ids.has(id) && !plan.protectedIds.has(id))
        throw new Error("Active context changed. Run now again.");
    return sameSource(plan);
  };
  valid();
  const generation = randomUUID();
  pi.appendEntry("notes-session-prune", {
    version: 1,
    sessionId: plan.sessionId,
    generation,
  });
  const temp = `${plan.path}.prune-${generation}.tmp`;
  let output: Awaited<ReturnType<typeof open>> | undefined;
  try {
    output = await open(temp, "wx", plan.source.mode & 0o777);
    const file = output;
    await scanSession(plan.path, plan.source.size, async (entry, raw) => {
      const transformed =
        entry.type === "session"
          ? {
              ...entry,
              notesPruning: {
                version: 1,
                sessionId: plan.sessionId,
                generation,
              },
            }
          : transformPruningEntry(plan, entry);
      await file.writeFile(
        `${transformed === entry ? raw : JSON.stringify(transformed)}\n`
      );
    });
    await file.sync();
    await file.close();
    output = undefined;
    const current = valid();
    const length = current.size - plan.source.size;
    if (length > MAX_COMMIT_TAIL)
      throw new Error("Session grew too much during pruning. Run now again.");
    const input = openSync(plan.path, "r");
    let tail: Buffer;
    try {
      tail = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const read = readSync(
          input,
          tail,
          offset,
          length - offset,
          plan.source.size + offset
        );
        if (!read) throw new Error("Session changed during pruning.");
        offset += read;
      }
    } finally {
      closeSync(input);
    }
    if (tail.length && tail.at(-1) !== 10)
      throw new Error("Session has an incomplete append. Run now again.");
    const fd = openSync(temp, "a");
    try {
      if (tail.length) writeFileSync(fd, tail);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const after = statSync(temp).size;
    renameSync(temp, plan.path);
    return { before: current.size, after };
  } finally {
    await output?.close();
    try {
      unlinkSync(temp);
    } catch (error) {
      // oxlint-disable-next-line no-unsafe-finally -- Cleanup failure must remain visible, even when the primary operation failed.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export interface SessionPruningInteraction {
  progress: (message: string) => void;
  confirm: (title: string, message: string) => Promise<boolean>;
}

export class SessionPruning {
  private running = false;
  private observed: string | undefined;
  private pending: string | undefined;
  private epoch = 0;
  private readonly pi: ExtensionAPI;
  private readonly store: NotesStore;
  private readonly search: HistorySearch;
  private readonly admittedWindow: () => string | undefined;
  constructor(
    pi: ExtensionAPI,
    store: NotesStore,
    search: HistorySearch,
    admittedWindow: () => string | undefined
  ) {
    this.pi = pi;
    this.store = store;
    this.search = search;
    this.admittedWindow = admittedWindow;
  }

  private persistedWindow(ctx: ExtensionContext): string | undefined {
    for (const entry of ctx.sessionManager.getBranch().toReversed()) {
      const details = windowDetails(entry);
      if (details?.kind === "window")
        return `${ctx.sessionManager.getSessionId()}:${details.identity.currentWindowId}`;
    }
  }
  start(ctx: ExtensionContext): void {
    this.epoch++;
    this.observed = this.persistedWindow(ctx);
    this.pending = undefined;
  }
  register(): void {
    this.pi.on("session_shutdown", async (event, ctx) => {
      this.epoch++;
      this.pending = undefined;
      if (event.reason !== "quit") {
        return;
      }
      const file = ctx.sessionManager.getSessionFile();
      if (!file) return;
      const statusPath = cleanupStatus(file, dirname(this.store.path));
      try {
        const policy = this.store.pruningPolicy(
          ctx.sessionManager.getSessionId()
        );
        if (process.platform === "linux" && (policy.windows || policy.days))
          await scheduleSessionCleanup(
            file,
            ctx.sessionManager.getSessionId(),
            statusPath
          );
      } catch (error) {
        const message = `Session record cleanup could not start: ${String(error)}. Check local session storage and that Node.js is available as node, then exit Pi normally again. Retired payloads remain pruned.`;
        recordCleanupFailure(
          statusPath,
          ctx.sessionManager.getSessionId(),
          new Error(message)
        );
        ctx.ui.notify(message, "warning");
      } finally {
        this.store.close();
      }
    });
    this.pi.on("agent_start", (_event, ctx) => {
      // Pi emits agent_start before persisting incoming messages. Notes already
      // admitted the successor in before_agent_start; confirm its commit below.
      const window = this.admittedWindow();
      const current = window
        ? `${ctx.sessionManager.getSessionId()}:${window}`
        : undefined;
      if (current && current !== this.observed) this.pending = current;
      this.observed = current;
    });
    // The successor marker and complete turn_end checkpoint are now committed.
    // Ordinary turns without a new-window admission do no pruning work.
    this.pi.on("agent_settled", async (_event, ctx) => {
      if (!this.pending) return;
      const { pending } = this;
      this.pending = undefined;
      if (pending === this.persistedWindow(ctx)) await this.run(ctx, false);
    });
  }

  async run(
    ctx: ExtensionContext,
    manual: boolean,
    interaction?: SessionPruningInteraction
  ): Promise<void> {
    if (this.running) {
      if (manual) ctx.ui.notify("Session pruning is already running.", "info");
      return;
    }
    this.running = true;
    const { epoch } = this;
    let historyPruned = false;
    try {
      const policy = this.store.pruningPolicy(
        ctx.sessionManager.getSessionId()
      );
      if (!policy.windows && !policy.days) {
        if (manual)
          ctx.ui.notify(
            "Session pruning is off. Choose a history or conversation limit first.",
            "info"
          );
        return;
      }
      interaction?.progress("Preparing pruning preview…");
      const plan = await planSessionPruning(ctx.sessionManager, policy);
      if (!plan.changed) {
        interaction?.progress("Cleaning ranked history…");
        await this.search.pruneSession(plan.sessionId, plan.path);
        if (manual)
          ctx.ui.notify(
            "Nothing to prune under this session's limits.",
            "info"
          );
        return;
      }
      if (
        manual &&
        !(await (interaction?.confirm ?? ctx.ui.confirm)(
          "Prune this session's history?",
          `${bytes(plan.before)} → about ${bytes(plan.after)}; ${plan.changed} records changed. Current context and saved SQLite notes are protected. Older tool activity, injected instructions and exact execution replay are permanently lost. No backup is kept.${plan.opaque.length ? ` Opaque extension state is retained: ${plan.opaque.join(", ")}.` : ""} ${RESTART_NOTICE}`
        ))
      )
        return;
      const currentPolicy = this.store.pruningPolicy(plan.sessionId);
      if (
        currentPolicy.windows !== policy.windows ||
        currentPolicy.days !== policy.days
      )
        throw new Error("Session pruning settings changed. Run now again.");
      interaction?.progress("Pruning session history…");
      const result = await commitSessionPruning(this.pi, ctx, plan, () => {
        if (this.epoch !== epoch)
          throw new Error(
            "Session changed while pruning was prepared. Run now again."
          );
        const current = this.store.pruningPolicy(plan.sessionId);
        if (current.windows !== policy.windows || current.days !== policy.days)
          throw new Error("Session pruning settings changed. Run now again.");
      });
      historyPruned = true;
      interaction?.progress("Cleaning ranked history…");
      await this.search.pruneSession(plan.sessionId, plan.path);
      ctx.ui.notify(
        `Pruned session history: ${bytes(result.before)} → ${bytes(result.after)}. Saved notes unchanged. ${RESTART_NOTICE}`,
        "info"
      );
    } catch (error) {
      ctx.ui.notify(
        historyPruned
          ? `Session history was pruned, but ranked history cleanup did not complete. Run now again to retry cleanup. ${RESTART_NOTICE}`
          : `Session pruning did not complete: ${error instanceof Error ? error.message : String(error)}`,
        "error"
      );
    } finally {
      this.running = false;
    }
  }
}
