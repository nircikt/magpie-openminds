// Entry-shell + view-hint tests: real JS VM runs of ui/claim.js and the embedded
// service page script. Zero upstream network; the HTTP-level checks use port 0
// with fake tools. The shell must never navigate before an explicit click, and
// the ?view= hint must never select an account or POST.
import { test, afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { request as httpRequest } from "node:http"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { startClaimPanel } from "../src/panel.mjs"

const root = join(fileURLToPath(import.meta.url), "../..")
const ENTRY_JS = readFileSync(join(root, "ui/claim.js"), "utf8")
const ENTRY_HTML = readFileSync(join(root, "ui/claim.html"), "utf8")
const ENTRY_CSS = readFileSync(join(root, "ui/claim.css"), "utf8")
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)) }
const until = async (fn, ms = 8000) => { const t = Date.now(); while (!fn() && Date.now() - t < ms) await new Promise(r => setTimeout(r, 50)); assert.ok(fn(), "condition not met within deadline") }

const live = []
const dirs = []
afterEach(async () => {
  for (const p of live.splice(0)) await p.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

// ---- entry shell sandbox: fake magpie bridge + DOM, real script under vm ----
function entrySandbox({ providerId = "openminds", options = {}, bodyHeight = 40 } = {}) {
  const els = new Map()
  const el = id => {
    if (!els.has(id)) els.set(id, { id, disabled: true, textContent: "", onclick: null })
    return els.get(id)
  }
  const navigations = []
  const sizes = []
  const listeners = {}
  const sandbox = {
    document: { getElementById: el, body: { getBoundingClientRect: () => ({ height: bodyHeight }) } },
    parent: { postMessage: m => sizes.push(m) },
    location: { assign: u => navigations.push(u) },
    window: { addEventListener: (type, fn) => { listeners[type] = fn } },
    magpie: { ready: Promise.resolve(), context: { provider: { id: providerId } }, options: { get: async () => options } },
  }
  vm.createContext(sandbox)
  return { sandbox, el, navigations, sizes, listeners }
}

test("entry: both action buttons navigate only on click, to the correct view URLs", async () => {
  for (const [id, expected] of [["entry-daily", "http://localhost:3498/?view=daily"], ["entry-redeem", "http://localhost:3498/?view=redeem"], ["open", "http://localhost:3498/"]]) {
    const { sandbox, el, navigations, sizes } = entrySandbox()
    vm.runInContext(ENTRY_JS, sandbox)
    await flush()
    assert.equal(navigations.length, 0, "no navigation before click")
    assert.equal(el("entry-daily").disabled, false)
    assert.equal(el("entry-redeem").disabled, false)
    assert.equal(el("open").disabled, false)
    el(id).onclick()
    assert.deepEqual(navigations, [expected])
    assert.equal(el("entry-daily").disabled, true, "all entries lock after one click")
    assert.equal(el("entry-redeem").disabled, true)
    assert.equal(el("open").disabled, true)
    assert.ok(sizes.some(m => m.method === "size" && m.params.height === 560), "service height announced before navigation")
    el(id === "entry-daily" ? "entry-redeem" : "entry-daily").onclick()
    assert.equal(navigations.length, 1, "disabled second entry cannot navigate again")
  }
})

test("entry: openminds-plugin context accepted; foreign context blocked with guidance", async () => {
  const ok = entrySandbox({ providerId: "openminds-plugin" })
  vm.runInContext(ENTRY_JS, ok.sandbox)
  await flush()
  assert.equal(ok.el("entry-daily").disabled, false)
  ok.el("entry-redeem").onclick()
  assert.deepEqual(ok.navigations, ["http://localhost:3498/?view=redeem"])
  const bad = entrySandbox({ providerId: "some-other-provider" })
  vm.runInContext(ENTRY_JS, bad.sandbox)
  await flush()
  assert.match(bad.el("status").textContent, /请在 OpenMinds 设置中打开领取入口/)
  assert.equal(bad.el("entry-daily").disabled, true)
  assert.equal(bad.el("entry-redeem").disabled, true)
  assert.equal(bad.navigations.length, 0)
})

test("entry: ui===false keeps entries disabled with message, no navigation", async () => {
  const { sandbox, el, navigations } = entrySandbox({ options: { ui: false } })
  vm.runInContext(ENTRY_JS, sandbox)
  await flush()
  assert.match(el("status").textContent, /领取页面已在插件选项中关闭/)
  assert.equal(el("entry-daily").disabled, true)
  assert.equal(el("entry-redeem").disabled, true)
  assert.equal(el("open").disabled, true)
  assert.equal(el("entry-daily").onclick, null)
  assert.equal(navigations.length, 0)
})

test("entry: uiPort validation — bad values block, custom port honored, defaults to 3498", async () => {
  for (const bad of [0, -1, 65536, 1.5, "abc", "12x", {}]) {
    const { sandbox, el, navigations } = entrySandbox({ options: { uiPort: bad } })
    vm.runInContext(ENTRY_JS, sandbox)
    await flush()
    assert.match(el("status").textContent, /uiPort/, `bad port ${JSON.stringify(bad)} must surface the validation error`)
    assert.equal(el("entry-daily").disabled, true)
    assert.equal(navigations.length, 0)
  }
  for (const [raw, port] of [["3500", 3500], [3500, 3500], [undefined, 3498], [null, 3498], ["", 3498]]) {
    const { sandbox, el, navigations } = entrySandbox({ options: { uiPort: raw } })
    vm.runInContext(ENTRY_JS, sandbox)
    await flush()
    assert.equal(el("entry-daily").disabled, false)
    el("entry-daily").onclick()
    assert.deepEqual(navigations, [`http://localhost:${port}/?view=daily`])
  }
})

test("entry: compact measured height posted on ready; metrics are 13px/30px (OmniAI panel language)", async () => {
  const { sandbox, sizes } = entrySandbox({ bodyHeight: 41 })
  vm.runInContext(ENTRY_JS, sandbox)
  await flush()
  const ready = sizes.filter(m => m.method === "size" && m.params.height !== 560)
  assert.ok(ready.length > 0, "measured height reported without any click")
  assert.ok(ready.every(m => m.params.height >= 34 && m.params.height <= 120), "entry height stays compact")
  assert.ok(ready.some(m => m.params.height === 41), "height comes from the measured body rect")
  assert.match(ENTRY_CSS, /font-size:13px/)
  assert.match(ENTRY_CSS, /button\{height:30px/)
  assert.match(ENTRY_CSS, /\.entry input\{width:auto;min-width:0;height:34px/, "entry field keeps the wide 34px row")
})

test("entry HTML/CSS contract: external script, bridge, both labels, no inline token", () => {
  assert.ok(ENTRY_HTML.includes("_magpie/bridge.js"))
  assert.ok(ENTRY_HTML.includes('src="claim.js"'))
  assert.ok(ENTRY_HTML.includes('href="claim.css"'))
  assert.ok(!ENTRY_HTML.includes("const TOKEN"))
  assert.ok(ENTRY_HTML.includes('id="entry-daily"'))
  assert.ok(ENTRY_HTML.includes('id="entry-redeem"'))
  assert.ok(ENTRY_HTML.includes('id="entry-import"'), "card entry carries a one-click browser-import button")
  assert.ok(ENTRY_HTML.includes("从浏览器导入"))
  assert.ok(ENTRY_HTML.includes('id="code"'), "entry carries the shared code field row")
  assert.ok(ENTRY_HTML.includes('class="ghost"'), "panel link is the quiet tertiary control")
  assert.ok(ENTRY_HTML.includes("每日补满"))
  assert.ok(ENTRY_HTML.includes("兑换福利码"))
  assert.ok(ENTRY_JS.includes("await magpie.ready"))
  assert.ok(ENTRY_JS.includes("openminds-plugin"))
  assert.ok(ENTRY_JS.includes("3498"))
  assert.ok(ENTRY_JS.includes("http://localhost:"))
  assert.ok(!ENTRY_JS.includes("http://127.0.0.1"))
  assert.ok(ENTRY_JS.includes("location.assign"), "push, so the service page can go back to the entry")
  assert.ok(!ENTRY_JS.includes("location.replace"), "replace would strand the user in the service page")
  assert.ok(ENTRY_CSS.includes("#entry-daily"))
  assert.ok(ENTRY_CSS.includes("#entry-redeem"))
  assert.ok(ENTRY_CSS.includes(".section-head"))
})

test("entry: a typed benefit code rides to the redeem view only, never posted from the shell", async () => {
  const { sandbox, el, navigations } = entrySandbox()
  vm.runInContext(ENTRY_JS, sandbox)
  await flush()
  el("code").value = "  GIFT-2026  "
  el("entry-redeem").onclick()
  assert.deepEqual(navigations, ["http://localhost:3498/?view=redeem&code=GIFT-2026"])
  assert.equal(el("code").disabled, true, "field locks with the rest after navigating")
  // Empty field still opens the redeem view instead of dead-ending.
  const empty = entrySandbox()
  vm.runInContext(ENTRY_JS, empty.sandbox)
  await flush()
  empty.el("entry-redeem").onclick()
  assert.deepEqual(empty.navigations, ["http://localhost:3498/?view=redeem"])
})

// ---- service page sandbox: fake DOM with focus/classList/scrollIntoView ----
function pageSandbox({ search = "", status, statusError, netFailGets = 0, netFailPosts = 0, netFailStatus = 0, gateway502 = 0, historyLength = 1, accounts = [{ id: "acc1", label: "账号 acc1", session: true }], importResult = { success: true } } = {}) {
  const els = new Map()
  const focused = []
  const scrolled = []
  const classes = []
  const backs = []
  const listeners = {}
  let getFails = netFailGets, postFails = netFailPosts, statusFails = netFailStatus, gatewayFails = gateway502
  const el = id => {
    if (!els.has(id)) els.set(id, {
      id, value: "", textContent: "", disabled: false, hidden: false, dataset: {}, selectedOptions: [], children: [],
      replaceChildren() { this.children = []; this.selectedOptions = [] },
      append(c) { this.children.push(c) },
      onclick: null, onchange: null, oninput: null,
      focus() { focused.push(id) },
      scrollIntoView() { scrolled.push(id) },
      classList: { add: c => classes.push([id, c]) },
    })
    return els.get(id)
  }
  const calls = []
  const ok = data => ({ ok: true, status: 200, json: async () => data })
  const sandbox = {
    document: { getElementById: el, addEventListener: (type, fn) => { listeners[type] = fn }, createElement: () => ({ value: "", textContent: "", dataset: {} }), body: { getBoundingClientRect: () => ({ height: 320 }) } },
    parent: { postMessage() {} },
    location: { href: "http://localhost:3999/", search, reload() {} },
    history: { length: historyLength, back: () => backs.push(1) },
    ResizeObserver: class { observe() {} },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: id => clearTimeout(id),
    URL,
    fetch: async (url, init) => {
      const u = String(url)
      calls.push({ url: u, method: (init && init.method) || "GET", body: init && init.body })
      if (((init && init.method) || "GET") === "GET") { if (getFails > 0) { getFails--; throw new TypeError("Failed to fetch") } }
      else if (postFails > 0 && new URL(u).pathname === "/api/redeem") { postFails--; throw new TypeError("Failed to fetch") }
      const p = new URL(u).pathname
      if (p === "/api/status" && statusFails > 0) { statusFails--; throw new TypeError("Failed to fetch") }
      if (p === "/api/accounts" && gatewayFails > 0) { gatewayFails--; return { ok: false, status: 502, json: async () => ({ message: "Bad Gateway" }) } }
      if (p === "/api/accounts") return ok({ accounts })
      if (p === "/api/import") return ok(importResult)
      if (p === "/api/status") {
        if (statusError) return { ok: false, status: 403, json: async () => statusError }
        return ok(status || { success: true, enabled: true, claimed_today: false, available: 4, target_usd: 10, balance: 6, used_today: 2, rewards: { count: 0, usd: 0 } })
      }
      if (p === "/api/redeem") return ok({ success: true, outcome: "success", amount: 3 })
      if (p === "/api/history") return ok({ success: true, items: [] })
      return ok({})
    },
  }
  vm.createContext(sandbox)
  return { sandbox, el, calls, focused, scrolled, classes, backs, listeners }
}
async function serviceScript() {
  const dir = mkdtempSync(join(tmpdir(), "om-entry-")); dirs.push(dir)
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ openminds: { type: "api", key: "sk-test-aaa" } }))
  const tools = {}
  for (const n of ["claim_status", "claim_daily", "claim_rewards", "redeem_code", "redeem_history", "import_browser_session"]) tools[n] = { execute: async () => ({ success: true }) }
  const panel = await startClaimPanel({ port: 0, tools, storeDir: dir, refreshHost: () => {} })
  live.push(panel)
  const body = await new Promise((resolvePromise, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: panel.port, path: "/", headers: { host: "localhost:" + panel.port } }, res => {
      const chunks = []
      res.on("data", c => chunks.push(c))
      res.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")))
    })
    req.on("error", reject)
    req.end()
  })
  return body.match(/<script>([\s\S]*)<\/script>/)[1]
}
const select = async (el, flushFn) => {
  const acc = el("account")
  acc.value = "acc1"
  acc.selectedOptions = [{ dataset: { session: "1" } }]
  acc.onchange()
  await flushFn()
}

