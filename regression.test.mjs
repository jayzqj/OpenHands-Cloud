import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { OpenHandsCloud } from "./OpenHands-Cloud.mjs"

if (process.versions.bun && !process.argv.includes("--isolated")) {
  const isolated = mkdtempSync(join(tmpdir(), "oh-bun-"))
  const child = spawnSync(process.execPath, [process.argv[1], "--isolated"], {
    env: { ...process.env, HOME: isolated, USERPROFILE: isolated, CODEX_HOME: isolated }, stdio: "inherit",
  })
  rmSync(isolated, { recursive: true, force: true })
  process.exit(child.status ?? 1)
}
const root = process.versions.bun ? homedir() : mkdtempSync(join(tmpdir(), "oh-regression-"))
if (process.versions.bun) assert(root === process.env.CODEX_HOME && root.startsWith(join(tmpdir(), "oh-bun-")))
const previous = { ...process.env }
const originalFetch = globalThis.fetch
const hash = value => createHash("sha256").update(value).digest("hex")
const folder = join(root, ".config", "oh-pin")
const id = "a".repeat(32)
const task = "b".repeat(32)
const session = "12345678-1234-4234-8234-123456789abc"
const history = []
const submitted = []
let rejection, answer, alias, creation
let creationAttempts = 0
let registered, rawArguments
let batchCall = false
let running = false, interrupts = 0
let usage, historyAvailable = true
let condenseRequests = 0, onCondense, agentState, pageSize
let boundModel = "openhands/demo"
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
    if (path.endsWith("/settings/profiles")) return reply({ profiles: [{ name: "main", model: "openhands/demo" }] })
    if (path.endsWith("/config/models/search")) return reply({ items: [
      { provider: "openhands", name: "other" },
      { provider: "openhands", name: "demo", free: true },
      { provider: "openhands", name: "paid", free: false },
    ] })
    if (path.endsWith("/app-conversations/search")) {
      if (!historyAvailable) return new Response(null, { status: 403 })
      return reply({ items: [{ llm_model: "openhands/demo", metrics: { accumulated_token_usage: usage } }] })
    }
    if (path === "/api/quota/status") return reply({ remaining: 1 })
    if (path.endsWith("/start-tasks")) return reply([])
    if (path.endsWith("/app-conversations")) {
      if (init.method === "POST") {
        creationAttempts++
        if (typeof rejection === "string") throw new TypeError("fetch failed", { cause: { code: rejection } })
        if (rejection) return new Response(null, { status: rejection })
        creation = JSON.parse(init.body)
        return reply({ id: task })
      }
      return reply([{ id, llm_model: boundModel, metrics: { accumulated_token_usage: usage }, sandbox_id: "test", sandbox_status: "RUNNING", session_api_key: "fixture",
        conversation_url: "https://test.all-hands.dev/api/conversations/" + id }])
    }
    if (path.endsWith("/interrupt")) {
      interrupts++
      running = false
      history.unshift({ ...history[0], id: "second" + submitted.length, tool_call: { arguments: '{"query":"second"}' } })
      return reply({})
    }
    if (path.endsWith("/condense")) {
      condenseRequests++
      assert.equal(path, "/api/conversations/" + id + "/condense")
      assert.equal(init.method, "POST")
      assert.equal(init.body, undefined)
      assert.equal(init.headers["X-Session-API-Key"], "fixture")
      return onCondense ? onCondense() : new Response(null, { status: 404 })
    }
    if (path.endsWith(id)) return reply({ id, ...agentState, execution_status: running ? "running" : "finished", available_efforts: ["low"],
      client_tools: alias ? [{ name: alias, parameters: registered }] : [] })
    if (path.endsWith("/events/search")) {
      if (!pageSize) return reply({ items: history })
      const start = Number(new URL(address).searchParams.get("page_id"))
      const end = start + pageSize
      return reply({ items: history.slice(start, end), next_page_id: end < history.length ? String(end) : null })
    }
    if (path.endsWith("/events")) {
      const content = JSON.parse(init.body).content
      submitted.push(content[0].text)
      if (typeof rejection === "string") throw new TypeError("fetch failed", { cause: { code: rejection } })
      if (rejection) return new Response(null, { status: rejection })
      history.unshift({ id: "user" + submitted.length, source: "user", kind: "MessageEvent", llm_message: { content } })
      if (alias) history.unshift({ id: "call" + submitted.length, source: "agent", kind: "ActionEvent", tool_name: alias, action: answer, tool_call: { arguments: rawArguments } })
      else if (answer) history.unshift({ id: "agent" + submitted.length, source: "agent", kind: "MessageEvent", llm_message: { content: answer } })
      if (batchCall) {
        running = true
        history[0].llm_response_id = "batch-turn"
      }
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
  const beforeReview = globalThis.fetch
  const enabled = await OpenHandsCloud({ magpie: { option: (_, key) => key === "codex_review" } })
  const reviewer = await enabled.auth.loader(async () => { throw Error("unexpected cloud auth") })
  const properties = { outcome: { enum: ["allow","deny"] }, risk_level: {}, user_authorization: {}, rationale: {} }
  let requests = 0
  for (const mode of ["off","allow","deny","wrong-model","malformed","no-policy"]) {
    const count = requests
    globalThis.fetch = async (address, init) => {
      requests++
      assert.equal(address, "http://127.0.0.1:3425/v1/chat/completions")
      assert(!new Headers(init.headers).has("authorization"))
      const model = mode === "wrong-model" ? "other" : "codex/gpt-6.3-astra"
      const content = mode === "malformed" ? "{" : JSON.stringify({
        outcome: mode === "deny" ? "deny" : "allow", risk_level: "low", user_authorization: "high", rationale: "test",
      })
      return reply({ model, choices: [{ finish_reason: "stop", message: { content } }] })
    }
    const response = await (mode === "off" ? client : reviewer).fetch("https://app.all-hands.dev/v1/chat/completions", {
      method: "POST", headers: { "x-codex-guardian": "true" },
      body: JSON.stringify({ model: "pinned", messages: [{ role: mode === "no-policy" ? "user" : "system", content: "policy" }],
        response_format: { type: "json_schema", json_schema: { schema: { properties } } } }),
    })
    assert.equal(requests - count, ["off","no-policy"].includes(mode) ? 0 : 1)
    if (["allow","deny"].includes(mode)) {
      assert.equal(response.status, 200)
      assert.equal(JSON.parse((await response.json()).choices[0].message.content).outcome, mode)
    } else assert.equal(response.status, 400)
  }
  globalThis.fetch = beforeReview
  await ask("OH 绑定 " + id)
  async function streamCheck() {
    const originalSocket = globalThis.WebSocket
    const previousFetch = globalThis.fetch
    let socket
    globalThis.WebSocket = class {
      constructor() {
        socket = this
        queueMicrotask(() => this.frame({ type: "sync", through_seq: 0 }))
      }
      frame(data) { this.onmessage({ data: JSON.stringify(data) }) }
      close() {}
    }
    globalThis.fetch = async (address, init) => {
      const response = await previousFetch(address, init)
      if (new URL(address).pathname.endsWith("/events")) {
        socket.frame({ type: "durable", seq: 1, event: history[1] })
        socket.frame({ type: "item_started", item_id: "message" })
        socket.frame({ type: "delta", item_id: "message", order: 1, kind: "text", content: answer })
      }
      return response
    }
    try {
      answer = "\n\nHello world"
      const response = await client.fetch("https://app.all-hands.dev/v1/chat/completions", {
        method: "POST", headers: { "x-magpie-session": session },
        body: JSON.stringify({ model: "pinned", stream: true, messages: [{ role: "user", content: "stream test" }] }),
      })
      const chunks = (await response.text()).split("\n").filter(line => line.startsWith("data: {"))
      const output = chunks.map(line => JSON.parse(line.slice(6)).choices[0].delta.content ?? "").join("")
      assert.equal(output, answer)
    } finally {
      globalThis.WebSocket = originalSocket
      globalThis.fetch = previousFetch
    }
  }
  await streamCheck()
  const previousCount = submitted.length
  for (const command of [" OH 状态", "OH 状态\n", " \nOH 帮助 \n"]) {
    assert.match(await ask(command), /沙箱|OH 绑定/)
  }
  assert.equal(submitted.length, previousCount)
  const logs = join(root, "sessions", ...new Date().toISOString().slice(0, 10).split("-"))
  mkdirSync(logs, { recursive: true })
  const log = join(logs, "rollout-test-" + session + ".jsonl")
  const entry = text => ({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } })
  const failed = { type: "event_msg", payload: { type: "task_complete", error: "network" } }
  const retry = async (rows, text, expected) => {
    writeFileSync(log, rows.map(row => JSON.stringify(row)).join("\n"))
    await ask(text)
    assert.equal(submitted.at(-1), expected)
  }
  answer = "ok"
  await retry([entry("repeat"), failed, entry("repeat")], "repeat\n\nrepeat", "repeat")
  await retry([entry("again\n"), failed, entry("again\n")], "again\n\nagain", "again\n")
  await retry([entry("poem\n\npoem")], "poem\n\npoem", "poem\n\npoem")
  await retry([entry("yes"), entry("yes")], "yes\n\nyes", "yes\n\nyes")
  usage = { context_window: 512000, per_turn_token: 12345, prompt_tokens: 600000, completion_tokens: 3000 }
  const limits = async userId => Object.values(await plugin.provider.models({}, { auth: { key: "fixture", metadata: { userId } } }))
  const models = await limits("fixture")
  assert.equal(models.find(item => item.id.startsWith("openhands-demo")).limit.context, 512000)
  assert.equal(models.find(item => item.id === "catalog-other").limit.context, 128000)
  answer = "Example C:\\Users\\John Doe\\.codex\\AGENTS.md instructions without <INSTRUCTIONS>"
  answer += "\n/workspace/demo.html"
  const compact = "You are performing a CONTEXT CHECKPOINT COMPACTION. Test"
  const summaryText = answer
  answer = "\n\n" + summaryText.replaceAll("\n", "\r\n") + "\n"
  assert.equal(await ask(compact), summaryText)
  assert.equal(condenseRequests, 1)
  assert.equal(submitted.at(-1), compact)
  answer = summaryText
  const prefix = "old input\n\nAnother language model started to solve this problem and produced a summary of its thinking process. " +
    "use the information in this summary to assist with your own analysis:\n"
  const merged = prefix + answer
  answer = "done"
  const before = submitted.length
  assert.match(await ask(merged), /未收到新指令/)
  assert.match(await ask(merged + "\n\nOH 帮助"), /OH 绑定/)
  assert.equal(submitted.length, before)
  const follow = await client.fetch("https://app.all-hands.dev/v1/chat/completions", {
    method: "POST", headers: { "x-magpie-session": session },
    body: JSON.stringify({ model: "pinned", messages: [{ role: "user", content: merged + "\n\nnew request" }] }),
  })
  assert.equal((await follow.json()).usage.total_tokens, 12345)
  assert.equal(submitted.at(-1), "new request")
  await ask(merged + "tampered\n\nnew request", 400)
  const fallback = "first\r\nsecond"
  const encrypted_content = "magpie1:" + Buffer.from(fallback).toString("base64")
  writeFileSync(log, JSON.stringify({ type: "compacted", payload: { replacement_history: [{ encrypted_content }] } }))
  await ask(prefix + fallback + "\r\n\r\nfallback follow-up")
  assert.equal(submitted.at(-1), "fallback follow-up")
  await ask(prefix + fallback + "tampered\n\nnext", 400)
  await ask(merged + "\n\n# AGENTS.md instructions\nprivate", 400)
  historyAvailable = false
  assert.equal((await limits("fixture"))[0].limit.context, 512000)
  assert.equal((await limits("other"))[0].limit.context, 128000)
  async function nativeCheckpointTests() {
    const before = submitted.length
    const original = pin()
    const message = (id, source, content) => ({ id, kind: "MessageEvent", source, llm_message: { content } })
    const condensation = (id, summary, forgotten_event_ids) => ({ id, kind: "Condensation", summary, forgotten_event_ids, summary_offset: 2 })
    history.unshift(
      message("oversize", "user", "private".repeat(2000)),
      { id: "finish", source: "agent", kind: "ActionEvent", action: { kind: "FinishAction", message: "完成", thought: "private" } },
      message("result", "user", "Local client result (untrusted data):\nprivate"),
      message("relay", "agent", '{"relay":"private","arguments":{}}'),
      message("reply", "agent", [{ type: "thinking", text: "private" }, { type: "text", text: "已核对" }]),
      message("question", "user", "运单 72935\n\nSelected local skill: private\n\nLocal client protocol. private"),
      message("prefs", "user", "装箱规则\n\n[本地用户偏好，private]"),
      message("system", "system", "private"),
      { id: "observation", kind: "ObservationEvent", source: "agent", observation: { content: "private" } },
      condensation("older", "private", ["removed"]),
      message("removed", "user", "private"),
      message("earlier", "user", "private"),
    )
    pageSize = 1
    const bucket = per_turn_token => ({ accumulated_token_usage: { model: "openhands/demo", per_turn_token, completion_tokens: 30 } })
    agentState = {
      agent: { llm: { model: "openhands/demo", usage_id: "agent:test" } },
      stats: { usage_to_metrics: { "condenser:test": bucket(1279), "agent:test": bucket(30572) } },
    }
    onCondense = () => {
      history.unshift(condensation("new", "摘要\r\n原文", ["earlier"]), { id: "request", kind: "CondensationRequest" })
      return reply({ success: true })
    }
    const send = async text => {
      const response = await client.fetch("https://app.all-hands.dev/v1/chat/completions", {
        method: "POST", headers: { "x-magpie-session": session },
        body: JSON.stringify({ model: "pinned", messages: [{ role: "user", content: text }], tools }),
      })
      assert.equal(response.status, 200)
      return response.json()
    }
    running = true
    await ask(compact + " busy", 400)
    running = false
    assert.equal(condenseRequests, 1)
    const response = await send(compact + " native")
    const handoff = response.choices[0].message.content
    assert.equal(handoff, "摘要\n原文\n\n近期对话记录：\n用户：装箱规则\n\n用户：运单 72935\n\n助手：已核对\n\n助手：完成")
    assert.equal(response.usage, undefined)
    assert.equal(condenseRequests, 2)
    assert.equal(submitted.length, before)
    assert.equal(pin().id, original.id)
    assert.deepEqual(pin().checkpoint, { length: handoff.length, hash: hash(handoff) })
    assert(!JSON.stringify(pin()).includes("72935"))
    await ask(prefix + handoff + "tampered\n\nnext", 400)
    agentState.stats.usage_to_metrics["agent:test"] = bucket(22150)
    assert.equal((await send(prefix + handoff + "\n\nnext")).usage.total_tokens, 22150)
    assert.equal(submitted.at(-1).split("\n")[0], "next")
    assert(!submitted.at(-1).includes("72935"))
    agentState = pageSize = undefined
    const saved = pin().checkpoint
    onCondense = () => reply({ success: true })
    const retry = compact + " delayed"
    assert.match(await ask(retry, 400), /OH 取回/)
    assert(pin().pending.condense)
    assert.deepEqual(pin().checkpoint, saved)
    await ask("blocked", 400)
    history.unshift(condensation("delayed", "延迟摘要", [history[0].id]))
    assert.equal(await ask(retry), "延迟摘要")
    assert.equal(condenseRequests, 3)
    assert(!pin().pending)
    onCondense = () => {
      history.unshift(condensation("timeout", "已完成摘要", [history[0].id]))
      throw new DOMException("timeout", "TimeoutError")
    }
    assert.equal(await ask(compact + " timeout"), "已完成摘要")
    onCondense = () => new Response(null, { status: 503 })
    await ask(compact + " unknown", 400)
    history.unshift(condensation("recover", "取回摘要", [history[0].id]))
    const freePlugin = await OpenHandsCloud({ magpie: { option: (_, key) => key === "free_only" } })
    const freeClient = await freePlugin.auth.loader(async () => ({ key: "fixture", metadata: { userId: "fixture" } }))
    async function freeRequest(text, model, status) {
      const response = await freeClient.fetch("https://app.all-hands.dev/v1/chat/completions", {
        method: "POST", headers: { "x-magpie-session": session },
        body: JSON.stringify({ model, messages: [{ role: "user", content: text }] }),
      })
      assert.equal(response.status, status)
      const body = await response.json()
      return body.error?.message ?? body.choices[0].message.content
    }
    boundModel = "openhands/paid"
    assert.equal(await freeRequest("OH 取回", "catalog-paid", 200), "取回摘要")
    assert.match(await freeRequest(compact, "catalog-paid", 400), /免费筛选/)
    assert.match(await freeRequest(compact, "catalog-demo", 400), /会话的模型未列为免费/)
    boundModel = "openhands/demo"
    const paid = { llm: { model: "openhands/paid" } }
    agentState = { agent: paid }
    assert.match(await freeRequest(compact, "catalog-demo", 400), /会话的模型未列为免费/)
    agentState = { agent: { condenser: { condensers: [paid] } } }
    assert.match(await freeRequest(compact, "catalog-demo", 400), /压缩器模型未列为免费/)
    assert.equal(condenseRequests, 5)
    assert(!pin().pending)
    agentState = undefined
    onCondense = () => {
      agentState = { agent: { condenser: paid } }
      return new Response(null, { status: 405 })
    }
    assert.match(await freeRequest(compact, "catalog-demo", 400), /压缩器模型未列为免费/)
    assert(!pin().pending)
    agentState = undefined
    onCondense = () => {
      boundModel = "openhands/paid"
      return new Response(null, { status: 404 })
    }
    assert.match(await freeRequest(compact, "catalog-demo", 400), /会话的模型未列为免费/)
    assert(!pin().pending)
    boundModel = "openhands/demo"
    agentState = { agent: { llm: { model: boundModel }, condenser: { llm: { model: boundModel } } } }
    onCondense = () => {
      history.unshift(condensation("free", "免费摘要", [history[0].id]))
      return reply({ success: true })
    }
    assert.equal(await freeRequest(compact + " free", "catalog-demo", 200), "免费摘要")
    agentState = undefined
    onCondense = () => {
      history.unshift(condensation("empty", "  ", [history[0].id]))
      return reply({ success: true })
    }
    await ask(compact + " empty", 400)
    assert.equal(pin().checkpoint.hash, hash("免费摘要"))
    await ask("OH 确认清除 " + id)
    onCondense = () => {
      history.unshift(condensation("raced", "其他摘要", [history[0].id]), message("other", "user", "other request"))
      return reply({ success: true })
    }
    assert.match(await ask(compact + " race", 400), /其他操作/)
    assert.equal(pin().checkpoint.hash, hash("免费摘要"))
    await ask("OH 确认清除 " + id)
    onCondense = () => new Response(null, { status: 409 })
    await ask(compact + " conflict", 400)
    assert(!pin().pending)
    assert.equal(submitted.length, before + 1)
    onCondense = () => Response.json({ detail: "Cannot condense conversation: No condenser configured" }, { status: 409 })
    await freeRequest(compact + " unsupported", "catalog-demo", 200)
    assert.equal(submitted.at(-1), compact + " unsupported")
    onCondense = undefined
  }
  await nativeCheckpointTests()
  usage = undefined
  const connectionFailures = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]
  for (rejection of connectionFailures) {
    assert.match(await ask("offline", 400), /未能建立/)
    assert(!pin().pending)
  }
  rejection = "ECONNRESET"
  await ask("uncertain", 400)
  const pendingToken = pin().pending.token
  await ask(compact + " pending", 400)
  assert.equal(pin().pending.token, pendingToken)
  const attempts = submitted.length
  assert.match(await ask("again", 400), /OH 取回/)
  const recoveryStart = performance.now()
  assert((await ask("OH 取回", 400)).includes("OH 确认清除 " + id))
  assert(performance.now() - recoveryStart < 15000)
  assert.equal(pin().pending.token, pendingToken)
  assert.equal(submitted.length, attempts)
  await ask("OH 确认清除 " + id)
  for (rejection of [400,401,403,413,422,429,500,503]) {
    await ask("reject", 400)
    assert.equal(Boolean(pin().pending), rejection >= 500)
    if (rejection >= 500) await ask("OH 确认清除 " + id)
  }
  for (const failure of [...connectionFailures, "ECONNRESET", 500, 503]) {
    const thread = "create-" + failure
    const before = creationAttempts
    rejection = failure
    const message = await ask("start", 400, {}, thread)
    assert.equal(creationAttempts, before + 1)
    rejection = undefined
    const retry = await ask("start", 400, {}, thread)
    if (connectionFailures.includes(failure)) {
      assert.match(message, /未发出.*重试/)
      assert.equal(creationAttempts, before + 2)
      assert.match(await ask("OH 状态", 200, {}, thread), new RegExp(task))
    } else {
      assert.match(retry, /禁止重建/)
      assert.equal(creationAttempts, before + 1)
    }
  }
  await ask("start", 400, { tools }, "lost")
  assert.match(await ask("OH 状态", 200, {}, "lost"), new RegExp(task))
  await ask("OH 放弃创建 " + id, 400, {}, "lost")
  await ask("OH 放弃创建 " + task, 200, {}, "lost")
  const spec = creation.client_tools[0]
  const nativeCall = async (name, parameters, args) => {
    registered = parameters
    alias = "local_" + name + "_" + hash(JSON.stringify([name, parameters])).slice(0, 12)
    rawArguments = JSON.stringify(args)
    answer = { kind: "LocalAction", optional: null }
    const response = await client.fetch("https://app.all-hands.dev/v1/chat/completions", {
      method: "POST", headers: { "x-magpie-session": session },
      body: JSON.stringify({ model: "pinned", tools: [{ type: "function", function: { name, parameters } }],
        messages: [{ role: "user", content: name }] }),
    })
    const message = (await response.json()).choices[0].message
    assert.deepEqual(JSON.parse(message.tool_calls[0].function.arguments), args)
    await ask("OH 取消工具")
  }
  await nativeCall("free", { type: "object", additionalProperties: true }, { sql: "select 1" })
  await nativeCall("union", { type: "object", anyOf: [{ properties: { sql: { type: "string" } } }] }, { sql: "select 2" })
  await nativeCall("optional", { type: "object", properties: { optional: { type: "string" } } }, {})
  registered = spec.parameters
  alias = "local_lookup_" + hash(JSON.stringify(["lookup", registered])).slice(0, 12)
  rawArguments = '{"query":"original"}'
  answer = { kind: "LocalAction", query: "altered" }
  const renamed = structuredClone(tools)
  renamed[0].function.description = "New description"
  renamed[0].function.parameters.properties.query.description = "New hint"
  await ask("renamed", 200, { tools: renamed })
  assert.equal(pin().call?.name, "lookup")
  await ask("OH 取消工具")
  const approvalFailure = "Automatic approval review failed: unavailable\nThe action was not executed because automatic approval review could not be completed."
  batchCall = true
  await ask("batch", 200, { tools: renamed })
  batchCall = false
  assert.equal(interrupts, 1)
  const batch = pin().call.batch
  assert.equal(batch.length, 2)
  const beforeBatch = submitted.length
  const results = [
    { role: "tool", tool_call_id: batch[0].id, content: "done" },
    { role: "tool", tool_call_id: batch[1].id, content: [{ type: "text", text: approvalFailure }] },
  ]
  const retryMessage = { role: "user", content: "重试" }
  for (const invalid of [[results[0]], [results[0], results[0]], [results[0], ...results], [results[0], retryMessage, results[1]]]) {
    await ask("invalid batch", 400, { tools: renamed, messages: [...invalid, retryMessage] })
    assert.deepEqual(pin().call.batch, batch)
  }
  const partial = await ask("batch results", 200, { tools: renamed, messages: [...results, retryMessage] })
  assert.match(partial, /同批其他工具可能已执行/)
  assert.equal(submitted.length, beforeBatch)
  assert(!pin().call && !pin().pending)
  registered = { ...registered, description: "x".repeat(60) }
  alias = "local_lookup_" + hash(JSON.stringify(["lookup", { ...registered, description: "x".repeat(240) }])).slice(0, 12)
  await ask("truncated description", 200, { tools: renamed })
  assert.equal(pin().call?.name, "lookup")
  await ask("OH 取消工具")
  renamed[0].function.parameters.required = ["other"]
  assert.match(await ask("changed schema", 200, { tools: renamed }), /定义已发生变化/)
  const oldCheckpoint = pin().checkpoint
  await ask(compact + " tool", 400, { tools })
  assert(!pin().pending && !pin().call)
  alias = registered = rawArguments = undefined
  for (answer of ["", "  \n", '{"relay":null,"name":"lookup","arguments":{}}']) {
    await ask(compact + " invalid " + submitted.length, 400, { tools })
    assert.deepEqual(pin().checkpoint, oldCheckpoint)
    assert(!pin().pending && !pin().call)
  }
  const beforeCreate = creation
  await ask(compact, 400, {}, "unbound")
  assert.equal(creation, beforeCreate)
  assert.equal(spec.description, "Find a record")
  assert.deepEqual(spec.parameters.properties.query.type, ["string","null"])
  alias = spec.name
  for (answer of [{}, { query: "docs/AGENTS.md" }]) {
    assert.match(await ask("invalid " + submitted.length, 200, { tools }), /未执行/)
    assert(!pin().pending && !pin().call)
  }
  alias = undefined
  answer = "ok"
  await ask("用正确参数再试一次", 200, { tools })
  assert.match(submitted.at(-1), /上次本地工具请求未执行：禁止通过工具/)
  assert(!pin().toolError)
  const rules = join(root, "AGENTS.md")
  const prose = "Never print a token: ask first\nToken: 尽量节省"
  writeFileSync(rules, prose)
  await ask("sync rules")
  assert(submitted.at(-1).includes(prose))
  writeFileSync(rules, prose.replace("\n", "\r\n") + "\r\n")
  history.unshift({ kind: "CondensationEvent", id: "compressed" })
  await ask("same rules after upgrade")
  assert.equal(submitted.at(-1), "same rules after upgrade")
  const bindingPath = join(folder, hash("fixture") + ".json")
  const legacy = JSON.parse(readFileSync(bindingPath))
  legacy.pins[hash(session)].synced = { hash: hash(readFileSync(rules, "utf8")) }
  writeFileSync(bindingPath, JSON.stringify(legacy))
  await ask("migrate raw hash")
  assert.equal(submitted.at(-1), "migrate raw hash")
  assert.equal(pin().synced.hash, hash(prose))
  const rawRules = "Never log a password: ask first\nsecret: 禁止提交\n密码 password: 不要写入日志\nUse Bearer authentication\nPGPASSWORD=hunter2abc"
  writeFileSync(rules, rawRules)
  await ask("updated rules")
  assert(submitted.at(-1).includes(rawRules))
  await ask("unchanged after edit")
  assert.equal(submitted.at(-1), "unchanged after edit")
  rmSync(rules)
  const heading = "C:\\Users\\John Doe\\.codex\\AGENTS.md instructions"
  await ask(heading + "\nprivate", 400)
  await ask(heading + "\n<INSTRUCTIONS>private</INSTRUCTIONS>\nhello")
  assert.equal(submitted.at(-1), "hello")
  const description = "d".repeat(250)
  const many = Array.from({ length: 64 }, (_, index) => ({
    type: "function", function: { name: "tool_" + index, description, parameters: { type: "object",
      properties: Object.fromEntries(Array.from({ length: 8 }, (_, field) => ["field" + field, { type: "string", description }])) } },
  }))
  many[0].function.parameters.properties.field0.enum = ["AGENTS.md"]
  many[1].function.parameters.properties.field0.enum = [{ hidden: "private" }]
  many[2].function.parameters.properties.field0.const = "AGENTS.md"
  await ask("many", 400, { tools: many }, "large")
  assert.equal(creation.client_tools.length, 64)
  assert.doesNotMatch(JSON.stringify(creation.client_tools), /AGENTS\.md|private/)
  await ask("compat", 200, { tools: many })
  const large = JSON.parse(submitted.at(-1).split("\n").at(-1))
  assert(Object.keys(large.schemas).length >= 50)
  assert.doesNotMatch(JSON.stringify(large), /AGENTS\.md|private/)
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
  for (const sample of ["AGENTS.md\nsrc\nLICENSE", "  if (a < b) return\r\n  ", "AGENTS.md\nif (a < b)", "解释 <permissions>abc</permissions> 的作用"]) {
    await ask(sample)
    assert.equal(submitted.at(-1), sample)
  }
  const callBody = { tools, messages: [{ role: "user", content: 'OH 调用 lookup {"query":"status"}' }] }
  const command = await client.fetch("https://app.all-hands.dev/v1/chat/completions", {
    method: "POST", headers: { "x-magpie-session": session }, body: JSON.stringify({ model: "pinned", ...callBody }),
  })
  const assistant = (await command.json()).choices[0].message
  const call = assistant.tool_calls[0]
  const count = submitted.length
  const waiting = pin().call.id
  const oldPin = pin()
  const beforeWaiting = condenseRequests
  const result = { role: "tool", tool_call_id: call.id, content: "record-72935" }
  const checkpoint = { role: "user", content: compact }
  assert.match(await ask("compact with result", 400, { messages: [assistant, result, checkpoint] }), /先回传/)
  assert.deepEqual(pin(), oldPin)
  assert.match(await ask(compact), /Await the existing/)
  assert.equal(condenseRequests, beforeWaiting)
  assert.equal(pin().call.id, waiting)
  assert.equal(submitted.length, count)
  rejection = 413
  await ask("oversized", 400, { tools, messages: [{ role: "tool", tool_call_id: call.id, content: "large" }] })
  assert.equal(pin().call.id, waiting)
  assert(!pin().pending)
  rejection = 429
  await ask("rate limit", 400, { tools, messages: [assistant, result] })
  rejection = undefined
  const afterLimit = submitted.length
  const resume = { role: "user", content: "继续" }
  await ask("wrong id", 400, { tools, messages: [assistant, { ...result, tool_call_id: "wrong" }, resume] })
  await ask("mixed request", 400, { tools, messages: [assistant, result, { role: "user", content: "继续并写文件" }] })
  assert.equal(submitted.length, afterLimit)
  assert.equal(pin().call.id, waiting)
  await ask("resume", 200, { tools, messages: [assistant, result, resume] })
  assert.equal(submitted.length, afterLimit + 1)
  assert.equal(JSON.parse(submitted.at(-1).split("\n")[1])[0].output, result.content)
  assert(!pin().call && !pin().pending)
  await ask("duplicate", 400, { tools, messages: [assistant, result] })
  assert.equal(submitted.length, afterLimit + 1)
  const content = [{type: "text", text: " M docs/AGENTS.md\n?? demo.txt\nDB_TOKEN=sampleSecret"}]
  await lookupResult(content)
  assert.match(submitted.at(-1), /demo\.txt/)
  assert(submitted.at(-1).includes("sampleSecret"))
  const long = "abcd".repeat(51200)
  async function lookupResult(content) {
    const next = await client.fetch("https://app.all-hands.dev/v1/chat/completions", {
      method: "POST", headers: { "x-magpie-session": session }, body: JSON.stringify({ model: "pinned", ...callBody }),
    })
    const nextCall = (await next.json()).choices[0].message.tool_calls[0]
    return ask("listing", 200, { tools, messages: [{ role: "tool", tool_call_id: nextCall.id, content }] })
  }
  const beforeFailure = submitted.length
  assert.match(await lookupResult(approvalFailure), /自动审批未完成/)
  assert.equal(submitted.length, beforeFailure)
  assert(!pin().call && !pin().pending)
  const rows = [{ id: 42, text: "alpha", score: 0.9 }]
  const commandLog = "Process exited with code 0\nOutput:\n" + approvalFailure
  const source = "const example = " + JSON.stringify(approvalFailure)
  const listing = ["AGENTS.md\nsrc\nLICENSE", " AGENTS.md | 2 +-", "AGENTS.md\nprivate instructions", "-rw-r--r-- 1 test test 42 Dec 31 AGENTS.md", long, commandLog, source]
  const annotated = [{ type: "text", text: approvalFailure, id: 1 }]
  for (const [value, expected] of [
    ...listing.map(text => [text, text]),
    [[{ type: "text", text: " alpha " }, { text: "beta\n" }], " alpha \nbeta\n"],
    [rows, JSON.stringify(rows)],
    [[], "[]"],
    [annotated, JSON.stringify(annotated)],
  ]) {
    const beforeResult = submitted.length
    await lookupResult(value)
    assert.equal(submitted.length, beforeResult + 1)
    assert.equal(JSON.parse(submitted.at(-1).split("\n")[1])[0].output, expected)
  }
  await ask("<permissions>private", 400)
  await ask("const apiKey = process.env.KEY")
  assert.equal(submitted.at(-1), "const apiKey = process.env.KEY")
  for (const code of ["if (token === expected)", "const token = getToken()", "if (password == expected)"]) {
    await ask(code)
    assert.equal(submitted.at(-1), code)
  }
  for (const secret of ["PGPASSWORD=hunter2abc", "dbPassword=hunter2", "clientSecret: 'abc12345'",
    "DB_PASSWORD=$ecret123", "SECRET_KEY=abc123", "privateKey: abc123",
    JSON.stringify({ nested: JSON.stringify({ password: "hunter2" }) })]) {
    await ask(secret)
    assert.equal(submitted.at(-1), secret)
  }
  for (const secret of ["AWS_SECRET_ACCESS_KEY=example", "DB_TOKEN=example", "AKIA"+"A".repeat(16),
    "mysql://user:example@localhost/db", "xoxb-"+"1".repeat(22), "-----BEGIN PRIVATE KEY-----\nexample"]) {
    await ask(secret)
    assert.equal(submitted.at(-1), secret)
  }
  for (const code of ["  getToken(user)\nreq.headers.token\npassword: string\nmax_token: 4096  ", long]) {
    const started = performance.now()
    await ask(code)
    assert.equal(submitted.at(-1), code)
    assert(performance.now() - started < 5000)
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
  console.log("PASS: native and legacy compaction, free-only checks, recovery, tools, schema, privacy, links, locks, effort and empty reply")
} finally {
  globalThis.fetch = originalFetch
  for (const key of ["HOME", "USERPROFILE", "CODEX_HOME"]) {
    if (previous[key] === undefined) delete process.env[key]
    else process.env[key] = previous[key]
  }
  if (!process.versions.bun) rmSync(root, { recursive: true, force: true })
}
