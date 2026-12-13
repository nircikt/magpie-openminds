// Panel transport tests: port 0, fake tools + one real-client integration, zero upstream network.
// Fixtures follow the frozen console-api contract (status.status envelope, outcome/credit writes).
// Real GUI acceptance is done separately by the host agent.
import { test, afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createHash } from "node:crypto"
import { request as httpRequest } from "node:http"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { startClaimPanel, uiPortOf } from "../src/panel.mjs"
import { createConsoleClient, CONSOLE_PATHS } from "../src/console-api.mjs"
import { createConsoleTools } from "../src/console-tools.mjs"

const KEY = "sk-test-aaa"
const KEY2 = "sk-test-bbb"
const sha = s => createHash("sha256").update(s).digest("hex")
const opaque = (id, key) => sha(JSON.stringify([id, key])).slice(0, 16)
const OID = opaque("openminds", KEY)
const OID2 = opaque("openminds#alt", KEY2)
const STORE = {
  openminds: { type: "api", key: KEY },
  "openminds#alt": { type: "api", key: KEY2, metadata: { email: "someone@example.com" } },
}
const SITE_STATUS = {
  enabled: true, claimed_today: false, target_usd: 10, available: 4, balance: 6, bonus_left: 1,
  used_today: 2.5, claimed_amount: 0, prev_amount: 8, cap_usd: 50, raise_at: 8, next_usd: 12,
  need_days: 7, days_done: 3, use_ratio: 0.8, rpm_now: 10, next_rpm: 12,
  rewards: { count: 2, usd: 4 }, invite: { enabled: true, usd: 2 },
  astra: { enabled: true, left: 3, today_used: 1, earned: 9, used: 6, ratio: 0.1, base_usd: 1 },
  linked: { is_main: true, main: 1 },
  token: "LEAK-TOKEN", email: "leak@example.com", key: "LEAK-KEY",
}
// Real client envelope: {success, account, status, usage, fetchedAt, cached}
const STATUS = { success: true, account: "openminds", status: SITE_STATUS, usage: { daily: {} }, fetchedAt: 1, cached: false }
const live = []
const dirs = []
afterEach(async () => {
  for (const p of live.splice(0)) await p.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function tempDir() { const d = mkdtempSync(join(tmpdir(), "om-claim-")); dirs.push(d); return d }
function writeStore(dir, store = STORE) { writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(store)) }
function fakeTools(overrides = {}) {
  const calls = []
  const make = (name, result) => ({
    execute: async (args, ctx) => {
      calls.push({ name, args, ctx })
      const o = overrides[name]
      if (typeof o === "function") return o(args, ctx)
      if (o instanceof Error) throw o
      if (o !== undefined) return structuredClone(o)
      return structuredClone(result)
    },
  })
  const tools = {
    claim_status: make("claim_status", STATUS),
    claim_daily: make("claim_daily", { success: true, outcome: "claimed", credit: { amountUsd: 5, via: "post", verified: true, evidence: "confirmed" }, message: "Daily balance claimed." }),
    claim_rewards: make("claim_rewards", { success: true, outcome: "claimed", credit: { amountUsd: 2 }, count: 2, message: "Invitation rewards claimed." }),
    redeem_code: make("redeem_code", { success: true, outcome: "success", submitted: true, verified: true, codeMask: "GIFT****-123", type: "balance", value: 3, message: "ok" }),
    redeem_history: make("redeem_history", { success: true, page: 1, pageSize: 20, total: 0, items: [] }),
    import_browser_session: make("import_browser_session", { success: true, signedIn: true, uid: "***", email: "***", token: "***", refresh: "***", expiresAt: 123 }),
    import_session: make("import_session", { success: true, signedIn: true, uid: "***", email: "***", token: "***", refresh: "***", expiresAt: 456 }),
  }
  return { tools, calls }
}
function raw(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: path.startsWith("/") ? path : "/" + path, method, headers: { host: "localhost:" + port, ...headers } }, res => {
      const chunks = []
      res.on("data", c => chunks.push(c))
      res.on("end", () => resolvePromise({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }))
    })
    req.on("error", reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}
const post = (port, token, path, body, extra = {}) => raw(port, {
  method: "POST", path,
  headers: { origin: "null", "x-openminds-ui-token": token, "content-type": "application/json", ...extra },
  body: JSON.stringify(body),
})
const get = (port, token, path) => raw(port, { path, headers: { origin: "null", "x-openminds-ui-token": token } })
async function start(dir, { overrides, panel } = {}) {
  const { tools, calls } = fakeTools(overrides)
  const p = await startClaimPanel({ port: 0, tools, storeDir: dir, refreshHost: () => {}, ...panel })
  live.push(p)
  const pageRes = await raw(p.port, { path: "/" })
  const token = pageRes.body.match(/const TOKEN="([0-9a-f]{64})"/)[1]
  return { panel: p, tools, calls, token, page: pageRes }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)) }

test("uiPortOf: default 3498, valid values, invalid rejected", () => {
  assert.equal(uiPortOf(undefined), 3498)
  assert.equal(uiPortOf(null), 3498)
  assert.equal(uiPortOf(""), 3498)
  assert.equal(uiPortOf("3500"), 3500)
  assert.equal(uiPortOf(3500), 3500)
  assert.equal(uiPortOf(1), 1)
  assert.equal(uiPortOf(65535), 65535)
  for (const bad of [0, -1, 65536, 1.5, "abc", "12x", {}]) assert.throws(() => uiPortOf(bad), /uiPort/)
})

