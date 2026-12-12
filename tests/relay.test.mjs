import test from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"

const BASE = "https://openminds.one/v1"
const KEY = "sk-pretend-key"

function keyOf(auth) {
  const raw = auth?.key ?? ""
  return String(raw).trim().replace(/^bearer\s+/i, "")
}

function sse(body) {
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })
}

const TEXT_STREAM = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-5","role":"assistant","content":[],"usage":{"input_tokens":9,"output_tokens":0}}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"pong"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join("")

function makeRelay(handler, { key = KEY } = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  const relay = createRelay({ fetchImpl, getAuth: async () => ({ type: "api", key }), keyOf, userAgent: "magpie-openminds/test" })
  return { relay, calls }
}

test("未登录：显式 401 + expired，不发请求", async () => {
  const { relay, calls } = makeRelay(() => json({}), { key: "" })
  const res = await relay(`${BASE}/messages`, { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  assert.equal(calls.length, 0)
})

test("无条件强制 stream:true（站点只吃流式）", async () => {
  const { relay, calls } = makeRelay(() => sse(TEXT_STREAM))
  await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }) })
  const sent = JSON.parse(calls[0].init.body)
  assert.equal(sent.stream, true)
  assert.equal(calls[0].init.headers.get("authorization"), `Bearer ${KEY}`)
  assert.equal(calls[0].init.headers.get("x-api-key"), KEY)
  assert.equal(calls[0].init.headers.get("anthropic-version"), "2023-06-01")
  assert.equal(calls[0].init.headers.get("accept-encoding"), "identity")
})

test("非流式调用：上游 SSE 被聚合回 JSON message", async () => {
  const { relay } = makeRelay(() => sse(TEXT_STREAM))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 16, stream: false, messages: [{ role: "user", content: "hi" }] }) })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type") ?? "", /application\/json/)
  const body = await res.json()
  assert.equal(body.type, "message")
  assert.equal(body.content[0].text, "pong")
  assert.equal(body.usage.input_tokens, 9)
  assert.equal(body.usage.output_tokens, 2)
})

test("流式调用：SSE 原样透传（字节不变）", async () => {
  const { relay } = makeRelay(() => sse(TEXT_STREAM))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "m", max_tokens: 1, stream: true, messages: [] }) })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/)
  assert.equal(await res.text(), TEXT_STREAM)
})

test("401 INVALID_API_KEY → 401 + expired（账号级）", async () => {
  const { relay } = makeRelay(() => json({ code: "INVALID_API_KEY", message: "Invalid API key" }, 401))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  const body = await res.json()
  assert.equal(body.type, "error")
  assert.match(body.error.message, /Invalid API key/)
})

test("400 stream_required 不被吞成 200", async () => {
  const { relay } = makeRelay(() => json({ error: { code: "stream_required", message: "本站只支持流式请求", type: "invalid_request_error" } }, 400))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: "{}" })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error.code, "stream_required")
})

test("429 透传并补 Retry-After", async () => {
  const { relay } = makeRelay(() => new Response("{}", { status: 429, headers: { "content-type": "application/json", "retry-after": "7" } }))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: "{}" })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "7")
})

test("200 但 body 是错误信封 → 归一成模型级 404", async () => {
  const { relay } = makeRelay(() => json({ code: "model_not_found", message: "no such model" }, 200))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "ghost" }) })
  assert.equal(res.status, 404)
  assert.match((await res.json()).error.message, /no such model/)
})

test("5xx → 503（宿主退避重试，不标账号失效）", async () => {
  const { relay } = makeRelay(() => json({ message: "upstream exploded" }, 502))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: "{}" })
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), null)
})

test("count_tokens 原样转发", async () => {
  const { relay } = makeRelay(() => json({ input_tokens: 3 }))
  const res = await relay(`${BASE}/messages/count_tokens`, { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).input_tokens, 3)
  assert.match(res.headers.get("content-type"), /application\/json/)
})

test("请求不是合法 JSON → 400（不把垃圾发给上游）", async () => {
  const { relay, calls } = makeRelay(() => json({}))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: "{not json" })
  assert.equal(res.status, 400)
  assert.equal(calls.length, 0)
})

test("Responses 端点：非流式聚合取 response.completed", async () => {
  const stream = [
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","status":"in_progress","output":[]}}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":4,"output_tokens":1}}}\n\n',
  ].join("")
  const { relay, calls } = makeRelay(() => sse(stream))
  const res = await relay(`${BASE}/responses`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }) })
  const body = await res.json()
  assert.equal(body.id, "resp_1")
  assert.equal(JSON.parse(calls[0].init.body).stream, true)
})

test("网络错误 → 503，不伪造 200", async () => {
  const { relay } = makeRelay(() => {
    throw new Error("ECONNRESET")
  })
  const res = await relay(`${BASE}/messages`, { method: "POST", body: "{}" })
  assert.equal(res.status, 503)
})

test("用户取消 → 499", async () => {
  const { relay } = makeRelay(() => {
    const err = new Error("aborted")
    err.name = "AbortError"
    throw err
  })
  const res = await relay(`${BASE}/messages`, { method: "POST", body: "{}" })
  assert.equal(res.status, 499)
})

test("客户端 anthropic-beta 头被保留，鉴权头被替换成站点密钥", async () => {
  const { relay, calls } = makeRelay(() => sse(TEXT_STREAM))
  await relay(`${BASE}/messages`, {
    method: "POST",
    headers: { "anthropic-beta": "interleaved-thinking-2025-05-14", authorization: "Bearer sk-wrong", "x-api-key": "sk-also-wrong" },
    body: JSON.stringify({ model: "m", max_tokens: 1, messages: [] }),
  })
  const h = calls[0].init.headers
  assert.equal(h.get("anthropic-beta"), "interleaved-thinking-2025-05-14")
  assert.equal(h.get("authorization"), `Bearer ${KEY}`)
  assert.equal(h.get("x-api-key"), KEY)
})
