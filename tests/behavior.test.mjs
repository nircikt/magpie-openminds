// 协议行为测试：契约 §78 的八类钩子之外的「真实请求形状」断言。
// 用假 fetch 与假 SSE 流覆盖两种协议的改写、聚合、错误还原与取消，不需要外网/密钥。
import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { createRelay } = require("../src/relay.mjs")
const { BASE } = require("../src/provider.mjs")
const { numOption } = require("../src/errors.mjs")
const { keyOf } = (await (await import(new URL("../index.mjs", import.meta.url))).OpenMindsPlugin({}))._internal

const KEY = "sk-unit-test-000000"
const USER_AGENT = "unit-test"

function makeRelay(impl, extra = {}) {
  const calls = []
  const relay = createRelay({
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return impl(url, init)
    },
    getAuth: async () => ({ key: KEY }),
    keyOf,
    userAgent: USER_AGENT,
    log: () => {},
    ...extra,
  })
  return { relay, calls }
}

function jsonData(obj) {
  return new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`)
}

function sse(chunks, type = "text/event-stream") {
  return new Response(
    new ReadableStream({
      start(c) {
        for (const ch of chunks) c.enqueue(ch)
        c.close()
      },
    }),
    { status: 200, headers: { "content-type": type } }
  )
}

function anthropicChunks(texts, toolCall = false) {
  const out = [jsonData({ type: "message_start", message: { id: "msg_1", model: "gpt-6.1-sol", usage: { input_tokens: 12, output_tokens: 0 } } })]
  for (const [i, t] of texts.entries()) {
    out.push(jsonData({ type: "content_block_start", index: i, content_block: { type: "text", text: "" } }))
    out.push(jsonData({ type: "content_block_delta", index: i, delta: { type: "text_delta", text: t } }))
    out.push(jsonData({ type: "content_block_stop", index: i }))
  }
  if (toolCall) {
    out.push(jsonData({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "lookup", input: {} } }))
    out.push(jsonData({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"q":' } }))
    out.push(jsonData({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"openminds"}' } }))
    out.push(jsonData({ type: "content_block_stop", index: 1 }))
  }
  out.push(jsonData({ type: "message_delta", delta: { stop_reason: toolCall ? "tool_use" : "end_turn" }, usage: { output_tokens: 10 } }))
  out.push(jsonData({ type: "message_stop" }))
  return out
}

function responsesChunks(texts) {
  const out = [
    jsonData({ type: "response.created", response: { id: "resp_1", model: "gpt-6.1-sol", output: [] } }),
    jsonData({ type: "response.in_progress", response: { id: "resp_1" } }),
  ]
  let idx = 0
  for (const t of texts) {
    out.push(jsonData({ type: "response.output_item.added", output_index: idx, item: { type: "message", id: `msg_${idx}`, role: "assistant", content: [] } }))
    out.push(jsonData({ type: "response.content_part.added", output_index: idx, item_id: `msg_${idx}`, content_index: 0, part: { type: "output_text", text: "" } }))
    out.push(jsonData({ type: "response.output_text.delta", output_index: idx, content_index: 0, delta: t }))
    out.push(jsonData({ type: "response.output_text.done", output_index: idx, content_index: 0, text: t }))
    out.push(jsonData({ type: "response.output_item.done", output_index: idx, item: { type: "message", id: `msg_${idx}`, role: "assistant" } }))
    idx += 1
  }
  // 站点真实 completed 事件只带 usage/status，不带完整 output；不写死 output=[] 才能验证聚合器的拼装能力
  out.push(jsonData({ type: "response.completed", response: { id: "resp_1", model: "gpt-6.1-sol", status: "completed", usage: { input_tokens: 9, output_tokens: 4 } } }))
  return out
}

test("Anthropic Messages：强制 stream:true、补 UA、非流式调用还原成 JSON 文本", async () => {
  const { relay, calls } = makeRelay(() => sse(anthropicChunks(["你好", "世界"])))
  const res = await relay(`${BASE}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", messages: [{ role: "user", content: "hi" }], stream: false }),
  })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 1)
  const sent = JSON.parse(calls[0].init.body)
  assert.equal(sent.stream, true, "站点只接受流式，插件必须强制改写")
  assert.equal(calls[0].init.headers.get("user-agent"), "claude-cli/2.0.1 (external, cli)", "Messages 端点必须伪装 Claude CLI")
  const body = await res.json()
  const text = (body.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("")
  assert.equal(text, "你好世界")
  assert.equal(body.stop_reason, "end_turn")
  assert.ok(body.usage?.output_tokens >= 10)
})

test("Anthropic：工具调用的 input_json_delta 拼成完整 JSON 对象", async () => {
  const { relay } = makeRelay(() => sse(anthropicChunks(["前"], true)))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol", messages: [] }) })
  assert.equal(res.status, 200)
  const body = await res.json()
  const tool = (body.content ?? []).find((b) => b.type === "tool_use")
  assert.ok(tool, "必须有 tool_use 块")
  assert.deepEqual(tool.input, { q: "openminds" })
  assert.equal(body.stop_reason, "tool_use")
})

