// 交付自检门禁：把 dsh-plugin-dev §8 的结构/契约硬要求做成可执行断言。
// 与 scripts/check.mjs 分工：check.mjs 扫源码编码与绝对路径，这里断言「插件装配面」的形状。
// 形状全部按 skills/dsh-plugin-dev/references/contract.md 对齐：
//   · 每个导出的函数都被当插件 → 具名导出 OpenMindsPlugin，无 default
//   · config 是 async (cfg)=>void，只补缺（??=）
//   · auth.methods 是数组，API key 条目 {type:"api",label,placeholder,validate?}
//   · provider.models 无凭据时回静态兜底并打 Symbol.for("magpie.fellBack")
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const root = new URL("../", import.meta.url)
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"))
const mod = await import(new URL("index.mjs", root).href)
const factory = mod.OpenMindsPlugin
const { PROVIDER, PROVIDER_NAME, BASE, MODEL_DEFS, FLOOR, ICON } = await import(new URL("src/provider.mjs", root).href)

test("模块只有一个可调用插件导出（其余辅助靠 _internal，不被当成第二个 provider）", () => {
  const fns = Object.entries(mod)
    .filter(([, v]) => typeof v === "function")
    .map(([k]) => k)
  assert.deepEqual(fns, ["OpenMindsPlugin"])
  assert.equal(mod.default, undefined, "不要 default 导出，否则同 id 后加载者胜出会互相覆盖")
})

test("package.json 的 magpie 元数据齐全且与代码常量一致", () => {
  assert.equal(pkg.type, "module")
  assert.equal(pkg.magpie.name, PROVIDER_NAME)
  assert.equal(pkg.magpie.icon, ICON)
  assert.ok(Number.isInteger(pkg.magpie.maxConcurrency) && pkg.magpie.maxConcurrency >= 1)
  const prov = pkg.magpie.providers?.[PROVIDER]
  assert.ok(prov, "magpie.providers 必须按 id 登记")
  assert.equal(prov.id, PROVIDER)
  assert.equal(prov.name, PROVIDER_NAME)
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
})

test("工厂只返回 provider 面，不注册 MCP 工具",  async () => {
  assert.equal(typeof factory, "function")
  const plugin = await factory({})
  assert.deepEqual(Object.keys(plugin).sort(), ["_internal", "auth", "provider", "config"].sort())
  assert.equal(plugin.tool, undefined, "领取/兑换只走供应商面板与宿主签到，不进入 MCP 工具列表")
  assert.equal(typeof plugin.config, "function")
})

test("config(cfg) 只补缺：未登录也写静态模型（卡片不显示 0 models），null 不炸宿主", async () => {
  const plugin = await factory({})
  const cfg = {}
  await plugin.config(cfg)
  const p = cfg.provider[PROVIDER]
  assert.ok(p, "必须写 cfg.provider[PROVIDER]")
  assert.equal(p.api, BASE)
  assert.equal(p.name, PROVIDER_NAME)
  assert.ok(Object.keys(p.models).length >= 1)

  // 已存在的值不被覆盖（??= 语义）
  const keep = { provider: { [PROVIDER]: { name: "user 自定义", models: { x: { id: "x" } } } } }
  await plugin.config(keep)
  assert.equal(keep.provider[PROVIDER].name, "user 自定义")

  // 宿主异常态：null / 非对象 / 空参都不许抛
  await assert.doesNotReject(() => plugin.config(null))
  await assert.doesNotReject(() => plugin.config(undefined))
  await assert.doesNotReject(() => plugin.config("oops"))
})

test("auth：provider/icon/maxConcurrency 齐全，methods 是数组且含 API key 条目", async () => {
  const plugin = await factory({})
  const auth = plugin.auth
  assert.equal(auth.provider, PROVIDER)
  assert.equal(auth.icon, ICON)
  assert.ok(Number.isInteger(auth.maxConcurrency) && auth.maxConcurrency >= 1)
  assert.ok(Array.isArray(auth.methods) && auth.methods.length >= 1, "methods 必须是数组")
  const api = auth.methods.find((m) => m.type === "api")
  assert.ok(api, "要有 API key 方法")
  assert.equal(typeof api.label, "string")
  assert.equal(typeof api.placeholder, "string")
  // validate 返回「错误文案 or undefined/空」，不是 boolean
  assert.equal(typeof api.validate("sk-1234567890"), "undefined")
  assert.ok(String(api.validate("") ?? "").length > 0, "空 key 必须给错误文案")
  assert.ok(String(api.validate("sk-") ?? "").length > 0, "太短的 key 必须给错误文案")
  // 用户整段粘 "Bearer sk-…" 也要认
  assert.equal(typeof api.validate("Bearer sk-1234567890"), "undefined")
})