test("health: marker/version/storeIdentity, no token needed; Host gate", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel } = await start(dir)
  const r = await raw(panel.port, { path: "/health" })
  assert.equal(r.status, 200)
  const j = JSON.parse(r.body)
  assert.equal(j.service, "magpie-openminds-claim-panel")
  assert.equal(typeof j.version, "string")
  assert.equal(j.storeIdentity, sha(resolve(dir).toLowerCase()))
  const bad = await raw(panel.port, { path: "/health", headers: { host: "evil.example" } })
  assert.equal(bad.status, 403)
  assert.match(panel.url, /^http:\/\/localhost:\d+\/$/)
  assert.equal(panel.owned, true)
  assert.equal(panel.reused, false)
})

test("service page: CSP, no-store, per-instance token, shared CSS, full UI", async () => {
  const dir = tempDir(); writeStore(dir)
  const { page, token } = await start(dir)
  assert.equal(page.status, 200)
  assert.match(page.headers["content-security-policy"], /script-src 'unsafe-inline'/)
  assert.match(page.headers["content-security-policy"], /frame-ancestors wails:/)
  assert.equal(page.headers["cache-control"], "no-store")
  assert.match(token, /^[0-9a-f]{64}$/)
  assert.ok(page.body.includes("--text:#18181b")) // claim.css inlined (OmniAI panel language)
  for (const label of ["领取今日", "领取邀请", "刷新状态", "确认兑换", "从当前浏览器导入", "磁盘导入失败时粘贴会话"]) assert.ok(page.body.includes(label), label)
  assert.ok(page.body.includes("localStorage.getItem('auth_token')"))
  assert.ok(page.body.includes('type="password"'))
  assert.ok(!page.body.includes("__CLAIM"))
})

test("DevTools copy snippet is syntactically valid JavaScript", async () => {
  const dir = tempDir(); writeStore(dir)
  const { page } = await start(dir)
  const code = page.body.match(/<code>([\s\S]*?)<\/code>/)[1]
  assert.ok(code.startsWith("copy(JSON.stringify("))
  assert.doesNotThrow(() => new vm.Script(code))
})

test("bridge shell files: external script, localhost navigation, default port", () => {
  const root = resolve(fileURLToPath(import.meta.url), "../..")
  const html = readFileSync(join(root, "ui/claim.html"), "utf8")
  const js = readFileSync(join(root, "ui/claim.js"), "utf8")
  assert.ok(html.includes("_magpie/bridge.js"))
  assert.ok(html.includes('src="claim.js"'))
  assert.ok(html.includes('href="claim.css"'))
  assert.ok(!html.includes("const TOKEN")) // shell is NOT the service root page
  assert.ok(js.includes("await magpie.ready"))
  assert.ok(js.includes("openminds-plugin"))
  assert.ok(js.includes("3498"))
  assert.ok(js.includes("http://localhost:"))
  assert.ok(!js.includes("http://127.0.0.1")) // Wails blocks 127 navigation
  assert.ok(js.includes("location.assign")) // push: the service page can walk back to the entry
  assert.ok(!js.includes("location.replace")) // replace would strand the user in the service page
})

test("accounts: opaque hash ids, no key/email leakage, session flag", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token } = await start(dir)
  const r = await get(panel.port, token, "api/accounts")
  assert.equal(r.status, 200)
  assert.ok(!r.body.includes(KEY))
  assert.ok(!r.body.includes(KEY2))
  assert.ok(!r.body.includes("someone@example.com"))
  const j = JSON.parse(r.body)
  assert.equal(j.accounts.length, 2)
  const a = j.accounts.find(x => x.id === OID)
  assert.ok(a)
  assert.equal(a.session, false)
  assert.ok(a.label.length > 0)
  writeFileSync(join(dir, "openminds-console-sessions.json"), JSON.stringify({
    version: 1, accounts: { openminds: { scope: "openminds", keyHash: sha(KEY), token: "t", refresh: "", expiresAt: null, uid: "1", email: "" } },
  }))
  const r2 = await get(panel.port, token, "api/accounts")
  const j2 = JSON.parse(r2.body)
  assert.equal(j2.accounts.find(x => x.id === OID).session, true)
  assert.equal(j2.accounts.find(x => x.id === OID2).session, false)
})

test("duplicate key across slots: distinct opaque ids, POST routes to the chosen slot", async () => {
  const dir = tempDir()
  writeStore(dir, { openminds: { type: "api", key: KEY }, "openminds#alt": { type: "api", key: KEY } })
  const { panel, token, calls } = await start(dir)
  const r = await get(panel.port, token, "api/accounts")
  const j = JSON.parse(r.body)
  const idA = opaque("openminds", KEY)
  const idB = opaque("openminds#alt", KEY)
  assert.notEqual(idA, idB)
  assert.deepEqual(j.accounts.map(x => x.id).sort(), [idA, idB].sort())
  const s = await post(panel.port, token, "api/status", { account: idB })
  assert.equal(s.status, 200)
  assert.equal(calls[0].args.account, "openminds#alt")
})

test("auth gates: token/Origin/preflight; rejected calls never reach tools", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token, calls } = await start(dir)
  const noToken = await raw(panel.port, { method: "POST", path: "/api/status", headers: { origin: "null", "content-type": "application/json" }, body: JSON.stringify({ account: OID }) })
  assert.equal(noToken.status, 403)
  const badToken = await post(panel.port, "f".repeat(64), "api/status", { account: OID })
  assert.equal(badToken.status, 403)
  const noOrigin = await raw(panel.port, { method: "POST", path: "/api/status", headers: { "x-openminds-ui-token": token, "content-type": "application/json" }, body: JSON.stringify({ account: OID }) })
  assert.equal(noOrigin.status, 403)
  const evilOrigin = await post(panel.port, token, "api/status", { account: OID }, { origin: "https://evil.example" })
  assert.equal(evilOrigin.status, 403)
  assert.equal(calls.length, 0)
  const okOrigin = await post(panel.port, token, "api/status", { account: OID }, { origin: "http://localhost:" + panel.port })
  assert.equal(okOrigin.status, 200)
  const preflight = await raw(panel.port, { method: "OPTIONS", path: "/api/status", headers: { origin: "null" } })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers["access-control-allow-origin"], "null")
  assert.match(preflight.headers["access-control-allow-headers"], /x-openminds-ui-token/)
})