test("service ?view=redeem: scrolls redeem section, focuses code only after account+session, never POSTs", async () => {
  const script = await serviceScript()
  const { sandbox, el, calls, focused, scrolled, classes } = pageSandbox({ search: "?view=redeem" })
  vm.runInContext(script, sandbox)
  await flush()
  assert.ok(scrolled.includes("redeem-head"), "redeem section scrolled into view on load")
  assert.ok(!focused.includes("code"), "code not focused before an account is selected")
  assert.ok(classes.some(([id, c]) => id === "redeem-head" && c === "active"))
  assert.equal(calls.filter(c => c.method === "POST" && /claim_daily|claim_rewards|redeem/.test(c.url)).length, 0)
  await select(el, flush)
  assert.ok(focused.includes("code"), "code focused once the session is ready")
  assert.equal(focused.filter(x => x === "code").length, 1, "focus happens once")
  assert.equal(calls.filter(c => /claim_daily|claim_rewards|api\/redeem/.test(c.url)).length, 0, "view hint never writes")
})

test("service ?view=daily: scrolls daily section, focuses daily when enabled, no auto-claim", async () => {
  const script = await serviceScript()
  const { sandbox, el, calls, focused, scrolled } = pageSandbox({ search: "?view=daily" })
  vm.runInContext(script, sandbox)
  await flush()
  assert.ok(scrolled.includes("daily-head"))
  assert.ok(!focused.includes("daily"), "daily not focused before status is loaded")
  await select(el, flush)
  assert.ok(focused.includes("daily"), "daily focused once claimable")
  assert.equal(calls.filter(c => /claim_daily|claim_rewards|api\/redeem/.test(c.url)).length, 0)
})

