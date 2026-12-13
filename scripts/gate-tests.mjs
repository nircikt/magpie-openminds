#!/usr/bin/env node
// 测试门禁：`node --test` 只报结果，不报「有没有跑」——
// 空目录 0 个测试也 exit 0，删掉整份回归文件也照样全绿。
// 这里把「跑了多少条」变成硬门槛：条数低于基线、必需文件缺失都算失败。
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
// 主工作树基线：稳定树全量实跑后只许涨不许跌。
// audit2-gates 的隔离副本会排除自身，并按实际元测试数同步扣减此基线。
const MIN_TESTS = 424
const REQUIRED = [
  "tests/anthropic.test.mjs",
  "tests/audit-fixes.test.mjs",
  "tests/audit2-cache.test.mjs",
  "tests/audit2-stream.test.mjs",
  "tests/audit3.test.mjs",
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
  "tests/session.test.mjs",
  "tests/session-crypto.test.mjs",
  "tests/host-account.test.mjs",
  "tests/integration-claim.test.mjs",
  "tests/console-api.test.mjs",
  "tests/panel.test.mjs",
  "tests/panel-entry.test.mjs",
]
// 注：audit2-gates.test.mjs 是门禁元测试，其副本会排除自身，故不入 REQUIRED；
// 它的存在性由 scripts/check.mjs 断言（删 meta 会被 check 抓到，副本不受影响）。
// The baseline rises with new regression locks; REQUIRED covers product-file deletion.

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

const res = spawnSync(process.execPath, ["--test", "--test-reporter=spec"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
const out = `${res.stdout ?? ""}${res.stderr ?? ""}`
process.stdout.write(out)

// 只认「子进程 stdout 里最后一份 runner 摘要」：测试自身 console.log 顶格打印
// `ℹ tests 9999` 就能骗过首次匹配（本文件的副本测试就会顶格打印子进程输出），
// stderr 拼接在末尾同理。取 stdout 末份摘要 +分项自洽，堵住伪造计数。
const stdout = res.stdout ?? ""
const marks = [...stdout.matchAll(/^\u2139 tests (\d+)$/gm)]
const summary = marks.length ? stdout.slice(marks[marks.length - 1].index) : ""
const num = (label) => {
  const m = summary.match(new RegExp(`^\\u2139 ${label} (\\d+)$`, "m"))
  return m ? Number(m[1]) : null
}
const total = num("tests")
const pass = num("pass")
const fail = num("fail")
const skipped = num("skipped")
const cancelled = num("cancelled")
const todo = num("todo")
const breakdown = ["pass", "fail", "cancelled", "skipped", "todo"].map(num)

let bad = failed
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
// Coverage must execute on every supported platform. Platform-specific code paths use
// injected runners in ordinary tests; OS integration probes run only on their own OS.
if (pass === null || total === null || pass !== total) {
  console.error(`  ✗ pass ${pass ?? "unknown"} ≠ tests ${total ?? "unknown"}`)
  bad += 1
}
if (skipped !== 0 || cancelled !== 0 || todo !== 0) {
  console.error(`  ✗ 未执行测试：skipped=${skipped ?? "unknown"}, cancelled=${cancelled ?? "unknown"}, todo=${todo ?? "unknown"}`)
  bad += 1
}
if (total !== null && breakdown.every((v) => v !== null) && breakdown.reduce((a, b) => a + b, 0) !== total) {
  console.error(`  ✗ 摘要分项之和 ${breakdown.reduce((a, b) => a + b, 0)} ≠ tests ${total}（计数被污染）`)
  bad += 1
}
if (bad === 0) console.log("  ✓ 测试门禁通过")
process.exit(bad === 0 ? 0 : 1)
