import { test } from "node:test"
import assert from "node:assert/strict"
import { buildModels, globToRegExp, hashJson, matchAny, DEFAULT_EFFORTS } from "../src/catalog.ts"

const baseOptions = {}

// ---------------------------------------------------------------------------
// llama-swap: real-shape payload captured live from :9930 (v277)

const swapPayload = {
  object: "list",
  data: [
    {
      id: "Arete-27B-VAL-APEX-I-NanoPlus-V3-GGUF",
      object: "model",
      created: 1760000000,
      owned_by: "llama-swap",
      name: "Arete-27B-VAL-APEX-I-NanoPlus-V3-GGUF",
      description: "",
      status: { value: "unloaded" },
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"], modality: "text+image->text" },
      capabilities: { function_calling: true, vision: true, reranker: false, embeddings: false },
      supported_parameters: ["tools", "tool_choice"],
      context_length: 131072,
      context_window: 131072,
      meta: {
        llamaswap: { hf_repo: "a/b", hf_file: "f.gguf", max_input_tokens: 122880, max_output_tokens: 32768, quant: "Q4_K_M", type: "model" },
        n_ctx: 131072,
      },
    },
    {
      id: "Qwen3.8-Flash-Next-Tiered",
      object: "model",
      created: 1760000001,
      owned_by: "llama-swap",
      name: "Qwen3.8-Flash-Next-Tiered",
      status: { value: "loaded" },
      architecture: { input_modalities: ["text"], output_modalities: ["text"], modality: "text->text" },
      capabilities: { function_calling: true, vision: false },
      supported_parameters: ["tools"],
      context_length: 163840,
      meta: { llamaswap: { max_input_tokens: 150000, max_output_tokens: 32000, type: "model" }, n_ctx: 163840 },
    },
    {
      id: "Profile: fast",
      object: "model",
      created: 1760000002,
      owned_by: "llama-swap",
      name: "Profile: fast",
      status: { value: "loaded" },
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      capabilities: { function_calling: true },
      context_length: 131072,
      meta: { llamaswap: { type: "profile" } },
    },
  ],
}

const swapPropsByModel = {
  "Qwen3.8-Flash-Next-Tiered": {
    default_generation_settings: { n_ctx: 163840, params: { n_predict: 131072 } },
    model_alias: "Qwen3.8-Flash-Next-Tiered",
    chat_template_caps: {
      supports_tool_calls: true,
      supports_parallel_tool_calls: true,
      supports_preserve_reasoning: true,
      supports_reasoning_effort: true,
      reasoning_effort_levels: ["low", "medium", "high", "xhigh", "max"],
    },
    modalities: { vision: false, video: false, audio: false },
  },
}

test("llama-swap: context/input/output from context_length + llamaswap meta", () => {
  const models = buildModels({ providerID: "llama-swap", kind: "llama-swap", payload: swapPayload, propsByModel: swapPropsByModel, options: baseOptions })
  const arete = models.find((m) => m.id === "Arete-27B-VAL-APEX-I-NanoPlus-V3-GGUF")!
  assert.equal(arete.limit.context, 131072)
  assert.equal(arete.limit.input, 122880)
  assert.equal(arete.limit.output, 32768)
  assert.equal(arete.capabilities.tools, true)
  assert.deepEqual(arete.capabilities.input, ["text", "image"])
  assert.equal(arete.name, "Arete-27B-VAL-APEX-I-NanoPlus-V3-GGUF")
  assert.equal(arete.time.released, 1760000000 * 1000)
})

