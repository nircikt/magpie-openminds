import test from "node:test"
import assert from "node:assert/strict"
import { setImmediate as immediate } from "node:timers/promises"
import { OpenMindsPlugin } from "../index.mjs"
import { createCatalogReader, FELL_BACK } from "../src/catalog.mjs"
import { mapUsage, readUsage } from "../src/usage.mjs"
import { FLOOR } from "../src/provider.mjs"

const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })
const live = () => json({ data: [{ id: "audit2-live" }] })
const reader = (fetchImpl) => createCatalogReader({ fetchImpl, userAgent: "audit2" })
const usage = (fetchImpl, extra = {}) => readUsage({ fetchImpl, key: "audit2-key", userAgent: "audit2", cache: new Map(), ...extra })

// The source must be measured, not a rewritten approximation of its expressions.
test("audit2 loader: a failing credential store still returns a controlled 503 fetch", async () => {
  const p = await OpenMindsPlugin({}, { fetch: async () => { throw new Error("unexpected network") } })
  const loader = await p.auth.loader(async () => { throw new Error("credential store unavailable") })
  const response = await loader.fetch("https://openminds.one/v1/models")
  assert.equal(response.status, 503)
  assert.equal(response.headers.get("x-magpie-sign-in"), "kept")
})

test("audit2 usage hook: credential read failure is observable and kept", async () => {
  const p = await OpenMindsPlugin({}, { fetch: async () => { throw new Error("unexpected network") } })
  const out = await p.auth.usage(async () => { throw new Error("credential store unavailable") })
  assert.equal(out.signIn, "kept")
  assert.match(out.error, /credential|凭据|登录态/i)
})

test("audit2 usage hook: synchronous getter resolves without assuming Promise.catch", async () => {
  const p = await OpenMindsPlugin({}, { fetch: async () => json({ remaining: 17 }) })
  const out = await p.auth.usage(() => ({ key: "audit2-sync-key" }))
  assert.equal(out.windows[0].balance, 17)
})

for (const [code, signIn] of [["INVALID_API_KEY", "expired"], ["rate_limit_error", "kept"], ["overloaded_error", "kept"]]) {
  test(`audit2 usage: HTTP 200 ${code} is an error and uses the failure TTL`, async () => {
    const cache = new Map()
    const out = await usage(async () => json({ error: { code, message: "audit2 upstream error" } }), { cache })
    assert.equal(out.signIn, signIn)
    assert.match(out.error, /audit2 upstream error/)
    assert.equal(cache.get("audit2-key").failed, true)
  })
}

test("audit2 catalog: HTTP 200 failed envelope with data is not cached as live", async () => {
  const catalog = reader(async () => json({ success: false, code: "INVALID_API_KEY", data: [{ id: "audit2-live" }] }))
  const out = await catalog.read("audit2-key")
  assert.equal(out[FELL_BACK], true)
  assert.equal(Object.hasOwn(out, "audit2-live"), false)
})

test("audit2 catalog: first caller abort does not poison a healthy coalesced caller", async () => {
  let release
  let calls = 0
  const catalog = reader((url, init) => {
    calls++
    return new Promise((resolve, reject) => {
      release = () => resolve(live())
      init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })
    })
  })
  const ctrl = new AbortController()
  const first = catalog.read("audit2-key", { signal: ctrl.signal })
  const second = catalog.read("audit2-key")
  ctrl.abort()
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a[FELL_BACK], true)
  assert.equal(b[FELL_BACK], false)
  assert.ok(b["audit2-live"])
  assert.equal(calls, 1)
})

test("audit2 catalog: joining caller cancellation is prompt while owner keeps running", async () => {
  let release
  const catalog = reader(() => new Promise((resolve) => { release = () => resolve(live()) }))
  const owner = catalog.read("audit2-key")
  const ctrl = new AbortController()
  let joinedSettled = false
  const joined = catalog.read("audit2-key", { signal: ctrl.signal }).then((out) => { joinedSettled = true; return out })
  ctrl.abort()
  await immediate()
  const settledBeforeRelease = joinedSettled
  release()
  const [a, b] = await Promise.all([owner, joined])
  assert.equal(settledBeforeRelease, true)
  assert.equal(a[FELL_BACK], false)
  assert.equal(b[FELL_BACK], true)
})

test("audit2 catalog: caller abort after headers interrupts a hanging body", async () => {
  const ctrl = new AbortController()
  let bodyCtrl
  let bodyCancelled = false
  const catalog = reader(async () => new Response(new ReadableStream({
    start(c) { bodyCtrl = c },
    cancel() { bodyCancelled = true },
  })))
  let settled = false
  const pending = catalog.read("audit2-key", { signal: ctrl.signal }).then((out) => { settled = true; return out })
  await immediate()
  ctrl.abort()
  await immediate()
  const settledBeforeRelease = settled
  const cancelledBeforeRelease = bodyCancelled
  try { bodyCtrl.enqueue(new TextEncoder().encode('{"data":[{"id":"audit2-live"}]}')); bodyCtrl.close() } catch {}
  await pending
  assert.equal(settledBeforeRelease, true)
  assert.equal(cancelledBeforeRelease, true)
})

