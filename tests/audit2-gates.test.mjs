// Gate regressions: invoke the real scripts in isolated temp trees.
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readdir, readFile, writeFile, mkdir, copyFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { runInNewContext } from "node:vm"
import { validateSVGIcon } from "../scripts/svg-check.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
// This suite skips itself inside a fixture copy, so a fixture baseline is the main one
// minus exactly what this suite contributes to a combined run. That contribution is
// asserted rather than assumed: META_DECLARATIONS counts this file's declarations
// (including the local/github loop) and the loop's two cases, so a new gate regression
// here can never silently leave the copied baseline too high.
const metaSource = await readFile(path.join(root, "tests/audit2-gates.test.mjs"), "utf8")
const META_TEST_COUNT = (metaSource.match(/^test\(/gm) ?? []).length +
  2 * (metaSource.match(/^for \(const mode of \["local", "github"\]\) test\(/gm) ?? []).length
const gateSource = await readFile(path.join(root, "scripts/gate-tests.mjs"), "utf8")
const baselineMatch = gateSource.match(/^const MIN_TESTS = (\d+)$/m)
assert.ok(baselineMatch, "the real gate must declare its numeric baseline")
const mainBaseline = Number(baselineMatch[1])
assert.ok(mainBaseline > META_TEST_COUNT, "the main baseline must cover the omitted meta tests")
const copiedBaseline = mainBaseline - META_TEST_COUNT
const cleanEnv = () => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  delete env.NODE_OPTIONS
  return env
}
async function withCopy(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "openminds-audit2-gates-"))
  const releaseRoots = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).files
  assert.ok(Array.isArray(releaseRoots), "package.json files must be an explicit release allowlist")
  async function copy(relative) {
    const source = path.join(root, relative)
    const target = path.join(dir, relative)
    const info = await stat(source).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error))
    if (!info) return // optional package metadata may be absent in a development tree
    if (info.isFile()) {
      // The meta test cannot invoke itself recursively in its isolated fixture.
      if (relative.replace(/\\/g, "/") === "tests/audit2-gates.test.mjs") return
      await mkdir(path.dirname(target), { recursive: true })
      await copyFile(source, target)
    } else if (info.isDirectory()) {
      await mkdir(target, { recursive: true })
      for (const entry of await readdir(source, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === ".git") continue
        await copy(path.join(relative, entry.name))
      }
    }
  }
  try {
    // Never traverse research, probes, logs, or other non-release worktree data.
    for (const entry of new Set(["package.json", ...releaseRoots])) {
      assert.equal(typeof entry, "string", "release allowlist entries must be paths")
      assert.ok(!path.isAbsolute(entry) && !entry.split(/[\\/]/).includes(".."), "release allowlist must stay inside the package")
      await copy(entry)
    }
    const copiedGate = path.join(dir, "scripts/gate-tests.mjs")
    const copiedSource = await readFile(copiedGate, "utf8")
    const adjustedSource = copiedSource.replace(
      /^const MIN_TESTS = \d+$/m,
      `const MIN_TESTS = ${copiedBaseline}`,
    )
    assert.notEqual(adjustedSource, copiedSource, "the fixture gate baseline must be adjusted")
    await writeFile(copiedGate, adjustedSource)
    return await fn(dir)
  }
  finally {
    const names = await readdir(dir)
    console.log(`cleanup temp tree: ${path.basename(dir)} (${names.join(", ")})`)
    await rm(dir, { recursive: true, force: true })
  }
}
function run(dir, script, args = [], extra = {}) {
  const timeout = script === "scripts/gate-tests.mjs" && process.platform === "win32" ? 180000 : 30000
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: dir, env: cleanEnv(), encoding: "utf8", timeout,
    maxBuffer: 16 * 1024 * 1024, ...extra,
  })
  assert.ifError(result.error)
  return { ...result, output: `${result.stdout ?? ""}${result.stderr ?? ""}` }
}