test("service: daily button label reflects real claimed state, never a fake label", async () => {
  const script = await serviceScript()
  const claimed = pageSandbox({ search: "?view=daily", status: { success: true, enabled: true, claimed_today: true, available: 0, target_usd: 10, balance: 6, used_today: 2, rewards: { count: 0, usd: 0 } } })
  vm.runInContext(script, claimed.sandbox)
  await flush()
  assert.notEqual(claimed.el("daily").textContent, "今日已补满", "no claimed label before real status arrives")
  await select(claimed.el, flush)
  assert.equal(claimed.el("daily").textContent, "今日已补满")
  assert.equal(claimed.el("daily").disabled, true)
  assert.ok(!claimed.focused.includes("daily"), "already-claimed daily is not focused")
  const open = pageSandbox({ search: "?view=daily" })
  vm.runInContext(script, open.sandbox)
  await flush()
  await select(open.el, flush)
  assert.equal(open.el("daily").textContent, "领取今日额度")
  assert.equal(open.el("daily").disabled, false)
})

test("service: unknown or absent view value is ignored; redeem still requires confirm", async () => {
  const script = await serviceScript()
  for (const search of ["", "?view=evil", "?view=redeemx", "?otherview=redeem"]) {
    const { sandbox, el, focused, scrolled } = pageSandbox({ search })
    vm.runInContext(script, sandbox)
    await flush()
    await select(el, flush)
    assert.equal(focused.length, 0, `search ${JSON.stringify(search)} must not focus anything`)
    assert.equal(scrolled.length, 0)
  }
  const { sandbox, el, calls } = pageSandbox({ search: "?view=redeem" })
  vm.runInContext(script, sandbox)
  await flush()
  await select(el, flush)
  el("code").value = "GIFT-1"
  el("code").oninput()
  el("redeem").onclick()
  await flush()
  const redeems = calls.filter(c => c.url.endsWith("/api/redeem"))
  assert.equal(redeems.length, 1)
  assert.deepEqual(JSON.parse(redeems[0].body), { account: "acc1", code: "GIFT-1", confirm: true })
})