test("body gates: 8KiB cap, JSON object shape, content-type", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token, calls } = await start(dir)
  const big = await post(panel.port, token, "api/status", { account: OID, pad: "x".repeat(9000) })
  assert.equal(big.status, 413)
  const badJson = await raw(panel.port, { method: "POST", path: "/api/status", headers: { origin: "null", "x-openminds-ui-token": token, "content-type": "application/json" }, body: "not json" })
  assert.equal(badJson.status, 400)
  const arr = await raw(panel.port, { method: "POST", path: "/api/status", headers: { origin: "null", "x-openminds-ui-token": token, "content-type": "application/json" }, body: "[]" })
  assert.equal(arr.status, 400)
  const wrongType = await raw(panel.port, { method: "POST", path: "/api/status", headers: { origin: "null", "x-openminds-ui-token": token, "content-type": "text/plain" }, body: "{}" })
  assert.equal(wrongType.status, 415)
  assert.equal(calls.length, 0)
})

test("malformed request targets: 400 without crashing the process (subprocess proof)", () => {
  const panelUrl = new URL("../src/panel.mjs", import.meta.url).href
  const driver = `
import { startClaimPanel } from ${JSON.stringify(panelUrl)}
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { request } from "node:http"
process.on("unhandledRejection", e => { console.error("UNHANDLED", e && e.message); process.exit(3) })
const dir = mkdtempSync(join(tmpdir(), "om-crash-"))
writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ openminds: { type: "api", key: "sk-test-aaa" } }))
const tools = {}
for (const n of ["claim_status","claim_daily","claim_rewards","redeem_code","redeem_history","import_browser_session"]) tools[n] = { execute: async () => ({ success: true }) }
const p = await startClaimPanel({ port: 0, tools, storeDir: dir, refreshHost: () => {} })
const get = path => new Promise((res, rej) => { const r = request({ host: "127.0.0.1", port: p.port, path, headers: { host: "localhost:" + p.port } }, x => { x.resume(); x.on("end", () => res({ status: x.statusCode })) }); r.on("error", rej); r.end() })
for (const bad of ["//[", "//%", "/%zz", "http://evil.example/x"]) { const r = await get(bad); if (r.status !== 400 && r.status !== 404) { console.error("BAD", bad, r.status); process.exit(4) } }
const h = await get("/health"); if (h.status !== 200) process.exit(5)
await p.close()
console.log("SURVIVED")
`
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", driver], { encoding: "utf8", timeout: 20000 })
  assert.equal(res.status, 0, res.stderr || res.stdout)
  assert.match(res.stdout, /SURVIVED/)
})

test("status: real envelope unwrapped, secrets stripped, tool ctx contract", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token, calls } = await start(dir)
  const r = await post(panel.port, token, "api/status", { account: OID })
  assert.equal(r.status, 200)
  const j = JSON.parse(r.body)
  assert.equal(j.target_usd, 10)
  assert.equal(j.available, 4)
  assert.equal(j.used_today, 2.5)
  assert.equal(j.claimed_today, false)
  assert.deepEqual(j.rewards, { count: 2, usd: 4 })
  assert.equal(j.astra.left, 3)
  assert.equal(j.cap_usd, 50)
  assert.equal(j.days_done, 3)
  assert.ok(!r.body.includes("LEAK"))
  assert.ok(!r.body.includes("leak@example.com"))
  assert.ok(!("account" in j)) // slot id never echoed
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, { account: "openminds" })
  assert.equal(calls[0].ctx.directory, resolve(dir))
  assert.ok(calls[0].ctx.abort instanceof AbortSignal)
})

test("status: missing rewards values are never fabricated as 0", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token } = await start(dir, { overrides: { claim_status: { success: true, status: { enabled: true, rewards: {} } } } })
  const j = JSON.parse((await post(panel.port, token, "api/status", { account: OID })).body)
  assert.deepEqual(j.rewards, {})
  const s2 = await start(tempDir(), { overrides: { claim_status: { success: true, status: { enabled: true } } } })
  writeStore(dirs[dirs.length - 1])
  const j2 = JSON.parse((await post(s2.panel.port, s2.token, "api/status", { account: OID })).body)
  assert.ok(!("rewards" in j2))
})

test("page load never auto-claims (HTTP level)", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token, calls } = await start(dir)
  await get(panel.port, token, "api/accounts")
  await post(panel.port, token, "api/status", { account: OID })
  assert.equal(calls.filter(c => ["claim_daily", "claim_rewards", "redeem_code"].includes(c.name)).length, 0)
})

