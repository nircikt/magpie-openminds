import test from "node:test"
import assert from "node:assert/strict"
import { OpenMindsPlugin } from "../index.mjs"
import { PROVIDER, BASE, MODEL_DEFS, sdkFor, modelsForConfig, modelsForProvider } from "../src/provider.mjs"

test("入口恰好导出一个插件工厂（多导出会被宿主当第二个插件）", async () => {
  const mod = await import("../index.mjs")
  const factories = Object.values(mod).filter((v) => typeof v === "function")
  assert.equal(factories.length, 1)
  assert.equal(typeof OpenMindsPlugin, "function")
})

test("config()：未登录也写静态模型，且用 ??= 不覆盖用户设置", async () => {
  const p = await OpenMindsPlugin()
  const cfg = {}
  await p.config(cfg)
  assert.ok(Object.keys(cfg.provider[PROVIDER].models).length >= 2)
  assert.equal(cfg.provider[PROVIDER].api, BASE)
  const custom = { provider: { [PROVIDER]: { name: "Custom", models: { x: {} } } } }
  await p.config(custom)
  assert.equal(custom.provider[PROVIDER].name, "Custom")
  assert.deepEqual(Object.keys(custom.provider[PROVIDER].models), ["x"])
  await p.config(null) // 宿主异常态给 null 不应抛
})

test("config 静态用 tool_call，provider.models 动态用 toolcall", async () => {
  const stat = modelsForConfig()[MODEL_DEFS[0].id]
  const dyn = modelsForProvider()[MODEL_DEFS[0].id]
  assert.equal(typeof stat.tool_call, "boolean")
  assert.equal(stat.toolcall, undefined)
  assert.equal(typeof dyn.toolcall, "boolean")
  assert.equal(dyn.tool_call, undefined)
})

test("capabilities 五类布尔齐全（不写 {text:true} 假表态）", () => {
  for (const m of Object.values(modelsForProvider())) {
    for (const k of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof m.capabilities.input[k], "boolean", `input.${k}`)
      assert.equal(typeof m.capabilities.output[k], "boolean", `output.${k}`)
    }
    assert.equal(m.api.url, BASE)
  }
})

test("协议按模型族分叉：claude→messages，gpt/codex/o→responses", () => {
  assert.equal(sdkFor("claude-sonnet-4-5"), "@ai-sdk/anthropic")
  assert.equal(sdkFor("gpt-6.1-sol"), "@ai-sdk/openai")
  assert.equal(sdkFor("codex-mini"), "@ai-sdk/openai")
  assert.equal(sdkFor("o3"), "@ai-sdk/openai")
})

test("loader：未登录 / 无 getAuth → 401 + X-Magpie-Sign-In: expired", async () => {
  const p = await OpenMindsPlugin()
  for (const getAuth of [undefined, async () => null, async () => ({ key: "" })]) {
    const loader = await p.auth.loader(getAuth)
    const res = await loader.fetch(`${BASE}/messages`, { method: "POST", body: "{}" })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  }
})

test("loader：带 key 返回 relay.fetch，Bearer 样式 key 被归一", async () => {
  const p = await OpenMindsPlugin()
  const loader = await p.auth.loader(async () => ({ type: "api", key: " Bearer sk-openminds " }))
  assert.equal(typeof loader.fetch, "function")
  assert.equal(p._internal.keyOf({ key: " Bearer sk-openminds " }), "sk-openminds")
  assert.equal(p._internal.keyOf(null), "")
})

test("auth 未声明 refresh（静态 key 不做伪续期，宿主会写坏账号）", async () => {
  const p = await OpenMindsPlugin()
  assert.equal(p.auth.refresh, undefined)
  assert.equal(p.auth.methods.length, 2)
  assert.equal(p.auth.methods[0].type, "api")
  assert.equal(p.auth.methods[1].type, "oauth")
})

test("auth.methods 含浏览器导入登录（type=oauth）：authorize 即时返回 auto 流程，不联网不抛错", async () => {
  const p = await OpenMindsPlugin()
  const oauth = p.auth.methods.find((m) => m.type === "oauth")
  assert.ok(oauth, "账号/登录区必须有浏览器导入登录选项")
  assert.match(oauth.label, /导入浏览器/)
  const initKey = Object.keys(oauth).find((k) => typeof oauth[k] === "function")
  assert.ok(initKey, "oauth 方式自带即时 init 函数")
  const flow = await oauth[initKey]()
  assert.equal(flow.method, "auto")
  assert.equal(typeof flow.callback, "function")
  assert.match(flow.instructions, /openminds\.one/)
})

