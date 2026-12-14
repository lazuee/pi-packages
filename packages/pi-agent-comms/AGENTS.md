- Agent Comms owns Notes and Board. No separate snapshots. Shared `pi-agent-comms.json`, unchanged data paths and persisted protocols.
- `src/guidance.ts`: standalone names only enabled feature, mixed divides responsibilities. Route on enablement, not native selection: Code/Notebook may hide callable tools. Notes carriers own recovery. Keep Board's optional host briefing hook, no host-owned routing or recovery.
- Each feature owns activation/state. Settings share navigation only. Viewer explicit. Inactive features preserve membership without reviving retired context.
- Lightweight public imports. Hosts discover loaded owner and handle late activation, never instantiate engines or fallback owners.

## Vendored comms (`vendor/comms`)

- Generated, do not edit. Run `bun run vendor` (`scripts/build-vendors.ts`) to rebuild from `howaboua-agent-stuff` `mcp/comms` at the pinned ref. `bun run vendor:check` fails when the output is stale or was hand-edited.
- Upstream: `IgorWarzocha/howaboua-agent-stuff`, `mcp/comms`, pinned in `scripts/build-vendors.ts`. Layout: `comms/core/dist` (tsdown, one build so modules share chunks), `comms/server` and `comms/viewer` (their own build scripts, with `dist` plus `web` where needed).
- Imports of `@howaboua/agent-comms-core[/sub]` point at `vendor/comms/core/dist/<sub or index>.mjs`. `storage` maps to `store` as upstream's export does.
- Declarations compare as token multisets in `--check`: the declaration emitter orders union members differently between runs. JS compares byte for byte.
- Server and viewer are built copies, not installed. Their runtime dependencies (for example `@modelcontextprotocol/sdk`, `@opentui/core`) are not in this repo, so they run only after those are installed.
- Re-sync: change the pin in `scripts/build-vendors.ts`, run `bun run vendor`, then review the diff. Vendored files are excluded from lint and format.