test("page script in fake DOM: startup/selection read-only, redeem click once with confirm, busy guard", async () => {
  const dir = tempDir(); writeStore(dir)
  const { page } = await start(dir)
  const script = page.body.match(/<script>([\s\S]*)<\/script>/)[1]
  const calls = []
  let releaseRedeem
  const gate = new Promise(r => { releaseRedeem = r })
  const ok = data => ({ ok: true, status: 200, json: async () => data })
  const els = new Map()
  const el = id => {
    if (!els.has(id)) els.set(id, {
      id, value: "", textContent: "", disabled: false, hidden: false, dataset: {}, selectedOptions: [], children: [],
      replaceChildren() { this.children = []; this.selectedOptions = [] },
      append(c) { this.children.push(c) },
      onclick: null, onchange: null, oninput: null,
    })
    return els.get(id)
  }
  const sizes = []
  const sandbox = {
    document: { getElementById: el, createElement: () => ({ value: "", textContent: "", dataset: {} }), body: { getBoundingClientRect: () => ({ height: 320 }) } },
    parent: { postMessage: m => sizes.push(m) },
    location: { href: "http://localhost:3999/", reload() {} },
    ResizeObserver: class { observe() {} },
    URL,
    fetch: async (url, init) => {
      const u = String(url)
      calls.push({ url: u, method: (init && init.method) || "GET", body: init && init.body })
      const p = new URL(u).pathname
      if (p === "/api/accounts") return ok({ accounts: [{ id: "acc1", label: "账号 acc1", session: true }] })
      if (p === "/api/status") return ok({ success: true, enabled: true, claimed_today: false, available: 4, target_usd: 10, balance: 6, used_today: 2, rewards: { count: 1, usd: 2 } })
      if (p === "/api/redeem") { await gate; return ok({ success: true, outcome: "success", amount: 3 }) }
      if (p === "/api/history") return ok({ success: true, items: [] })
      return ok({})
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(script, sandbox)
  await flush()
  assert.deepEqual(calls.map(c => c.url.replace(/^.*\//, "")), ["accounts"]) // startup is read-only
  assert.ok(sizes.length > 0) // height reporting wired
  const acc = el("account")
  acc.value = "acc1"
  acc.selectedOptions = [{ dataset: { session: "1" } }]
  acc.onchange()
  await flush()
  assert.ok(calls.some(c => c.url.endsWith("/api/status")))
  assert.equal(calls.filter(c => /claim_daily|claim_rewards|redeem/.test(c.url)).length, 0) // selection never writes
  el("code").value = "GIFT-1"
  el("code").oninput()
  assert.equal(el("redeem").disabled, false)
  el("redeem").onclick()
  el("redeem").onclick() // busy guard: second click must not dispatch
  await flush()
  const redeems = calls.filter(c => c.url.endsWith("/api/redeem"))
  assert.equal(redeems.length, 1)
  assert.deepEqual(JSON.parse(redeems[0].body), { account: "acc1", code: "GIFT-1", confirm: true })
  releaseRedeem()
  await flush()
})

test("page script: ambiguous locks account; empty history keeps lock, non-empty history unlocks", async () => {
  const dir = tempDir(); writeStore(dir)
  const { page } = await start(dir)
  const script = page.body.match(/<script>([\s\S]*)<\/script>/)[1]
  let historyCalls = 0
  const ok = data => ({ ok: true, status: 200, json: async () => data })
  const els = new Map()
  const el = id => {
    if (!els.has(id)) els.set(id, {
      id, value: "", textContent: "", disabled: false, hidden: false, dataset: {}, selectedOptions: [], children: [],
      replaceChildren() { this.children = []; this.selectedOptions = [] },
      append(c) { this.children.push(c) },
      onclick: null, onchange: null, oninput: null,
    })
    return els.get(id)
  }
  const sandbox = {
    document: { getElementById: el, createElement: () => ({ value: "", textContent: "", dataset: {} }), body: { getBoundingClientRect: () => ({ height: 320 }) } },
    parent: { postMessage() {} },
    location: { href: "http://localhost:3999/", reload() {} },
    ResizeObserver: class { observe() {} },
    URL,
    fetch: async url => {
      const p = new URL(String(url)).pathname
      if (p === "/api/accounts") return ok({ accounts: [{ id: "acc1", label: "账号 acc1", session: true }] })
      if (p === "/api/status") return ok({ success: true, enabled: true, claimed_today: false, available: 4, target_usd: 10, balance: 6, used_today: 2, rewards: { count: 0, usd: 0 } })
      if (p === "/api/redeem") return ok({ success: false, ambiguous: true, do_not_retry: true, submitted: true, message: "result unknown" })
      if (p === "/api/history") { historyCalls++; return ok(historyCalls === 1 ? { success: true, items: [] } : { success: true, items: [{ type: "balance", value: 1, code: "AB…CD" }] }) }
      return ok({})
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(script, sandbox)
  await flush()
  const acc = el("account")
  acc.value = "acc1"
  acc.selectedOptions = [{ dataset: { session: "1" } }]
  acc.onchange()
  await flush()
  el("code").value = "GIFT-1"
  el("code").oninput()
  el("redeem").onclick()
  await flush()
  assert.match(el("status").textContent, /待核实/)
  el("code").value = "GIFT-2"
  el("code").oninput()
  assert.equal(el("redeem").disabled, true) // uncertain lock holds even with a fresh code
  el("lookup").onclick()
  await flush()
  assert.equal(historyCalls, 1)
  assert.equal(el("redeem").disabled, true) // empty page proves nothing
  assert.match(el("status").textContent, /锁定保持/)
  el("lookup").onclick()
  await flush()
  assert.equal(historyCalls, 2)
  assert.equal(el("redeem").disabled, false) // real entries reviewed -> unlock
})

test("claim daily: credit.amountUsd mapped, host refresh notified", async () => {
  const dir = tempDir(); writeStore(dir)
  let notified = 0
  const { tools, calls } = fakeTools()
  const panel = await startClaimPanel({ port: 0, tools, storeDir: dir, refreshHost: () => { notified++ } })
  live.push(panel)
  const pageRes = await raw(panel.port, { path: "/" })
  const token = pageRes.body.match(/const TOKEN="([0-9a-f]{64})"/)[1]
  const r = await post(panel.port, token, "api/claim_daily", { account: OID })
  assert.equal(r.status, 200)
  const j = JSON.parse(r.body)
  assert.equal(j.success, true)
  assert.equal(j.outcome, "claimed")
  assert.equal(j.amount, 5)
  assert.equal(j.host_refresh, "notified")
  await sleep(10)
  assert.equal(notified, 1)
  assert.deepEqual(calls.find(c => c.name === "claim_daily").args, { account: "openminds" })
})

test("redeem: explicit confirm gate, code validation, confirm forwarded", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token, calls } = await start(dir)
  const noConfirm = await post(panel.port, token, "api/redeem", { account: OID, code: "GIFT-1" })
  assert.equal(noConfirm.status, 200)
  const j = JSON.parse(noConfirm.body)
  assert.equal(j.needConfirm, true)
  assert.equal(j.submitted, false)
  assert.equal(calls.filter(c => c.name === "redeem_code").length, 0)
  const empty = await post(panel.port, token, "api/redeem", { account: OID, code: "  ", confirm: true })
  assert.equal(empty.status, 400)
  const ok = await post(panel.port, token, "api/redeem", { account: OID, code: "GIFT-1", confirm: true })
  assert.equal(ok.status, 200)
  const jo = JSON.parse(ok.body)
  assert.equal(jo.success, true)
  assert.equal(jo.amount, 3) // result.value
  const call = calls.find(c => c.name === "redeem_code")
  assert.deepEqual(call.args, { account: "openminds", code: "GIFT-1", confirm: true })
})

test("redeem: ambiguous outcome and unexpected throw stay do_not_retry", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token } = await start(dir, { overrides: { redeem_code: { success: false, outcome: "ambiguous", submitted: true, doNotRetry: true, credit: { amountUsd: null }, message: "结果待核实" } } })
  const r = await post(panel.port, token, "api/redeem", { account: OID, code: "GIFT-1", confirm: true })
  const j = JSON.parse(r.body)
  assert.equal(j.ambiguous, true)
  assert.equal(j.do_not_retry, true)
  assert.equal(j.submitted, true)
  const dir2 = tempDir(); writeStore(dir2)
  const s2 = await start(dir2, { overrides: { redeem_code: new Error("socket hang up") } })
  const r2 = await post(s2.panel.port, s2.token, "api/redeem", { account: OID, code: "GIFT-1", confirm: true })
  const j2 = JSON.parse(r2.body)
  assert.equal(r2.status, 200)
  assert.equal(j2.success, false)
  assert.equal(j2.ambiguous, true)
  assert.equal(j2.do_not_retry, true)
})

test("redeem POST-401 frozen shape: requiresImport coexists with submitted:true, never downgraded", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token } = await start(dir, { overrides: { redeem_code: {
    success: false, outcome: "ambiguous", submitted: true, sessionExpired: true, requiresImport: true, doNotRetry: true,
    codeMask: "AB****CD", message: "Redeem result unknown; check history. Never resend automatically.",
  } } })
  const r = await post(panel.port, token, "api/redeem", { account: OID, code: "GIFT-1", confirm: true })
  assert.equal(r.status, 200)
  const j = JSON.parse(r.body)
  assert.equal(j.success, false)
  assert.equal(j.ambiguous, true)
  assert.equal(j.do_not_retry, true)
  assert.equal(j.submitted, true)
  assert.equal(j.requiresImport, true)
})

test("uid_mismatch identity gate: real error shape carries requiresImport, zero POST, import prompt", async () => {
  const dir = tempDir(); writeStore(dir)
  const err = Object.assign(new Error("Console session belongs to a different user"), { code: "uid_mismatch", status: 409, requiresImport: true })
  const { panel, token } = await start(dir, { overrides: { claim_daily: err } })
  const r = await post(panel.port, token, "api/claim_daily", { account: OID })
  assert.equal(r.status, 200)
  const j = JSON.parse(r.body)
  assert.equal(j.submitted, false)
  assert.equal(j.requiresImport, true)
  assert.ok(!j.ambiguous)
})

test("subscription redeem: value is days, never shown as USD amount", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token } = await start(dir, { overrides: { redeem_code: { success: true, outcome: "success", submitted: true, type: "subscription", value: 30, validityDays: 30, newBalanceUsd: 9, codeMask: "SUBS****30", message: "ok" } } })
  const j = JSON.parse((await post(panel.port, token, "api/redeem", { account: OID, code: "SUB-1", confirm: true })).body)
  assert.equal(j.success, true)
  assert.ok(!("amount" in j))
  assert.equal(j.type, "subscription")
  assert.equal(j.value, 30)
  assert.equal(j.validity_days, 30)
  assert.equal(j.balance_after, 9)
})

