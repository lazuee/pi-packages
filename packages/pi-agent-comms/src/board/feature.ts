import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import type { CommsFeature } from "../guidance.js";
import type { OpenSettings } from "../settings-navigation.js";
import { resolvePiBoardServer } from "./config.js";
import { binding } from "./identity.js";
import { BoardRuntime } from "./runtime/coordinator.js";
import { acquireBoard } from "./runtime/index.js";
import { openBoardSettings } from "./settings/panel.js";

export async function createBoardFeature(
  pi: ExtensionAPI,
  openSettings?: OpenSettings
): Promise<CommsFeature> {
  const board = await acquireBoard(pi, () => new BoardRuntime(pi));
  const open = async (ctx: ExtensionContext) => {
    return openBoardSettings(pi, ctx, board, Boolean(openSettings));
  };
  pi.registerCommand("board", {
    description:
      "Board settings, viewer, status, off|on|server [session|folder|global]",
    getArgumentCompletions(prefix) {
      const commands = ["settings", "viewer", "status", "off", "on", "server"];
      const scopes = ["session", "folder", "global"];
      const options = prefix.includes(" ")
        ? ["off", "on", "server"].flatMap((command) =>
            scopes.map((scope) => `${command} ${scope}`)
          )
        : commands;
      return options
        .filter((value) => value.startsWith(prefix))
        .map((value) => ({ label: value, value }));
    },
    async handler(args, ctx) {
      if (args.trim() === "settings" || (!args.trim() && openSettings)) {
        if (openSettings) return openSettings(ctx, "board");
        await open(ctx);
        return;
      }
      const [command = "", scope = "session", ...extra] = args
        .trim()
        .split(/\s+/);
      if (
        (command === "off" || command === "on" || command === "server") &&
        (scope === "session" || scope === "folder" || scope === "global") &&
        !extra.length
      ) {
        try {
          await board.setMode(ctx, scope, command);
          ctx.ui.notify(board.status(ctx), "info");
        } catch (error) {
          ctx.ui.notify(
            error instanceof Error ? error.message : String(error),
            "error"
          );
        }
        return;
      }
      if (args.trim() === "status") {
        ctx.ui.notify(board.status(ctx), "info");
        return;
      }
      if (command && args.trim() !== "viewer") {
        ctx.ui.notify(
          "Use /board settings, /board viewer, /board status or /board off|on|server [session|folder|global]",
          "warning"
        );
        return;
      }
      if (board.mode(ctx) === "server") {
        const server = resolvePiBoardServer(ctx.sessionManager.getCwd());
        if (!server) {
          ctx.ui.notify(
            "Comms server is not configured. Run `agent-comms setup`.",
            "warning"
          );
          return;
        }
        const fragment = new URLSearchParams();
        if (server.token) fragment.set("view", server.token);
        if (server.boardId) fragment.set("board", server.boardId);
        const hash = fragment.toString();
        const { openBoardUrl } = await import("./viewer/index.js");
        await openBoardUrl(pi, ctx, `${server.url}/${hash ? `#${hash}` : ""}`);
        return;
      }
      const { openBoardViewer } = await import("./viewer/index.js");
      await openBoardViewer(pi, ctx, (context, sessionName) => {
        const own = binding(context);
        if (own.upstream)
          throw new Error(
            "Open /board in the owning root session to view this shared board"
          );
        return {
          sessionId: own.sessionId,
          sessionName: sessionName ?? null,
          boardId: own.boardId,
          folder: own.ownerFolder,
          databasePath: own.databasePath,
        };
      });
    },
  });
  return {
    enabled: (ctx) => board.enabled(ctx),
    openSettings: open,
  };
}
