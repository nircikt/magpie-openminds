// 2026-12-13 全面自检回归锁：每条对应审计里一个真实缺口，先红后绿。
import test from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"
import { OpenMindsPlugin } from "../index.mjs"
import { normalizeVendorError, readTextBounded, repackHeaders, numOption } from "../src/errors.mjs"
import { createResponsesAggregator } from "../src/responses.mjs"
import { anthropicMessageToSSE } from "../src/anthropic.mjs"
import { SSECarryTooLarge } from "../src/sse.mjs"

const BASE = "https://openminds.one/v1"
const KEY = "sk-audit-key"
const keyOf = (auth) => String(auth?.key ?? "").trim().replace(/^bearer\s+/i, "")

const sse = (body, type = "text/event-stream") => new Response(body, { status: 200, headers: { "content-type": type } })
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

function makeRelay(handler, opts = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  const relay = createRelay({ fetchImpl, getAuth: async () => ({ type: "api", key: opts.key ?? KEY }), keyOf, userAgent: "t" })
  return { relay, calls }
}

// ── 1. 200/SSE 带内错误码必须按码归位，不能一律 502（限流不换号的根因）──────────
test("normalizeVendorError：rate_limit / overloaded / billing 按码给 429/503/402", () => {
  const rate = normalizeVendorError(200, { type: "error", error: { type: "rate_limit_error", retry_after: 7 } })
  assert.equal(rate.status, 429)
  assert.equal(rate.retryAfter, 7)
  assert.equal(normalizeVendorError(200, { type: "error", error: { type: "overloaded_error" } }).status, 503)
  assert.equal(normalizeVendorError(200, { code: "insufficient_balance", message: "no money" }).status, 402)
  assert.equal(normalizeVendorError(200, { code: "INVALID_API_KEY" }).status, 401)
})

test("SSE 内嵌 rate_limit_error → 429 + retry-after（不再 502）", async () => {
  const { relay } = makeRelay(() =>
    sse('event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"slow down","retry_after":9}}\n\n'),
  )
  const res = await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol" }) })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "9")
  assert.equal(res.headers.get("x-magpie-sign-in"), null)
})

test("SSE 内嵌 overloaded_error → 503", async () => {
  const { relay } = makeRelay(() => sse('data: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n'))
  const res = await relay(`${BASE}/responses`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol" }) })
  assert.equal(res.status, 503)
})

test("200 流里的 INVALID_API_KEY 信封 → 401 + expired（不再被吞成空正文）", async () => {
  const { relay } = makeRelay(() => sse('data: {"code":"INVALID_API_KEY","message":"bad key"}\n\n'))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol" }) })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

// ── 2. 请求体上限对 string / Uint8Array 也必须生效，且回 413 Response ─────────
test("17MiB 字符串请求体 → 413 Response，不上送上游", async () => {
  const { relay, calls } = makeRelay(() => json({}))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: "x".repeat(17 * 1024 * 1024) })
  assert.equal(res.status, 413)
  assert.equal((await res.json()).error.code, "request_too_large")
  assert.equal(calls.length, 0)
})

test("超限流式请求体 → 413 Response（不是抛裸异常）", async () => {
  const { relay } = makeRelay(() => json({}))
  const big = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(12 * 1024 * 1024))
      c.enqueue(new Uint8Array(12 * 1024 * 1024))
      c.close()
    },
  })
  const res = await relay(`${BASE}/messages`, { method: "POST", body: big })
  assert.equal(res.status, 413)
})