test("the real test gate accepts the unmodified baseline on each supported Node runtime", async () => {
  await withCopy(async (dir) => {
    const result = run(dir, "scripts/gate-tests.mjs")
    console.log(result.output.split(/\r?\n/).filter((line) => /^# (tests|pass|fail)|低于基线|fail =/.test(line)).join("\n"))
    assert.equal(result.status, 0, "a successful baseline must pass the gate regardless of default reporter format")
  })
})

test("required test file deletion must make the real gate fail even if test count stays above baseline", async () => {
  await withCopy(async (dir) => {
    await rm(path.join(dir, "tests/errors.test.mjs"))
    await writeFile(path.join(dir, "tests/audit-padding.test.mjs"),
      'import test from "node:test"\n' + Array.from({ length: 20 }, (_, i) => `test("padding ${i}", () => {})`).join("\n"))
    const result = run(dir, "scripts/gate-tests.mjs")
    assert.match(result.output, /缺少测试文件 tests\/errors\.test\.mjs/)
    assert.match(result.output, new RegExp(`运行测试条数 \\d+ ≥ 基线 ${copiedBaseline}`))
    assert.match(result.output, /ℹ fail 0/)
    console.log(result.output.split(/\r?\n/).filter((line) => /缺少测试文件|ℹ tests|ℹ pass|ℹ fail|测试门禁通过/.test(line)).join("\n"))
    assert.notEqual(result.status, 0, "required-file failure was printed but discarded from final exit code")
  })
})

test("Windows full-suite fixtures get a longer budget while ordinary checks stay bounded", async () => {
  const expression = metaSource.match(/^  const timeout = (.+)$/m)?.[1]
  assert.ok(expression)
  for (const platform of ["win32", "linux", "darwin"]) {
    for (const script of ["scripts/gate-tests.mjs", "scripts/check.mjs", "scripts/verify-release.mjs"]) {
      const budget = runInNewContext(expression, { script, process: { platform } })
      assert.equal(budget, platform === "win32" && script === "scripts/gate-tests.mjs" ? 180000 : 30000)
    }
  }
  assert.match(metaSource, /encoding: "utf8", timeout,/)
})

test("the real gate fails when a successful child omits its pass summary", async () => {
  await withCopy(async (dir) => {
    const hook = path.join(dir, "fixture-summary.cjs")
    await writeFile(hook, `const cp = require('node:child_process');\ncp.spawnSync = () => ({status:0,stdout:'\\u2139 tests ${copiedBaseline}\\n\\u2139 fail 0\\n',stderr:''});\nrequire('node:module').syncBuiltinESMExports();\n`)
    const result = run(dir, "scripts/gate-tests.mjs", [], {
      env: { ...cleanEnv(), NODE_OPTIONS: `--require=${JSON.stringify(hook)}` },
    })
    assert.notEqual(result.status, 0)
    assert.match(result.output, /pass unknown/)
  })
})

test("the real SVG structure gate must reject an unclosed element", async () => {
  await withCopy(async (dir) => {
    const pkgPath = path.join(dir, "package.json")
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"))
    pkg.magpie.icon = "data:image/svg+xml;base64," + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><g></svg>').toString("base64")
    await writeFile(pkgPath, JSON.stringify(pkg, null, 2))
    const result = run(dir, "scripts/check.mjs")
    console.log(result.output.split(/\r?\n/).filter((line) => /SVG|ALL CHECKS|FAILED/.test(line)).join("\n"))
    assert.notEqual(result.status, 0, "malformed XML was accepted as a structurally complete SVG")
  })
})

test("strict SVG subset accepts the shipped icon and rejects mismatched XML structures", async () => {
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
  assert.equal(validateSVGIcon(Buffer.from(pkg.magpie.icon.split(",")[1], "base64").toString("utf8")), true)
  const xmlns = ' xmlns="http://www.w3.org/2000/svg"'
  for (const bad of [
    `<svg${xmlns}><g></svg>`, `<svg${xmlns}><g></path></svg>`,
    `<svg${xmlns}/><svg${xmlns}/>`, `<html><svg${xmlns}/></html>`,
    `<svg${xmlns} viewBox=0></svg>`, `<svg${xmlns} id="x" id="y"/>`,
    `<svg${xmlns}><path d="&unknown;"/></svg>`, `<svg${xmlns}><!DOCTYPE g></svg>`,
    `<svg${xmlns}><path d="&#0;"/></svg>`, `<svg${xmlns}><g xmlns="invalid"/></svg>`,
    `<svg${xmlns}><text>bad]]></text></svg>`,
  ]) assert.equal(validateSVGIcon(bad), false, bad)
  assert.equal(validateSVGIcon(`<svg${xmlns}><g><path d="M0 0"/></g></svg>`), true)
})

for (const mode of ["local", "github"]) test(`the real release verifier checks ${mode} installed bytes with matching version and HEAD`, async () => {
  await withCopy(async (dir) => {
    const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"))
    const fixtureHome = path.join(dir, "fixture-home")
    const installed = mode === "local" ? path.join(dir, "installed-fixture")
      : path.join(fixtureHome, ".config", "magpie", "plugins", "node_modules", pkg.name)
    await mkdir(path.join(installed, "src"), { recursive: true })
    for (const name of ["package.json", "index.mjs"]) await copyFile(path.join(dir, name), path.join(installed, name))
    for (const folder of ["src", "ui"]) {
      await mkdir(path.join(installed, folder), { recursive: true })
      for (const entry of await readdir(path.join(dir, folder))) await copyFile(path.join(dir, folder, entry), path.join(installed, folder, entry))
    }
    // Stub the command boundary only: no git/gh/magpie command is executed.
    // The actual unmodified verify-release script still performs all its checks.
    const tag = `v${pkg.version}`
    const fixture = {
      head: "1".repeat(40), installed, tag,
      pluginList: `${mode === "local" ? installed : "github:nircikt/magpie-openminds#" + "1".repeat(40)} (magpie-openminds ${pkg.version}) on\n  openminds (API key)`,
    }
    const preload = `const cp = require('node:child_process');\nconst f = ${JSON.stringify(fixture)};\ncp.execFileSync = (cmd, args, opts) => {\n  if (cmd === 'git') {\n    if (args[0] === 'status') return '';\n    if (args[0] === 'rev-parse' || args[0] === 'rev-list') return f.head;\n    if (args[0] === 'config') return 'https://github.com/nircikt/magpie-openminds.git';\n  }\n  if (cmd === 'gh') {\n    if (args[0] === 'release') return JSON.stringify({tagName:f.tag,isDraft:false,url:'fixture-release'});\n    if (args[0] === 'api') return JSON.stringify({object:{type:'commit',sha:f.head}});\n  }\n  if (cmd === 'magpie') return args[0] === 'plugin' ? f.pluginList : 'Providers\\n  openminds OpenMinds signed in';\n  throw Error('unexpected fixture command ' + cmd);\n};\nrequire('node:module').syncBuiltinESMExports();\n`
    const hook = path.join(dir, "fixture-command-boundary.cjs")
    await writeFile(hook, preload)
    const verify = () => run(dir, "scripts/verify-release.mjs", [dir, tag], {
      env: { ...cleanEnv(), USERPROFILE: fixtureHome, HOME: fixtureHome, NODE_OPTIONS: `--require=${JSON.stringify(hook)}` },
    })
    const baseline = verify()
    assert.equal(baseline.status, 0, baseline.output)
    assert.match(baseline.output, /installed runtime files == source/)
    await writeFile(path.join(installed, "index.mjs"), "export const OpenMindsPlugin = async () => { throw Error('broken installed code') }\n")
    const result = verify()
    console.log(result.output.split(/\r?\n/).filter((line) => /installed|RESULT|FAIL/.test(line)).join("\n"))
    assert.notEqual(result.status, 0, "installed source is broken despite matching package version and HEAD")
    assert.match(result.output, /FAIL installed runtime files == source/)
    await copyFile(path.join(dir, "index.mjs"), path.join(installed, "index.mjs"))
    await writeFile(path.join(installed, "src", "unexpected.mjs"), "export default 1\n")
    assert.notEqual(verify().status, 0, "an extra runtime file must change the fingerprint")
  })
})

test("a test printing fake runner summaries must not mask its own failure", async () => {
  await withCopy(async (dir) => {
    const fake = "\\u2139 tests 9999\\n\\u2139 pass 9999\\n\\u2139 fail 0"
    await writeFile(path.join(dir, "tests/audit-spoof.test.mjs"),
      'import test from "node:test"\nimport assert from "node:assert/strict"\n' +
      `test("spoofed summary", () => { console.log("${fake}"); console.error("${fake}"); assert.fail("real failure") })\n`)
    const result = run(dir, "scripts/gate-tests.mjs")
    assert.notEqual(result.status, 0)
    assert.match(result.output, /fail = 1/)
    assert.doesNotMatch(result.output, /运行测试条数 9999/)
  })
})

test("the real test gate propagates a failing test process", async () => {
  await withCopy(async (dir) => {
    await writeFile(path.join(dir, "tests/audit-failing.test.mjs"),
      'import test from "node:test"\nimport assert from "node:assert/strict"\ntest("intentional gate fixture failure", () => assert.fail("gate fixture"))\n')
    const result = run(dir, "scripts/gate-tests.mjs")
    assert.notEqual(result.status, 0)
    assert.match(result.output, /fail = 1/)
  })
})

test("meta fixtures copy only release roots and never copy research or probe data", async () => {
  const sentinel = path.join(root, "research", "openminds-meta-private-sentinel.txt")
  await mkdir(path.dirname(sentinel), { recursive: true })
  await writeFile(sentinel, "fixture-private-data-must-not-be-copied")
  try {
    await withCopy(async (dir) => {
      assert.deepEqual((await readdir(dir)).sort(), [".github", "CHANGELOG.md", "LICENSE", "README.md", "docs", "index.mjs", "package.json", "scripts", "src", "tests", "ui"].sort())
      await assert.rejects(stat(path.join(dir, "research")), { code: "ENOENT" })
      await assert.rejects(stat(path.join(dir, ".claim-probe.mjs")), { code: "ENOENT" })
      await assert.rejects(stat(path.join(dir, "tests", "audit2-gates.test.mjs")), { code: "ENOENT" })
    })
  } finally {
    await rm(sentinel, { force: true })
  }
})

test("the real test gate rejects skipped coverage even when every executed test passes", async () => {
  await withCopy(async (dir) => {
    await writeFile(path.join(dir, "tests/audit-skipped.test.mjs"),
      'import test from "node:test"\ntest("intentional skipped coverage", { skip: true }, () => {})\n')
    const result = run(dir, "scripts/gate-tests.mjs")
    assert.notEqual(result.status, 0)
    assert.match(result.output, /未执行测试：skipped=1/)
    assert.match(result.output, /ℹ fail 0/)
  })
})
