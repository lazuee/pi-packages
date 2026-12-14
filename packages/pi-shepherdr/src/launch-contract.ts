import { closeTerminal } from "./core/agents.js";
import type { CoreConnection } from "./core/backend.js";
import type { PaneInfo } from "./types.js";

export const START_PLACEMENTS = [
  "new_workspace",
  "new_tab",
  "terminal",
] as const;

export interface StartAgentParams {
  cwd?: string;
  label?: string;
  name?: string;
  placement?: (typeof START_PLACEMENTS)[number];
  workspace?: string;
  outliveParent?: true;
}

export interface CreatedLocationCleanup {
  id: string;
}

export interface StartedAgent {
  agent: PaneInfo;
  cleanup?: CreatedLocationCleanup;
  id: string;
}

export class RolledBackAgentLaunchError extends Error {
  override name = "RolledBackAgentLaunchError";

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export class UnstartedAgentLaunchError extends Error {
  override name = "UnstartedAgentLaunchError";

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export function requiredStartField(
  value: string | undefined,
  field: string
): string {
  if (!value?.trim()) throw new Error(`${field} is required for start`);
  return value.trim();
}

export async function rollbackCreatedLocation(
  client: CoreConnection,
  cleanup: CreatedLocationCleanup | undefined,
  cause: unknown
): Promise<never> {
  if (!cleanup) throw cause;
  try {
    await closeTerminal(client, cleanup.id);
  } catch (cleanupError) {
    throw new Error(
      `${cause instanceof Error ? cause.message : String(cause)}; rollback also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      { cause: cleanupError }
    );
  }
  throw new RolledBackAgentLaunchError(cause);
}
