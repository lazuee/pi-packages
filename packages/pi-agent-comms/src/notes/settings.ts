import { join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

import {
  commsSettingsPath,
  isSettingsObject,
  readSettingsFile,
  writeSettingsFile,
} from "../settings-file.js";

// Hour presets store their effective duration, with five minutes of headroom.
export const IDLE_MINUTES = [0, 25, 55, 115, 355, 715] as const;
export type IdleMinutes = (typeof IDLE_MINUTES)[number] | 5 | 15;
export const NEW_WINDOW_REQUESTS = [
  "off",
  "pi-limits",
  "unrestricted",
] as const;
export type NewWindowRequests = (typeof NEW_WINDOW_REQUESTS)[number];
export const ROLLOVER_TAILS = ["off", "conversation", "full"] as const;
export type RolloverTailMode = (typeof ROLLOVER_TAILS)[number];
export const NOTES_STORAGE_MODES = ["local", "server"] as const;
export type NotesStorageMode = (typeof NOTES_STORAGE_MODES)[number];
const DEFAULT_MODEL_WHITELIST = ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna"];
export interface NotesSettings {
  active: "all" | "whitelist" | "off";
  storage: NotesStorageMode;
  modelWhitelist: string[];
  normalCompaction: boolean;
  noteSaveMarkers: boolean;
  rankedHistorySearch: boolean;
  shareSubagentContext: boolean;
  newWindowRequests: NewWindowRequests;
  taskCompletionRollover: boolean;
  idleMinutes: IdleMinutes;
  rolloverTail: RolloverTailMode;
  taskBoundaryReminder: number;
}

export function notesDataDir(): string {
  return join(getAgentDir(), "notes-compaction");
}

export function loadNotesSettings(): NotesSettings {
  const path = commsSettingsPath();
  const current = readSettingsFile(path) ?? {};
  return readSettings(path, current["notes"]);
}

function readSettings(path: string, settings: unknown): NotesSettings {
  if (settings === undefined)
    return {
      active: "off",
      storage: "local",
      modelWhitelist: [...DEFAULT_MODEL_WHITELIST],
      normalCompaction: false,
      rankedHistorySearch: false,
      noteSaveMarkers: false,
      shareSubagentContext: false,
      newWindowRequests: "unrestricted",
      taskCompletionRollover: false,
      idleMinutes: 0,
      rolloverTail: "off",
      taskBoundaryReminder: 0,
    };
  if (!settings || typeof settings !== "object" || Array.isArray(settings))
    throw new Error(
      "Invalid notes settings. Save a setting in /notes, then reload Pi."
    );
  const normalCompaction =
    "normalCompaction" in settings ? settings.normalCompaction : false;
  if (typeof normalCompaction !== "boolean")
    throw new TypeError(
      "Invalid notes settings. Save a setting in /notes, then reload Pi."
    );
  const active = "active" in settings ? settings.active : "all";
  if (active !== "all" && active !== "whitelist" && active !== "off")
    throw new Error(
      `Invalid active setting in ${path}. Use "all", "whitelist" or "off", then reload Pi.`
    );
  const rawStorage = "storage" in settings ? settings.storage : "local";
  if (rawStorage !== "local" && rawStorage !== "server")
    throw new Error(
      `Invalid storage setting in ${path}. Use "local" or "server", then reload Pi.`
    );
  const storage: NotesStorageMode = rawStorage;
  const modelWhitelist =
    "modelWhitelist" in settings
      ? settings.modelWhitelist
      : [...DEFAULT_MODEL_WHITELIST];
  if (
    !Array.isArray(modelWhitelist) ||
    !modelWhitelist.every((id): id is string => typeof id === "string")
  )
    throw new Error(
      `Invalid modelWhitelist in ${path}. Use an array of model ID strings, then reload Pi.`
    );
  const idleMinutes = "idleMinutes" in settings ? settings.idleMinutes : 0;
  const rolloverTail = parseRolloverTail(
    "rolloverTail" in settings ? settings.rolloverTail : "off"
  );
  if (!rolloverTail)
    throw new Error(
      "Invalid rollover tail. Choose Off, Conversation or Full in /notes."
    );
  const rankedHistorySearch =
    "rankedHistorySearch" in settings ? settings.rankedHistorySearch : false;
  if (typeof rankedHistorySearch !== "boolean")
    throw new TypeError(
      `Invalid rankedHistorySearch in ${path}. Use true or false, then reload Pi.`
    );
  const newWindowRequests =
    "newWindowRequests" in settings
      ? settings.newWindowRequests
      : "unrestricted";
  if (!NEW_WINDOW_REQUESTS.some((value) => value === newWindowRequests))
    throw new Error(
      "Invalid new window requests setting. Choose off, pi-limits or unrestricted in /notes."
    );
  const taskBoundaryReminder =
    "taskBoundaryReminder" in settings ? settings.taskBoundaryReminder : 0;
  const taskCompletionRollover =
    "taskCompletionRollover" in settings
      ? settings.taskCompletionRollover
      : false;
  if (typeof taskCompletionRollover !== "boolean")
    throw new TypeError(
      "Invalid task-completion rollover setting. Choose on or off in /notes."
    );
  if (
    typeof taskBoundaryReminder !== "number" ||
    !Number.isSafeInteger(taskBoundaryReminder) ||
    taskBoundaryReminder < 0
  )
    throw new Error(
      "Invalid task-boundary reminder setting. Save a setting in /notes, then reload Pi."
    );
  if (
    idleMinutes !== 5 &&
    idleMinutes !== 15 &&
    !IDLE_MINUTES.some((value) => value === idleMinutes)
  )
    throw new Error(
      "Invalid idle rollover interval. Set idleMinutes to 0, 25, 55, 115, 355 or 715, then reload Pi."
    );
  return {
    active,
    storage,
    modelWhitelist,
    normalCompaction,
    rankedHistorySearch,
    noteSaveMarkers:
      "noteSaveMarkers" in settings && settings.noteSaveMarkers === true,
    shareSubagentContext:
      "shareSubagentContext" in settings &&
      settings.shareSubagentContext === true,
    newWindowRequests: newWindowRequests as NewWindowRequests,
    taskCompletionRollover,
    idleMinutes: idleMinutes as IdleMinutes,
    rolloverTail,
    taskBoundaryReminder,
  };
}

export function modelIsActive(
  settings: NotesSettings,
  model?: { id: string }
): boolean {
  return (
    settings.active === "all" ||
    (settings.active === "whitelist" &&
      Boolean(model && settings.modelWhitelist.includes(model.id)))
  );
}

export function writeSettings(settings: NotesSettings): void {
  const path = commsSettingsPath();
  const document = readSettingsFile(path) ?? {};
  const previous = document["notes"];
  if (previous !== undefined && !isSettingsObject(previous))
    throw new Error(`${path}: notes must be an object`);
  writeSettingsFile(path, { ...document, notes: { ...previous, ...settings } });
}

function parseRolloverTail(value: unknown): RolloverTailMode | undefined {
  return ROLLOVER_TAILS.find((mode) => mode === value);
}
