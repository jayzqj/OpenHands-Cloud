import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OpenHandsCloud } from "./OpenHands-Cloud.mjs"

const root = mkdtempSync(join(tmpdir(), "oh-regression-"))
const previous = { ...process.env }
const originalFetch = globalThis.fetch
const hash = value => createHash("sha256").update(value).digest("hex")
const folder = join(root, ".config", "oh-pin")
const id = "a".repeat(32)
const task = "b".repeat(32)
const session = "test"
const history = []
const submitted = []
let rejection, answer, alias, creation
const tool = {
  type: "function",
  function: {
    name: "lookup", description: "Find a record",
    parameters: { type: "object", required: ["query"], properties: {
      query: { type: ["string", "null"], description: "The search query" },
      api_key: { anyOf: [{ type: "string" }, { type: "null" }] },
    } },
  },
}
const tools = [tool]
const reply = data => Response.json(data)

try {
  Object.assign(process.env, { HOME: root, USERPROFILE: root, CODEX_HOME: root })
  globalThis.fetch = async (address, init) => {
    const path = new URL(address).pathname
    if (path === "/api/quota/status") return reply({ remaining: 1 })
    if (path.endsWith("/start-tasks")) return reply([])
    if (path.endsWith("/app-conversations")) {
      if (init.method === "POST") {
        creation = JSON.parse(init.body)
        return reply({ id: task })
      }
      return reply([{ id, sandbox_id: "test", sandbox_status: "RUNNING", session_api_key: "fixture",
        conversation_url: "https://test.all-hands.dev/api/conversations/" + id }])
    }
    if (path.endsWith(id)) return reply({ id, execution_status: "finished", available_efforts: ["low"],
      client_tools: alias ? [{ name: alias }] : [] })
    if (path.endsWith("/events/search")) return reply({ items: history })
    if (path.endsWith("/events")) {
      const content = JSON.parse(init.body).content
      submitted.push(content[0].text)
      if (rejection) return new Response(null, { status: rejection })
      history.unshift({ id: "user" + submitted.length, source: "user", kind: "MessageEvent", llm_message: { content } })
      if (alias) history.unshift({ id: "call" + submitted.length, source: "agent", kind: "ActionEvent", tool_name: alias, action: answer })
      else if (answer) history.unshift({ id: "agent" + submitted.length, source: "agent", kind: "MessageEvent", llm_message: { content: answer } })
      return reply({})
    }
    throw Error("Unexpected request")
  }
  const plugin = await OpenHandsCloud()
  const client = await plugin.auth.loader(async () => ({ key: "fixture", metadata: { userId: "fixture" } }))
  async function ask(text, status = 200, fields = {}, thread = session) {
    const response = await client.fetch("https://app.all-hands.dev/v1/chat/completions", {
      method: "POST", headers: { "x-magpie-session": thread },
      body: JSON.stringify({ model: "pinned", messages: [{ role: "user", content: text }], ...fields }),
    })
    const body = await response.json()
    assert.equal(response.status, status, text + " " + body.error?.message)
    return body.error?.message ?? body.choices[0].message.content
  }
  const pin = () => JSON.parse(readFileSync(join(folder, hash("fixture") + ".json"))).pins[hash(session)]
  await ask("OH 绑定 " + id)
  for (rejection of [400,401,403,422,429,500,503]) {
    await ask("reject", 400)
    assert.equal(Boolean(pin().pending), rejection >= 500)
    if (rejection >= 500) await ask("OH 确认清除 " + id)
  }
  rejection = undefined
  await ask("start", 400, { tools }, "lost")
  assert.match(await ask("OH 状态", 200, {}, "lost"), new RegExp(task))
  await ask("OH 放弃创建 " + id, 400, {}, "lost")
  await ask("OH 放弃创建 " + task, 200, {}, "lost")
  const spec = creation.client_tools[0]
  assert.equal(spec.description, "Find a record")
  assert.deepEqual(spec.parameters.properties.query.type, ["string","null"])
  alias = spec.name
  for (answer of [{}, { query: "docs/AGENTS.md" }]) {
    assert.match(await ask("invalid " + submitted.length, 200, { tools }), /未执行/)
    assert(!pin().pending && !pin().call)
  }
  alias = undefined
  for (answer of ['{"relay":null}\n{"relay":null,"relay2":null}', '{"name":"lookup","relay":null,"arguments":{}}']) {
    assert.match(await ask("bad relay " + submitted.length, 200, { tools }), /兼容协议校验失败/)
    assert(!pin().pending && !pin().call)
  }
  answer = '{"relay":null,"status":"offline"}'
  assert.equal(await ask("relay status", 200, { tools }), answer)
  answer = "package.json https://example.com/a.html"
  assert.equal(await ask("检查 docs/AGENTS.md", 200, { tools }), answer)
  const catalog = JSON.parse(submitted.at(-1).split("\n").at(-1))
  assert.equal(catalog.schemas.lookup.properties.api_key.anyOf.length, 2)
  await ask("解释 <permissions> 标签")
  const callBody = { tools, messages: [{ role: "user", content: 'OH 调用 lookup {"query":"status"}' }] }
  const command = await client.fetch("https://app.all-hands.dev/v1/chat/completions", {
    method: "POST", headers: { "x-magpie-session": session }, body: JSON.stringify({ model: "pinned", ...callBody }),
  })
  const call = (await command.json()).choices[0].message.tool_calls[0]
  const content = [{type: "text", text: " M docs/AGENTS.md\n?? demo.txt\nDB_TOKEN=sampleSecret"}]
  await ask("result", 200, { tools, messages: [{ role: "tool", tool_call_id: call.id, content }] })
  assert.match(submitted.at(-1), /demo\.txt/)
  assert(!submitted.at(-1).includes("sampleSecret"))
  await ask("<permissions>private", 400)
  await ask("const apiKey = process.env.KEY")
  assert.equal(submitted.at(-1), "const apiKey = process.env.KEY")
  for (const secret of ["AWS_SECRET_ACCESS_KEY=example", "DB_TOKEN=example", "AKIA"+"A".repeat(16),
    "mysql://user:example@localhost/db", "xoxb-"+"1".repeat(22), "-----BEGIN PRIVATE KEY-----\nexample"]) {
    await ask(secret)
    assert(!submitted.at(-1).includes("example") && submitted.at(-1) !== secret)
  }
  const lock = join(folder, "bindings.lock")
  writeFileSync(lock, String(process.pid))
  await ask("OH 强度 high", 400)
  writeFileSync(lock, "2147483647")
  await ask("OH 强度 high")
  await ask("unsupported", 400)
  await ask("OH 强度 auto")
  await ask("automatic", 200, { reasoning_effort: "high" })
  answer = ""
  assert.match(await ask("empty"), /没有文字/)
  assert(!pin().pending)
  console.log("PASS: rejection recovery, abandoned tasks, invalid tools, schema, privacy, links, stale locks, effort and empty reply")
} finally {
  globalThis.fetch = originalFetch
  for (const key of ["HOME", "USERPROFILE", "CODEX_HOME"]) {
    if (previous[key] === undefined) delete process.env[key]
    else process.env[key] = previous[key]
  }
  rmSync(root, { recursive: true, force: true })
}