test("service ?code=… preset: fills the field, never POSTs, and redeem still needs a click", async () => {
  const script = await serviceScript()
  const { sandbox, el, calls } = pageSandbox({ search: "?view=redeem&code=GIFT-9" })
  vm.runInContext(script, sandbox)
  await flush()
  assert.equal(el("code").value, "GIFT-9", "pasted code lands in the masked field")
  assert.equal(calls.filter(c => c.method === "POST").length, 0, "preset never auto-submits")
  assert.equal(el("redeem").disabled, true, "no account yet: redeem stays locked")
  await select(el, flush)
  assert.equal(el("redeem").disabled, false, "account + code make redeem clickable again")
  el("redeem").onclick()
  await flush()
  const redeems = calls.filter(c => c.url.endsWith("/api/redeem"))
  assert.equal(redeems.length, 1)
  assert.deepEqual(JSON.parse(redeems[0].body), { account: "acc1", code: "GIFT-9", confirm: true })
})

test("service: 收起 walks one step back to the entry, never POSTs; a bare tab explains itself", async () => {
  const script = await serviceScript()
  const back = pageSandbox({ historyLength: 2 })
  vm.runInContext(script, back.sandbox)
  await flush()
  back.el("collapse").onclick()
  assert.equal(back.backs.length, 1, "one history step, not a fresh navigation")
  assert.equal(back.el("status").textContent, "", "no complaint when there is an entry behind")
  assert.equal(back.calls.filter(c => c.method === "POST").length, 0, "collapse never touches an account")
  assert.equal(typeof back.listeners.keydown, "function")
  back.listeners.keydown({ key: "Escape" })
  assert.equal(back.backs.length, 2, "ESC collapses too")
  // Standing alone in a tab there is nothing behind: say so instead of going nowhere.
  const alone = pageSandbox({ historyLength: 1 })
  vm.runInContext(script, alone.sandbox)
  await flush()
  alone.el("collapse").onclick()
  assert.equal(alone.backs.length, 0)
  assert.match(alone.el("status").textContent, /关闭这张卡片/)
})

