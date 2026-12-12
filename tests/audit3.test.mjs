import test from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"
import { createSSEParser, errorFromEvent, statusFromEvent } from "../src/sse.mjs"
import { readUsage, mapUsage } from "../src/usage.mjs"
import { createResponsesAggregator } from "../src/responses.mjs"
import { isErrorEnvelope, normalizeVendorError, readTextBounded, fromApiError, numOption } from "../src/errors.mjs"

const relay = (response) => createRelay({ fetchImpl: async () => response, getAuth: () => ({ key: "synthetic-key" }), keyOf: a => a.key, userAgent: "audit" })

test("HEAD response keeps headers and does not consume its null body", async () => {
  const upstream = new Response(null, { status: 200, headers: { etag: 'W/"catalog-v1"', "content-type": "application/json" } })
  const result = await relay(upstream)("https://openminds.one/v1/models", { method: "HEAD" })
  assert.equal(result.status, 200)
  assert.equal(result.headers.get("etag"), 'W/"catalog-v1"')
  assert.equal(result.body, null)
})

test("SSE parser handles CR followed by ordinary text then LF", () => {
  const parser = createSSEParser()
  const first = parser.push('data: first\r')
  assert.equal(first.length, 0)
  const events = parser.push('data: second\n\n')
  assert.equal(events.length, 1)
  assert.equal(events[0].data, "first\nsecond")
  assert.deepEqual(events[0].json, null)
})

test("SSE parser strips a UTF-8 BOM at the start of the stream", () => {
  const parser = createSSEParser()
  const events = parser.push('\uFEFFdata: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"text":"OK"}]}]}}\n\n')
  assert.equal(events.length, 1)
  assert.equal(events[0].json.response.output[0].content[0].text, "OK")
})

test("SSE error classification accepts finite numeric codes and numeric-string statuses", () => {
  assert.deepEqual(errorFromEvent({ json: { code: 401, message: "bad key" } }), { code: 401, message: "bad key" })
  assert.equal(statusFromEvent({ json: { status: "429" } }), 429)
})

test("usage inflight metadata cannot collide with a literal account key", async () => {
  const cache = new Map()
  cache.set("inflight:k", { promise: Promise.resolve({ windows: [{ name: "FAKE" }] }), ctrl: new AbortController(), refs: 0 })
  let calls = 0
  const result = await readUsage({ key: "inflight:k", cache, fetchImpl: async () => { calls++; return new Response(JSON.stringify({ quota: { limit: 10, used: 2 } })) } })
  assert.equal(calls, 1)
  assert.equal(result.windows[0].name, "额度")
  assert.equal(result.windows[0].used, 20)
})

test("Responses indexes must be bounded nonnegative integers", () => {
  const agg = createResponsesAggregator()
  agg.push({ json: { type: "response.output_text.delta", output_index: 100000, content_index: 0, delta: "bad" } })
  agg.push({ json: { type: "response.output_text.delta", output_index: -1, content_index: 0, delta: "bad" } })
  agg.push({ json: { type: "response.output_text.delta", output_index: 1.5, content_index: 0, delta: "bad" } })
  agg.push({ json: { type: "response.output_text.delta", output_index: 0, content_index: 100000, delta: "bad" } })
  agg.push({ json: { type: "response.completed", response: { output: [] } } })
  assert.equal(agg.result().output.length, 0)
})

test("usage rejects numeric strings with non-decimal or exponential notation", () => {
  const result = mapUsage({ quota: { limit: "0x10", used: "1e1" } })
  assert.deepEqual(result.windows, [])
})

test("usage HTTP errors preserve the normalized account classification", async () => {
  const result = await readUsage({ key: "http-normalize", cache: new Map(), fetchImpl: async () => new Response(JSON.stringify({ code: "AUTH_UNAUTHORIZED", message: "expired key" }), { status: 403 }) })
  assert.equal(result.signIn, "expired")
})

test("200 string-error envelopes are failures, not successful empty usage", async () => {
  assert.equal(isErrorEnvelope({ error: "upstream exploded" }), true)
  const cache = new Map()
  const result = await readUsage({ key: "string-error", cache, fetchImpl: async () => new Response(JSON.stringify({ error: "upstream exploded" })) })
  assert.equal(result.error, "upstream exploded")
  assert.equal(result.signIn, "kept")
  assert.equal(cache.get("string-error").failed, true)
})