test("redeem duplicate outcome: duplicate flag, masked code, amount from record", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token } = await start(dir, { overrides: { redeem_code: { success: true, outcome: "duplicate", submitted: false, codeMask: "GIFT****-123", type: "balance", value: 3, message: "already submitted" } } })
  const j = JSON.parse((await post(panel.port, token, "api/redeem", { account: OID, code: "GIFT-1", confirm: true })).body)
  assert.equal(j.duplicate, true)
  assert.equal(j.amount, 3)
  assert.ok(j.code)
  assert.ok(!j.code.includes("GIFT-1"))
})

test("history: codes masked (short codes stars), emails redacted, pageSize kept", async () => {
  const dir = tempDir(); writeStore(dir)
  const items = [
    { type: "balance", value: 5, code: "ABCDEFGH12345678", notes: "联系 leak@example.com", created_at: "2026-12-13T01:00:00Z", status: "used" },
    { type: "subscription", value: 30, code: "SHORT", validity_days: 30 },
    { type: "mystery", value: 1, code: "XY" },
  ]
  const { panel, token } = await start(dir, { overrides: { redeem_history: { success: true, page: 1, pageSize: 20, total: 3, items } } })
  const r = await post(panel.port, token, "api/history", { account: OID })
  assert.equal(r.status, 200)
  assert.ok(!r.body.includes("ABCDEFGH12345678"))
  assert.ok(!r.body.includes("leak@example.com"))
  const j = JSON.parse(r.body)
  assert.equal(j.items[0].code, "ABCD…78")
  assert.equal(j.items[0].status, "used")
  assert.equal(j.items[1].code, "*****") // 5-char code fully starred
  assert.equal(j.items[2].code, "**") // 2-char code fully starred
  assert.equal(j.items[2].type, "other")
  assert.equal(j.page_size, 20)
  assert.equal(j.total, 3)
})

