import { resolve } from "node:path";

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  bool,
  compile,
  lit,
  nul,
  obj,
  oneOf,
  opt,
  str,
  union,
} from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";

import { readBoardConfig } from "./config.js";
import type { BoardMode } from "./config.js";

const nativeId = str({ pattern: "^[a-zA-Z0-9_.-]+$" });
const bindingFields = {
  protocol: lit(1),
  boardId: nativeId,
  rootSessionId: nativeId,
  sessionId: nativeId,
  agentName: str({
    pattern: "^/[a-zA-Z0-9_.-]+(?:/[a-zA-Z0-9_-]+)*$",
  }),
  parentSessionId: opt(nativeId),
  ownerFolder: str({ minLength: 1 }),
  databasePath: str({ minLength: 1 }),
  enabled: bool(),
  upstream: opt(str({ minLength: 1 })),
};
export const BindingSchema = obj(bindingFields, { open: false });
export type BoardBinding = Static<typeof BindingSchema>;
// Session journals can contain both historical paths and already migrated
// native references. Never accept a historical alias on the live transport.
const SavedBindingSchema = obj(
  {
    ...bindingFields,
    legacyAgentName: opt(str({ pattern: "^/root(?:/[a-zA-Z0-9_-]+)*$" })),
  },
  { open: false }
);
const checkSavedBinding = compile(SavedBindingSchema).check;

function savedBinding(value: unknown): BoardBinding {
  if (!checkSavedBinding(value)) throw new Error("Invalid saved board binding");
  const { legacyAgentName: _alias, ...saved } = value as Static<
    typeof SavedBindingSchema
  >;
  const owner = saved.sessionId === saved.rootSessionId;
  if (
    saved.boardId === saved.rootSessionId &&
    (owner
      ? saved.agentName === "/root" && !saved.upstream && !saved.parentSessionId
      : saved.agentName.startsWith("/root/") && saved.upstream)
  )
    saved.agentName = `/${saved.sessionId}`;
  return parseBinding(saved);
}

const ChildSchema = obj(
  {
    parentSessionId: nativeId,
    binding: SavedBindingSchema,
    machine: str(),
    sessionFile: str({ minLength: 1 }),
  },
  { open: true }
);
type BoardChild = Static<typeof ChildSchema>;
const BINDING = "shepherdr-board-binding";
const MEMBER = "shepherdr-board-member";
const CHILD = "shepherdr-board-child";
const SETTING = "shepherdr-board-setting";
const bindingSchemaValidator = compile(BindingSchema);
const childSchemaValidator = compile(ChildSchema);

const REMOVED = "shepherdr-board-removed";
const SettingSchema = obj(
  {
    sessionId: nativeId,
    enabled: union([bool(), nul()]),
    mode: opt(oneOf(["off", "on", "server"] as const)),
  },
  { open: true }
);
const settingSchemaValidator = compile(SettingSchema);

function sessionBoardSetting(ctx: ExtensionContext): BoardMode | undefined {
  let mode: BoardMode | undefined;
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "custom" || entry.customType !== SETTING) continue;
    if (!settingSchemaValidator.check(entry.data))
      throw new Error("Invalid saved board setting");
    const value = entry.data as Static<typeof SettingSchema>;
    if (value.sessionId === ctx.sessionManager.getSessionId()) {
      if (value.mode !== undefined) ({ mode } = value);
      else if (value.enabled !== null) mode = value.enabled ? "on" : "off";
    }
  }
  return mode;
}

export function saveBoardMode(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  mode: BoardMode
) {
  pi.appendEntry(SETTING, {
    sessionId: ctx.sessionManager.getSessionId(),
    enabled: mode !== "off",
    mode,
  });
}

export function rootBoardSetting(ctx: ExtensionContext) {
  try {
    const config = readBoardConfig(resolve(ctx.sessionManager.getCwd()));
    const session = sessionBoardSetting(ctx);
    const mode: BoardMode = session ?? config.folderMode ?? config.globalMode;
    return {
      mode,
      enabled: mode !== "off",
      source:
        session === undefined
          ? config.folderMode === undefined
            ? "global default"
            : "folder"
          : "session",
    };
  } catch (error) {
    return {
      mode: "off" as const,
      enabled: false,
      source: "invalid configuration",
      error: String(error),
    };
  }
}

