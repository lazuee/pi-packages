import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type {
  CodexContextBriefingHandler,
  CodexDeveloperCustomMessage,
  CodexDeveloperMessageOptions,
  CodexDeveloperMessageRequest,
} from "@howaboua/pi-codex-conversion/developer-messages";
import { admitCustomTurn } from "@howaboua/pi-codex-wire/developer-delivery";

const contexts = new WeakMap<ExtensionAPI, ExtensionContext>();
const inFlightSteers = new WeakMap<
  ExtensionAPI,
  Array<{
    sessionId: string;
    sentAt: number;
    message: CodexDeveloperCustomMessage;
  }>
>();

/** PCC's public broker also works when its package cannot resolve from this extension. */
export function registerInferenceBriefing(
  pi: ExtensionAPI,
  handler: CodexContextBriefingHandler
) {
  const channel = "@howaboua/pi-codex-conversion/context-briefings/v1";
  const unregister = pi.events.on(channel, (value) => {
    if (
      !value ||
      typeof value !== "object" ||
      !("protocol" in value) ||
      value.protocol !== 1 ||
      !("action" in value) ||
      value.action !== "record"
    )
      return;
    const request = value as {
      protocol: 1;
      action: "record";
      ctx: ExtensionContext;
      windowId: string | undefined;
      messages?: Parameters<CodexContextBriefingHandler>[2];
      pending: Promise<void>[];
    };
    request.pending.push(
      handler(request.ctx, request.windowId, request.messages)
    );
  });
  pi.on("session_shutdown", unregister);
  return {
    hosted() {
      const request = { protocol: 1, action: "available", available: false };
      pi.events.emit(channel, request);
      return request.available === true;
    },
  };
}
export function registerDeveloperDelivery(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    contexts.set(pi, ctx);
    inFlightSteers.delete(pi);
  });
  pi.on("agent_end", (_event, ctx) => {
    const pending = inFlightSteers.get(pi);
    if (!pending?.length) return;
    inFlightSteers.delete(pi);
    const sessionId = ctx.sessionManager.getSessionId();
    const candidates = pending.filter((item) => item.sessionId === sessionId);
    if (!candidates.length) return;
    const branch = ctx.sessionManager.getBranch();
    let preserved = 0;
    for (const item of candidates) {
      const delivered = branch.some(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === item.message.customType &&
          entry.content === item.message.content &&
          Date.parse(entry.timestamp) >= item.sentAt - 1000
      );
      if (delivered) continue;
      pi.sendMessage(item.message, {
        deliverAs: "nextTurn",
        triggerTurn: false,
      });
      preserved += 1;
    }
    if (preserved > 0)
      ctx.ui.notify(
        `Preserved ${preserved} pending ${preserved === 1 ? "report" : "reports"} from the interrupted turn for your next message.`,
        "info"
      );
  });
  pi.on("session_shutdown", () => {
    contexts.delete(pi);
    inFlightSteers.delete(pi);
  });
  pi.on("input", (event, ctx) => {
    // Input hooks run before Pi reserves a user kickoff; only real steering is promoted.
    if (
      ctx.isIdle() ||
      event.streamingBehavior === undefined ||
      event.images?.length ||
      !/^<herdr_sender [^\n]+ \/>\n/.test(event.text)
    )
      return;
    if (
      trySendDeveloperMessage(
        pi,
        {
          customType: "herdr-agent-message",
          content: event.text,
          display: true,
        },
        { deliverAs: event.streamingBehavior }
      )
    ) {
      return { action: "handled" };
    }
    return;
  });
}

export function sendPolicyMessage(
  pi: ExtensionAPI,
  message: CodexDeveloperCustomMessage,
  options: CodexDeveloperMessageOptions
): void {
  if (trySendDeveloperMessage(pi, message, options)) return;
  const ctx = contexts.get(pi);
  if (options.deliverAs !== "nextTurn" && options.triggerTurn && ctx) {
    const preparation = admitCustomTurn(pi, ctx);
    if (preparation) {
      const sessionId = ctx.sessionManager.getSessionId();
      void preparation
        .then(() => {
          if (
            contexts.get(pi) !== ctx ||
            ctx.sessionManager.getSessionId() !== sessionId
          )
            throw new Error("Session changed before message delivery");
          pi.sendMessage(message, options);
        })
        .catch((error) => {
          if (contexts.get(pi) !== ctx) return;
          ctx.ui.notify(
            `Coordination remains pending: ${String(error)}. Retry rollover or reload the session.`,
            "error"
          );
        });
      return;
    }
  }
  if (
    ctx &&
    !ctx.isIdle() &&
    options.deliverAs !== "nextTurn" &&
    options.deliverAs !== "followUp" &&
    options.triggerTurn !== false
  ) {
    const list = inFlightSteers.get(pi) ?? [];
    list.push({
      sessionId: ctx.sessionManager.getSessionId(),
      sentAt: Date.now(),
      message,
    });
    inFlightSteers.set(pi, list);
  }
  pi.sendMessage(message, options);
}

function trySendDeveloperMessage(
  pi: ExtensionAPI,
  message: CodexDeveloperCustomMessage,
  options: CodexDeveloperMessageOptions
): boolean {
  const request: CodexDeveloperMessageRequest = {
    protocol: 1,
    content: message.content,
    message,
    options,
  };
  // The broker's receipt is discovery: no PCC installation or active adapter is required.
  pi.events.emit(
    "@howaboua/pi-codex-conversion.developer-custom-message/v1",
    request
  );
  if (!request.outcome) return false;
  if (request.outcome.ok) return true;
  if (request.outcome.reason === "unavailable") return false;
  throw new Error(request.outcome.error);
}