test("numeric HTTP error codes in 200 envelopes are promoted consistently", () => {
  assert.equal(isErrorEnvelope({ code: 401, message: "Invalid API key" }), true)
  const result = normalizeVendorError(200, { code: 401, message: "Invalid API key" })
  assert.equal(result.status, 401)
  assert.equal(result.signIn, "expired")
})

test("bounded reader enforces its idle budget", async () => {
  let cancelled = false
  let timer
  const body = new ReadableStream({ pull(c) { timer = setTimeout(() => c.enqueue(new Uint8Array([97])), 100) }, cancel() { cancelled = true; clearTimeout(timer) } })
  const started = Date.now()
  const text = await readTextBounded({ body, text: () => body.text() }, { maxBytes: 1024, timeoutMs: 1200, idleMs: 50 })
  assert.ok(Date.now() - started < 500)
  assert.equal(text, "")
  assert.equal(cancelled, true)
})

test("reader-less timeout cancels the underlying body", async () => {
  let cancelled = false
  const res = { text: () => new Promise(r => setTimeout(() => r("x".repeat(1024)), 500)), body: { cancel: () => { cancelled = true; return Promise.resolve() } } }
  assert.equal(await readTextBounded(res, { maxBytes: 64, timeoutMs: 50 }), "")
  assert.equal(cancelled, true)
})

test("retryAfter zero and bounded-reader character budget are preserved", async () => {
  assert.equal(fromApiError({ status: 429, retryAfter: 0 }).headers.get("retry-after"), "0")
  const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([97,98])); c.enqueue(new Uint8Array([99,0xe4])); c.close() } })
  const text = await readTextBounded({ body, text: () => body.text() }, { maxBytes: 3, timeoutMs: 1000, idleMs: 1000 })
  assert.ok(text.length <= 3)
})

test("timeout option rejects booleans and arrays instead of coercing them", () => {
  assert.equal(numOption(true, 180000), 180000)
  assert.equal(numOption([5000], 180000), 180000)
})

test("Responses failed terminal inside completed is an error", async () => {
  const frame = `data: ${JSON.stringify({ type: "response.completed", response: { status: "failed", error: { code: "rate_limit_exceeded", message: "quota exhausted" } } })}\n\n`
  const r = await relay(new Response(frame, { headers: { "content-type": "text/event-stream" } }))("https://openminds.one/v1/responses", { method: "POST", body: JSON.stringify({ model: "m", stream: false }) })
  assert.equal(r.status, 429)
})

