# opencode-llama

OpenCode v2 plugin: live model discovery for llama.cpp, the ruby fork and
llama-swap. It registers them as providers (limits, tools/vision, reasoning
effort variants); requests still go through the stock openai-compatible package.

Also ships `listen`, a standalone stdio MCP server that gets audio files into
audio-input models (OpenCode's attachment pipeline drops audio; MCP tool
results pass it through).

## Files

- `src/catalog.ts`: pure logic, server payloads -> `Model.Info[]`. No imports.
- `src/inspect.ts`: network probes. Every probe fails soft (missing endpoint = defaults).
- `src/index.ts`: plugin wiring and the refresh loop.
- `src/audio-core.ts`: `listen` logic — format sniffing, ffmpeg args, JSON-RPC.
  Pure, injectable deps.
- `src/mcp-listen.ts`: `listen` stdio entry (newline-delimited JSON-RPC).
  Runs under bun or node ≥ 23.
- `tests/`: `node --test "tests/**/*.test.ts"`.
- `scripts/live-check.ts <url>`: read-only probe of a live server.

## Must-know

- On llama-swap, `/props?model=<id>` LOADS the model. Only probe models that
  are already loaded, never selectors.
- The NixOS config (~/Projects/NIXOS `modules/llm/opencode/llama-plugin.nix`)
  passes every catalog model as `extraModels`, so Nix stays authoritative.
- NixOS uses this repo's local committed HEAD: commit and push, then
  `nix flake update opencode-llama` in ~/Projects/NIXOS.
- Never edit ~/.config/opencode/opencode.json: it is generated.

Detection table, options reference and test history are in CLAUDE.md.
