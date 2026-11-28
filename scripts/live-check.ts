// Live read-only check against a real server. Usage:
//   node scripts/live-check.ts [url]   (default http://127.0.0.1:9930)
import { probeServer } from "../src/inspect.ts"
import { buildModels } from "../src/catalog.ts"

const url = process.argv[2] ?? "http://127.0.0.1:9930"
const probe = await probeServer(url, "auto", { probeTimeoutMs: 8000 })
console.log(`url: ${url}`)
console.log(`kind: ${probe.kind} | forkProgress: ${probe.forkProgress} | propsByModel: ${Object.keys(probe.propsByModel).join(", ") || "-"}`)

const models = buildModels({ providerID: "llama-swap", kind: probe.kind, payload: probe.models ?? { data: [] }, serverProps: probe.serverProps, propsByModel: probe.propsByModel, options: {} })
console.log(`models: ${models.length}\n`)
for (const m of models) {
  console.log(`* ${m.id}`)
  console.log(`    name=${m.name}`)
  console.log(`    limit=${m.limit.context}/${m.limit.input}/${m.limit.output} tools=${m.capabilities.tools} in=[${m.capabilities.input}] out=[${m.capabilities.output}]`)
  console.log(`    variants=[${m.variants.map((v) => v.id).join(", ")}]`)
  if (m.compatibility) console.log(`    compat=${JSON.stringify(m.compatibility)}`)
}
