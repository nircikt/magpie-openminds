#!/usr/bin/env node
// verify-release.mjs — one-command proof that a plugin release is real.
// See references/battle-tested.md V1: never claim "merged / tagged / installed"
// without this passing with exit 0.
//
//   node scripts/verify-release.mjs <repoDir> <tag> [magpieSpecSubstring]
//
// Checks, all against live state:
//   1. working tree clean
//   2. HEAD == the tag's commit                 (tag points at the real code)
//   3. package.json version == tag minus "v"    (no version drift)
//   4. GitHub Release exists and is not a draft
//   5. the Release tag commit == local HEAD     (Release built from that code)
//   6. magpie has the plugin registered, on, and every declared provider switched on
//      (trap #6: plugin on != provider on; provider off means every request 404s)
//   7. the registered spec resolves to this version (local path or github sha),
//      with identical package.json / index.mjs / src/** runtime file bytes
// Exit 0 only when every check passes.

import { execFileSync } from "node:child_process"
import { readFileSync, readdirSync, lstatSync } from "node:fs"
import { join, isAbsolute } from "node:path"
import { createHash } from "node:crypto"

// Runtime release allowlist: compare the exact file set and bytes, independent
// of docs/tests omitted by a package publisher. Never walk .git/node_modules.
function runtimeFingerprint(dir) {
  const files = ["package.json", "index.mjs"]
  function walk(relative) {
    for (const entry of readdirSync(join(dir, relative), { withFileTypes: true })) {
      if ([".git", "node_modules"].includes(entry.name)) continue
      const child = `${relative}/${entry.name}`
      if (entry.isDirectory()) walk(child)
      else if (entry.isFile()) files.push(child)
      else throw new Error(`unsupported runtime file: ${child}`)
    }
  }
  walk("src")
  if (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).magpie?.panels?.length) walk("ui")
  const hash = createHash("sha256")
  for (const relative of files.sort()) {
    if (!lstatSync(join(dir, relative)).isFile()) throw new Error(`runtime file is not regular: ${relative}`)
    const bytes = readFileSync(join(dir, relative))
    hash.update(`${relative}\0${bytes.length}\0`).update(bytes)
  }
  return hash.digest("hex")
}

const [repoDir, tagArg, specNeedle] = process.argv.slice(2)
if (!repoDir) {
  console.error("usage: node scripts/verify-release.mjs <repoDir> [tag] [magpieSpecSubstring]")
  process.exit(2)
}
// 不给 tag 时按 package.json 的 version 推导（v0.1.0），避免 npm run verify 恒 exit 2。
const pkgVersion = (() => {
  try {
    return JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8")).version ?? ""
  } catch {
    return ""
  }
})()
const tag = tagArg ?? (pkgVersion ? `v${pkgVersion}` : "")
if (!tag) {
  console.error("无法推导 tag，请显式传入")
  process.exit(2)
}

const fails = []
const ok = (m) => console.log("  ok   " + m)
const bad = (m) => { fails.push(m); console.log("  FAIL " + m) }
const check = (cond, m) => (cond ? ok(m) : bad(m))

const git = (...a) => execFileSync("git", a, { cwd: repoDir, encoding: "utf8" }).trim()
// api.github.com usually works without the proxy while codeload/github.com git
// transport is flaky; clear the proxy so gh reads the live refs directly.
const sh = (cmd, args) =>
  execFileSync(cmd, args, { encoding: "utf8", env: { ...process.env, HTTPS_PROXY: "", HTTP_PROXY: "", ALL_PROXY: "" } }).trim()

console.log("== 1. working tree ==")
const dirty = git("status", "--porcelain")
check(dirty === "", dirty === "" ? "clean" : "dirty:\n" + dirty)

console.log("== 2. tag points at HEAD ==")
const head = git("rev-parse", "HEAD")
let tagSha = ""
try { tagSha = git("rev-list", "-n1", tag) } catch { bad("tag missing locally: " + tag) }
check(tagSha === head, `HEAD ${head.slice(0, 7)} == ${tag} ${tagSha.slice(0, 7)}`)

console.log("== 3. version agrees ==")
const pkg = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8"))
const want = tag.replace(/^v/, "")
check(pkg.version === want, `package.json ${pkg.version} == ${want}`)
let sourceFingerprint
try { sourceFingerprint = runtimeFingerprint(repoDir) }
catch (e) { bad("source runtime fingerprint failed: " + e.message) }
const checkInstalledFingerprint = (dir) => {
  try {
    check(Boolean(sourceFingerprint) && runtimeFingerprint(dir) === sourceFingerprint,
      "installed runtime files == source (package.json / index.mjs / src/** SHA-256)")
  } catch (e) { bad("installed runtime fingerprint failed: " + e.message) }
}