test("loader 拿不到 getAuth 时给显式 401 而不是抛裸 TypeError", async () => {
  const plugin = await factory({})
  const loaded = await plugin.auth.loader(undefined)
  assert.equal(typeof loaded, "object")
  assert.equal(typeof loaded.fetch, "function")
  assert.equal(loaded.baseURL, BASE)
  const res = await loaded.fetch(`${BASE}/responses`, { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
  const body = await res.json()
  assert.equal(body.error.code, "sign_in_required")
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("provider.models 无凭据时回静态兜底并打 fellBack 标记", async () => {
  const plugin = await factory({})
  const models = await plugin.provider.models({}, { auth: null })
  assert.deepEqual(Object.keys(models).sort(), MODEL_DEFS.map((d) => d.id).sort())
  assert.equal(models[Symbol.for("magpie.fellBack")], true, "标记挂在模型表对象上（与 catalog.mjs withFellBack 一致）")
  assert.equal(Object.prototype.propertyIsEnumerable.call(models, Symbol.for("magpie.fellBack")), false, "标记必须不可枚举")
})

test("provider.models 接受 ctx.signal（宿主切页立刻放弃目录请求）", async () => {
  const plugin = await factory({})
  const ctrl = new AbortController()
  ctrl.abort()
  // 已取消的 signal 不能把目录调用变成未捕获异常：要么给兜底，要么按 fallback 返回
  const models = await plugin.provider.models({}, { auth: { key: "sk-fake-for-abort" }, signal: ctrl.signal })
  assert.ok(Object.keys(models).length >= 1)
})

test("_internal 只暴露纯函数/常量，不含凭据字段", async () => {
  const plugin = await factory({})
  const internal = plugin._internal
  for (const k of ["PROVIDER", "BASE", "VERSION", "keyOf", "modelEntry"]) {
    assert.ok(k in internal, `_internal.${k}`)
  }
  for (const [k, v] of Object.entries(internal)) {
    assert.notEqual(v, undefined, `_internal.${k} 不应是 undefined`)
    assert.ok(!/secret|password|token/i.test(k), `_internal 不应暴露 ${k}`)
  }
})

test("keyOf 吃掉各种凭据形状，取不到时给空串（falsy，不返回半截值）", async () => {
  const { keyOf } = (await factory({}))._internal
  assert.equal(keyOf({ type: "api", key: " sk-abc " }), "sk-abc")
  assert.equal(keyOf({ key: "Bearer sk-abc" }), "sk-abc")
  assert.equal(keyOf({ access: "sk-xyz" }), "sk-xyz")
  assert.equal(keyOf({ apiKey: "sk-api" }), "sk-api")
  for (const bad of [null, undefined, {}, { key: "   " }, 42]) {
    assert.ok(!keyOf(bad), `keyOf(${JSON.stringify(bad)}) 应为 falsy`)
  }
})

test("session crypto 的 Windows/POSIX 存储分支用注入 runner 跨平台验证（非系统 DPAPI 集成）", async () => {
  const { protectSessionText, unprotectSessionText } = await import(new URL("src/session-crypto.mjs", root).href)
  const input = JSON.stringify({ text: "测试é😀".repeat(20000), email: "fixture@example.invalid" })
  const calls = []
  const runner = async (operation, text, signal) => {
    assert.notEqual(signal?.aborted, true)
    calls.push(operation)
    if (operation === "Protect") return Buffer.from(text, "utf8").toString("base64")
    assert.equal(operation, "Unprotect")
    return Buffer.from(text, "base64").toString("utf8")
  }
  for (const platform of ["win32", "linux", "darwin"]) {
    calls.length = 0
    const stored = await protectSessionText(input, { platform, runner })
    if (platform === "win32") {
      assert.notEqual(stored, input)
      assert.deepEqual(calls, ["Protect"])
    } else {
      assert.equal(stored, input)
      assert.deepEqual(calls, [])
    }
    assert.equal(await unprotectSessionText(platform === "win32" ? `dpapi:v1:${stored}` : stored, { platform, runner }), input)
    assert.deepEqual(calls, platform === "win32" ? ["Protect", "Unprotect"] : [])
  }
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(protectSessionText(input, { platform: "win32", runner, signal: controller.signal }), { name: "AbortError" })
  await assert.rejects(unprotectSessionText(`dpapi:v1:${input}`, { platform: "win32", runner, signal: controller.signal }), { name: "AbortError" })
  assert.deepEqual(calls, [])
})

test("版本常量与 package.json 一致（防发布漂移）", async () => {
  const { VERSION } = (await factory({}))._internal
  assert.equal(VERSION, pkg.version)
})

test("源码不带 U+FFFD 与本机绝对路径（与 scripts/check.mjs 同口径的最小集）", () => {
  const files = ["index.mjs", "package.json", "README.md", "src/provider.mjs", "src/relay.mjs", "src/errors.mjs", "src/sse.mjs", "src/catalog.mjs", "src/usage.mjs"]
  for (const f of files) {
    const text = readFileSync(new URL(f, root), "utf8")
    assert.ok(!text.includes("\uFFFD"), `${f} 含 U+FFFD`)
    assert.ok(!/[A-Za-z]:\\\\?(DSH|Users)/.test(text), `${f} 含本机绝对路径`)
  }
})

test("FLOOR 与静态模型上限自洽（下限不被抬到静态声明之上）", () => {
  for (const d of MODEL_DEFS) {
    assert.ok(FLOOR.context <= d.context, `${d.id}: FLOOR.context 高于静态声明`)
    assert.ok(FLOOR.output <= d.output, `${d.id}: FLOOR.output 高于静态声明`)
  }
})