for (const kind of ["catalog", "usage"]) {
  test(`audit2 ${kind}: an injected transport ignoring signal still obeys own timeout`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    let release
    let settled = false
    let transportSignal
    const fetchImpl = (url, init) => {
      transportSignal = init.signal
      return new Promise((resolve) => { release = () => resolve(kind === "catalog" ? live() : json({ remaining: 17 })) })
    }
    const pending = (kind === "catalog" ? reader(fetchImpl).read("audit2-key") : usage(fetchImpl, { timeoutMs: 15_000 }))
      .then((out) => { settled = true; return out })
    t.mock.timers.tick(15_001)
    await immediate()
    const settledAtDeadline = settled
    assert.equal(transportSignal.aborted, true)
    release()
    await pending
    assert.equal(settledAtDeadline, true)
  })
}

for (const value of [true, [7]]) {
  test(`audit2 catalog: ${JSON.stringify(value)} is not a context/output number`, async () => {
    const catalog = reader(async () => json({ data: [{ id: "audit2-live", context_length: value, max_output_tokens: value }] }))
    const out = (await catalog.read("audit2-key"))["audit2-live"]
    assert.equal(out.limit.context, FLOOR.context)
    assert.equal(out.limit.output, FLOOR.output)
  })
}

test("audit2 catalog: malformed display name does not leak a non-string into host", async () => {
  const catalog = reader(async () => json({ data: [{ id: "audit2-live", name: { text: "wrong shape" } }] }))
  const model = (await catalog.read("audit2-key"))["audit2-live"]
  assert.equal(typeof model.name, "string")
  assert.equal(model.name, "audit2-live")
})

test("audit2 catalog: returned directory mutation does not change its cached source", async () => {
  const catalog = reader(async () => live())
  const first = await catalog.read("audit2-key")
  first["audit2-live"].limit.context = 1
  first["audit2-live"].capabilities.input.image = true
  const second = await catalog.read("audit2-key")
  assert.equal(second["audit2-live"].limit.context, FLOOR.context)
  assert.equal(second["audit2-live"].capabilities.input.image, false)
})

test("audit2 usage: returned window mutation does not contaminate later callers", async () => {
  const cache = new Map()
  const fetchImpl = async () => json({ remaining: 17 })
  const first = await usage(fetchImpl, { cache })
  first.windows[0].balance = 999
  const second = await usage(fetchImpl, { cache })
  assert.equal(second.windows[0].balance, 17)
})

for (const id of ["constructor", "__proto__", "toString"]) {
  test(`audit2 usage: prototype window id ${id} produces a string name`, () => {
    const out = mapUsage({ rate_limits: [{ window: id, limit: 10, used: 2 }] })
    assert.equal(typeof out.windows[0].name, "string")
    assert.equal(out.windows[0].name, id)
  })
}

test("audit2 usage: invalid date strings are omitted instead of reaching host timestamps", () => {
  const out = mapUsage({ expires_at: "not-a-date", rate_limits: [{ window: "1d", limit: 10, used: 2, reset_at: "not-a-date" }] })
  assert.equal(out.until, undefined)
  assert.equal(out.windows[0].resetsAt, undefined)
})

for (const kind of ["catalog", "usage"]) {
  test(`audit2 ${kind}: already aborted calls start no upstream work`, async () => {
    let calls = 0
    const ctrl = new AbortController()
    ctrl.abort()
    const fetchImpl = async () => { calls++; return kind === "catalog" ? live() : json({ remaining: 17 }) }
    if (kind === "catalog") await reader(fetchImpl).read("audit2-key", { signal: ctrl.signal })
    else await usage(fetchImpl, { signal: ctrl.signal })
    await immediate()
    assert.equal(calls, 0)
  })
}

test("audit2 usage: genuine TimeoutError is throttled as failure, not treated as user cancellation", async () => {
  let calls = 0
  const cache = new Map()
  const fetchImpl = async () => { calls++; throw new DOMException("The operation was aborted due to timeout", "TimeoutError") }
  const first = await usage(fetchImpl, { cache })
  const second = await usage(fetchImpl, { cache })
  assert.notEqual(first.error, "cancelled")
  assert.notEqual(second.error, "cancelled")
  assert.equal(calls, 1)
  assert.equal(cache.get("audit2-key").failed, true)
})

test("audit2 catalog: genuine TimeoutError uses failure TTL", async () => {
  let calls = 0
  const catalog = reader(async () => { calls++; throw new DOMException("The operation was aborted due to timeout", "TimeoutError") })
  await catalog.read("audit2-key")
  await catalog.read("audit2-key")
  assert.equal(calls, 1)
})

test("audit2 usage: valid percentage, zero and malformed missing values stay distinct", () => {
  assert.equal(mapUsage({ quota: { limit: 3, used: 3 } }).windows[0].used, 100)
  assert.equal(mapUsage({ quota: { limit: 3, used: 0 } }).windows[0].used, 0)
  for (const used of [null, true, [], " "]) {
    const out = mapUsage({ rate_limits: [{ window: "1d", limit: 3, used }] })
    assert.equal(Object.hasOwn(out.windows[0], "used"), false)
  }
})
