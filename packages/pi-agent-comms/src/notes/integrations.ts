import type {
  AgentToolResult,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

import { annotateDeveloperMessage } from "../developer-message-metadata.js";
import type { NotesActivation } from "./activation.js";
import { registerNotesCompactionProtocol } from "./compaction-protocol.js";
import type { NotesLifecycle } from "./lifecycle.js";
import { NOTES_NESTED_SCHEMA } from "./tool-contracts.js";
import type { createTools } from "./tools.js";
import type { WindowCheckpoints } from "./window-checkpoint.js";

export async function registerNotesToolIntegrations(
  pi: ExtensionAPI,
  lifecycle: NotesLifecycle,
  registration: ReturnType<typeof createTools>
) {
  const { tools, requestContext } = registration;
  lifecycle.prepareReminder = annotateDeveloperMessage;
  let refreshNested = () => {
    /* empty */
  };
  try {
    const { adaptToolForCodeMode, registerCodeModeExtensionTools } =
      await import("@howaboua/pi-codex-conversion/code-mode");
    const rollover: ReturnType<typeof adaptToolForCodeMode> = {
      name: "new_context",
      topLevelName: "new_context",
      usage: "tools.new_context(args)",
      description: "",
      kind: "function",
      inputOptional: true,
      deferLoading: true,
      discoverWhenDeferred: false,
      propagateTermination: true,
      executionMode: "sequential",
      inputSchema: tools.find((tool) => tool.name === "new_context")!
        .parameters,
      async invoke(input, context, signal) {
        if (
          !context.extensionContext ||
          !context.originalExecCallId ||
          !context.toolCallId
        )
          throw new Error(
            "Rollover unavailable in this call. Save notes, then call new_context directly."
          );
        const output = await requestContext(
          context.toolCallId,
          input,
          signal,
          context.extensionContext,
          context.originalExecCallId
        );
        context.captureResult?.(output);
        const [part] = output.content;
        return part?.type === "text" ? JSON.parse(part.text) : undefined;
      },
    };
    const registration = registerCodeModeExtensionTools(
      pi,
      () => {
        rollover.inputSchema = tools.find(
          (tool) => tool.name === "new_context"
        )!.parameters;
        return [
          rollover,
          ...tools
            .filter((tool) => tool.name === "notes" || tool.name === "history")
            .map((tool) => ({
              ...adaptToolForCodeMode(
                {
                  ...tool,
                  description:
                    tool.name === "notes"
                      ? "Session notes across compactions and peers"
                      : "Search or read past conversation",
                },
                {
                  discovery: "empty",
                  inputOptional: true,
                  ...(tool.name === "notes"
                    ? { opaqueResult: true }
                    : { deferLoading: true, resultValue: historyResultValue }),
                }
              ),
              // Nested callers type-check before Pi prepares the input.
              ...(tool.name === "notes"
                ? { inputSchema: NOTES_NESTED_SCHEMA }
                : {}),
            })),
        ];
      },
      { isActive: () => lifecycle.active }
    );
    refreshNested = registration.refresh;
    pi.on("session_shutdown", () => registration.unregister());
  } catch (error) {
    if (!optionalPccMissing(error)) throw error;
  }
  return refreshNested;
}

function historyResultValue(result: AgentToolResult<unknown>): unknown {
  const [part] = result.content;
  if (result.content.length === 1 && part?.type === "text") {
    try {
      return JSON.parse(part.text);
    } catch {
      return part.text;
    }
  }
  return { content: result.content };
}

export function registerNotesCompactionIntegration(
  pi: ExtensionAPI,
  activation: NotesActivation,
  lifecycle: NotesLifecycle,
  checkpoints: WindowCheckpoints
) {
  return registerNotesCompactionProtocol(
    pi,
    (event, ctx) =>
      activation.available
        ? (checkpoints.prepare(event, ctx) ??
          lifecycle.beforeCompact(event, ctx))
        : undefined,
    (entries) =>
      activation.available ? lifecycle.windows.projectBranch(entries) : entries
  );
}

function optionalPccMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    [
      "ERR_MODULE_NOT_FOUND",
      "MODULE_NOT_FOUND",
      "ERR_PACKAGE_PATH_NOT_EXPORTED",
    ].includes(String(error.code)) &&
    error.message.includes("@howaboua/pi-codex-conversion")
  );
}
