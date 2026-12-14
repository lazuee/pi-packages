import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { resolvePiBoardServer } from "./board/config.js";
import type { BoardServerConfig } from "./board/config.js";

export function requireCommsServer(
  ctx: ExtensionContext,
  message = "Comms server is not configured. Run `agent-comms setup` or set board.server in pi-agent-comms.json."
): BoardServerConfig {
  const server = resolvePiBoardServer(ctx.sessionManager.getCwd());
  if (!server) throw new Error(message);
  return server;
}

export async function postCommsServerJson<T = Record<string, unknown>>(
  server: BoardServerConfig,
  path: string,
  body: unknown,
  signal?: AbortSignal,
  label = "Comms server",
  timeoutMs = 30_000
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (server.token) headers["Authorization"] = `Bearer ${server.token}`;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(`${server.url}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: combined,
  });
  const text = await response.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${label} returned non-JSON response (${response.status})`);
  }
  if (!response.ok) {
    const message =
      data &&
      typeof data === "object" &&
      "error" in data &&
      typeof data.error === "string"
        ? data.error
        : `${label} error (${response.status})`;
    throw new Error(message);
  }
  return data as T;
}