test("llama-swap: loaded model gets chat_template_caps effort ladder; unloaded falls back to defaults", () => {
  const models = buildModels({ providerID: "llama-swap", kind: "llama-swap", payload: swapPayload, propsByModel: swapPropsByModel, options: baseOptions })
  const qwen = models.find((m) => m.id === "Qwen3.8-Flash-Next-Tiered")!
  assert.deepEqual(qwen.variants.map((v) => v.id), ["low", "medium", "high", "xhigh", "max", "noreasoning"])
  assert.deepEqual(qwen.variants[3].settings, { reasoningEffort: "xhigh" })
  assert.deepEqual(qwen.variants[5].settings, { reasoningEffort: "none" })
  assert.deepEqual(qwen.variants[5].body, { chat_template_kwargs: { enable_thinking: false } })
  const arete = models.find((m) => m.id.startsWith("Arete"))!
  assert.deepEqual(arete.variants.map((v) => v.id), [...DEFAULT_EFFORTS, "noreasoning"])
  // llama-swap models stay on opencode auto-detect for the reasoning field
  assert.equal(arete.compatibility, undefined)
})

test("llama-swap: profile/selector entries get Profile: name and never receive /props", () => {
  const models = buildModels({ providerID: "llama-swap", kind: "llama-swap", payload: swapPayload, propsByModel: {}, options: baseOptions })
  const profile = models.find((m) => m.id === "Profile: fast")!
  assert.equal(profile.name, "Profile: fast") // name already differs from id -> kept
  assert.equal(profile.limit.context, 131072)
})

test("llama-swap: no props leak across models", () => {
  const models = buildModels({ providerID: "llama-swap", kind: "llama-swap", payload: swapPayload, propsByModel: swapPropsByModel, options: baseOptions })
  const arete = models.find((m) => m.id.startsWith("Arete"))!
  assert.ok(!arete.variants.some((v) => v.id === "xhigh"))
})

// ---------------------------------------------------------------------------
// ruby fork single-server

const forkPayload = {
  object: "list",
  data: [
    {
      id: "qwen3.8-flash-next",
      aliases: ["qwen38"],
      object: "model",
      owned_by: "llamacpp",
      created: 1760000003,
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      meta: { n_vocab: 151669, n_ctx: 163840, n_ctx_train: 262144, n_params: "47B", ftype: 10 },
    },
  ],
  models: [],
}

const forkProps = {
  default_generation_settings: { n_ctx: 163840, params: { n_predict: 131072, temperature: 1.0 } },
  total_slots: 4,
  model_alias: "qwen3.8-flash-next",
  modalities: { vision: false, video: false, audio: false },
  chat_template_caps: {
    supports_tool_calls: true,
    supports_parallel_tool_calls: true,
    supports_preserve_reasoning: true,
    supports_reasoning_effort: true,
    reasoning_effort_levels: ["low", "medium", "high", "xhigh", "max"],
  },
}

test("ruby fork: served ctx from props, output from n_predict, levels from chat_template_caps", () => {
  const models = buildModels({ providerID: "llama-server", kind: "llama-fork", payload: forkPayload, serverProps: forkProps, propsByModel: {}, options: baseOptions })
  assert.equal(models.length, 1)
  const m = models[0]
  assert.equal(m.limit.context, 163840)
  assert.equal(m.limit.output, 131072)
  assert.equal(m.limit.input, 163840)
  assert.deepEqual(m.variants.map((v) => v.id), ["low", "medium", "high", "xhigh", "max", "noreasoning"])
  assert.equal(m.capabilities.tools, true)
  assert.deepEqual(m.compatibility, { reasoningField: "reasoning_content" })
})

test("fork: explicit no-reasoning template => no variants at all", () => {
  const noReason = { ...forkProps, chat_template_caps: { supports_tool_calls: false, supports_reasoning_effort: false, reasoning_effort_levels: [] } }
  const models = buildModels({ providerID: "llama-server", kind: "llama-fork", payload: forkPayload, serverProps: noReason, propsByModel: {}, options: baseOptions })
  assert.deepEqual(models[0].variants, [])
  assert.equal(models[0].capabilities.tools, false)
})

// ---------------------------------------------------------------------------
// vanilla llama.cpp minimal (no props at all)

const vanillaPayload = { object: "list", data: [{ id: "some-model", object: "model", owned_by: "llamacpp", max_context: 8192 }] }

