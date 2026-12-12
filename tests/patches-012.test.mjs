// 0.1.2 收尾补丁的回归锁：字节级护栏、调用方取消传播、额度缓存窗口与瞬态文案、
// Responses 空 output 回填。每条都对应一个「以前会静默出错」的真实路径。
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const src = (p) => new URL(`../src/${p}`, import.meta.url)
const { createSSEParser, SSECarryTooLarge } = await import(src("sse.mjs"))
const { createResponsesAggregator } = await import(src("responses.mjs"))
const { createCatalogReader } = await import(src("catalog.mjs"))
const { readUsage } = await import(src("usage.mjs"))

// ---------- SSE carry：按 UTF-8 字节算，不是按字符 ----------

test("SSE carry：1.4M 中文（>4MiB 字节但 <4MiB 字符）必须被 413 拦住", () => {
  const parser = createSSEParser()
  const huge = "测".repeat(1_400_000) // 4,200,000 字节 / 1,400,000 字
  assert.ok(huge.length < 4 * 1024 * 1024, "前提：字符数小于 4MiB")
  assert.ok(Buffer.byteLength(huge, "utf8") > 4 * 1024 * 1024, "前提：字节数大于 4MiB")
  assert.throws(
    () => parser.push(`data: ${huge}`), // 没有 \n\n，永不终止 → 全部进 carry
    (err) => {
      assert.ok(err instanceof SSECarryTooLarge, `应抛 SSECarryTooLarge，实际 ${err?.name}`)
      assert.equal(err.status, 413)
      assert.equal(err.code, "sse_carry_too_large")
      return true
    }
  )
})

test("SSE carry：纯 ASCII 未超 1MiB 仍照常解析（护栏不误伤正常大事件）", () => {
  const parser = createSSEParser()
  const big = "a".repeat(900_000)
  const events = parser.push(`data: {"t":"${big}"}\n\n`)
  assert.equal(events.length, 1)
  assert.equal(events[0].json.t.length, 900_000)
})

// ---------- Responses：completed 缺 output 时不能把回答丢掉 ----------

function feed(agg, frames) {
  for (const f of frames) agg.push({ json: f })
}

test("Responses 聚合：completed 带完整 output 时以它为准（权威路径）", () => {
  const agg = createResponsesAggregator()
  const full = { id: "r1", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "来自completed" }] }], usage: { input_tokens: 3 } }
  feed(agg, [
    { type: "response.created", response: { id: "r1", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m0", content: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "来自delta" },
    { type: "response.completed", response: full },
  ])
  assert.equal(agg.result(), full, "completed 已是完整对象，不要二次拼装")
})

