import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { probeServer, serverRoot } from "../src/inspect.ts"

interface MockSpec {
  "/api/version"?: unknown
  "/v1/models"?: unknown
  "/props"?: unknown
  "/progress"?: unknown
}

async function startMock(routes: MockSpec): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0]
    if (path in routes) {
      const body = routes[path as keyof MockSpec]
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(body))
      return
    }
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not found" }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as any).port
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

const llamacppModels = { object: "list", data: [{ id: "m", object: "model", owned_by: "llamacpp" }] }

test("serverRoot normalizes trailing /v1 and slashes", () => {
  assert.equal(serverRoot("http://host:9930/v1"), "http://host:9930")
  assert.equal(serverRoot("http://host:9930/"), "http://host:9930")
  assert.equal(serverRoot("http://host:9930"), "http://host:9930")
})

test("detects llama-swap via /api/version", async () => {
  const mock = await startMock({
    "/api/version": { version: 277, commit: "abc", build_date: "2026-01-01" },
    "/v1/models": { object: "list", data: [{ id: "x", owned_by: "llama-swap", status: { value: "unloaded" }, context_length: 10 }] },
  })
  try {
    const probe = await probeServer(mock.url + "/v1", "auto", {})
    assert.equal(probe.kind, "llama-swap")
    assert.ok(probe.models)
    // unloaded model must NOT be props-probed (would trigger a swap)
    assert.deepEqual(probe.propsByModel, {})
  } finally {
    await mock.close()
  }
})

test("llama-swap: props probed only for loaded non-selector models", async () => {
  const mock = await startMock({
    "/api/version": { version: 277, commit: "abc" },
    "/v1/models": {
      object: "list",
      data: [
        { id: "loaded-model", owned_by: "llama-swap", status: { value: "loaded" } },
        { id: "unloaded-model", owned_by: "llama-swap", status: { value: "unloaded" } },
        { id: "Profile: p", owned_by: "llama-swap", status: { value: "loaded" }, meta: { llamaswap: { type: "profile" } } },
      ],
    },
    "/props": { default_generation_settings: { n_ctx: 42 } },
  })
  try {
    const probe = await probeServer(mock.url, "auto", {})
    assert.equal(probe.kind, "llama-swap")
    assert.deepEqual(Object.keys(probe.propsByModel), ["loaded-model"])
    assert.deepEqual(probe.propsByModel["loaded-model"], { default_generation_settings: { n_ctx: 42 } })
  } finally {
    await mock.close()
  }
})

test("detects ruby fork via /props chat_template_caps", async () => {
  const mock = await startMock({
    "/v1/models": llamacppModels,
    "/props": { default_generation_settings: { n_ctx: 163840 }, chat_template_caps: { supports_tool_calls: true } },
  })
  try {
    const probe = await probeServer(mock.url + "/v1", "auto", {})
    assert.equal(probe.kind, "llama-fork")
    assert.equal(probe.forkProgress, true)
  } finally {
    await mock.close()
  }
})

test("detects ruby fork via /progress when props lacks caps", async () => {
  const mock = await startMock({
    "/v1/models": llamacppModels,
    "/props": { default_generation_settings: { n_ctx: 163840 } },
    "/progress": { slots: [] },
  })
  try {
    const probe = await probeServer(mock.url, "auto", {})
    assert.equal(probe.kind, "llama-fork")
    assert.equal(probe.forkProgress, true)
  } finally {
    await mock.close()
  }
})

test("vanilla llama.cpp: no /progress, plain props stays llama-server, no failure", async () => {
  const mock = await startMock({
    "/v1/models": llamacppModels,
    "/props": { default_generation_settings: { n_ctx: 8192 } },
  })
  try {
    const probe = await probeServer(mock.url, "auto", {})
    assert.equal(probe.kind, "llama-server")
    assert.equal(probe.forkProgress, false)
    assert.equal(probe.serverProps.default_generation_settings.n_ctx, 8192)
  } finally {
    await mock.close()
  }
})

test("detects router mode via source field", async () => {
  const mock = await startMock({
    "/v1/models": { object: "list", data: [{ id: "m", owned_by: "llamacpp", source: "models/m.gguf", status: { value: "stopped" } }] },
  })
  try {
    const probe = await probeServer(mock.url, "auto", {})
    assert.equal(probe.kind, "router")
  } finally {
    await mock.close()
  }
})

test("generic openai server: openai kind, no props probes", async () => {
  const mock = await startMock({ "/v1/models": { object: "list", data: [{ id: "m", owned_by: "vllm" }] } })
  try {
    const probe = await probeServer(mock.url, "auto", {})
    assert.equal(probe.kind, "openai")
    assert.equal(probe.serverProps, undefined)
    assert.deepEqual(probe.propsByModel, {})
  } finally {
    await mock.close()
  }
})

test("dead server: probe resolves, models undefined, kind unknown", async () => {
  const probe = await probeServer("http://127.0.0.1:1", "auto", { timeoutMs: 300 })
  assert.equal(probe.kind, "unknown")
  assert.equal(probe.models, undefined)
})

test("fixed kind hint skips /api/version identity probe", async () => {
  let versionHits = 0
  const server = http.createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0]
    if (path === "/api/version") versionHits++
    if (path === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(llamacppModels))
      return
    }
    res.writeHead(404).end("{}")
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const probe = await probeServer(`http://127.0.0.1:${(server.address() as any).port}`, "llama-server", { timeoutMs: 500 })
    assert.equal(versionHits, 0)
    assert.equal(probe.kind, "llama-server")
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
