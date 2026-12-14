# Changelog

## Unreleased

- Adopted the upstream 0.2.0 sources. The Notes and Board engine now lives in `mcp/comms/core` (`@howaboua/agent-comms-core`), with the server and viewer alongside it. Rollover tails, roles and the remaining local fixes are upstream now, so they are not carried here.
- Pi 1.10 and Codex Conversion 5.4.1 pins. The GPT prompt-mode hook is no longer exported by Codex Conversion, so its optional registration is removed and Notes and Board use the default guidance; code-mode discovery is `empty`. Upstream `@howaboua/pi-agent-comms` changes since 0.2.0 are not merged yet: they depend on the `agent-comms-core` split.

## 0.0.1

- Initial release.
