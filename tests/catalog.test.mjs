import test from "node:test"
import assert from "node:assert/strict"
import { createCatalogReader } from "../src/catalog.mjs"

function readerWith(handler) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  const catalog = createCatalogReader({ fetchImpl, getKey: (a) => a?.key ?? "", userAgent: "t" })
  return { catalog, calls }
}

const live = (ids, extra = {}) =>
  new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200, headers: { "content-type": "application/json" }, ...extra })

test("动态目录：claude 走 anthropic 协议，gpt 走 responses 协议", async () => {
  const { catalog } = readerWith(() => live(["claude-sonnet-4-5", "gpt-6.1-sol", "codex-mini"]))
  const models = await catalog.read("sk-1")
  assert.equal(models["claude-sonnet-4-5"].api.npm, "@ai-sdk/anthropic")
  assert.equal(models["gpt-6.1-sol"].api.npm, "@ai-sdk/openai")
  assert.equal(models["codex-mini"].api.npm, "@ai-sdk/openai")
  assert.equal(models["claude-sonnet-4-5"].api.url, "https://openminds.one/v1")
  assert.equal(models["claude-sonnet-4-5"].api.id, "claude-sonnet-4-5")
})

test("动态条目：capabilities 五类布尔齐全 + 顶层 toolcall（动态形态）", async () => {
  const { catalog } = readerWith(() => live(["claude-opus-4-5"]))
  const m = (await catalog.read("sk-2"))["claude-opus-4-5"]
  for (const k of ["text", "image", "audio", "video", "pdf"]) {
    assert.equal(typeof m.capabilities.input[k], "boolean", `input.${k}`)
    assert.equal(typeof m.capabilities.output[k], "boolean", `output.${k}`)
  }
  assert.equal(typeof m.capabilities.toolcall, "boolean")
  assert.equal(m.toolcall, true)
  assert.equal(m.tool_call, undefined)
  assert.ok(m.limit.context > 0)
})

test("空目录 / 请求失败 → 静态兜底，且短 TTL 内不重复打上游", async () => {
  let n = 0
  const { catalog } = readerWith(() => {
    n += 1
    return new Response(JSON.stringify({ data: [] }), { status: 200 })
  })
  const first = await catalog.read("sk-3")
  assert.ok(Object.keys(first).length > 0)
  await catalog.read("sk-3")
  assert.equal(n, 1, "失败后 30s 内应命中失败缓存")
})

test("并发读同一密钥只打一次上游（inflight 去重）", async () => {
  let n = 0
  let resolveFetch
  const gate = new Promise((r) => {
    resolveFetch = r
  })
  const { catalog } = readerWith(async () => {
    n += 1
    await gate
    return live(["claude-haiku-4-5"])
  })
  const a = catalog.read("sk-4")
  const b = catalog.read("sk-4")
  resolveFetch()
  const [ma, mb] = await Promise.all([a, b])
  assert.equal(n, 1)
  assert.deepEqual(Object.keys(ma), Object.keys(mb))
})

test("不同密钥各自缓存（身份隔离）", async () => {
  let n = 0
  const { catalog } = readerWith(() => {
    n += 1
    return live(["claude-sonnet-4-5"])
  })
  await catalog.read("sk-a")
  await catalog.read("sk-b")
  assert.equal(n, 2)
})

test("没有密钥时直接静态兜底，不发请求", async () => {
  let n = 0
  const { catalog } = readerWith(() => {
    n += 1
    return live([])
  })
  const models = await catalog.read("")
  assert.ok(Object.keys(models).length > 0)
  assert.equal(n, 0)
})

test("上游返回字符串数组也能吃（兼容字符串 id）", async () => {
  const { catalog } = readerWith(() => new Response(JSON.stringify({ data: ["claude-sonnet-4-5"] }), { status: 200 }))
  const models = await catalog.read("sk-5")
  assert.ok(models["claude-sonnet-4-5"])
})
