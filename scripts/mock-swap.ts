// Mock llama-swap on a fixed port for the end-to-end plugin smoke test.
import http from "node:http"

const PORT = Number(process.argv[2] ?? 19930)

const models = {
  object: "list",
  data: [
    {
      id: "Mock-Tiered",
      object: "model",
      created: 1760000000,
      owned_by: "llama-swap",
      name: "Mock Tiered (fork)",
      status: { value: "loaded" },
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      capabilities: { function_calling: true, vision: false },
      supported_parameters: ["tools"],
      context_length: 163840,
      meta: { llamaswap: { max_input_tokens: 150000, max_output_tokens: 32000, type: "model" }, n_ctx: 163840 },
    },
    {
      id: "Mock Cold",
      object: "model",
      created: 1760000001,
      owned_by: "llama-swap",
      name: "Mock Cold",
      status: { value: "unloaded" },
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
      capabilities: { function_calling: false, vision: true },
      context_length: 131072,
      meta: { llamaswap: { type: "model" } },
    },
  ],
}

const props = {
  default_generation_settings: { n_ctx: 163840, params: { n_predict: 131072 } },
  model_alias: "Mock-Tiered",
  modalities: { vision: false, video: false, audio: false },
  chat_template_caps: {
    supports_tool_calls: true,
    supports_reasoning_effort: true,
    reasoning_effort_levels: ["low", "medium", "high", "xhigh", "max"],
  },
}

const server = http.createServer((req, res) => {
  const path = (req.url ?? "").split("?")[0]
  const send = (obj) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify(obj))
  }
  if (path === "/api/version") return send({ version: 277, commit: "mock", build_date: "2026-01-01" })
  if (path === "/v1/models" || path === "/models") return send(models)
  if (path === "/props") {
    const model = new URL(req.url, "http://x").searchParams.get("model")
    if (model === "Mock-Tiered") return send(props)
    res.writeHead(404).end("{}")
    return
  }
  res.writeHead(404, { "content-type": "application/json" })
  res.end(JSON.stringify({ error: "nope" }))
})
server.listen(PORT, "127.0.0.1", () => console.log(`mock llama-swap on ${PORT}`))