test("entry: coming back re-arms the entry and shrinks the card again", async () => {
  const { sandbox, el, navigations, sizes, listeners } = entrySandbox()
  vm.runInContext(ENTRY_JS, sandbox)
  await flush()
  el("entry-daily").onclick()
  assert.deepEqual(navigations, ["http://localhost:3498/?view=daily"])
  assert.equal(el("entry-daily").disabled, true)
  assert.equal(typeof listeners.pageshow, "function", "entry listens for a restore")
  sizes.length = 0
  listeners.pageshow({ persisted: true })
  assert.equal(el("entry-daily").disabled, false, "restored entry is usable again")
  assert.equal(el("open").disabled, false)
  assert.ok(sizes.some(m => m.method === "size" && m.params.height <= 160), "card shrinks back to the entry height")
  el("open").onclick()
  assert.equal(navigations.length, 2, "and can navigate again")
})

test("HTTP: /?view=daily and /?view=redeem serve the same page with both section headers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "om-entry-")); dirs.push(dir)
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ openminds: { type: "api", key: "sk-test-aaa" } }))
  const tools = {}
  for (const n of ["claim_status", "claim_daily", "claim_rewards", "redeem_code", "redeem_history", "import_browser_session"]) tools[n] = { execute: async () => ({ success: true }) }
  const panel = await startClaimPanel({ port: 0, tools, storeDir: dir, refreshHost: () => {} })
  live.push(panel)
  for (const path of ["/?view=daily", "/?view=redeem", "/"]) {
    const res = await new Promise((resolvePromise, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: panel.port, path, headers: { host: "localhost:" + panel.port } }, r => {
        const chunks = []
        r.on("data", c => chunks.push(c))
        r.on("end", () => resolvePromise({ status: r.statusCode, body: Buffer.concat(chunks).toString("utf8") }))
      })
      req.on("error", reject)
      req.end()
    })
    assert.equal(res.status, 200)
    assert.ok(res.body.includes('id="collapse"'), "every view can collapse back to the card entry")
    assert.ok(res.body.includes("收起"))
    assert.ok(res.body.includes('id="daily-head"'))
    assert.ok(res.body.includes('id="redeem-head"'))
    assert.ok(res.body.includes("每日补满"))
    assert.ok(res.body.includes("兑换福利码"))
    assert.ok(res.body.includes("领取今日额度"))
  }
})

