import { test } from "node:test"
import assert from "node:assert/strict"
import {
  sniffFormat,
  passesThrough,
  mimeFor,
  parseListenArgs,
  transcodeArgs,
  listenOnce,
  handleMessage,
  negotiateProtocol,
  base64,
  type Deps,
} from "../src/audio-core.ts"

// ---------------------------------------------------------------------------
// helpers

function ascii(s: string): number[] {
  return [...s].map((c) => c.charCodeAt(0))
}

function wavBytes(nSamples = 320): Uint8Array {
  // minimal valid RIFF/WAVE header (PCM s16le) + a few samples
  const header = new Uint8Array(44)
  header.set(ascii("RIFF"), 0)
  new DataView(header.buffer).setUint32(4, 36 + nSamples * 2, true)
  header.set(ascii("WAVE"), 8)
  header.set(ascii("fmt "), 12)
  new DataView(header.buffer).setUint32(16, 16, true)
  new DataView(header.buffer).setUint16(20, 1, true) // PCM
  new DataView(header.buffer).setUint16(22, 1, true) // mono
  new DataView(header.buffer).setUint32(24, 16000, true)
  header.set(ascii("data"), 36)
  new DataView(header.buffer).setUint32(40, nSamples * 2, true)
  return new Uint8Array([...header, ...new Uint8Array(nSamples * 2)])
}

function fakeDeps(overrides: Partial<Deps> = {}): Deps {
  return {
    readFile: () => {
      throw new Error("readFile not stubbed")
    },
    runFfmpeg: () => {
      throw new Error("runFfmpeg not stubbed")
    },
    env: {},
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// sniffFormat (magic bytes, never extensions)

test("sniff: wav", () => assert.equal(sniffFormat(wavBytes()), "wav"))
test("sniff: mp3 via ID3", () => assert.equal(sniffFormat(new Uint8Array([...ascii("ID3"), 4, 0, 0, 0, 0])), "mp3"))
test("sniff: mp3 via frame sync (MPEG-1 Layer III)", () =>
  assert.equal(sniffFormat(new Uint8Array([0xff, 0xfb, 0x90, 0x00])), "mp3"))
test("sniff: flac", () => assert.equal(sniffFormat(new Uint8Array([...ascii("fLaC"), 0, 0, 0])), "flac"))
test("sniff: ogg (opus/ogg/vorbis share the container magic)", () =>
  assert.equal(sniffFormat(new Uint8Array([...ascii("OggS"), 0, 2])), "ogg"))
test("sniff: m4a/mp4 (ftyp at offset 4)", () =>
  assert.equal(sniffFormat(new Uint8Array([0, 0, 0, 32, ...ascii("ftyp"), ...ascii("M4A ")])), "m4a"))
test("sniff: aiff", () => assert.equal(sniffFormat(new Uint8Array([...ascii("FORM"), 0, 0, 0, 0, ...ascii("AIFF")])), "aiff"))
test("sniff: unknown", () => assert.equal(sniffFormat(new Uint8Array(16)), "unknown"))
test("sniff: short input does not throw", () => assert.equal(sniffFormat(new Uint8Array([0x52, 0x49])), "unknown"))

test("passthrough only for serializer-safe formats (wav/mp3), flac transcodes", () => {
  assert.ok(passesThrough("wav"))
  assert.ok(passesThrough("mp3"))
  assert.ok(!passesThrough("flac")) // llama.cpp decodes it, OpenCode's serializer rejects it
  assert.ok(!passesThrough("ogg"))
  assert.ok(!passesThrough("unknown"))
})

test("mime: wav passes its own type, mp3 maps to audio/mpeg", () => {
  assert.equal(mimeFor("wav"), "audio/wav")
  assert.equal(mimeFor("mp3"), "audio/mpeg")
})

// ---------------------------------------------------------------------------
// argument parsing (all model-agnostic; nothing beyond path/trim)

test("args: rejects relative paths, non-numbers, junk", () => {
  assert.ok(typeof parseListenArgs({ path: "notes.wav" }) === "string")
  assert.ok(typeof parseListenArgs({ path: "" }) === "string")
  assert.ok(typeof parseListenArgs({ path: "/a.wav", start: -1 }) === "string")
  assert.ok(typeof parseListenArgs({ path: "/a.wav", duration: "30" }) === "string")
  assert.ok(typeof parseListenArgs("nope") === "string")
})

test("args: accepts path + optional trim", () => {
  assert.deepEqual(parseListenArgs({ path: "/a.wav" }), { path: "/a.wav", start: undefined, duration: undefined })
  assert.deepEqual(parseListenArgs({ path: "/a.wav", start: 5, duration: 30 }), { path: "/a.wav", start: 5, duration: 30 })
})

test("transcode args: 16 kHz mono s16le wav on stdout, seek before -i, -t after", () => {
  const args = transcodeArgs({ path: "/in.ogg", start: 5, duration: 30 }, "ogg", 16000, 1)
  assert.ok(args.includes("-ss") && args.indexOf("-ss") < args.indexOf("-i"))
  assert.ok(args.indexOf("-t") > args.indexOf("-i"))
  assert.ok(args.includes("pcm_s16le") && args.includes("16000") && args.at(-1) === "-")
})

// ---------------------------------------------------------------------------
// listenOnce

test("listenOnce: wav passes through untouched (no ffmpeg)", () => {
  const w = wavBytes()
  const r = listenOnce({ path: "/a.wav" }, fakeDeps({ readFile: () => w }))
  assert.ok(r.ok && r.format === "wav" && r.mimeType === "audio/wav")
  assert.deepEqual(r.data, w)
})

test("listenOnce: passthrough + trim forces transcode to wav", () => {
  const calls: string[][] = []
  const r = listenOnce(
    { path: "/a.wav", duration: 10 },
    fakeDeps({
      readFile: () => wavBytes(),
      runFfmpeg: (args) => {
        calls.push(args)
        return wavBytes()
      },
    }),
  )
  assert.ok(r.ok && r.mimeType === "audio/wav")
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes("-t") && calls[0].includes("10"))
})

test("listenOnce: ogg -> ffmpeg -> wav", () => {
  const calls: string[][] = []
  const r = listenOnce(
    { path: "/voice.ogg" },
    fakeDeps({
      readFile: () => new Uint8Array([...ascii("OggS"), 0, 2]),
      runFfmpeg: (args) => {
        calls.push(args)
        return wavBytes()
      },
      probeDurationSeconds: () => 12.5,
    }),
  )
  assert.ok(r.ok && r.format === "wav" && /16000 Hz/.test(r.note!) && /12.5s/.test(r.note!))
  assert.ok(calls[0].includes("/voice.ogg"))
})

test("listenOnce: missing file -> isError, not a throw", () => {
  const r = listenOnce({ path: "/gone.wav" }, fakeDeps())
  assert.ok(!r.ok && /cannot read/.test(r.error!))
})

test("listenOnce: empty file -> error", () => {
  const r = listenOnce({ path: "/a.wav" }, fakeDeps({ readFile: () => new Uint8Array(0) }))
  assert.ok(!r.ok && /empty/.test(r.error!))
})

test("listenOnce: over cap -> error suggests trimming", () => {
  const r = listenOnce(
    { path: "/big.wav" },
    fakeDeps({ readFile: () => new Uint8Array(1025), env: { LISTEN_MAX_BYTES: "1024" } }),
  )
  assert.ok(!r.ok && /LISTEN_MAX_BYTES/.test(r.error!))
})

test("listenOnce: ffmpeg missing -> helpful error", () => {
  const r = listenOnce(
    { path: "/a.ogg" },
    fakeDeps({
      readFile: () => new Uint8Array([...ascii("OggS"), 0]),
      runFfmpeg: () => {
        throw new Error("ENOENT ffmpeg")
      },
    }),
  )
  assert.ok(!r.ok && /FFMPEG/.test(r.error!))
})

// ---------------------------------------------------------------------------
// JSON-RPC / MCP handshake

test("negotiate: echo known, newest otherwise", () => {
  assert.equal(negotiateProtocol("2025-03-26"), "2025-03-26")
  assert.equal(negotiateProtocol("2099-01-01"), "2025-06-18")
  assert.equal(negotiateProtocol(undefined), "2025-06-18")
})

test("rpc: initialize answers serverInfo + capabilities", () => {
  const res = handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, fakeDeps())
  assert.equal(res?.id, 1)
  const r = res?.result as Record<string, unknown>
  assert.equal(r.protocolVersion, "2025-06-18")
  assert.deepEqual((r.serverInfo as { name: string }).name, "listen")
  assert.ok(r.capabilities)
})