test("Responses text done events survive without deltas", () => {
  const agg = createResponsesAggregator()
  agg.push({ json: { type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant", content: [] } } })
  agg.push({ json: { type: "response.output_text.done", output_index: 0, content_index: 0, text: "complete text" } })
  agg.push({ json: { type: "response.completed", response: { output: [] } } })
  assert.equal(agg.result().output[0].content[0].text, "complete text")
})

test("GET empty data array does not exempt an auth error envelope", async () => {
  const r = await relay(new Response(JSON.stringify({ object: "list", data: [], code: "INVALID_API_KEY", message: "Invalid API key" }), { headers: { "content-type": "application/json" } }))("https://openminds.one/v1/models")
  assert.equal(r.status, 401)
})

test("GET body cancellation returns 499 promptly", async () => {
  const ctrl = new AbortController()
  let cancelled = false
  const body = new ReadableStream({ pull() {}, cancel() { cancelled = true } })
  const relay = createRelay({ fetchImpl: async () => new Response(body), getAuth: () => ({ key: "synthetic-key" }), keyOf: a => a.key, userAgent: "audit" })
  const pending = relay("https://openminds.one/v1/models", { signal: ctrl.signal })
  setTimeout(() => ctrl.abort(), 20)
  const response = await pending
  assert.equal(response.status, 499)
  assert.equal(cancelled, true)
})

test("SSE accepts a large completed data line while bounding incomplete lines", () => {
  const parser = createSSEParser()
  const text = "x".repeat(1024 * 1024 + 1024)
  const events = parser.push(`data: ${JSON.stringify({ type: "response.output_text.done", output_index: 0, text })}\n\n`)
  assert.equal(events[0].json.text.length, text.length)
  assert.throws(() => createSSEParser().push("x".repeat(4 * 1024 * 1024 + 1)), /超过/)
})

test("SSE status-only nested errors preserve their HTTP status", async () => {
  const frame = 'data: {"status":429,"error":{"type":"api_error","message":"slow down","retry_after":7}}\n\n'
  const r = await relay(new Response(frame, { headers: { "content-type": "text/event-stream" } }))("https://openminds.one/v1/responses", { method: "POST", body: JSON.stringify({ model: "m", stream: false }) })
  assert.equal(r.status, 429)
  assert.equal(r.headers.get("retry-after"), "7")
})

test("non-stream aggregation cancellation interrupts a hanging read", async () => {
  const ctrl = new AbortController()
  let cancelled = false
  const body = new ReadableStream({ pull() {}, cancel() { cancelled = true } })
  const r = createRelay({ fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }), getAuth: () => ({ key: "synthetic-key" }), keyOf: a => a.key, userAgent: "audit" })
  const pending = r("https://openminds.one/v1/responses", { method: "POST", body: JSON.stringify({ model: "m", stream: false }), signal: ctrl.signal })
  setTimeout(() => ctrl.abort(), 20)
  const result = await pending
  assert.equal(result.status, 499)
  assert.equal(cancelled, true)
})

test("pre-aborted relay performs no credential or upstream work", async () => {
  let authCalls = 0, fetchCalls = 0
  const ctrl = new AbortController(); ctrl.abort()
  const r = createRelay({ fetchImpl: async () => { fetchCalls++; return new Response("{}") }, getAuth: () => { authCalls++; return { key: "synthetic-key" } }, keyOf: a => a.key })
  assert.equal((await r("https://openminds.one/v1/models", { signal: ctrl.signal })).status, 499)
  assert.equal(authCalls, 0); assert.equal(fetchCalls, 0)
})

test("passthrough keeps abort listener after the first chunk until stream termination", async () => {
  const ctrl = new AbortController()
  let cancelled = false
  const first = new TextEncoder().encode('data: {"type":"response.created"}\n\n')
  const body = new ReadableStream({ start(c) { c.enqueue(first) }, pull() {}, cancel() { cancelled = true } })
  const r = createRelay({ fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }), getAuth: () => ({ key: "synthetic-key" }), keyOf: a => a.key, idleMs: 0 })
  const response = await r("https://openminds.one/v1/responses", { method: "POST", body: JSON.stringify({ model: "m", stream: true }), signal: ctrl.signal })
  const reader = response.body.getReader()
  let timer, abortTimer
  try {
    assert.deepEqual((await reader.read()).value, first)
    const pending = reader.read().then(() => ({ kind: "resolved" }), error => ({ kind: "error", error }))
    abortTimer = setTimeout(() => ctrl.abort(), 10)
    const outcome = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve({ kind: "timeout" }), 300) })])
    assert.equal(outcome.kind, "error", "second hanging read must reject immediately on abort")
    assert.equal(outcome.error.status, 499)
    assert.equal(outcome.error.code, "cancelled")
    assert.equal(cancelled, true)
  } finally {
    clearTimeout(timer)
    clearTimeout(abortTimer)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
})

test("streaming request-body abort settles and cancels a hanging source", async () => {
  const ctrl = new AbortController()
  let cancelled = false
  const body = new ReadableStream({ pull() {}, cancel() { cancelled = true } })
  const relay = createRelay({ fetchImpl: async () => new Response("{}"), getAuth: () => ({ key: "synthetic-key" }), keyOf: a => a.key, userAgent: "audit" })
  const pending = relay("https://openminds.one/v1/responses", { method: "POST", body, signal: ctrl.signal })
  setTimeout(() => ctrl.abort(), 20)
  const response = await pending
  assert.equal(response.status, 499)
  assert.equal(cancelled, true)
})