test("service: gate 403 keeps the reload hint; a tool 403 shows the vendor message instead", async () => {
  const script = await serviceScript()
  const cases = [
    [{ message: "页面已过期，请重新打开 OpenMinds 面板" }, "页面已更新，请点击「重新载入」后重新选择账号。"],
    [{ message: "无权访问该资源（分组或白名单限制）", code: "permission_error" }, "无权访问该资源（分组或白名单限制）"],
  ]
  for (const [statusError, expected] of cases) {
    const { sandbox, el } = pageSandbox({ statusError })
    vm.runInContext(script, sandbox)
    await flush()
    await select(el, flush)
    assert.equal(el("status").textContent, expected)
  }
})

test("service: transient GET network failure auto-retries and recovers without user action", async () => {
  const script = await serviceScript()
  const { sandbox, el, calls } = pageSandbox({ netFailGets: 2 })
  vm.runInContext(script, sandbox)
  await until(() => el("account").children.length === 2)
  const gets = calls.filter(c => c.method === "GET" && c.url.endsWith("/api/accounts"))
  assert.equal(gets.length, 3, "two transient failures then one success")
  assert.equal(el("status").textContent, "", "no error left behind after recovery")
})

test("service: POST network failure is never retried and locks the account as uncertain", async () => {
  const script = await serviceScript()
  const { sandbox, el, calls } = pageSandbox({ netFailPosts: 1 })
  vm.runInContext(script, sandbox)
  await flush()
  await select(el, flush)
  el("code").value = "GIFT-1"
  el("code").oninput()
  assert.equal(el("redeem").disabled, false, "redeem must be enabled before the click")
  el("redeem").onclick()
  await flush()
  const redeems = calls.filter(c => c.url.endsWith("/api/redeem"))
  assert.equal(redeems.length, 1, "a dispatched write must never be auto-resent: " + JSON.stringify(calls.map(c => c.method + " " + c.url)))
  assert.match(el("status").textContent, /网络中断/)
  assert.match(el("status").textContent, /待核实/)
  assert.ok(!el("status").textContent.includes("重新载入"), "uncertain guidance must not suggest a reload that clears the in-memory anti-resubmit lock")
  assert.equal(el("redeem").disabled, true, "uncertain account blocks further redeem clicks")
})

test("service: persistent GET network failure shows Chinese guidance and schedules exactly one recovery", async () => {
  const script = await serviceScript()
  const { sandbox, el, calls } = pageSandbox({ netFailGets: 99 })
  vm.runInContext(script, sandbox)
  const gets = () => calls.filter(c => c.method === "GET" && c.url.endsWith("/api/accounts")).length
  await until(() => gets() >= 6)
  assert.match(el("status").textContent, /网络中断：宿主可能刚重载，请点「重新载入」。/)
  assert.equal(gets(), 6, "initial three attempts plus one scheduled recovery of three")
  await new Promise(r => setTimeout(r, 3000))
  assert.equal(gets(), 6, "no infinite retry loop while the page stays open")
})