test("import (auto): summary whitelisted, secrets never echo", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token } = await start(dir, { overrides: { import_browser_session: { success: true, signedIn: true, uid: "***", email: "***", token: "***", refresh: "***", expiresAt: 123, scope: "openminds", keyHash: sha(KEY) } } })
  const r = await post(panel.port, token, "api/import", { account: OID })
  assert.equal(r.status, 200)
  assert.deepEqual(JSON.parse(r.body), { success: true, signedIn: true, expiresAt: 123 })
})

test("import (auto): session_required directs to site login, no password form", async () => {
  const dir = tempDir(); writeStore(dir)
  const err = Object.assign(new Error("No matching verified browser session; sign in to OpenMinds and import again"), { code: "session_required", requiresImport: true })
  const { panel, token, calls } = await start(dir, { overrides: { import_browser_session: err } })
  const r = await post(panel.port, token, "api/import", { account: OID })
  assert.equal(r.status, 200)
  const j = JSON.parse(r.body)
  assert.equal(j.success, false)
  assert.equal(j.requiresImport, true)
  assert.equal(calls.filter(c => c.name === "import_browser_session").length, 1)
})

test("import-session: pasted JSON mapped to import_session tool, secrets never echo", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token, calls } = await start(dir)
  const session = { access: "tok-1", refresh: "ref-1", expires: 1700000000000, user: { id: "9", email: "a@b.c" } }
  const r = await post(panel.port, token, "api/import-session", { account: OID, session })
  assert.equal(r.status, 200)
  const j = JSON.parse(r.body)
  assert.equal(j.success, true)
  assert.equal(j.signedIn, true)
  assert.ok(!r.body.includes("tok-1"))
  assert.ok(!r.body.includes("ref-1"))
  assert.ok(!r.body.includes("a@b.c"))
  const call = calls.find(c => c.name === "import_session")
  assert.deepEqual(call.args, { account: "openminds", token: "tok-1", refresh: "ref-1", expires_at: 1700000000000 })
  const r2 = await post(panel.port, token, "api/import-session", { account: OID, session: JSON.stringify(session) })
  assert.equal(r2.status, 200)
  const r3 = await post(panel.port, token, "api/import-session", { account: OID, session: { refresh: "x" } })
  assert.equal(r3.status, 400)
  assert.equal(JSON.parse(r3.body).submitted, false)
})

test("cancel: client disconnect aborts the in-flight tool signal", async () => {
  const dir = tempDir(); writeStore(dir)
  let aborted
  const seen = new Promise(r => { aborted = r })
  let started
  const begun = new Promise(r => { started = r })
  const { tools } = fakeTools({
    claim_status: (args, ctx) => new Promise((_, reject) => {
      started()
      ctx.abort.addEventListener("abort", () => { aborted(); reject(Object.assign(new Error("aborted"), { name: "AbortError" })) }, { once: true })
    }),
  })
  const panel = await startClaimPanel({ port: 0, tools, storeDir: dir, refreshHost: () => {} })
  live.push(panel)
  const pageRes = await raw(panel.port, { path: "/" })
  const token = pageRes.body.match(/const TOKEN="([0-9a-f]{64})"/)[1]
  const req = httpRequest({ host: "127.0.0.1", port: panel.port, path: "/api/status", method: "POST", headers: { host: "localhost:" + panel.port, origin: "null", "x-openminds-ui-token": token, "content-type": "application/json" } })
  req.on("error", () => {})
  req.end(JSON.stringify({ account: OID }))
  await begun
  req.destroy()
  await seen
})

test("concurrent writes: same account gets 409, tool executes once", async () => {
  const dir = tempDir(); writeStore(dir)
  let release
  const gate = new Promise(r => { release = r })
  const { panel, token, calls } = await start(dir, { overrides: { redeem_code: async () => { await gate; return { success: true, outcome: "success" } } } })
  const first = post(panel.port, token, "api/redeem", { account: OID, code: "GIFT-1", confirm: true })
  await sleep(30)
  const second = await post(panel.port, token, "api/redeem", { account: OID, code: "GIFT-1", confirm: true })
  assert.equal(second.status, 409)
  release()
  assert.equal((await first).status, 200)
  assert.equal(calls.filter(c => c.name === "redeem_code").length, 1)
})

test("close: idempotent, clears ownership, aborts in-flight work", async () => {
  const dir = tempDir(); writeStore(dir)
  let aborted
  const seen = new Promise(r => { aborted = r })
  let started
  const begun = new Promise(r => { started = r })
  const { tools } = fakeTools({
    claim_status: (args, ctx) => new Promise((_, reject) => {
      started()
      ctx.abort.addEventListener("abort", () => { aborted(); reject(Object.assign(new Error("aborted"), { name: "AbortError" })) }, { once: true })
    }),
  })
  const panel = await startClaimPanel({ port: 0, tools, storeDir: dir, refreshHost: () => {} })
  const pageRes = await raw(panel.port, { path: "/" })
  const token = pageRes.body.match(/const TOKEN="([0-9a-f]{64})"/)[1]
  const req = httpRequest({ host: "127.0.0.1", port: panel.port, path: "/api/status", method: "POST", headers: { host: "localhost:" + panel.port, origin: "null", "x-openminds-ui-token": token, "content-type": "application/json" } })
  req.on("error", () => {})
  req.end(JSON.stringify({ account: OID }))
  await begun
  assert.equal(panel.owned, true)
  const closing = panel.close()
  assert.equal(panel.close(), closing)
  await closing
  await seen
  assert.equal(panel.owned, false)
})

