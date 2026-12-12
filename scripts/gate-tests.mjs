#!/usr/bin/env node
// 测试门禁：`node --test` 只报结果，不报「有没有跑」——
// 空目录 0 个测试也 exit 0，删掉整份回归文件也照样全绿。
// 这里把「跑了多少条」变成硬门槛：条数低于基线、必需文件缺失都算失败。
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
// 基线：只许涨不许跌（删测试必须同步改这里，评审时看得见）
const MIN_TESTS = 182
const REQUIRED = [
  "tests/anthropic.test.mjs",
  "tests/audit-fixes.test.mjs",
  "tests/behavior.test.mjs",
  "tests/catalog.test.mjs",
  "tests/contract.test.mjs",
  "tests/errors.test.mjs",
  "tests/models.test.mjs",
  "tests/patches-012.test.mjs",
  "tests/redfix.test.mjs",
  "tests/relay.test.mjs",
  "tests/runtime.test.mjs",
  "tests/selfcheck.test.mjs",
  "tests/usage.test.mjs",
]

let failed = 0
for (const f of REQUIRED) {
  if (!existsSync(path.join(root, f))) {
    console.error(`  ✗ 缺少测试文件 ${f}`)
    failed += 1
  }
}
if (failed === 0) console.log(`  ✓ 必需测试文件齐全（${REQUIRED.length} 个）`)

const present = readdirSync(path.join(root, "tests")).filter((n) => n.endsWith(".test.mjs")).length
console.log(`  · tests/ 下共 ${present} 个测试文件`)

const res = spawnSync(process.execPath, ["--test"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
const out = `${res.stdout ?? ""}${res.stderr ?? ""}`
process.stdout.write(out)

const num = (label) => {
  const m = out.match(new RegExp(`^\\u2139 ${label} (\\d+)$`, "m"))
  return m ? Number(m[1]) : null
}
const total = num("tests")
const pass = num("pass")
const fail = num("fail")

let bad = 0
if (!res || res.status !== 0) bad += 1
if (total === null || total < MIN_TESTS) {
  console.error(`  ✗ 实际运行 ${total ?? 0} 条测试，低于基线 ${MIN_TESTS}（删除回归锁会在这里暴露）`)
  bad += 1
} else {
  console.log(`  ✓ 运行测试条数 ${total} ≥ 基线 ${MIN_TESTS}`)
}
if (fail === null || fail !== 0) {
  console.error(`  ✗ fail = ${fail ?? "unknown"}`)
  bad += 1
}
if (pass !== null && total !== null && pass !== total) {
  console.error(`  ✗ pass ${pass} ≠ tests ${total}`)
  bad += 1
}
if (bad === 0) console.log("  ✓ 测试门禁通过")
process.exit(bad === 0 ? 0 : 1)
