# opencode-llama

OpenCode V2 plugin: rich, live model discovery for **llama.cpp** (upstream, ruby
fork, fork router mode) and **llama-swap**, registered as OpenCode providers
whose chat requests are still served by the stock
`@opencode/ai/providers/openai-compatible` package.

The "specialization" is entirely the catalog layer: per-model context/input/output
limits, tool + modality capabilities, and reasoning-effort variants derived from
the live server — which stock `modelsDiscovery` cannot produce (no variants, no
llama-swap profiles, no ruby-fork caps).

## Layout

- `src/catalog.ts` — pure logic: raw `/v1/models` + `/props` payloads → `Model.Info[]`. No imports; fully unit-tested.
- `src/inspect.ts` — network probes; every probe fail-soft (missing endpoint = defaults, never an exception).
- `src/index.ts` — plugin wiring (`Plugin.define`, provider transform, reload-gated refresh loop, debug persistence).
- `tests/` — `node --test "tests/**/*.test.ts"` (55 tests: catalog/probe + audio-core).
- `src/audio-core.ts` / `src/mcp-listen.ts` — the `listen` audio MCP server (see below).
- `scripts/live-check.ts` — read-only live probe: `node scripts/live-check.ts http://127.0.0.1:9930`.
- `scripts/mock-swap.ts` — mock llama-swap for the e2e smoke test.

## `listen` — audio MCP server (2026-12-01)