test("vanilla llama.cpp: no props must not fail; max_context used; default ladder", () => {
  const models = buildModels({ providerID: "llama-server", kind: "llama-server", payload: vanillaPayload, serverProps: undefined, propsByModel: {}, options: baseOptions })
  assert.equal(models.length, 1)
  const m = models[0]
  assert.equal(m.limit.context, 8192)
  assert.equal(m.limit.output, 32000)
  assert.deepEqual(m.variants.map((v) => v.id), [...DEFAULT_EFFORTS, "noreasoning"])
})

test("unreachable server: empty payload with extraModels still yields models", () => {
  const models = buildModels({
    providerID: "llama-swap",
    kind: "unknown",
    payload: { data: [] },
    propsByModel: {},
    options: { extraModels: [{ id: "Rescue-7B", context: 32768, output: 8192, efforts: ["low", "high"] }] },
  })
  assert.equal(models.length, 1)
  assert.equal(models[0].limit.context, 32768)
  assert.equal(models[0].limit.output, 8192)
  assert.deepEqual(models[0].variants.map((v) => v.id), ["low", "high", "noreasoning"])
})

// ---------------------------------------------------------------------------
// router mode (ruby fork built-in multi-model)

const routerPayload = {
  object: "list",
  data: [
    { id: "Model-A", object: "model", owned_by: "llamacpp", status: { value: "running", args: ["-c", "8192"] }, source: "models/Model-A.gguf", context_length: 8192 },
    { id: "Model-B", object: "model", owned_by: "llamacpp", status: { value: "stopped" }, source: "models/Model-B.gguf", context_length: 32768 },
  ],
}

test("router: props only applied to the running model", () => {
  const routerProps = { default_generation_settings: { n_ctx: 8192, params: { n_predict: 4096 } }, model_alias: "Model-A", chat_template_caps: { supports_tool_calls: true, supports_reasoning_effort: true, reasoning_effort_levels: ["low", "high"] } }
  const models = buildModels({ providerID: "llama-server", kind: "router", payload: routerPayload, serverProps: routerProps, propsByModel: {}, options: baseOptions })
  const a = models.find((m) => m.id === "Model-A")!
  const b = models.find((m) => m.id === "Model-B")!
  assert.equal(a.limit.context, 8192)
  assert.equal(a.limit.output, 4096)
  assert.deepEqual(a.variants.map((v) => v.id), ["low", "high", "noreasoning"])
  assert.equal(b.limit.context, 32768) // falls back to context_length
  assert.equal(b.limit.output, 32000)
  assert.deepEqual(b.variants.map((v) => v.id), [...DEFAULT_EFFORTS, "noreasoning"])
})

// ---------------------------------------------------------------------------
// options: include/exclude, effortsByModel, overrides, extraModels merge

test("include/exclude glob filtering", () => {
  const models = buildModels({
    providerID: "p",
    kind: "llama-swap",
    payload: { data: [{ id: "keep-me", owned_by: "llama-swap" }, { id: "drop-this", owned_by: "llama-swap" }] },
    propsByModel: {},
    options: { include: ["keep-*"], exclude: ["drop-*"] },
  })
  assert.deepEqual(models.map((m) => m.id), ["keep-me"])
})

test("effortsByModel glob overrides fallback ladder", () => {
  const models = buildModels({
    providerID: "p",
    kind: "llama-swap",
    payload: { data: [{ id: "dau-v2-model", owned_by: "llama-swap" }, { id: "other", owned_by: "llama-swap" }] },
    propsByModel: {},
    options: { effortsByModel: { "dau-*": ["low", "medium", "xhigh"] } },
  })
  assert.deepEqual(models.find((m) => m.id === "dau-v2-model")!.variants.map((v) => v.id), ["low", "medium", "xhigh", "noreasoning"])
  assert.deepEqual(models.find((m) => m.id === "other")!.variants.map((v) => v.id), [...DEFAULT_EFFORTS, "noreasoning"])
})

