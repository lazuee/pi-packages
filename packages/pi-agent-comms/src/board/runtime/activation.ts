import type { JsonObject } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { obj } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";

import { serializeBoardToolResult } from "../../../vendor/comms/core/dist/response.mjs";
import {
  BoardNestedParameters,
  BoardParameters,
  parseBoardRequest,
} from "../contract.js";
import type { BoardRuntime } from "./coordinator.js";

function createBoardTool(board: BoardRuntime) {
  return defineTool({
    name: "board",
    label: "Message board",
    description: "Shared discussions and saved board history; {}→actions+args",
    parameters: BoardParameters,
    outputSchema: { ...obj({}, { open: true }), additionalProperties: true },
    prepareArguments: parseBoardRequest,
    executionMode: "sequential",
    async execute(
      id,
      params: Static<typeof BoardParameters>,
      signal,
      _onUpdate,
      ctx
    ) {
      signal?.throwIfAborted();
      const value = await board.execute(ctx, params, id);
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error(
          "Invalid Board result. Reread before retrying a write."
        );
      const text = serializeBoardToolResult(value, params.action);
      // Only the bounded public projection may reach scripts, not the raw acknowledgement.
      const structuredContent: JsonObject = JSON.parse(text);
      return {
        content: [{ type: "text", text }],
        structuredContent,
        details: {},
      };
    },
  });
}

export async function activateBoard(pi: ExtensionAPI, runtime: BoardRuntime) {
  const tool = createBoardTool(runtime);
  pi.registerTool(tool);
  try {
    const { adaptToolForCodeMode, registerCodeModeExtensionTools } =
      await import("@howaboua/pi-codex-conversion/code-mode");
    const registration = registerCodeModeExtensionTools(
      pi,
      () => [
        adaptToolForCodeMode(
          {
            ...tool,
            description: "Shared discussions and saved board history",
            parameters: BoardNestedParameters,
          },
          {
            discovery: "empty",
            deferLoading: true,
            inputOptional: true,
          }
        ),
      ],
      { isActive: (ctx) => runtime.enabled(ctx) }
    );
    runtime.setToolRefresh(() => registration.refresh());
    pi.on("session_shutdown", () => registration.unregister());
  } catch (error) {
    if (!isMissingCodeModeModule(error)) throw error;
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED"
    )
      throw new Error(
        "Update Codex Conversion to use its Code and Notebook board tools",
        { cause: error }
      );
  }
}

function isMissingCodeModeModule(error: unknown) {
  if (!(error instanceof Error) || !("code" in error)) return false;
  const name = "@howaboua/pi-codex-conversion";
  if (error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED")
    return (
      error.message.includes(name) && error.message.includes("./code-mode")
    );
  if (
    error.code !== "ERR_MODULE_NOT_FOUND" &&
    error.code !== "MODULE_NOT_FOUND"
  )
    return false;
  const missing = error.message.match(
    /Cannot find (?:package|module) ['"]([^'"]+)['"]/
  )?.[1];
  return missing === name || missing === `${name}/code-mode`;
}