Why it exists: **OpenCode V2 never carries audio in the attachment pipeline** —
docs are explicit ("AVIF, BMP, audio, video, and other binary prompt attachments
are not included in the model request") and the `read` tool has no audio path.
`capabilities.input: ["audio"]` is a real modality flag (`unsupportedMedia()`
in `core/src/session/model-request.ts` gates it), so the model advertises
audio, but nothing reaches it. The ONE path audio can take: **MCP tool
results**. `core/src/mcp/client.ts` `toCallToolResult` maps MCP `audio` content
parts (camelCase `mimeType`) to session media parts; `aisdk.ts` turns tool-
result media into AI SDK file parts re-attached to the following user message;
`@ai-sdk/openai-compatible` serializes them as OpenAI `input_audio: {data,
format}` — but ONLY for mediaType `audio/wav|mp3|mpeg` (anything else throws
UnsupportedFunctionalityError, incl. flac/ogg). So the server sniffs magic
bytes (not extensions), passes wav/mp3 through when untrimmed, and ffmpeg-
normalizes everything else to 16 kHz mono pcm_s16le WAV (`LISTEN_SAMPLE_RATE`/
`LISTEN_CHANNELS`/`LISTEN_MAX_BYTES` env overrides; default 24 MiB cap).

llama.cpp side (README, current master): `input_audio.data` takes raw base64,
remote URL, or `file://` path (needs `--media-path`); format is AUTO-DETECTED
by miniaudio (mp3/wav/flac) — `input_audio.format` is ignored. So base64 WAV
is the model-agnostic intersection: works on llama.cpp, llama-swap (passes
through), and satisfies the SDK whitelist.

JSON-RPC is newline-delimited stdio; `initialize` echoes the requested
protocolVersion when known (else 2025-06-18); OpenCode speaks legacy MCP up to
2025-11-25 and requires only `tools` capability. Tool errors are returned as
`isError` tool results, never protocol errors. Smoke-tested live: full
handshake + `tools/call` over a real WAV through both bun and node runtimes.

NixOS wiring: `mcp.servers.audio` in `modules/llm/opencode/settings.nix`,
gated `llamaPlugin != null && bun != null && ffmpeg != null` (tablet
unchanged); `command = ["${bun}/bin/bun" "${llamaPlugin}/src/mcp-listen.ts"]`,
`environment.FFMPEG/FFPROBE` → nixpkgs ffmpeg. `bun`/`ffmpeg` are passed into
settings.nix by hm-module.nix (lazy on tablet).

## Audio gates inside OpenCode v2.4.3 (found 2026-12-02, e2e vs gemma-4-12b-audio)

Two independent gates must both pass before an audio part reaches the model:

1. **MEDIA_MIMES** (`packages/core/src/tool/read-filesystem.ts`, used by
   `tool/mcp.ts toContent()`): allowlist of binary parts that survive as file
   parts = images + PDF only. Audio → `[Binary resource N (mime, X bytes) saved
   to ...]` text stub. Fixed in NIXOS by a postPatch (Workaround 4,
   `modules/llm/opencode/default.nix`) adding `audio/wav`, `audio/mpeg`,
   `audio/mp3` (what `listen` emits). Upstream `dev` has the same gate; the v2
   serializer itself has supported `input_audio` for any audio/* all along.
2. **capabilities.input** (request assembly): every media part whose kind isn't
   in `model.capabilities.input` is replaced with `ERROR: Cannot read audio
   (this model does not support audio input). Inform the user.` — the model
   then truthfully says it can't hear. This is why `ExtraModel.audio` exists:
   llama-swap's `/v1/models` doesn't advertise audio for gemma (capcompat is
   llama-swap-internal), and `propsForEntry` never applies /props to the
   llama-swap kind, so Nix's `audio = true` (audioModel preset) is the only
   source of truth for audio modality here.

Verified end-to-end 2026-12-02: with both gates open, `listen` +
gemma-4-12b-audio transcribes a Kokoro TTS clip verbatim (direct llama.cpp API
comparison identical).

## Server-kind detection (per configured URL)

| kind | signal |
|---|---|
| `llama-swap` | `GET /api/version` → `{version, commit, build_date}` |
| `router` | `/v1/models` entries have `source`/`status` (ruby fork built-in router) |
| `llama-fork` | `owned_by: llamacpp` + `/props.chat_template_caps` or `/progress` answers |
| `llama-server` | `owned_by: llamacpp`, plain props / no fork signals |
| `openai` | any other OpenAI-ish `/v1/models` |
| `unknown` | unreachable → keep last good state / `extraModels` |

## What discovery reads where

- **llama-swap**: `/v1/models` → context_length, `meta.llamaswap.{max_input_tokens,max_output_tokens,type}`, capabilities flags (function_calling, vision…), selector/profile entries (name kept, `Profile:` prefix added only if plain). `/props?model=<id>` is **model-dispatched and LOADS models** — only probed for entries already `status == loaded` and never for selectors. `api/profiles` (different feature) is empty on this setup; selectors carry no context → use `modelOverrides`.
- **llama.cpp / ruby fork**: `/props` → `default_generation_settings.n_ctx` (served ctx), `params.n_predict` (output cap, when > 0), `modalities.{vision,video,audio}`, `chat_template_caps.{supports_tool_calls,supports_reasoning_effort,reasoning_effort_levels}`. `/progress` (fork-only) = fork identity signal. `compatibility.reasoningField = "reasoning_content"` set for llama kinds.
- **vanilla llama.cpp**: `/v1/models` `max_context` only; missing `/props` must NOT fail.
- **router**: server `/props` only applied to `status == running` entries / alias matches.

## Live-environment notes (verified 2026-11-28 vs :9930, llama-swap v277)

- Detection + 41 models + loaded-model `/props` probe all work read-only.
- The ruby fork currently reports `reasoning_effort_levels: ["max"]` for
  Qwen3.8-Flash-Next-Tiered — discovery is faithful to the server; Melody's
  manual low/medium/high/xhigh ladder comes from `effortsByModel` /
  `modelOverrides` (same trick her NixOS `providers.nix` does).
- Profiles (`coder`, `coder-mtp`, `coder-unsafe`) expose no context via swap →
  200k fallback unless overridden.

## Options (plugin `options` in opencode.json)

```jsonc
{
  "refreshMs": 60000,            // poll interval
  "probeTimeoutMs": 5000,
  "servers": [{
    "url": "http://192.168.0.3:9930/v1",
    "id": "llama-swap",          // default: kind or host-slug derived
    "name": "llama-swap",
    "kind": "auto",              // | llama-swap | llama-server | llama-fork | router | openai
    "apiKey": null, "headers": {},
    "package": "@opencode/ai/providers/openai-compatible", // request handler (custom fork can be swapped in)
    "include": ["*"], "exclude": [],
    "probeProps": true,
    "defaultContext": 200000, "defaultOutput": 32000,
    "efforts": ["low", "medium", "high"],
    "effortsByModel": { "*Tiered*": ["low", "medium", "high", "xhigh", "max"] },
    "thinkingVariants": true,    // adds "noreasoning" (reasoningEffort none + enable_thinking=false)
    "modelOverrides": { "coder*": { "context": 131072 } },
    "extraModels": []            // manual entries, survive server downtime
  }]
}
```

Provider settings always include `headerTimeout: false, chunkTimeout: false`
(llama-swap holds requests open while loading) + `baseURL = <url>/v1`.

Debug snapshot per server is persisted at storage key `opencode-llama/<providerID>`
(catalog + raw probe inventory).

## Status / TODO

- [x] catalog builder (26 unit tests green)
- [x] probe/detection (unit tests green)
- [x] live check against real llama-swap :9930
- [x] e2e smoke test with the real `opencode` binary (2026-11-28, PASSED):
      mock llama-swap on :19930 + isolated `HOME=/tmp/opencode-llama-test`
      (config `/tmp/opencode-llama-test/opencode.json`, key
      `"plugins": [{package, options}]` — schema-confirmed, array of string |
      `{package, options}`, packages/schema/src/config/plugin.ts).
      Verified: `opencode models` lists `llama-swap/Mock-Tiered` + `Mock Cold`;
      loaded model got full `low/medium/high/xhigh/max+noreasoning` ladder from
      mocked `chat_template_caps`, limits `163840/150000/32000`; unloaded model
      got fallback ladder, props NOT probed (no swap), tools=false honored.
      Inspecting the catalog over HTTP: `opencode serve --port N` prints
      `server password <pw>` to stdout; API is Basic auth `opencode:<pw>`;
      `/api/provider/<id>` = provider info only, `/api/model?providerID=<id>`
      = full Model.Info catalog. (`opencode serve` rejects `--standalone`.)
- [x] integrate into NixOS (2026-11-29, DONE in worktree
      `~/Projects/NIXOS-wt-opencode-llama`, branch `feat/opencode-llama-plugin`):
      flake input `opencode-llama` = `git+file:///home/melody/Projects/opencode-llama?ref=main`
      (flake=false; private repo, nix has no token — tracks local committed HEAD,
      bump with `nix flake update opencode-llama`). New HM option
      `m2.opencode.llamaPlugin` (path|null) in hm-module.nix; desktop sets it in
      default.nix, tablet leaves null → hand-written provider kept there.
      Plugin options generated by `modules/llm/opencode/llama-plugin.nix`: one
      `extraModels` entry per catalog id (ctx/inputLimit/maxOutput/tools/image/
      audio/effort ladder + default effort), kind fixed `llama-swap`, refresh 60 s.
      settings.nix adds the entry with `package = toString llamaPlugin` (a raw
      flake input path carries sourceInfo — toJSON then produces an object and
      opencode.json schema validation fails; toString first).
      Verified: `nixos-rebuild build --flake .` passes (opencode.json schema-
      validates the plugin entry); runtime against live :9930 via store path =
      52 models (41 Nix + 11 discovered), tiered limits 163840/141840/32000,
      ladders + noreasoning variants, title tools=false, `/api/plugin` shows
      `opencode-llama` active from the store path.
      Notes: plugins resolve from the Nix store fine — Bun loads src/index.ts
      via package.json `exports`, `@opencode/plugin` needs no node_modules
      (resolved in the plugin runtime). Plugin state/failures: `GET /api/plugin`
      (non-builtin entries show source + status). When testing by hand, the user
      config MUST be at `$XDG_CONFIG_HOME/opencode/opencode.json` — a file at
      $XDG_CONFIG_HOME/opencode.json is silently ignored (watcher watches the
      dir, no error anywhere).

## Conventions

- Commit as M² / machineonamission+machinesquared@gmail.com (local config set),
  push `M2_SQUARE_TOKEN=$(gh auth token) git push`.
- Never edit `~/.config/opencode/opencode.json` by hand — generated by
  `~/Projects/NIXOS/modules/llm/opencode/hm-module.nix`.