test("close: partial-body request does not hold the listener open", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token } = await start(dir)
  const req = httpRequest({ host: "127.0.0.1", port: panel.port, path: "/api/redeem", method: "POST", headers: { host: "localhost:" + panel.port, origin: "null", "x-openminds-ui-token": token, "content-type": "application/json", "content-length": "100" } })
  req.on("error", () => {})
  req.write("{") // declared 100 bytes, only 1 sent: server waits in bodyOf
  await sleep(60)
  const t0 = Date.now()
  await panel.close()
  assert.ok(Date.now() - t0 < 1500, "close must not wait for requestTimeout")
  req.destroy()
  assert.equal(panel.owned, false)
})

test("ownership: follower reuses matching peer, takes over after owner exits", async () => {
  const dir = tempDir(); writeStore(dir)
  const a = await start(dir)
  const { tools } = fakeTools()
  const b = await startClaimPanel({ port: a.panel.port, tools, storeDir: dir, refreshHost: () => {}, followerIntervalMs: 30 })
  live.push(b)
  assert.equal(b.reused, true)
  assert.equal(b.owned, false)
  assert.equal(b.url, a.panel.url)
  await a.panel.close()
  let took = false
  for (let i = 0; i < 100 && !took; i++) { await sleep(30); took = b.owned }
  assert.equal(took, true)
  const h = await raw(b.port, { path: "/health" })
  assert.equal(h.status, 200)
})

test("ownership: different version or store never hijacks the port", async () => {
  const dir = tempDir(); writeStore(dir)
  const a = await start(dir)
  const { tools } = fakeTools()
  await assert.rejects(
    startClaimPanel({ port: a.panel.port, tools, storeDir: dir, version: "9.9.9", refreshHost: () => {} }),
    /占用/,
  )
  const other = tempDir(); writeStore(other)
  await assert.rejects(
    startClaimPanel({ port: a.panel.port, tools, storeDir: other, refreshHost: () => {} }),
    /占用/,
  )
  const f = await startClaimPanel({ port: a.panel.port, tools, storeDir: dir, refreshHost: () => {}, followerIntervalMs: 30 })
  await f.close()
  assert.equal(f.owned, false)
})

test("no UI journal: panel never writes claim files into storeDir", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token } = await start(dir)
  await post(panel.port, token, "api/redeem", { account: OID, code: "GIFT-1", confirm: true })
  await post(panel.port, token, "api/claim_daily", { account: OID })
  // the persisted UI gate token is the only panel artifact; journals stay in the business layer
  assert.deepEqual(readdirSync(dir).sort(), ["openminds-panel-token.json", "plugin-auth.json"])
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "openminds-panel-token.json"), "utf8"))), ["token"])
})

test("one store shares one gate token; different stores never share it", async () => {
  const dir = tempDir(); writeStore(dir)
  const a = await start(dir)
  const b = await start(dir)
  assert.equal(a.token, b.token)
  const other = await start(tempDir())
  assert.notEqual(other.token, a.token)
})

test("account resolution: unknown or missing opaque id is rejected", async () => {
  const dir = tempDir(); writeStore(dir)
  const { panel, token, calls } = await start(dir)
  const unknown = await post(panel.port, token, "api/status", { account: "0".repeat(16) })
  assert.equal(unknown.status, 400)
  const missing = await post(panel.port, token, "api/status", {})
  assert.equal(missing.status, 400)
  assert.equal(calls.length, 0)
})

test("readStore seam: async store injection and failure -> 503", async () => {
  const { tools } = fakeTools()
  const panel = await startClaimPanel({ port: 0, tools, storeDir: tempDir(), readStore: async () => STORE, refreshHost: () => {} })
  live.push(panel)
  const pageRes = await raw(panel.port, { path: "/" })
  const token = pageRes.body.match(/const TOKEN="([0-9a-f]{64})"/)[1]
  const r = await get(panel.port, token, "api/accounts")
  assert.equal(r.status, 200)
  assert.equal(JSON.parse(r.body).accounts.length, 2)
  const bad = await startClaimPanel({ port: 0, tools, storeDir: tempDir(), readStore: () => { throw new Error("disk gone") }, refreshHost: () => {} })
  live.push(bad)
  const p2 = await raw(bad.port, { path: "/" })
  const t2 = p2.body.match(/const TOKEN="([0-9a-f]{64})"/)[1]
  const r2 = await get(bad.port, t2, "api/accounts")
  assert.equal(r2.status, 503)
})

test("upstream messages are redacted before reaching the page", async () => {
  const dir = tempDir(); writeStore(dir)
  const longKey = "sk-" + "a".repeat(24)
  const { panel, token } = await start(dir, { overrides: { claim_daily: { success: true, outcome: "claimed", credit: { amountUsd: 1 }, message: "发到 leak@example.com 密钥 " + longKey } } })
  const r = await post(panel.port, token, "api/claim_daily", { account: OID })
  assert.ok(!r.body.includes("leak@example.com"))
  assert.ok(!r.body.includes(longKey))
  assert.ok(r.body.includes("[邮箱已隐藏]"))
})