console.log("== 4/5. GitHub Release ==")
let remote = ""
try { remote = git("config", "--get", "remote.origin.url") } catch { bad("remote.origin missing") }
const slug = (remote.match(/github\.com[:/]([^/]+\/[^/.]+)/) || [])[1]
let rel = null
if (!slug) {
  if (remote) bad("cannot parse GitHub slug from remote: " + remote)
} else {
try {
  rel = JSON.parse(sh("gh", ["release", "view", tag, "--repo", slug, "--json", "tagName,isDraft,url"]))
} catch (e) { bad("gh release view failed: " + String(e.message).split("\n")[0]) }
if (rel) {
  check(rel.isDraft === false, "release published (not draft): " + rel.url)
  try {
    const ref = JSON.parse(sh("gh", ["api", `repos/${slug}/git/ref/tags/${tag}`]))
    let remoteSha = ref.object.sha
    if (ref.object.type === "tag") {
      remoteSha = JSON.parse(sh("gh", ["api", `repos/${slug}/git/tags/${remoteSha}`])).object.sha
    }
    check(remoteSha === head, `remote tag commit ${remoteSha.slice(0, 7)} == local HEAD`)
  } catch (e) { bad("remote tag lookup failed: " + String(e.message).split("\n")[0]) }
}
}

console.log("== 6/7. magpie install ==")
try {
  const list = sh("magpie", ["plugin", "list"])
  const lines = list.split(/\r?\n/)
  const needle = specNeedle || (slug ? slug.split("/")[1] : pkg.name)
  const idx = lines.findIndex((l) => l.includes(needle) && !l.includes("keepalive"))
  if (idx < 0) bad("plugin not registered: " + needle)
  else {
    const line = lines[idx]
    check(/\bon\b/.test(line), "registered and on: " + line.trim())
    // the spec may contain spaces (local path); the tail is "[ (pkgname x.y.z) ] on|off"
    const parsed = line.trim().match(/^(.*?)(?:\s+\(([^)]*)\))?\s+(on|off)\s*$/)
    const spec = parsed ? parsed[1].trim() : line.trim()
    const shown = parsed && parsed[2] ? (parsed[2].match(/(\d+\.\d+\.\d+)/) || [])[1] : undefined
    if (shown) check(shown === want, `magpie reports version ${shown} == ${want}`)
    if (isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec)) {
      checkInstalledFingerprint(spec)
      try {
        const installed = JSON.parse(readFileSync(join(spec, "package.json"), "utf8"))
        check(installed.version === want, `local-path spec version ${installed.version} == ${want}`)
      } catch (e) {
        bad("local-path spec package.json unreadable: " + spec + " (" + String(e.message).split("\n")[0] + ")")
      }
      try {
        const installedHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: spec, encoding: "utf8" }).trim()
        check(installedHead === head, "installed tree == released commit")
      } catch {
        // 装机目录可能不是 git 工作树（按 tarball 安装），不算失败项。
        console.log("  skip installed tree is not a git checkout: " + spec)
      }
    } else {
      const sha = (spec.match(/#([0-9a-f]{7,40})/) || [])[1]
      check(!!sha && head.startsWith(sha), `github spec sha ${sha} matches HEAD`)
      // 装机目录名可能是包名、也可能被 magpie 规整成简名，两个都探。
      const root = join(process.env.USERPROFILE || process.env.HOME, ".config", "magpie", "plugins", "node_modules")
      const candidates = [join(root, pkg.name), join(root, pkg.name.replace(/^@[^/]+\//, ""))]
      let found
      for (const c of candidates) {
        try {
          found = { dir: c, pkg: JSON.parse(readFileSync(join(c, "package.json"), "utf8")) }
          break
        } catch {
          /* 试下一个候选 */
        }
      }
      if (!found) bad("installed package.json unreadable: " + candidates.join(" | "))
      else {
        check(found.pkg.version === want, `installed package version ${found.pkg.version} == ${want} (${found.dir})`)
        checkInstalledFingerprint(found.dir)
      }
    }
    const provider = lines.slice(idx + 1).find((l) => /^\s+\S+\s+\(/.test(l))
    if (provider) ok("provider: " + provider.trim())
    // 陷阱 #6：plugin on ≠ provider on（provider off → 请求全 404）。逐个核对声明的 provider 运行态开关。
    const providerIds = Object.keys(pkg.magpie?.providers ?? {})
    try {
      const provLines = sh("magpie", ["providers"]).split(/\r?\n/)
      for (const id of providerIds) {
        const pl = provLines.find((l) => new RegExp(`\\s${id}\\s`).test(l))
        if (!pl) bad(`provider ${id} not listed by magpie providers`)
        else check(!/switched off/.test(pl), `provider ${id} switched on`)
      }
    } catch (e) { bad("magpie providers failed: " + String(e.message).split("\n")[0]) }
  }
} catch (e) { bad("magpie plugin list failed: " + String(e.message).split("\n")[0]) }

console.log("")
console.log(`RESULT: ${fails.length} fail`)
process.exit(fails.length ? 1 : 0)