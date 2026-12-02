// Pure catalog-building logic: raw HTTP payloads in, Model.Info objects out.
// No imports and no network — kept side-effect-free so it is trivially testable
// against recorded/mock payloads from llama-swap, llama.cpp, and the ruby fork.

/** Server kinds we know how to interpret. */
export type Kind = "llama-swap" | "llama-server" | "llama-fork" | "router" | "openai" | "unknown"

/** Loose local mirror of the pieces of Model.Info / Provider.Info we construct.
 *  (The real schema lives in @opencode/schema; we deliberately do not import
 *  it so the plugin stays dependency-free — the host validates on add().) */
export interface ModelLike {
  id: string
  modelID: string
  providerID: string
  name: string
  compatibility?: Record<string, unknown>
  settings?: Record<string, unknown>
  headers?: Record<string, string>
  body?: Record<string, unknown>
  capabilities: { tools: boolean; input: string[]; output: string[] }
  variants: Array<{ id: string; settings?: Record<string, unknown>; headers?: Record<string, string>; body?: Record<string, unknown> }>
  time: { released: number }
  cost: never[]
  status: "alpha" | "beta" | "deprecated" | "active"
  enabled: boolean
  limit: { context: number; input?: number; output: number }
}

export interface CatalogOptions {
  /** glob patterns; undefined/empty means "all" */
  include?: string[]
  exclude?: string[]
  defaultContext?: number
  defaultOutput?: number
  /** fallback effort ladder when the server doesn't advertise reasoning_effort_levels */
  efforts?: string[]
  /** model-id glob -> effort ladder; first match wins. Empty array = no variants. */
  effortsByModel?: Record<string, string[]>
  /** add a "noreasoning" variant (settings.reasoningEffort=none + enable_thinking=false). default true */
  thinkingVariants?: boolean
  /** per-model patches (glob), applied last — the escape hatch for anything discovery can't know */
  modelOverrides?: Record<string, ModelOverride>
  /** manual model entries always merged in (survives server downtime) */
  extraModels?: ExtraModel[]
}

export interface ModelOverride {
  name?: string
  context?: number
  input?: number
  output?: number
  tools?: boolean
  efforts?: string[]
  thinkingVariants?: boolean
  enabled?: boolean
  status?: "alpha" | "beta" | "deprecated" | "active"
  /** merged into model.body (deep one level for chat_template_kwargs) */
  body?: Record<string, unknown>
  /** merged into model.settings */
  settings?: Record<string, unknown>
  compatibility?: Record<string, unknown>
}

export interface ExtraModel {
  id: string
  name?: string
  context?: number
  input?: number
  output?: number
  tools?: boolean
  efforts?: string[]
  thinkingVariants?: boolean
  enabled?: boolean
  image?: boolean
  /** native audio-input model: adds "audio" to capabilities.input, which is
   *  the gate OpenCode checks before letting audio parts into the request */
  audio?: boolean
  body?: Record<string, unknown>
  settings?: Record<string, unknown>
  compatibility?: Record<string, unknown>
}

export const DEFAULT_EFFORTS = ["low", "medium", "high"]
export const FALLBACK_CONTEXT = 200_000
export const FALLBACK_OUTPUT = 32_000

// ---------------------------------------------------------------------------
// helpers