test("service: read-only POST (status) retries transient network failure like a GET", async () => {
  const script = await serviceScript()
  const { sandbox, el, calls } = pageSandbox({ netFailStatus: 2 })
  vm.runInContext(script, sandbox)
  await flush()
  await select(el, flush)
  await until(() => calls.filter(c => c.url.endsWith("/api/status")).length === 3 && el("cards").hidden === false)
  assert.equal(calls.filter(c => c.url.endsWith("/api/status")).length, 3, "status is a read: two failures then one success")
  assert.equal(el("cards").hidden, false)
})

test("service: GET 502 from a handing-over host retries like a network failure", async () => {
  const script = await serviceScript()
  const { sandbox, el, calls } = pageSandbox({ gateway502: 2 })
  vm.runInContext(script, sandbox)
  await until(() => el("account").children.length === 2)
  assert.equal(calls.filter(c => c.method === "GET" && c.url.endsWith("/api/accounts")).length, 3)
  assert.equal(el("status").textContent, "", "502 retries leave no error behind after recovery")
})

test("entry: 从浏览器导入 button navigates to ?import=1 on click and locks the entry", async () => {
  const { sandbox, el, navigations } = entrySandbox()
  vm.runInContext(ENTRY_JS, sandbox)
  await flush()
  assert.equal(el("entry-import").disabled, false)
  assert.equal(navigations.length, 0, "no navigation before click")
  el("entry-import").onclick()
  assert.deepEqual(navigations, ["http://localhost:3498/?import=1"])
  for (const id of ["entry-import", "entry-daily", "entry-redeem", "open"]) assert.equal(el(id).disabled, true, id + " locks after one click")
})

test("service ?import=1: sole account auto-selected and browser import runs once (one click from the card)", async () => {
  const script = await serviceScript()
  const { sandbox, el, calls } = pageSandbox({ search: "?import=1" })
  vm.runInContext(script, sandbox)
  await until(() => calls.some(c => c.url.endsWith("/api/import")))
  assert.equal(el("account").value, "acc1", "the only account is auto-selected")
  const imports = calls.filter(c => c.url.endsWith("/api/import"))
  assert.equal(imports.length, 1, "browser import runs exactly once")
  assert.deepEqual(JSON.parse(imports[0].body), { account: "acc1" })
  assert.equal(calls.filter(c => /claim_daily|claim_rewards|api\/redeem/.test(c.url)).length, 0, "import never claims or redeems")
})

test("service ?import=1: import failure surfaces guidance and is not auto-retried", async () => {
  const script = await serviceScript()
  const { sandbox, el, calls } = pageSandbox({ search: "?import=1", importResult: { success: false, message: "浏览器中没有可用的官网登录态" } })
  vm.runInContext(script, sandbox)
  await until(() => calls.some(c => c.url.endsWith("/api/import")))
  await flush()
  assert.match(el("status").textContent, /浏览器中没有可用的官网登录态/)
  assert.match(el("status").textContent, /登录 openminds\.one/)
  assert.equal(calls.filter(c => c.url.endsWith("/api/import")).length, 1, "a failed import is not auto-resent")
})

test("service ?import=1: multiple accounts are not auto-imported; the user must choose", async () => {
  const script = await serviceScript()
  const { sandbox, el, calls } = pageSandbox({ search: "?import=1", accounts: [{ id: "acc1", label: "账号 acc1", session: true }, { id: "acc2", label: "账号 acc2", session: false }] })
  vm.runInContext(script, sandbox)
  await until(() => el("account").children.length === 3)
  await flush()
  assert.equal(el("account").value, "", "no silent pick among several accounts")
  assert.equal(calls.filter(c => c.url.endsWith("/api/import")).length, 0, "no import before an explicit account choice")
  assert.match(el("status").textContent, /请先在上方选择账号/)
})

test("service: normal open (no ?import=1) still requires explicit account selection", async () => {
  const script = await serviceScript()
  const { sandbox, el, calls } = pageSandbox({ search: "" })
  vm.runInContext(script, sandbox)
  await until(() => el("account").children.length === 2)
  await flush()
  assert.equal(el("account").value, "", "normal flow does not auto-select")
  assert.equal(calls.filter(c => c.url.endsWith("/api/import")).length, 0, "normal flow never auto-imports")
})