export function parseBinding(value: unknown): BoardBinding {
  if (!bindingSchemaValidator.check(value))
    throw new Error("Invalid Shepherdr board binding");
  const saved = value as BoardBinding;
  assertSessionIdentity(saved.sessionId, saved.rootSessionId);
  const agentName = `/${saved.sessionId}`;
  if (saved.agentName !== agentName)
    throw new Error("Board agent reference does not match its native session");
  return { ...saved, agentName };
}
export function boardMode(ctx: ExtensionContext): BoardMode {
  const sessionId = ctx.sessionManager.getSessionId();
  assertSessionIdentity(sessionId);
  let saved: BoardBinding | undefined;
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "custom" || entry.customType !== BINDING) continue;
    const candidate = savedBinding(entry.data);
    if (candidate.sessionId === sessionId) saved = candidate;
  }
  if (saved?.upstream) return saved.enabled ? "on" : "off";
  return rootBoardSetting(ctx).mode;
}

export function binding(ctx: ExtensionContext): BoardBinding {
  const sessionId = ctx.sessionManager.getSessionId();
  assertSessionIdentity(sessionId);
  let saved: BoardBinding | undefined;
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "custom" || entry.customType !== BINDING) continue;
    const candidate = savedBinding(entry.data);
    if (candidate.sessionId === sessionId) saved = candidate;
  }
  const ownerFolder = resolve(ctx.sessionManager.getCwd());
  if (saved?.upstream) return saved;
  return {
    ...(saved ?? {
      protocol: 1,
      sessionId,
      rootSessionId: sessionId,
      boardId: sessionId,
      agentName: `/${sessionId}`,
      ownerFolder,
      databasePath: resolve(ownerFolder, ".pi", "agent-message-board.sqlite"),
      enabled: false,
    }),
    enabled: rootBoardSetting(ctx).mode === "on",
  };
}
function assertSessionIdentity(...ids: string[]) {
  if (ids.includes("root"))
    throw new Error(
      "Pi session ID root conflicts with the legacy /root reference; start a session with another ID"
    );
}
export function saveBinding(pi: ExtensionAPI, value: BoardBinding) {
  pi.appendEntry(BINDING, value);
}
export function members(ctx: ExtensionContext): BoardBinding[] {
  const own = binding(ctx);
  const found = new Map([[own.sessionId, own]]);
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === "custom" && entry.customType === REMOVED) {
      const value = savedBinding(entry.data);
      if (value.boardId === own.boardId) found.delete(value.sessionId);
      continue;
    }
    if (entry.type !== "custom" || entry.customType !== MEMBER) continue;
    const value = savedBinding(entry.data);
    if (value.rootSessionId === own.sessionId && value.boardId === own.boardId)
      found.set(value.sessionId, value);
  }
  return [...found.values()];
}
export function saveMember(pi: ExtensionAPI, value: BoardBinding) {
  pi.appendEntry(MEMBER, value);
}
export function children(ctx: ExtensionContext): BoardChild[] {
  const own = binding(ctx);
  const found = new Map<string, BoardChild>();
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === "custom" && entry.customType === REMOVED) {
      const value = savedBinding(entry.data);
      if (value.boardId === own.boardId) found.delete(value.sessionId);
      continue;
    }
    if (entry.type !== "custom" || entry.customType !== CHILD) continue;
    if (!childSchemaValidator.check(entry.data))
      throw new Error("Invalid saved board child route");
    const value = entry.data as BoardChild;
    if (
      value.parentSessionId === own.sessionId &&
      value.binding.boardId === own.boardId
    )
      found.set(value.binding.sessionId, {
        ...value,
        binding: savedBinding(value.binding),
      });
  }
  return [...found.values()];
}
export function saveChild(pi: ExtensionAPI, value: BoardChild) {
  pi.appendEntry(CHILD, value);
}
export function removeMember(pi: ExtensionAPI, value: BoardBinding) {
  pi.appendEntry(REMOVED, value);
}

export function boardAliases(
  ctx: ExtensionContext,
  boardId = binding(ctx).boardId
): [string, string][] {
  const own = binding(ctx);
  if (own.boardId === boardId && own.sessionId === own.rootSessionId)
    return [["/root", own.agentName]];
  return [];
}