export function globToRegExp(pattern: string): RegExp {
  // Escape everything regex-special except * and ?, then translate wildcards.
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${escaped}$`)
}

export function matchAny(value: string, patterns?: string[]): boolean {
  if (!patterns || patterns.length === 0) return true
  return patterns.some((p) => globToRegExp(p).test(value))
}

function positiveInt(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v) : v
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined
}

/** Reasoning "levels" come from a template that opts in explicitly; treat a
 *  non-empty levels array or supports_reasoning_effort as positive evidence,
 *  chat_template_caps present-but-false as explicit negative evidence. */
function reasoningInfo(props: Record<string, any> | undefined) {
  const caps = props?.chat_template_caps
  if (!caps || typeof caps !== "object") return { known: false as const, supported: undefined as boolean | undefined, levels: undefined as string[] | undefined }
  const levels = Array.isArray(caps.reasoning_effort_levels) ? caps.reasoning_effort_levels.filter((l: unknown) => typeof l === "string" && l.length > 0) : undefined
  const supported = caps.supports_reasoning_effort === true || (levels !== undefined && levels.length > 0)
  return { known: true as const, supported, levels: levels && levels.length > 0 ? levels : undefined }
}

function resolveEfforts(modelID: string, reasoning: ReturnType<typeof reasoningInfo>, options: CatalogOptions): string[] | undefined {
  if (reasoning.known && reasoning.supported === false) return undefined // template says NO explicitly
  if (reasoning.levels) return reasoning.levels
  if (options.effortsByModel) {
    for (const [pattern, levels] of Object.entries(options.effortsByModel)) {
      if (globToRegExp(pattern).test(modelID)) return Array.isArray(levels) ? levels : []
    }
  }
  if (options.efforts) return options.efforts
  return DEFAULT_EFFORTS
}

function buildVariants(efforts: string[] | undefined, thinking: boolean): ModelLike["variants"] {
  const variants: ModelLike["variants"] = (efforts ?? []).map((id) => ({ id, settings: { reasoningEffort: id } }))
  if (thinking) {
    // The noreasoning escape: reasoning_effort "none" for servers that honor it
    // server-side, plus enable_thinking=false for jinja templates that consume it.
    variants.push({
      id: "noreasoning",
      settings: { reasoningEffort: "none" },
      body: { chat_template_kwargs: { enable_thinking: false } },
    })
  }
  return variants
}

function modalitiesFrom(entry: any, props: any): { input: string[]; output: string[] } {
  const input = new Set<string>(["text"])
  const output = new Set<string>(["text"])
  const archIn = entry?.architecture?.input_modalities
  if (Array.isArray(archIn)) for (const m of archIn) if (typeof m === "string") input.add(m)
  const archOut = entry?.architecture?.output_modalities
  if (Array.isArray(archOut) && archOut.length > 0) {
    output.clear()
    for (const m of archOut) if (typeof m === "string") output.add(m)
    if (output.size === 0) output.add("text")
  }
  // llama.cpp /props reports modalities as booleans instead of arrays
  const pm = props?.modalities
  if (pm && typeof pm === "object") {
    if (pm.vision) input.add("image")
    if (pm.video) input.add("video")
    if (pm.audio) input.add("audio")
  }
  // llama-swap capabilities flags
  if (entry?.capabilities?.vision === true) input.add("image")
  if (entry?.capabilities?.audio_transcriptions === true) input.add("audio")
  if (entry?.capabilities?.audio_speech === true) output.add("audio")
  if (entry?.capabilities?.image_generation === true || entry?.capabilities?.image_to_image === true) output.add("image")
  return { input: [...input], output: [...output] }
}

function resolveTools(entry: any, props: any, kind: Kind): boolean {
  // llama-swap renders explicit capability flags from its config
  if (typeof entry?.capabilities?.function_calling === "boolean") return entry.capabilities.function_calling
  if (Array.isArray(entry?.supported_parameters) && entry.supported_parameters.includes("tools")) return true
  // llama.cpp advertises tool support in chat_template_caps (ruby fork; newer upstream)
  if (props?.chat_template_caps && typeof props.chat_template_caps.supports_tool_calls === "boolean") {
    return props.chat_template_caps.supports_tool_calls
  }
  // embeddings/reranker endpoints can't do tool-calling chat
  if (entry?.capabilities?.embeddings === true || entry?.capabilities?.reranker === true) return false
  // llama.cpp chat templates are tool-capable unless they say otherwise
  return kind !== "openai" && kind !== "unknown"
}

function releasedMs(entry: any): number {
  const created = entry?.created
  if (typeof created === "number" && Number.isFinite(created) && created > 0) return created * 1000
  return 0
}

function isSelectorLike(entry: any): boolean {
  const t = entry?.meta?.llamaswap?.type
  return typeof t === "string" && t !== "model"
}

/** /props for a router's server route describes the currently-active child;
 *  only apply it to models plausibly served by it. */
function propsForEntry(kind: Kind, entry: any, serverProps: any, propsByModel: Record<string, any> | undefined): any {
  const own = propsByModel?.[entry?.id]
  if (own) return own
  if (!serverProps || kind === "llama-swap" || kind === "openai" || kind === "unknown") return undefined
  if (kind === "router") {
    const running = entry?.status?.value === "running"
    const alias = typeof serverProps.model_alias === "string" ? serverProps.model_alias : undefined
    const idMatches = alias !== undefined && (entry?.id === alias || (Array.isArray(entry?.aliases) && entry.aliases.includes(alias)))
    return running || idMatches ? serverProps : undefined
  }
  // single llama-server / fork: one model per server, props always describes it
  return serverProps
}

// ---------------------------------------------------------------------------
// main entry

export function buildModels(params: {
  providerID: string
  kind: Kind
  payload: any
  serverProps?: any
  propsByModel?: Record<string, any>
  options: CatalogOptions
}): ModelLike[] {
  const { providerID, kind, payload, serverProps, propsByModel, options } = params
  const data = Array.isArray(payload?.data) ? payload.data : []
  const models: ModelLike[] = []
  for (const entry of data) {
    if (!entry || typeof entry.id !== "string" || entry.id.length === 0) continue
    if (!matchAny(entry.id, options.include)) continue
    if (options.exclude && matchAny(entry.id, options.exclude)) continue
    models.push(buildModelFromEntry({ providerID, kind, entry, props: propsForEntry(kind, entry, serverProps, propsByModel), options }))
  }
  mergeExtraModels(models, options, providerID)
  applyOverrides(models, options)
  models.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return models
}

export function buildModelFromEntry(params: {
  providerID: string
  kind: Kind
  entry: any
  props?: any
  options: CatalogOptions
}): ModelLike {
  const { providerID, kind, entry, props, options } = params
  const llamaswap = entry?.meta?.llamaswap ?? props?.llamaswap
  const context =
    positiveInt(props?.default_generation_settings?.n_ctx) ??
    positiveInt(entry?.meta?.n_ctx) ??
    positiveInt(entry?.context_length) ??
    positiveInt(entry?.max_context) ?? // upstream llama.cpp minimal /v1/models
    positiveInt(entry?.meta?.n_ctx_train) ??
    positiveInt(options.defaultContext) ??
    FALLBACK_CONTEXT

  const output =
    positiveInt(llamaswap?.max_output_tokens) ??
    positiveInt(options.defaultOutput) ??
    (kind === "openai" || kind === "unknown" ? FALLBACK_OUTPUT : positiveInt(props?.default_generation_settings?.params?.n_predict) ?? FALLBACK_OUTPUT)

  const declaredInput = positiveInt(llamaswap?.max_input_tokens)
  const input = declaredInput ?? context

  const reasoning = reasoningInfo(props)
  const efforts = resolveEfforts(entry.id, reasoning, options)
  const thinking = options.thinkingVariants !== false && (!reasoning.known || reasoning.supported !== false)

  const name = typeof entry?.name === "string" && entry.name.length > 0 ? entry.name : entry.id

  const model: ModelLike = {
    id: entry.id,
    modelID: entry.id,
    providerID,
    name,
    capabilities: {
      tools: resolveTools(entry, props, kind),
      ...modalitiesFrom(entry, props),
    },
    variants: buildVariants(efforts, thinking),
    time: { released: releasedMs(entry) },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context, input, output },
  }
  // llama-swap selectors already usually carry a "Profile: x" id/name; only
  // add the prefix when the plain id looks nothing like a profile yet.
  if (isSelectorLike(entry) && model.name === entry.id && !entry.id.includes(":")) model.name = `Profile: ${entry.id}`
  // llama.cpp (incl. the fork) emits thinking in `reasoning_content`; llama-swap
  // may front non-llama.cpp backends so leave its models on opencode's auto-detect.
  if (kind === "llama-server" || kind === "llama-fork" || kind === "router") model.compatibility = { reasoningField: "reasoning_content" }
  return model
}

// ---------------------------------------------------------------------------
// extra models + overrides

function mergeExtraModels(models: ModelLike[], options: CatalogOptions, providerID: string) {
  for (const extra of options.extraModels ?? []) {
    if (!extra || typeof extra.id !== "string") continue
    const existing = models.find((m) => m.id === extra.id)
    if (existing) {
      // patch in only what the manual entry actually says; keep discovered truth
      const idx = models.indexOf(existing)
      const merged: ModelLike = { ...existing, capabilities: { ...existing.capabilities } }
      if (extra.name) merged.name = extra.name
      if (extra.enabled !== undefined) merged.enabled = extra.enabled
      if (extra.context !== undefined || extra.input !== undefined || extra.output !== undefined) {
        merged.limit = {
          context: extra.context ?? existing.limit.context,
          input: extra.input ?? existing.limit.input,
          output: extra.output ?? existing.limit.output,
        }
      }
      if (extra.efforts !== undefined) {
        const hadThinking = existing.variants.some((v) => v.id === "noreasoning")
        merged.variants = buildVariants(extra.efforts, extra.thinkingVariants ?? hadThinking)
      }
      if (extra.tools !== undefined) merged.capabilities.tools = extra.tools
      if (extra.image !== undefined || extra.audio !== undefined) {
        // add/remove the flagged modalities on the discovered input; replacing
        // the whole array (as an old build did for image) clobbers audio
        const input = new Set(existing.capabilities.input)
        if (extra.image !== undefined) {
          if (extra.image) input.add("image")
          else input.delete("image")
        }
        if (extra.audio !== undefined) {
          if (extra.audio) input.add("audio")
          else input.delete("audio")
        }
        merged.capabilities.input = [...input]
      }
      if (extra.settings) merged.settings = { ...merged.settings, ...extra.settings }
      if (extra.body) merged.body = { ...merged.body, ...extra.body }
      if (extra.compatibility) merged.compatibility = { ...merged.compatibility, ...extra.compatibility }
      models[idx] = merged
      continue
    }
    const efforts = extra.efforts ?? DEFAULT_EFFORTS
    const thinking = extra.thinkingVariants ?? options.thinkingVariants !== false
    models.push(buildExtraModel(extra, providerID, efforts, thinking, extra.context ?? FALLBACK_CONTEXT, extra.output ?? FALLBACK_OUTPUT))
  }
}

function buildExtraModel(extra: ExtraModel, providerID: string, efforts: string[] | undefined, thinking: boolean, context: number, output: number): ModelLike {
  return {
    id: extra.id,
    modelID: extra.id,
    providerID,
    name: extra.name ?? extra.id,
    ...(extra.compatibility ? { compatibility: extra.compatibility } : {}),
    ...(extra.settings ? { settings: extra.settings } : {}),
    ...(extra.body ? { body: extra.body } : {}),
    capabilities: {
      tools: extra.tools ?? true,
      input: ["text", ...(extra.image ? ["image"] : []), ...(extra.audio ? ["audio"] : [])],
      output: ["text"],
    },
    variants: buildVariants(efforts, thinking),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: extra.enabled ?? true,
    limit: { context, input: extra.input ?? context, output },
  }
}

function applyOverrides(models: ModelLike[], options: CatalogOptions) {
  if (!options.modelOverrides) return
  for (const model of models) {
    for (const [pattern, patch] of Object.entries(options.modelOverrides)) {
      if (!globToRegExp(pattern).test(model.id)) continue
      applyOverride(model, patch)
    }
  }
}

function applyOverride(model: ModelLike, patch: ModelOverride) {
  if (patch.name !== undefined) model.name = patch.name
  if (patch.enabled !== undefined) model.enabled = patch.enabled
  if (patch.status !== undefined) model.status = patch.status
  if (patch.tools !== undefined) model.capabilities.tools = patch.tools
  if (patch.context !== undefined) model.limit.context = patch.context
  if (patch.input !== undefined) model.limit.input = patch.input
  if (patch.output !== undefined) model.limit.output = patch.output
  if (patch.efforts !== undefined) {
    const hadThinking = model.variants.some((v) => v.id === "noreasoning")
    model.variants = buildVariants(patch.efforts, patch.thinkingVariants ?? hadThinking)
  }
  if (patch.settings) model.settings = { ...model.settings, ...patch.settings }
  if (patch.compatibility) model.compatibility = { ...model.compatibility, ...patch.compatibility }
  if (patch.body) {
    const body: Record<string, unknown> = { ...(model.body ?? {}) }
    for (const [k, v] of Object.entries(patch.body)) {
      // shallow-merge nested objects like chat_template_kwargs instead of clobbering
      if (v && typeof v === "object" && !Array.isArray(v) && body[k] && typeof body[k] === "object" && !Array.isArray(body[k])) {
        body[k] = { ...(body[k] as Record<string, unknown>), ...(v as Record<string, unknown>) }
      } else {
        body[k] = v
      }
    }
    model.body = body
  }
}

// ---------------------------------------------------------------------------
// hashing for reload-gating

export function hashJson(value: unknown): string {
  // cheap stable 32-bit FNV-1a over canonical JSON — good enough to detect churn
  const s = stableStringify(value)
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]"
  const keys = Object.keys(value as Record<string, unknown>).sort()
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify((value as Record<string, unknown>)[k])).join(",") + "}"
}