test("rpc: initialized notification gets no reply", () => {
  assert.equal(handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, fakeDeps()), null)
})

test("rpc: tools/list advertises the listen tool with an inputSchema", () => {
  const res = handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, fakeDeps())
  const tools = (res?.result as { tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[] }).tools
  assert.deepEqual(tools.map((t) => t.name), ["listen"])
  assert.ok("path" in tools[0].inputSchema.properties)
})

test("rpc: tools/call returns an MCP audio content part (base64 wav)", () => {
  const w = wavBytes()
  const res = handleMessage(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "listen", arguments: { path: "/a.wav" } } },
    fakeDeps({ readFile: () => w }),
  )
  const out = res?.result as { isError?: boolean; content: { type: string; data?: string; mimeType?: string }[] }
  assert.ok(!out.isError)
  const audio = out.content.find((c) => c.type === "audio")
  assert.ok(audio)
  assert.equal(audio!.mimeType, "audio/wav")
  assert.equal(audio!.data, base64(w))
})

test("rpc: tools/call with a bad path is a tool error, not a protocol error", () => {
  const res = handleMessage(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "listen", arguments: { path: "relative.wav" } } },
    fakeDeps(),
  )
  const out = res?.result as { isError?: boolean }
  assert.equal(out.isError, true)
  assert.equal(res?.error, undefined)
})

test("rpc: unknown method -> -32601", () => {
  const res = handleMessage({ jsonrpc: "2.0", id: 5, method: "prompts/list" }, fakeDeps())
  assert.equal(res?.error?.code, -32601)
})

test("base64 matches node Buffer for binary data", () => {
  const bytes = new Uint8Array(Array.from({ length: 70000 }, (_, i) => i % 256))
  assert.equal(base64(bytes), Buffer.from(bytes).toString("base64"))
})
