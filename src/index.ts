// opencode-llama: rich model discovery for llama.cpp (upstream + ruby fork +
// router mode) and llama-swap, registered as OpenCode providers whose requests
// are still executed by the stock "@opencode/ai/providers/openai-compatible"
// package. The specialization is the catalog: per-model context/output limits,
// tool + modality capabilities, and reasoning-effort variants derived from the
// live server (which stock discovery cannot produce).
//
// Load as a path plugin from opencode.json:
//   "plugins": [{ "package": "/abs/path/opencode-llama", "options": { ... } }]

import { Plugin } from "@opencode/plugin"
import { buildModels, hashJson, type CatalogOptions, type Kind, type ModelLike } from "./catalog.ts"
import { probeServer, serverRoot, type ProbeResult } from "./inspect.ts"

const DEFAULT_PACKAGE = "@opencode/ai/providers/openai-compatible"
const DEFAULT_REFRESH_MS = 60_000

interface ServerOption extends CatalogOptions {
  url: string
  id?: string
  name?: string
  kind?: Kind | "auto"
  apiKey?: string
  headers?: Record<string, string>
  /** provider package that actually serves requests; swap in a custom fork here if ever needed */
  package?: string
  /** probe /props (llama-swap: loaded models only — never triggers a swap) */
  probeProps?: boolean
  /** merged into Provider.Info.settings */
  settings?: Record<string, unknown>
}

interface PluginOption {
  servers?: ServerOption[]
  refreshMs?: number
  probeTimeoutMs?: number
}

interface ServerState {
  option: ServerOption
  id: string
  name: string
  kind: Kind
  probe?: ProbeResult
  models: ModelLike[]
  hash: string
  registered: boolean
  init: boolean
}

function hostSlug(url: string): string {
  try {
    const u = new URL(url)
    return (u.hostname + (u.port ? "-" + u.port : "")).replace(/[^a-zA-Z0-9-]+/g, "-")
  } catch {
    return url.replace(/[^a-zA-Z0-9-]+/g, "-")
  }
}

function defaultProviderID(option: ServerOption, kind: Kind): string {
  if (option.id) return option.id
  const k = kind === "llama-fork" || kind === "router" ? "llama-server" : kind
  if (k === "llama-swap" || k === "llama-server") return k
  return `llama-${hostSlug(option.url)}`
}

function defaultProviderName(kind: Kind, id: string): string {
  switch (kind) {
    case "llama-swap":
      return "llama-swap"
    case "llama-server":
      return "llama.cpp"
    case "llama-fork":
      return "llama.cpp (ruby fork)"
    case "router":
      return "llama.cpp (router)"
    default:
      return id
  }
}

function providerSettings(option: ServerOption): Record<string, unknown> {
  return {
    baseURL: serverRoot(option.url) + "/v1",
    ...(option.apiKey ? { apiKey: option.apiKey } : {}),
    // llama-swap holds requests open while it loads models — never time out on
    // headers/chunks (matches the settings the hand-written llama-swap config uses).
    headerTimeout: false,
    chunkTimeout: false,
    ...(option.settings ?? {}),
  }
}

export default Plugin.define({
  id: "opencode-llama",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as PluginOption
    const servers: ServerState[] = (options.servers ?? []).map((option) => ({
      option,
      id: option.id ?? `llama-${hostSlug(option.url)}`,
      name: option.name ?? option.id ?? option.url,
      kind: option.kind && option.kind !== "auto" ? option.kind : "unknown",
      models: [],
      hash: "",
      registered: false,
      init: false,
    }))

    const initServer = (server: ServerState, probe: ProbeResult) => {
      server.kind = probe.kind
      server.id = defaultProviderID(server.option, probe.kind)
      server.name = server.option.name ?? defaultProviderName(probe.kind, server.id)
      server.init = true
    }

    const refresh = async (): Promise<boolean> => {
      let changed = false
      for (const server of servers) {
        let probe: ProbeResult
        try {
          probe = await probeServer(server.option.url, server.option.kind ?? "auto", {
            headers: server.option.headers,
            apiKey: server.option.apiKey,
            probeProps: server.option.probeProps,
            probeTimeoutMs: options.probeTimeoutMs,
          })
        } catch (err) {
          console.warn(`[opencode-llama] probe failed for ${server.option.url}: ${String(err)}`)
          continue
        }
        const reachable = !!probe.models
        // keep last good state when a previously-reachable server with no manual
        // fallbacks goes down; (re)initialize whenever we had no good data before
        if (!reachable && server.probe?.models && !server.option.extraModels?.length) continue
        const reinit = !server.init
        if (reinit) initServer(server, probe)
        server.probe = reachable ? probe : server.probe
        const models = buildModels({
          providerID: server.id,
          kind: server.kind,
          payload: server.probe?.models ?? { data: [] },
          serverProps: server.probe?.serverProps,
          propsByModel: server.probe?.propsByModel,
          options: server.option,
        })
        const nextHash = hashJson({ id: server.id, kind: server.kind, models })
        if (!server.registered) {
          server.registered = true
          changed = true
        }
        if (nextHash !== server.hash) {
          server.hash = nextHash
          server.models = models
          changed = true
        }
      }
      dedupeIDs(servers)
      return changed
    }

    // initial discovery before first registration so the first transform sees data
    await refresh()

    await ctx.provider.transform((editor) => {
      for (const server of servers) {
        if (!server.registered) continue
        editor.add({
          info: {
            id: server.id,
            name: server.name,
            activation: "enabled",
            package: server.option.package ?? DEFAULT_PACKAGE,
            settings: providerSettings(server.option),
            ...(server.option.headers ? { headers: server.option.headers } : {}),
          },
          models: server.models,
        })
      }
    })

    const debugPersist = async () => {
      for (const server of servers) {
        try {
          await ctx.storage.set(`opencode-llama/${server.id}`, {
            url: server.option.url,
            kind: server.kind,
            updatedAt: new Date().toISOString(),
            models: server.models.map((m) => ({
              id: m.id,
              name: m.name,
              limit: m.limit,
              tools: m.capabilities.tools,
              input: m.capabilities.input,
              variants: m.variants.map((v) => v.id),
            })),
            // raw probe snapshot for debugging exactly what the server said
            inventory: { models: server.probe?.models, serverProps: server.probe?.serverProps, propsByModel: server.probe?.propsByModel },
          })
        } catch {
          // storage is best-effort; never break refresh over it
        }
      }
    }

    void debugPersist()

    const timer = setInterval(() => {
      refresh()
        .then(async (changed) => {
          if (!changed) return
          await ctx.provider.reload()
          await debugPersist()
        })
        .catch((err) => console.warn(`[opencode-llama] refresh failed: ${String(err)}`))
    }, options.refreshMs ?? DEFAULT_REFRESH_MS)

    return () => clearInterval(timer)
  },
})

/** Give colliding provider ids a host-port suffix (only for auto-derived ids;
 *  explicit duplicate ids are a config error we warn about instead). */
function dedupeIDs(servers: ServerState[]) {
  const seen = new Set<string>()
  for (const server of servers) {
    if (!seen.has(server.id)) {
      seen.add(server.id)
      continue
    }
    if (server.option.id) {
      console.warn(`[opencode-llama] duplicate provider id "${server.id}" — configure distinct "id"s`)
      continue
    }
    server.id = `${defaultProviderID(server.option, server.kind)}-${hostSlug(server.option.url)}`
    server.name = server.option.name ?? defaultProviderName(server.kind, server.id)
    for (const model of server.models) model.providerID = server.id
    seen.add(server.id)
  }
}
