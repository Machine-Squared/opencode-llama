// Network probes: server-kind detection + best-effort endpoint collection.
// Every probe is fail-soft: any missing/unreachable endpoint yields undefined,
// never an exception. Discovery must degrade to sensible defaults, not fail.

import type { Kind } from "./catalog.ts"

export interface FetchOpts {
  headers?: Record<string, string>
  apiKey?: string
  timeoutMs?: number
}

export interface ProbeResult {
  kind: Kind
  /** GET <root>/v1/models payload (undefined if unreachable) */
  models: any
  /** server-level GET /props payload */
  serverProps?: any
  /** llama-swap: GET /props?model=<id> per LOADED model (never triggers a swap) */
  propsByModel: Record<string, any>
  /** ruby fork: /progress endpoint answered (extra fork-only capability signal) */
  forkProgress: boolean
}

export async function getJSON(url: string, o: FetchOpts = {}): Promise<any | undefined> {
  try {
    const headers: Record<string, string> = { ...(o.headers ?? {}) }
    if (o.apiKey) headers.Authorization = `Bearer ${o.apiKey}`
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(o.timeoutMs ?? 5000) })
    if (!res.ok) return undefined
    const ct = res.headers.get("content-type") ?? ""
    if (ct.includes("json")) return await res.json()
    // tolerate servers that omit the content-type (some proxy setups)
    const text = await res.text()
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  } catch {
    return undefined
  }
}

/** Strip a trailing /v1 and any trailing slashes to get the server root. */
export function serverRoot(url: string): string {
  let root = url.replace(/\/+$/, "")
  if (root.endsWith("/v1")) root = root.slice(0, -3)
  return root
}

function looksLikeLlamaSwap(version: any): boolean {
  // llama-swap /api/version -> {version, commit, build_date}. llama.cpp has no
  // /api/version at all; anything matching this shape is llama-swap.
  return !!version && version.version !== undefined && (version.commit !== undefined || version.build_date !== undefined)
}

export async function probeServer(url: string, kindHint: Kind | "auto", o: FetchOpts & { probeProps?: boolean; probeTimeoutMs?: number }): Promise<ProbeResult> {
  const root = serverRoot(url)
  const fetchOpts: FetchOpts = { headers: o.headers, apiKey: o.apiKey, timeoutMs: o.probeTimeoutMs ?? o.timeoutMs ?? 5000 }

  let kind: Kind = kindHint === "auto" ? "unknown" : kindHint

  // identity probe: only llama-swap serves /api/version
  if (kind === "unknown") {
    const version = await getJSON(root + "/api/version", fetchOpts)
    if (looksLikeLlamaSwap(version)) kind = "llama-swap"
  }

  const models = await getJSON(root + "/v1/models", fetchOpts)

  if (kind === "unknown") {
    if (!models) {
      // unreachable / not an OpenAI server — stay "unknown"
    } else {
      const data = Array.isArray(models?.data) ? models.data : []
      const ownedBy = typeof data[0]?.owned_by === "string" ? data[0].owned_by : ""
      if (ownedBy === "llamacpp") {
        // router mode (ruby fork multi-model) tags entries with source/status
        kind = data[0]?.source !== undefined || data[0]?.status !== undefined ? "router" : "llama-server"
      } else {
        kind = "openai"
      }
    }
  }

  const propsByModel: Record<string, any> = {}
  let serverProps: any
  let forkProgress = false
  const probeProps = o.probeProps !== false

  if (kind === "llama-swap" && probeProps && Array.isArray(models?.data)) {
    // /props on llama-swap is model-dispatched and LOADS the model — probe only
    // models already loaded, and never profile/selector entries.
    for (const entry of models.data) {
      if (typeof entry?.id !== "string") continue
      if (entry?.status?.value !== "loaded") continue
      if (entry?.meta?.llamaswap?.type && entry.meta.llamaswap.type !== "model") continue
      const props = await getJSON(`${root}/props?model=${encodeURIComponent(entry.id)}`, fetchOpts)
      if (props) propsByModel[entry.id] = props
    }
  } else if (kind === "llama-server" || kind === "llama-fork" || kind === "router") {
    serverProps = probeProps ? await getJSON(root + "/props", fetchOpts) : undefined
    // ruby fork advertises fork identity via chat_template_caps + /progress
    if (kind === "llama-server" && serverProps?.chat_template_caps) kind = "llama-fork"
    if (kind !== "llama-fork") {
      const progress = await getJSON(root + "/progress", fetchOpts)
      if (progress && typeof progress === "object") {
        kind = "llama-fork"
        forkProgress = true
      }
    } else {
      forkProgress = true
    }
  }

  return { kind, models, serverProps, propsByModel, forkProgress }
}
