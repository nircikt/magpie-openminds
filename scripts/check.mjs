#!/usr/bin/env node
// 交付自检：manifest / 图标 / 单一导出 / 契约字段 / U+FFFD 与本机路径
// 全部动态 import 真实源码，不重抄表达式。
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))

let failed = 0
function ok(cond, label) {
  if (cond) console.log(`  ✓ ${label}`)
  else {
    failed += 1
    console.error(`  ✗ ${label}`)
  }
}

console.log("== manifest ==")
ok(pkg.type === "module", "type: module")
ok(pkg.main === "./index.mjs" && pkg.exports === "./index.mjs", "main/exports 指向 index.mjs")
ok(pkg.engines?.node === ">=20", "engines.node >=20")
ok(pkg.magpie?.name === "OpenMinds", "magpie.name = OpenMinds")
ok(pkg.magpie?.providers?.openminds?.id === "openminds", "provider id = openminds")
ok(/\+xml;base64,[A-Za-z0-9+/=]+$/.test(pkg.magpie?.icon ?? ""), "图标是合法 data: SVG")
ok(!/localhost|127\.0\.0\.1/.test(JSON.stringify(pkg)), "manifest 无本机地址")

console.log("== 入口契约 ==")
const mod = await import(pathToFileURL(path.join(root, "index.mjs")).href)
const factories = Object.values(mod).filter((v) => typeof v === "function")
ok(factories.length === 1, "恰好 1 个插件工厂导出")
const plugin = await mod.OpenMindsPlugin()
ok(typeof plugin.config === "function", "config 存在")
ok(typeof plugin.auth?.loader === "function", "auth.loader 存在")
ok(plugin.auth.provider === "openminds", "auth.provider = openminds")
ok(plugin.auth.methods?.[0]?.type === "api", "api key 登录")
ok(plugin.auth.refresh === undefined, "静态 key 不声明 refresh")
ok(typeof plugin.provider?.models === "function", "provider.models 存在")
ok(plugin.provider.id === "openminds", "provider.id = openminds")
ok(typeof plugin.auth.usage === "function", "usage 存在")
ok(plugin._internal?.PROVIDER === "openminds", "_internal.PROVIDER")

console.log("== 模型形状 ==")
const staticModels = plugin._internal.modelsForConfig()
const dynamicModels = plugin._internal.modelsForProvider()
ok(Object.keys(staticModels).length >= 2, `静态模型 ${Object.keys(staticModels).length} 个`)
ok(Object.keys(dynamicModels).length >= 2, `动态模型 ${Object.keys(dynamicModels).length} 个`)
const MOD = ["text", "image", "audio", "video", "pdf"]
let shapeOk = true
for (const m of Object.values(dynamicModels)) {
  for (const k of MOD) {
    if (typeof m.capabilities?.input?.[k] !== "boolean" || typeof m.capabilities?.output?.[k] !== "boolean") shapeOk = false
  }
  if (!m.api?.id || m.api?.url !== "https://openminds.one/v1") shapeOk = false
  if (typeof m.toolcall !== "boolean" || "tool_call" in m) shapeOk = false
}
ok(shapeOk, "五类布尔 + api.id + 动态 toolcall 形状正确")
ok(Object.values(staticModels).every((m) => typeof m.tool_call === "boolean" && !("toolcall" in m)), "静态 tool_call 形状正确")

console.log("== 源码编码 ==")
const { readdir } = await import("node:fs/promises")
async function walk(dir) {
  const out = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...await walk(p))
    else if (/\.(mjs|js|json|md|yml|yaml)$/.test(e.name)) out.push(path.relative(root, p).replace(/\\/g, "/"))
  }
  return out
}
const files = [
  ...await walk(path.join(root, "src")),
  ...await walk(path.join(root, "tests")),
  ...await walk(path.join(root, "scripts")),
  "index.mjs", "package.json", "README.md", "CHANGELOG.md",
  ...(await readdir(path.join(root, ".github/workflows"), { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isFile()).map((e) => `.github/workflows/${e.name}`),
]
let clean = true
for (const f of files) {
  const text = readFileSync(path.join(root, f), "utf8")
  if (text.includes("\uFFFD") || /[CDE]:\\Users\\/.test(text) || /D:\\DSH/.test(text)) {
    console.error(`    污点在 ${f}`)
    clean = false
  }
}
// 扫描面比「JS 文件」宽：src/tests/scripts + 入口 + package.json + README + workflows（含 md/yml/json）
ok(clean, `全部 ${files.length} 个文件（js/mjs/json/md/yml）无 U+FFFD / 本机绝对路径`)

console.log(failed === 0 ? "\nALL CHECKS PASSED" : `\n${failed} CHECK(S) FAILED`)
process.exit(failed === 0 ? 0 : 1)
