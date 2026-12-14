import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { SESSION_REF } from "../../../vendor/comms/core/dist/index.mjs";
import { postCommsServerJson, requireCommsServer } from "../../comms-server.js";
import type { BoardServerConfig } from "../config.js";
import { MUTATIONS } from "../contract.js";
import type { BoardParams } from "../contract.js";

const POST_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface ServerDeliveryPage {
  session_ref: string;
  announcement_pending: boolean;
  results: { message_id: string; thread_id: string }[];
  has_more: boolean;
}

function isDeliveryPage(value: unknown): value is ServerDeliveryPage {
  return (
    typeof value === "object" &&
    value !== null &&
    "session_ref" in value &&
    typeof value.session_ref === "string" &&
    SESSION_REF.test(value.session_ref) &&
    "announcement_pending" in value &&
    typeof value.announcement_pending === "boolean" &&
    "results" in value &&
    Array.isArray(value.results) &&
    value.results.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        "message_id" in item &&
        typeof item.message_id === "string" &&
        POST_ID.test(item.message_id) &&
        "thread_id" in item &&
        typeof item.thread_id === "string" &&
        POST_ID.test(item.thread_id)
    )
  );
}

function sessionKey(
  server: BoardServerConfig,
  boardId: string | undefined,
  sessionId: string
) {
  return JSON.stringify([server.url, boardId ?? "", sessionId]);
}

function postJson<T>(
  server: BoardServerConfig,
  path: string,
  body: unknown,
  signal?: AbortSignal
): Promise<T> {
  return postCommsServerJson<T>(server, path, body, signal, "Board server");
}

export class PiServerBoardClient {
  private readonly sessions = new Map<string, string>();

  requireServer(ctx: ExtensionContext): BoardServerConfig {
    return requireCommsServer(ctx);
  }

  private async ensureSessionRef(
    server: BoardServerConfig,
    boardId: string | undefined,
    sessionId: string,
    signal?: AbortSignal
  ): Promise<string> {
    const key = sessionKey(server, boardId, sessionId);
    const cached = this.sessions.get(key);
    if (cached) return cached;
    const page = await postJson<unknown>(
      server,
      "/api/session-delivery",
      {
        ...(boardId ? { board_id: boardId } : {}),
        host: "pi",
        session_id: sessionId,
      },
      signal
    );
    if (!isDeliveryPage(page))
      throw new Error("Board server returned invalid session enrollment");
    this.sessions.set(key, page.session_ref);
    return page.session_ref;
  }

  async execute(
    ctx: ExtensionContext,
    params:
      | (BoardParams & { action: BoardParams["action"] })
      | { action?: never },
    requestId: string,
    signal?: AbortSignal
  ): Promise<unknown> {
    const server = this.requireServer(ctx);
    const sessionId = ctx.sessionManager.getSessionId();
    const { action } = params;
    const isReadWithBoard =
      action !== undefined &&
      !MUTATIONS.has(action) &&
      "board" in params &&
      typeof params.board === "string";
    const targetBoard = isReadWithBoard
      ? (params.board as string)
      : server.boardId;
    const requestPayload = isReadWithBoard
      ? Object.fromEntries(
          Object.entries(params).filter(([key]) => key !== "board")
        )
      : params;
    const sessionRef =
      action !== undefined && MUTATIONS.has(action)
        ? await this.ensureSessionRef(server, targetBoard, sessionId, signal)
        : undefined;
    return postJson<Record<string, unknown>>(
      server,
      "/api/call",
      {
        ...(targetBoard ? { board_id: targetBoard } : {}),
        ...(sessionRef ? { session_ref: sessionRef } : {}),
        invocation_id: requestId,
        request: requestPayload,
      },
      signal
    );
  }

  async catchup(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    reportAvailability: (ctx: ExtensionContext, error?: unknown) => void
  ): Promise<{ content: string; accepted: () => void }> {
    const empty = {
      content: "",
      accepted: () => {
        /* empty */
      },
    };
    let server: BoardServerConfig;
    try {
      server = this.requireServer(ctx);
    } catch (error) {
      reportAvailability(ctx, error);
      return empty;
    }
    const sessionId = ctx.sessionManager.getSessionId();
    try {
      const page = await postJson<unknown>(
        server,
        "/api/session-delivery",
        {
          ...(server.boardId ? { board_id: server.boardId } : {}),
          host: "pi",
          session_id: sessionId,
        },
        ctx.signal
      );
      if (!isDeliveryPage(page))
        throw new Error("Invalid Board server delivery response");
      if (ctx.sessionManager.getSessionId() !== sessionId) return empty;
      this.sessions.set(
        sessionKey(server, server.boardId, sessionId),
        page.session_ref
      );
      reportAvailability(ctx);
      const ids = page.results.map((post) => post.message_id);
      const nested = pi
        .getActiveTools()
        .some((tool) => ["exec", "code", "notebook"].includes(tool));
      const content = page.results.length
        ? `\n\nUnread board updates→read task-relevant threads: ${[
            ...new Set(page.results.map((post) => post.thread_id)),
          ]
            .map((thread) => {
              const args = JSON.stringify({
                action: "read",
                thread,
              });
              return nested ? `tools.board(${args})` : `board ${args}`;
            })
            .join("; ")}`
        : "";
      return {
        content,
        accepted: () => {
          if (!ids.length && !page.announcement_pending) return;
          void postJson(server, "/api/session-delivery", {
            ...(server.boardId ? { board_id: server.boardId } : {}),
            host: "pi",
            session_id: sessionId,
            ack: ids,
            announcement: page.announcement_pending,
          }).catch((error: unknown) => reportAvailability(ctx, error));
        },
      };
    } catch (error) {
      reportAvailability(ctx, error);
      return empty;
    }
  }
}