// ── 3. 路径白名单：compact 放行、根路径拒绝、/models/:id 放行 ────────────────
test("/responses/compact 放行且不强制 stream:true", async () => {
  const { relay, calls } = makeRelay(() => json({ id: "compacted" }))
  const res = await relay(`${BASE}/responses/compact`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol" }) })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 1)
  assert.equal(JSON.parse(calls[0].init.body).stream, undefined)
})

test("/models/gpt-6.1-sol 透传；POST / 本地 404 不打上游", async () => {
  const { relay, calls } = makeRelay(() => json({ id: "gpt-6.1-sol", object: "model" }))
  assert.equal((await relay(`${BASE}/models/gpt-6.1-sol`)).status, 200)
  assert.equal(calls.length, 1)
  const res = await relay(`${BASE}/`, { method: "POST", body: "{}" })
  assert.equal(res.status, 404)
  assert.equal((await res.json()).error.code, "unsupported_endpoint")
  assert.equal(calls.length, 1)
})

// ── 4. 304/204 是正常语义，不能归一成 502 ────────────────────────────────
test("304 Not Modified 原样透传（保留 etag）", async () => {
  const { relay } = makeRelay(() => new Response(null, { status: 304, headers: { etag: 'W/"abc"' } }))
  const res = await relay(`${BASE}/models`)
  assert.equal(res.status, 304)
})

test("204 No Content 原样透传", async () => {
  const { relay } = makeRelay(() => new Response(null, { status: 204 }))
  assert.equal((await relay(`${BASE}/models`)).status, 204)
})

// ── 5. response.incomplete 是合法终局 ───────────────────────────────────
test("response.incomplete → 200 且 status=incomplete（不被判截断）", async () => {
  const { relay } = makeRelay(() =>
    sse(
      [
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","object":"response","status":"in_progress"}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"half"}\n\n',
        'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"id":"resp_1","object":"response","status":"incomplete"}}\n\n',
      ].join(""),
    ),
  )
  const res = await relay(`${BASE}/responses`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol" }) })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).status, "incomplete")
})

test("真截断（无终止帧）→ 504 而不是 502", async () => {
  const { relay } = makeRelay(() =>
    sse('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"x"}}\n\n'),
  )
  const res = await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol" }) })
  assert.equal(res.status, 504)
  assert.equal((await res.json()).error.code, "incomplete_stream")
})

// ── 6. 早退必须 cancel 上游 body ────────────────────────────────────────
test("带内错误早退时 cancel 上游 reader（不再继续吃配额）", async () => {
  let cancelled = false
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('data: {"type":"error","error":{"type":"rate_limit_error"}}\n\n'))
    },
    cancel() {
      cancelled = true
    },
  })
  const { relay } = makeRelay(() => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol" }) })
  assert.equal(res.status, 429)
  assert.equal(cancelled, true)
})

// ── 7. carry 溢出映射 413（不是 502 aggregate_failed）────────────────────
test("SSE carry 超 4MiB → 413 sse_carry_too_large", async () => {
  const huge = `data: ${"x".repeat(4 * 1024 * 1024 - 3)}`
  const { relay } = makeRelay(() => sse(huge))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol" }) })
  assert.equal(res.status, 413)
  assert.equal((await res.json()).error.code, "sse_carry_too_large")
  assert.equal(new SSECarryTooLarge(1).status, 413)
})