test("oauth callback：导入成功保留 Key 并带 access/sessionSource=browser；失败回 type=failed 不抛", async () => {
  const session = { token: "jwt-oauth-test", refresh: "refresh-oauth", expiresAt: 1797354204921, uid: "88", email: "u@example.invalid" }
  const okPlugin = await OpenMindsPlugin({ magpie: { account: () => "openminds" } }, {
    getAuth: async () => ({ type: "api", key: "sk-oauth-test", metadata: { email: "u@example.invalid" } }),
    ui: false,
    importBrowser: async () => session,
  })
  const oauth = okPlugin.auth.methods.find((m) => m.type === "oauth")
  const flow = await oauth.authorize()
  const ok = await flow.callback(undefined, {})
  assert.equal(ok.type, "success")
  assert.equal(ok.key, "sk-oauth-test", "聊天 Key 原样保留")
  assert.equal(ok.access, "jwt-oauth-test", "带回官网会话 access 供宿主保存")
  assert.equal(ok.refresh, "refresh-oauth")
  assert.equal(ok.metadata.sessionSource, "browser")
  assert.equal(ok.metadata.email, "u@example.invalid", "既有 metadata 不丢")
  // 失败：importBrowser 抛 requiresImport → type=failed，友好指引，不抛裸异常
  const badPlugin = await OpenMindsPlugin({ magpie: { account: () => "openminds" } }, {
    getAuth: async () => ({ type: "api", key: "sk-oauth-test" }),
    ui: false,
    importBrowser: async () => { throw Object.assign(new Error("No matching verified browser session"), { requiresImport: true }) },
  })
  const badFlow = await (badPlugin.auth.methods.find((m) => m.type === "oauth")).authorize()
  const bad = await badFlow.callback(undefined, {})
  assert.equal(bad.type, "failed")
  assert.match(bad.error, /登录 openminds\.one/)
})

test("oauth callback：宿主新登录作用域无当前账号时退回磁盘账号，仍能导入（不依赖 resolveAccount 成功）", async () => {
  // 账号桥返回非法 scope → resolveAccount 抛 invalid_account；callback 必须退回磁盘账号继续导入。
  const plugin = await OpenMindsPlugin({ magpie: { account: () => "bad scope!" } }, {
    getAuth: async () => null,
    ui: false,
    importBrowser: async (account) => ({ token: "jwt-fallback", refresh: "", expiresAt: 1797354204921, uid: "88", email: "u@example.invalid", _account: account }),
  })
  const flow = await (plugin.auth.methods.find((m) => m.type === "oauth")).authorize()
  const r = await flow.callback(undefined, {})
  assert.equal(r.type, "success", "无当前账号也要能导入，而不是直接 failed")
  assert.equal(r.access, "jwt-fallback")
  assert.equal(r.metadata.sessionSource, "browser")
})

test("provider.models：未登录回退静态；有 key 时读动态目录", async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-5" }] }), { status: 200 })
  }
  const p = await OpenMindsPlugin({}, { fetch: fetchImpl })
  assert.ok(Object.keys(await p.provider.models({}, {})).length >= 2)
  assert.equal(calls.length, 0)
  const dyn = await p.provider.models({}, { auth: { key: "sk-1" } })
  assert.equal(calls.length, 1)
  assert.ok(dyn["claude-sonnet-4-5"])
})

test("usage：没 key 直接空窗口；带 key 走 /v1/usage", async () => {
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(url)
    return new Response(JSON.stringify({ mode: "quota_limited", quota: { limit: 5, used: 1, remaining: 4, unit: "USD" } }), { status: 200 })
  }
  const p = await OpenMindsPlugin({}, { fetch: fetchImpl })
  assert.deepEqual((await p.auth.usage(async () => null)).windows, [])
  assert.equal(urls.length, 0)
  const out = await p.auth.usage(async () => ({ key: "sk-1" }))
  assert.equal(urls[0], "https://openminds.one/v1/usage")
  assert.equal(out.windows[0].used, 20)
  assert.equal(out.windows[0].amount, 1)
})

test("发行源码无本机路径/真密钥泄漏/U+FFFD（含检查器自身，不含研究数据）", async () => {
  const fs = await import("node:fs/promises")
  const path = await import("node:path")
  const { fileURLToPath } = await import("node:url")
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"))
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, "package.json files must be an explicit release allowlist")
  const findings = []
  async function scan(relative) {
    const absolute = path.join(root, relative)
    const info = await fs.stat(absolute).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error))
    if (!info) return // optional npm metadata (e.g. LICENSE) need not exist in a development tree
    if (info.isDirectory()) {
      for (const e of await fs.readdir(absolute, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name === ".git") continue
        await scan(path.join(relative, e.name))
      }
      return
    }
    if (!info.isFile() || !/\.(m?js|json|md|ya?ml|html|css)$/.test(relative)) return
    const text = await fs.readFile(absolute, "utf8")
    const labels = []
    if (absWindows.test(text)) labels.push("本机绝对路径")
    if (skLike.test(text)) labels.push("疑似凭据")
    if (text.includes("\uFFFD")) labels.push("U+FFFD")
    if (labels.length) findings.push(`${relative.replace(/\\/g, "/")}: ${labels.join("、")}`)
  }
  // Construct scanners without embedding matching literals in the scanner source itself.
  // Match workspace/user paths, not an OS fallback such as %SystemRoot%\\System32.
  const absWindows = new RegExp("[CDE]:" + "\\\\" + "(?:Users|DSH)" + "\\\\")
  const skLike = new RegExp("sk" + "-[A-Za-z0-9_-]{20,}")
  for (const entry of pkg.files) await scan(entry)
  await scan("package.json")
  // Never include source bodies or research/probe contents in assertion diagnostics.
  assert.deepEqual(findings, [], `release source findings: ${findings.join("; ")}`)
})