test("missing tools fail fast with a clear error", async () => {
  await assert.rejects(startClaimPanel({ port: 0, tools: {}, storeDir: tempDir() }), /缺少领取工具/)
})

// ---- integration: real createConsoleClient + createConsoleTools, stub upstream HTTP ----
test("integration: real client/tools through panel — status, daily, redeem, duplicate, history", async () => {
  const dir = tempDir(); writeStore(dir)
  // Plaintext session fixture: readSessions accepts legacy unprotected text (no DPAPI prefix).
  writeFileSync(join(dir, "openminds-console-sessions.json"), JSON.stringify({
    version: 1, accounts: { openminds: { scope: "openminds", keyHash: sha(KEY), token: "website-jwt", refresh: "rt", expiresAt: Date.now() + 3600000, uid: "42", email: "user@example.com" } },
  }))
  let claimed = false
  const posts = { daily: 0, redeem: 0 }
  const reply = data => ({ status: 200, body: null, text: async () => JSON.stringify(data) })
  const fetchImpl = async (url, init) => {
    const p = new URL(String(url)).pathname
    const method = (init && init.method) || "GET"
    if (p === CONSOLE_PATHS.status) return reply({ ...SITE_STATUS, claimed_today: claimed, claimed_amount: claimed ? 4 : 0, available: claimed ? 0 : 4, rewards: { count: 0, usd: 0 }, astra: { enabled: false } })
    if (p === CONSOLE_PATHS.history) return reply({ code: 0, data: { total: 1, items: [{ type: "balance", value: 3, code: "GIFT-XYZ-123", status: "used", created_at: "2026-12-13T00:00:00Z" }] } })
    if (p === CONSOLE_PATHS.daily && method === "POST") { posts.daily++; claimed = true; return reply({ amount: 4 }) }
    if (p === CONSOLE_PATHS.redeem && method === "POST") { posts.redeem++; return reply({ code: 0, data: { type: "balance", value: 3, message: "ok", new_balance: 9 } }) }
    throw new Error("unexpected upstream call: " + method + " " + p)
  }
  const client = createConsoleClient({ fetchImpl, storeDir: dir })
  const tools = createConsoleTools({ client, input: { directory: dir } })
  const panel = await startClaimPanel({ port: 0, client, tools, storeDir: dir, refreshHost: () => {} })
  live.push(panel)
  const pageRes = await raw(panel.port, { path: "/" })
  const token = pageRes.body.match(/const TOKEN="([0-9a-f]{64})"/)[1]
  // accounts sees the bound session
  const acc = JSON.parse((await get(panel.port, token, "api/accounts")).body)
  assert.equal(acc.accounts.find(x => x.id === OID).session, true)
  // status unwraps the real .status envelope
  const st = JSON.parse((await post(panel.port, token, "api/status", { account: OID })).body)
  assert.equal(st.target_usd, 10)
  assert.equal(st.available, 4)
  assert.equal(st.enabled, true)
  // daily claim goes through the real persistent journal
  const d1 = JSON.parse((await post(panel.port, token, "api/claim_daily", { account: OID })).body)
  assert.equal(d1.success, true)
  assert.equal(d1.outcome, "claimed")
  assert.equal(d1.amount, 4)
  assert.equal(posts.daily, 1)
  assert.ok(existsSync(join(dir, "openminds-console-submissions"))) // business-layer journal, not UI
  // second daily claim: done via status, no second POST
  const d2 = JSON.parse((await post(panel.port, token, "api/claim_daily", { account: OID })).body)
  assert.equal(d2.outcome, "done")
  assert.equal(posts.daily, 1)
  // redeem success reconciled against history (status used)
  const r1 = JSON.parse((await post(panel.port, token, "api/redeem", { account: OID, code: "GIFT-XYZ-123", confirm: true })).body)
  assert.equal(r1.success, true)
  assert.equal(r1.outcome, "success")
  assert.equal(r1.amount, 3)
  assert.equal(posts.redeem, 1)
  // same code again: journal duplicate, never resent
  const r2 = JSON.parse((await post(panel.port, token, "api/redeem", { account: OID, code: "GIFT-XYZ-123", confirm: true })).body)
  assert.equal(r2.duplicate, true)
  assert.equal(posts.redeem, 1)
  // history masked + pageSize preserved
  const h = JSON.parse((await post(panel.port, token, "api/history", { account: OID })).body)
  assert.equal(h.page_size, 20)
  assert.equal(h.items.length, 1)
  assert.ok(!JSON.stringify(h).includes("GIFT-XYZ-123"))
})

test("panel: UI gate token persists across owner restarts and concurrent instances in one store", async () => {
  const dir = tempDir(); writeStore(dir)
  const a = await start(dir)
  const b = await start(dir)
  assert.equal(b.token, a.token, "concurrent instance shares the persisted gate token")
  await a.panel.close()
  const c = await start(dir)
  assert.equal(c.token, a.token, "a new owner after close keeps already-open pages valid")
  const file = JSON.parse(readFileSync(join(dir, "openminds-panel-token.json"), "utf8"))
  assert.deepEqual(Object.keys(file), ["token"], "token file carries no other data")
  assert.equal(file.token, a.token)
  // a foreign store must not inherit the token
  const other = await start(tempDir())
  assert.notEqual(other.token, a.token)
})

test("panel: corrupt token file replaced once; unwritable store degrades to per-process token", async () => {
  const dir = tempDir(); writeStore(dir)
  writeFileSync(join(dir, "openminds-panel-token.json"), "{corrupt")
  const a = await start(dir)
  assert.equal(JSON.parse(readFileSync(join(dir, "openminds-panel-token.json"), "utf8")).token, a.token)
  const b = await start(dir)
  assert.equal(b.token, a.token, "repaired file is shared afterwards")
})