test("Responses：强制 stream:true、还原 output_text、识别 response.completed", async () => {
  const { relay, calls } = makeRelay(() => sse(responsesChunks(["A", "B"])))
  const res = await relay(`${BASE}/responses`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi", stream: false }) })
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(calls[0].init.body).stream, true)
  const body = await res.json()
  const text = (body.output ?? []).flatMap((o) => o.content ?? []).filter((c) => c.type === "output_text").map((c) => c.text).join("")
  assert.equal(text, "AB")
  assert.equal(body.status, "completed")
})

test("/models 走 GET 透传，不改写 body；带 id 的子路径也不强制 stream", async () => {
  const { relay, calls } = makeRelay(() => Response.json({ data: [{ id: "gpt-6.1-sol" }] }))
  const res = await relay(`${BASE}/models/gpt-6.1-sol`, { method: "GET", headers: {} })
  assert.equal(res.status, 200)
  assert.equal(calls[0].init.method, "GET")
  assert.equal((await res.json()).data[0].id, "gpt-6.1-sol")
})

test("上游 401 + 认证码 → 透传 401 + signIn:expired（宿主据此让重新登录）", async () => {
  const { relay } = makeRelay(() => Response.json({ error: { code: "INVALID_API_KEY", message: "bad key" } }, { status: 401 }))
  const res = await relay(`${BASE}/responses`, { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  const body = await res.json()
  assert.equal(body.error.code, "sign_in_expired")
})

test("上游 403 group 限制 → signIn:kept（不能把分组权限当账号失效）", async () => {
  const { relay } = makeRelay(() => Response.json({ error: { code: "permission_error", message: "This group does not allow /v1/messages dispatch" } }, { status: 403 }))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: "{}" })
  assert.equal(res.status, 403)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("上游 429 带 retry-after → 响应保留重试指令", async () => {
  const { relay } = makeRelay(() => new Response('{"error":{"code":"rate_limit_error","message":"slow down"}}', { status: 429, headers: { "content-type": "application/json", "retry-after": "7" } }))
  const res = await relay(`${BASE}/responses`, { method: "POST", body: "{}" })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "7")
})

test("上游 404 unsupported_endpoint → 透传 404 + 清晰错误（不伪装 502）", async () => {
  const { relay } = makeRelay(() => Response.json({ error: { code: "unsupported_endpoint", message: "This service only supports Codex CLI, Claude Code and Gemini CLI." } }, { status: 404 }))
  const res = await relay(`${BASE}/usage`, { method: "GET" })
  assert.equal(res.status, 404)
  assert.equal((await res.json()).error.code, "unsupported_endpoint")
})

test("text/plain 伪装的 SSE 也按事件流聚合（网关 content-type 不可信）", async () => {
  const { relay } = makeRelay(() => sse(anthropicChunks(["纯文本头"]), "text/plain; charset=utf-8"))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol", messages: [] }) })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal((body.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join(""), "纯文本头")
})

test("流里内嵌 rate_limit_error → 200 信封不返回，改 429 错误响应", async () => {
  const chunks = [
    jsonData({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "半句" } }),
    jsonData({ type: "error", error: { type: "rate_limit_error", message: "quota exceeded" } }),
  ]
  const { relay } = makeRelay(() => sse(chunks))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: "{}" })
  assert.equal(res.status, 429)
  const body = await res.json()
  assert.equal(body.error.code, "rate_limited")
})

test("入站 id 已存在时不覆盖；缺失时补 x-request-id", async () => {
  const { relay, calls } = makeRelay(() => sse(anthropicChunks(["x"])))
  await relay(`${BASE}/messages`, { method: "POST", headers: { "x-client-request-id": "client-123" }, body: JSON.stringify({ model: "gpt-6.1-sol", messages: [] }) })
  assert.equal(calls[0].init.headers.get("x-client-request-id"), "client-123")
  await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol", messages: [] }) })
  assert.ok(calls[1].init.headers.get("x-client-request-id"), "缺失时应自动补")
})

test("响应头不带 content-length / content-encoding（聚合后长度必变）", async () => {
  const { relay } = makeRelay(async () => {
    const r = sse(anthropicChunks(["长度"]))
    r.headers.set("content-length", "12345")
    r.headers.set("content-encoding", "gzip")
    return r
  })
  const res = await relay(`${BASE}/messages`, { method: "POST", body: "{}" })
  assert.equal(res.headers.get("content-length"), null)
  assert.equal(res.headers.get("content-encoding"), null)
  assert.equal(res.headers.get("cache-control"), "no-store")
})

test("idleMs:0 表示关掉看门狗（不是回退默认 180s）", () => {
  assert.equal(numOption(0, 180_000), 0)
  assert.equal(numOption("", 180_000), 180_000)
  assert.equal(numOption("250", 180_000), 250)
  assert.equal(numOption(2 ** 40, 180_000), 2 ** 31 - 1)
})
