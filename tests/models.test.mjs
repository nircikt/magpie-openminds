// 模型形状门禁：静态(config) 与动态(provider.models) 两份条目必须同源、字段合法、不编能力。
import test from "node:test"
import assert from "node:assert/strict"

const { MODEL_DEFS, modelEntry, modelsForConfig, modelsForProvider, sdkFor, FLOOR, SDK_ANTHROPIC, SDK_RESPONSES, TEXT_ONLY } = await import(
  "../src/provider.mjs"
)

const FIVE = ["text", "image", "audio", "video", "pdf"]

test("静态与动态条目一一对应，id/api.id 一致", () => {
  const cfg = modelsForConfig()
  const dyn = modelsForProvider()
  assert.deepEqual(Object.keys(cfg).sort(), MODEL_DEFS.map((d) => d.id).sort())
  assert.deepEqual(Object.keys(dyn).sort(), MODEL_DEFS.map((d) => d.id).sort())
  for (const id of Object.keys(cfg)) {
    assert.equal(cfg[id].id, id)
    assert.equal(dyn[id].id, id)
    assert.equal(cfg[id].api.id, id)
    assert.equal(dyn[id].api.id, id)
    assert.equal(cfg[id].api.url, "https://openminds.one/v1")
  }
})

test("五类能力布尔齐全，且只对站点支持的 text(image) 声明 true", () => {
  for (const [id, m] of Object.entries(modelsForProvider())) {
    for (const kind of FIVE) assert.equal(typeof m.capabilities.input[kind], "boolean", `${id}.input.${kind}`)
    for (const kind of FIVE) assert.equal(typeof m.capabilities.output[kind], "boolean", `${id}.output.${kind}`)
    assert.equal(m.capabilities.input.text, true)
    assert.equal(m.capabilities.output.text, true)
    assert.equal(m.capabilities.output.image, false, "站点没有图像输出")
    assert.equal(m.capabilities.input.audio, false)
    assert.equal(m.capabilities.input.video, false)
    assert.equal(m.capabilities.input.pdf, false)
    assert.deepEqual(m.modalities.output, ["text"])
  }
})

test("工具字段位置：静态 tool_call、动态 toolcall，capabilities 内恒为 toolcall", () => {
  for (const m of Object.values(modelsForConfig())) {
    assert.equal(typeof m.tool_call, "boolean")
    assert.equal(m.toolcall, undefined)
  }
  for (const m of Object.values(modelsForProvider())) {
    assert.equal(typeof m.toolcall, "boolean")
    assert.equal(m.tool_call, undefined)
  }
})

test("limit 必须是正整数，且不低于保守下限之外不编大值", () => {
  for (const [id, m] of Object.entries(modelsForProvider())) {
    assert.ok(Number.isInteger(m.limit.context) && m.limit.context > 0, `${id}.context`)
    assert.ok(Number.isInteger(m.limit.output) && m.limit.output > 0, `${id}.output`)
    assert.ok(m.limit.output <= m.limit.context, `${id}: output 不能大于 context`)
  }
})

test("cost 只在 free 或有声明时出现，绝不写 undefined 键", () => {
  for (const m of Object.values(modelsForProvider())) {
    assert.ok(!("cost" in m) || typeof m.cost === "object")
    assert.equal(Object.values(m).includes(undefined), false)
  }
  const paid = modelEntry({ id: "x-paid", name: "x" })
  assert.equal("cost" in paid, false)
  const free = modelEntry({ id: "x-free", name: "x", free: true })
  assert.deepEqual(free.cost, { input: 0, output: 0 })
})

test("sdkFor：gpt/codex/oN 走 Responses，其余走 Anthropic", () => {
  assert.equal(sdkFor("gpt-6.1-sol"), SDK_RESPONSES)
  assert.equal(sdkFor("codex-mini"), SDK_RESPONSES)
  assert.equal(sdkFor("o3-mini"), SDK_RESPONSES)
  assert.equal(sdkFor("claude-sonnet-4-5"), SDK_ANTHROPIC)
  assert.equal(sdkFor("gemini-2.5-pro"), SDK_ANTHROPIC)
  assert.equal(sdkFor(undefined), SDK_ANTHROPIC)
})

test("FLOOR 兜底：没给 context/output 的模型用下限，不抛", () => {
  const m = modelEntry({ id: "unknown-x" })
  assert.equal(m.limit.context, FLOOR.context)
  assert.equal(m.limit.output, FLOOR.output)
  assert.equal(m.name, "unknown-x")
  assert.equal(m.api.npm, SDK_ANTHROPIC)
})

test("OPENMINDS_CONTEXT / OPENMINDS_OUTPUT 可覆盖上限（新进程内生效）", async () => {
  const { execFileSync } = await import("node:child_process")
  // 直接用 URL.href（已经是 file:// 形式），避免 Windows 上裸盘符路径被 ESM loader 拒绝
  const entry = new URL("../src/provider.mjs", import.meta.url).href
  const script = `import(${JSON.stringify(entry)}).then(m=>{const x=m.modelsForProvider()["gpt-6.1-sol"];console.log(JSON.stringify({c:x.limit.context,o:x.limit.output,floor:m.FLOOR}))})`
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, OPENMINDS_CONTEXT: "1000000", OPENMINDS_OUTPUT: "64000" },
  })
  const got = JSON.parse(out.trim())
  assert.equal(got.c, 1000000)
  assert.equal(got.o, 64000)
  assert.deepEqual(got.floor, { context: 1000000, output: 64000 })
})

test("非法覆盖值被忽略（0 / NaN / 负数不生效）", async () => {
  const { execFileSync } = await import("node:child_process")
  // 直接用 URL.href（已经是 file:// 形式），避免 Windows 上裸盘符路径被 ESM loader 拒绝
  const entry = new URL("../src/provider.mjs", import.meta.url).href
  const script = `import(${JSON.stringify(entry)}).then(m=>console.log(JSON.stringify(m.modelsForProvider()["gpt-6.1-sol"].limit)))`
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, OPENMINDS_CONTEXT: "0", OPENMINDS_OUTPUT: "not-a-number" },
  })
  assert.deepEqual(JSON.parse(out.trim()), { context: 200000, output: 32000 })
})

test("TEXT_ONLY 只开 text，其它为 false（避免 models.dev 投票误判）", () => {
  assert.equal(TEXT_ONLY.text, true)
  for (const k of ["image", "audio", "video", "pdf"]) assert.equal(TEXT_ONLY[k], false)
})
