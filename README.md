# opencode-llama

Live model discovery for [OpenCode](https://opencode.ai) V2, specialized for
**llama.cpp** (upstream + [ruby fork](https://github.com/machineonamission) incl.
router mode) and **[llama-swap](https://github.com/mostlygeek/llama-swap)**.

Stock OpenAI-compatible discovery gives OpenCode no context limits, no
capabilities, and — crucially — **no reasoning-effort variants** for these
servers. This plugin probes the server itself and registers a full catalog,
while actual chat requests still flow through the built-in
`@opencode/ai/providers/openai-compatible` package.

## Features

- **Auto-detects** llama-swap vs llama.cpp vs ruby fork (via `/api/version`,
  `/props.chat_template_caps`, `/progress`) — per configured server URL.
- **Per-model limits**: served `n_ctx`, llama-swap `max_input/max_output_tokens`,
  `n_predict`, `context_length`, `max_context` — each source used when present.
- **Capabilities**: tool-calling (`chat_template_caps.supports_tool_calls`,
  llama-swap `function_calling`), vision/video/audio modalities.
- **Effort variants**: from the fork's `chat_template_caps.reasoning_effort_levels`
  when advertised, else configurable per-server/per-model ladders; plus a
  `noreasoning` variant (`reasoningEffort: "none"` + `chat_template_kwargs.enable_thinking: false`).
- **llama-swap aware**: probes `/props?model=` **only for already-loaded models**
  (never triggers a swap); lists selectors/profiles.
- **Fail-soft everywhere**: missing endpoints fall back to defaults; unreachable
  servers keep last good catalog; `extraModels` survive downtime.
- **Live refresh** (default 60s) with hash-gated `provider.reload()`.
- Debug snapshot of every probe persisted via plugin storage
  (`opencode-llama/<providerID>`).

## Usage

```jsonc
// opencode.json
{
  "plugins": [
    {
      "package": "/path/to/opencode-llama",
      "options": {
        "servers": [
          { "url": "http://192.168.0.3:9930/v1" },              // llama-swap
          { "url": "http://127.0.0.1:9931/v1",                   // ruby fork
            "effortsByModel": { "*": ["low", "medium", "high", "xhigh", "max"] } }
        ]
      }
    }
  ]
}
```

Zero runtime dependencies — `@opencode/plugin` is host-provided. Requires no
build step; load the directory directly as a path plugin.

Full option reference and per-server kind table: [AGENTS.md](./AGENTS.md).

## `listen` — audio MCP server

OpenCode never sends audio attachments to models, but MCP tool results do pass
audio through. `src/mcp-listen.ts` is a tiny stdio MCP server that lets a model
*hear* a file: any container/codec in, normalized 16 kHz mono WAV (or passthrough
for wav/mp3) out as an MCP `audio` content part. Needs `ffmpeg` on PATH (or
`FFMPEG`/`FFPROBE` env overrides).

```jsonc
// opencode.json
{
  "mcp": {
    "servers": {
      "audio": {
        "type": "local",
        "command": ["bun", "/path/to/opencode-llama/src/mcp-listen.ts"]
      }
    }
  }
}
```

The model then calls `listen` with `{ path, start?, duration? }` (absolute
paths only) and receives the clip — fed straight into the next request's
`input_audio`. On NixOS this is wired by `~/Projects/NIXOS`
`modules/llm/opencode/settings.nix`.

## Tests

```sh
node --test "tests/**/*.test.ts"
node scripts/live-check.ts http://127.0.0.1:9930   # read-only live probe
```