test("Responses 聚合：completed 只回 usage/status（output:[]）时用 delta 回填，不能返回空回答", () => {
  const agg = createResponsesAggregator()
  feed(agg, [
    { type: "response.created", response: { id: "r2", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m0", content: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "AB" },
    { type: "response.completed", response: { id: "r2", status: "completed", output: [], usage: { input_tokens: 9, output_tokens: 4 } } },
  ])
  const out = agg.result()
  const text = (out.output ?? []).flatMap((o) => o.content ?? []).map((c) => c.text ?? "").join("")
  assert.equal(text, "AB", "delta 累积的正文必须回填进 output")
  assert.equal(out.id, "r2")
  assert.deepEqual(out.usage, { input_tokens: 9, output_tokens: 4 })
  assert.equal(out.status, "completed")
})

test("Responses 聚合：completed 无 output 且没有任何 delta 时原样返回 completed", () => {
  const agg = createResponsesAggregator()
  const done = { id: "r3", status: "completed", usage: { input_tokens: 1 } }
  feed(agg, [{ type: "response.completed", response: done }])
  assert.equal(agg.result(), done)
})

test("Responses 聚合：completed 缺 output 字段（不是 []）也回填", () => {
  const agg = createResponsesAggregator()
  feed(agg, [
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m0", content: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "x" },
    { type: "response.completed", response: { id: "r4", status: "completed" } },
  ])
  const text = (agg.result().output ?? []).flatMap((o) => o.content ?? []).map((c) => c.text ?? "").join("")
  assert.equal(text, "x")
})

// ---------- 目录：调用方 signal 必须真的传到 fetch ----------

test("catalog：调用方 abort 后立刻放弃目录请求，不占 15s 超时", async () => {
  let sawAbort = false
  const reader = createCatalogReader({
    fetchImpl: async (url, init) => {
      return new Promise((_, reject) => {
        const onAbort = () => {
          sawAbort = true
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        }
        if (init?.signal?.aborted) return onAbort()
        init?.signal?.addEventListener("abort", onAbort, { once: true })
      })
    },
    getKey: () => "sk-x",
    userAgent: "test",
  })
  const ctrl = new AbortController()
  const started = Date.now()
  const p = reader.read("sk-key-A", { signal: ctrl.signal })
  setTimeout(() => ctrl.abort(), 10)
  const models = await p
  const ms = Date.now() - started
  assert.ok(sawAbort, "fetch 必须收到 abort")
  assert.ok(ms < 2000, `取消应立即返回，实际 ${ms}ms`)
  assert.ok(Object.keys(models).length >= 1, "取消也要给兜底模型表，不能抛给宿主")
})

test("catalog：成功的目录结果按 10 分钟 TTL 缓存（不重复打站点）", async () => {
  let hits = 0
  const reader = createCatalogReader({
    fetchImpl: async () => {
      hits += 1
      return Response.json({ data: [{ id: "gpt-6.1-sol" }, { id: "gpt-6-astra" }] })
    },
    getKey: () => "sk-x",
    userAgent: "test",
  })
  await reader.read("sk-key-B")
  await reader.read("sk-key-B")
  await reader.read("sk-key-B")
  assert.equal(hits, 1, "同一 key 连续读取只打一次站点")
})

test("catalog：不同账号的 key 不共享缓存（跨账号串号是硬故障）", async () => {
  let hits = 0
  const reader = createCatalogReader({
    fetchImpl: async () => {
      hits += 1
      return Response.json({ data: [{ id: "gpt-6.1-sol" }] })
    },
    getKey: () => "sk-x",
    userAgent: "test",
  })
  await reader.read("sk-key-C1")
  await reader.read("sk-key-C2")
  assert.equal(hits, 2, "按凭据身份隔离缓存")
})

// ---------- 额度：TTL 与瞬态文案 ----------

function usageCache() {
  return new Map()
}

test("usage：成功结果 60s 内复用，不再打站点", async () => {
  let hits = 0
  const cache = usageCache()
  const fetchImpl = async () => {
    hits += 1
    return Response.json({ balance: 12.5 })
  }
  await readUsage({ fetchImpl, key: "sk-1", userAgent: "t", cache })
  await readUsage({ fetchImpl, key: "sk-1", userAgent: "t", cache })
  assert.equal(hits, 1)
})

test("usage：失败只缓存 5s（避免一次抖动把额度卡片钉死）", async () => {
  const src = readFileSync(new URL("../src/usage.mjs", import.meta.url), "utf8")
  assert.match(src, /const OK_TTL_MS = 60_000/)
  assert.match(src, /const FAIL_TTL_MS = 5_000/)
})

test("usage：429 带 retry-after 时文案里给出等待时间，且不标账号失效", async () => {
  const res = await readUsage({
    fetchImpl: async () => new Response('{"error":{"code":"rate_limit_error","message":"slow down"}}', { status: 429, headers: { "content-type": "application/json", "retry-after": "7" } }),
    key: "sk-2",
    userAgent: "t",
    cache: usageCache(),
  })
  assert.equal(res.signIn, "kept", "限流不是账号失效")
  assert.match(res.error ?? "", /7s 后可重试/)
  assert.deepEqual(res.windows, [])
})

test("usage：404 unsupported_endpoint 只说清事实，不标 expired", async () => {
  const res = await readUsage({
    fetchImpl: async () => Response.json({ error: { code: "unsupported_endpoint", message: "This service only supports Codex CLI, Claude Code and Gemini CLI." } }, { status: 404 }),
    key: "sk-3",
    userAgent: "t",
    cache: usageCache(),
  })
  assert.equal(res.signIn, "kept")
  assert.match(res.error ?? "", /Codex CLI/)
})

test("usage：只有 401 + 认证码才标 expired", async () => {
  const res = await readUsage({
    fetchImpl: async () => Response.json({ error: { code: "INVALID_API_KEY", message: "bad key" } }, { status: 401 }),
    key: "sk-4",
    userAgent: "t",
    cache: usageCache(),
  })
  assert.equal(res.signIn, "expired")
})
