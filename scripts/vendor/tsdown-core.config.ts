import path from "node:path";

import { defineConfig } from "tsdown";

// Runs inside the upstream clone (cwd = mcp/comms/core). Entries resolve against
// the config file, so they are anchored to cwd explicitly. tsgo emits declarations
// deterministically; the default dts emitter reorders union members between runs.
const packageDir = process.cwd();

export default defineConfig({
  entry: [path.join(packageDir, "src/*.ts")],
  format: "esm",
  outDir: path.join(packageDir, "dist"),
  dts: { tsgo: {} },
  // Runtime and type dependencies stay imports: consumers install them, and a
  // bundled copy of pi-schema's types would not match the one pi-agent-comms uses.
  deps: { neverBundle: [/^@earendil-works\//u, "unicode-case-folding"] },
});