test("modelOverrides: limit patches, effort rebuild, body deep-merge", () => {
  const models = buildModels({
    providerID: "p",
    kind: "llama-swap",
    payload: { data: [{ id: "m1", owned_by: "llama-swap", context_length: 4096, meta: { llamaswap: { type: "model" } } }] },
    propsByModel: {},
    options: {
      modelOverrides: {
        "m1": {
          name: "Overridden",
          context: 131072,
          output: 65536,
          efforts: ["low", "medium", "high", "xhigh"],
          body: { chat_template_kwargs: { temperature: 0.7 } },
        },
      },
    },
  })
  const m = models[0]
  assert.equal(m.name, "Overridden")
  assert.equal(m.limit.context, 131072)
  assert.equal(m.limit.output, 65536)
  assert.deepEqual(m.variants.map((v) => v.id), ["low", "medium", "high", "xhigh", "noreasoning"])
  assert.deepEqual(m.body, { chat_template_kwargs: { temperature: 0.7 } })
})

test("extraModels merges into existing model, keeping discovered capabilities", () => {
  const models = buildModels({
    providerID: "p",
    kind: "llama-swap",
    payload: { data: [{ id: "m1", owned_by: "llama-swap", context_length: 4096, architecture: { input_modalities: ["text", "image"] }, capabilities: { vision: true } }] },
    propsByModel: {},
    options: { extraModels: [{ id: "m1", context: 200000, efforts: ["low", "high"] }] },
  })
  assert.equal(models.length, 1)
  assert.equal(models[0].limit.context, 200000)
  assert.deepEqual(models[0].capabilities.input, ["text", "image"])
  assert.deepEqual(models[0].variants.map((v) => v.id), ["low", "high", "noreasoning"])
})

test("extraModels audio/image flags add modalities without clobbering discovered ones", () => {
  // gemma-4-12b-audio case: server advertises vision only, Nix says audio too
  const models = buildModels({
    providerID: "p",
    kind: "llama-swap",
    payload: { data: [{ id: "m1", owned_by: "llama-swap", context_length: 4096, capabilities: { vision: true } }] },
    propsByModel: {},
    options: { extraModels: [{ id: "m1", image: true, audio: true }] },
  })
  assert.deepEqual(models[0].capabilities.input, ["text", "image", "audio"])
})

test("extraModels audio:false removes a discovered audio modality; image untouched", () => {
  const models = buildModels({
    providerID: "p",
    kind: "llama-swap",
    payload: { data: [{ id: "m1", owned_by: "llama-swap", architecture: { input_modalities: ["text", "image", "audio"] } }] },
    propsByModel: {},
    options: { extraModels: [{ id: "m1", audio: false }] },
  })
  assert.deepEqual(models[0].capabilities.input, ["text", "image"])
})

test("extraModels-only model with audio gets audio in capabilities.input", () => {
  const models = buildModels({
    providerID: "p",
    kind: "llama-swap",
    payload: { data: [] },
    propsByModel: {},
    options: { extraModels: [{ id: "rescue-audio", context: 32768, image: true, audio: true }] },
  })
  assert.deepEqual(models[0].capabilities.input, ["text", "image", "audio"])
})

test("thinkingVariants false removes noreasoning", () => {
  const models = buildModels({ providerID: "p", kind: "llama-swap", payload: { data: [{ id: "m1", owned_by: "llama-swap" }] }, propsByModel: {}, options: { thinkingVariants: false } })
  assert.deepEqual(models[0].variants.map((v) => v.id), DEFAULT_EFFORTS)
})

// ---------------------------------------------------------------------------

test("globToRegExp + matchAny", () => {
  assert.ok(globToRegExp("qwen3*").test("qwen3.8-flash"))
  assert.ok(!globToRegExp("qwen3*").test("llama-qwen3"))
  assert.ok(globToRegExp("*-v2").test("dau-v2"))
  assert.ok(matchAny("anything", undefined))
  assert.ok(!matchAny("anything", ["nope"]))
})

test("hashJson is key-order stable and value-sensitive", () => {
  assert.equal(hashJson({ a: 1, b: [1, 2] }), hashJson({ b: [1, 2], a: 1 }))
  assert.notEqual(hashJson({ a: 1 }), hashJson({ a: 2 }))
})