// ── 8. content-type 被改成 text/plain 的 SSE 仍按流聚合 ────────────────────
test("text/plain 的 SSE 仍能聚合出正文", async () => {
  const { relay } = makeRelay(() =>
    sse(
      [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m","model":"gpt-6.1-sol","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PLAIN"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join(""),
      "text/plain",
    ),
  )
  const res = await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol" }) })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).content[0].text, "PLAIN")
})

// ── 9. Responses 多 content part / refusal 不许被压成一段 ──────────────────
test("Responses 两个 content_index + refusal 分开保留", () => {
  const agg = createResponsesAggregator()
  agg.push({ json: { type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant" } } })
  agg.push({ json: { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "AAA" } })
  agg.push({ json: { type: "response.output_text.delta", output_index: 0, content_index: 1, delta: "BBB" } })
  agg.push({ json: { type: "response.refusal.delta", output_index: 0, content_index: 2, delta: "no" } })
  const out = agg.result()
  assert.equal(out.output[0].content.length, 3)
  assert.equal(out.output[0].content[0].text, "AAA")
  assert.equal(out.output[0].content[1].text, "BBB")
  assert.equal(out.output[0].content[2].type, "refusal")
})

test("Responses function_call item 不被塞 content", () => {
  const agg = createResponsesAggregator()
  agg.push({ json: { type: "response.output_item.done", output_index: 1, item: { type: "function_call", call_id: "c1", name: "f", arguments: "{}" } } })
  const out = agg.result()
  assert.equal(out.output[0].content, undefined)
})

// ── 10. thinking 块反向 SSE 不带非法 text:"" ─────────────────────────────
test("thinking 块反向再生不含 text 字段", () => {
  const text = anthropicMessageToSSE({
    id: "m",
    model: "gpt-6.1-sol",
    role: "assistant",
    content: [
      { type: "thinking", thinking: "hmm", signature: "s" },
      { type: "text", text: "hi" },
    ],
    stop_reason: "end_turn",
  })
  const frames = text.split("\n\n").filter(Boolean)
  const start = frames.find((f) => f.includes("content_block_start") && f.includes("thinking"))
  const startPayload = JSON.parse(start.split("data: ")[1])
  assert.equal(startPayload.content_block.type, "thinking")
  assert.equal("text" in startPayload.content_block, false)
  const delta = frames.find((f) => f.includes("thinking_delta"))
  assert.equal(JSON.parse(delta.split("data: ")[1]).delta.thinking, "hmm")
})

// ── 11. readTextBounded 收尾要 clearTimeout（否则进程被吊住）────────────────
test("readTextBounded 读完立刻能退出（timer 已清理）", async () => {
  const t0 = Date.now()
  const text = await readTextBounded(new Response("{}"), { timeoutMs: 5000 })
  assert.equal(text, "{}")
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(Date.now() - t0 < 1000, `仍被定时器吊住：${Date.now() - t0}ms`)
})

// ── 12. 无 key / getAuth 缺失一律 soft-fail，不抛 ──────────────────────────
test("usage(getAuth) 为 undefined 时返回 kept 对象而不是抛异常", async () => {
  const p = await OpenMindsPlugin({}, {})
  const out = await p.auth.usage(undefined)
  assert.deepEqual(out.windows, [])
})

test("未登录时 models 仍带 fellBack 标记", async () => {
  const p = await OpenMindsPlugin({}, {})
  const models = await p.provider.models({}, {})
  assert.ok(Object.keys(models).length >= 1)
  assert.equal(models[Symbol.for("magpie.fellBack")], true)
})

// ── 13. 客户端 request-id 不被覆盖；缺失才补 ─────────────────────────────
test("保留客户端 x-client-request-id", async () => {
  const { relay, calls } = makeRelay(() => json({}))
  await relay(`${BASE}/models`, { method: "GET", headers: { "x-client-request-id": "client-abc" } })
  assert.equal(calls[0].init.headers.get("x-client-request-id"), "client-abc")
})

test("没有 request-id 时自动补一个非空值", async () => {
  const { relay, calls } = makeRelay(() => json({}))
  await relay(`${BASE}/models`, { method: "GET" })
  assert.ok((calls[0].init.headers.get("x-client-request-id") ?? "").length > 0)
})

// ── 14. 工具函数直测 ────────────────────────────────────────────────────
test("repackHeaders 删掉压缩/长度头；numOption 0 表示禁用", () => {
  const h = repackHeaders({ "content-encoding": "gzip", "content-length": "12", "transfer-encoding": "chunked", "content-type": "application/json" })
  assert.equal(h.get("content-encoding"), null)
  assert.equal(h.get("content-length"), null)
  assert.equal(h.get("transfer-encoding"), null)
  assert.equal(h.get("cache-control"), "no-store")
  assert.equal(numOption("", 180), 180)
  assert.equal(numOption(0, 180), 0)
  assert.equal(numOption(2 ** 40, 180), 2 ** 31 - 1)
})

// ── 15. 0.1.2：二轮审出来的四处真 bug ────────────────────────────────────
test("请求体上限按 UTF-8 字节算：14M 个非 ASCII 字符（>16MiB 字节）必须 413", async () => {
  const { relay, calls } = makeRelay(() => json({}))
  const body = "测".repeat(6 * 1024 * 1024) // 6M char = 18MiB UTF-8，char 长度只有 6M，旧逻辑会放行
  assert.ok(Buffer.byteLength(body) > 16 * 1024 * 1024)
  const res = await relay(`${BASE}/messages`, { method: "POST", body })
  assert.equal(res.status, 413)
  assert.equal(calls.length, 0)
})

test("/responses/get 不被强制 stream（只有根端点强制）", async () => {
  const { relay, calls } = makeRelay(() => json({ id: "resp_1" }))
  const res = await relay(`${BASE}/responses/get`, { method: "POST", body: JSON.stringify({ response_id: "resp_1" }) })
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(calls[0].init.body).stream, undefined)
})

test("getAuth 抛错 → 503 credential_unavailable + kept（不回 401 把人踢下线）", async () => {
  const relay = createRelay({
    fetchImpl: async () => json({}),
    getAuth: async () => {
      throw new Error("host auth store locked")
    },
    keyOf,
    userAgent: "t",
  })
  const res = await relay(`${BASE}/messages`, { method: "POST", body: "{}" })
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal((await res.json()).error.code, "credential_unavailable")
})

test("聚合途中宿主取消 → 499，且上游 reader 被 cancel", async () => {
  let cancelled = false
  let pulls = 0
  const ctrl = new AbortController()
  const stream = new ReadableStream({
    pull(c) {
      pulls += 1
      // 注意：不能用 setTimeout 制造取消——读流是纯微任务，定时器永远排不上队（会把上限 413 先撞出来）
      if (pulls === 1) {
        c.enqueue(new TextEncoder().encode('data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"x"}}\n\n'))
        ctrl.abort()
      }
    },
    cancel() {
      cancelled = true
    },
  }, { highWaterMark: 0 }) // HWM=0：pull 只在真正 read 时触发，模拟「聚合途中」取消而非构造期预取消
  const { relay } = makeRelay(() => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const res = await relay(`${BASE}/messages`, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol" }), signal: ctrl.signal })
  assert.equal(res.status, 499)
  assert.equal((await res.json()).error.code, "cancelled")
  assert.equal(cancelled, true)
  assert.equal(pulls, 1)
})
