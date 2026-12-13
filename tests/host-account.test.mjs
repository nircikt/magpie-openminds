import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHostAccount, mapConsoleWindows, chatKey } from '../src/host-account.mjs'
import { createConsoleTools } from '../src/console-tools.mjs'

const status = { target_usd: 200, used_today: 33.71, balance: 180.8456, bonus_left: 3, astra: { enabled: true, left: 13.38 }, claimed_today: true }
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'om-host-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'plugin-auth.json'), JSON.stringify({ openminds: { key: 'sk-test-1' }, 'openminds#two': { key: 'sk-test-2' } }))
  return dir
}

test('console daily window subtracts permanent wallet and keeps authoritative usage', () => {
  const out = mapConsoleWindows(status, { actions: true, sessionReady: true, claimedToday: true })
  assert.equal(out.windows[0].amount, 33.71)
  assert.equal(out.windows[0].limit, 200)
  assert.equal(out.windows[0].used, 33.71 / 200 * 100)
  assert.equal(out.windows[0].display, '余 $177.85')
  for (const w of out.windows.slice(1)) { assert.equal(w.used, undefined); assert.ok(w.balance > 0) }
  assert.equal(out.actions.length, 4)
  for (const action of out.actions) assert.ok(Object.keys(action).every(k => ['id', 'label', 'confirm'].includes(k)))
  assert.equal(out.signIn, 'kept')
})
test('daily fallback denominator excludes bonus and missing bonus remains unknown', () => {
  const out = mapConsoleWindows({ used_today: 20, balance: 80, bonus_left: 30 })
  assert.equal(out.windows[0].limit, 70)
  assert.equal(out.windows[0].display, '余 $50.00')
  assert.deepEqual(mapConsoleWindows({ balance: 80 }).windows, [])
  assert.equal(mapConsoleWindows({ balance: 5, bonus_left: 10 }).windows[0].balance, 0)
})
test('unknown usage and upgrade progress are never fabricated as zero', () => {
  assert.deepEqual(mapConsoleWindows({}).windows, [])
  const pending = { raise_at: 100, next_usd: 300, need_days: 3 }
  assert.equal(mapConsoleWindows(pending).display, undefined)
  assert.equal(mapConsoleWindows({ ...pending, used_today: 20 }).display, '距升级还差 $80.00')
  assert.equal(mapConsoleWindows({ ...pending, used_today: 0, days_done: 0 }).display, '距升级还差 $100.00 · 连续 0/3 天')
})
test('host account reads current slot dynamically and multiple records require selection', async t => {
  const dir = await fixture(t)
  let slot = 'openminds'
  const resolve = createHostAccount({ input: { magpie: { account: () => slot } }, directory: dir })
  assert.equal((await resolve()).id, 'openminds')
  slot = 'openminds#two'
  assert.equal((await resolve()).id, slot)
  await assert.rejects(() => createHostAccount({ directory: dir })(), /ambiguous/)
})
test('explicit alternate account does not reuse current host getter credentials', async t => {
  const dir = await fixture(t)
  let reads = 0
  const resolve = createHostAccount({ input: { account: 'openminds' }, directory: dir, getAuth: async () => { reads++; return { key: 'sk-current' } } })
  assert.equal((await resolve('openminds#two')).key, 'sk-test-2')
  assert.equal(reads, 0)
  assert.equal((await resolve('openminds')).key, 'sk-current')
  assert.equal((await resolve(undefined, { getAuth: async () => ({ key: 'sk-hook-current' }) })).key, 'sk-hook-current')
})
test('unscoped host getter matches one disk slot by key and never guesses on zero or duplicate matches', async t => {
  const dir = await fixture(t)
  const resolve = key => createHostAccount({ directory: dir, getAuth: async () => ({ key }) })()
  assert.equal((await resolve('Bearer sk-test-2')).id, 'openminds#two')
  await assert.rejects(() => resolve('sk-missing'), /account_not_found/)
  await writeFile(join(dir, 'plugin-auth.json'), JSON.stringify({ openminds: { key: 'sk-duplicate' }, 'openminds#two': { key: 'sk-duplicate' } }))
  await assert.rejects(() => resolve('sk-duplicate'), /account_ambiguous/)
})
test('account resolution preserves cancellation instead of falling through to disk', async t => {
  const dir = await fixture(t)
  const c = new AbortController()
  let reads = 0
  const resolve = createHostAccount({ directory: dir, getAuth: async () => { reads++; c.abort(); return { key: 'sk-current' } } })
  await assert.rejects(() => resolve(undefined, { signal: c.signal }), { name: 'AbortError' })
  await assert.rejects(() => resolve(undefined, { signal: c.signal }), { name: 'AbortError' })
  assert.equal(reads, 1)
  const aborting = createHostAccount({ directory: dir, getAuth: async () => { throw new DOMException('cancelled', 'AbortError') } })
  await assert.rejects(() => aborting(), { name: 'AbortError' })
})
test('tool confirmation performs no network or account read', async () => {
  let calls = 0
  const tools = createConsoleTools({ client: { redeem: async () => { calls++ } }, options: { resolveAccount: async () => { throw Error('unexpected account read') } } })
  const out = await tools.redeem_code.execute({ code: 'TEST-CODE' })
  assert.equal(out.needConfirm, true)
  assert.equal(out.submitted, false)
  assert.equal(calls, 0)
  await assert.rejects(() => tools.claim_status.execute({ unexpected: 1 }), /invalid_arguments/)
  await assert.rejects(() => tools.claim_status.execute({ account: 'other-provider' }), /invalid_account/)
  for (const page of [null, '', true, 0, 1.5, 100001]) await assert.rejects(async () => tools.redeem_history.execute({ page }), /invalid_page/)
})
test('tools propagate caller cancellation before resolution and after a raced result', async () => {
  const c = new AbortController()
  let resolves = 0, calls = 0
  const tools = createConsoleTools({ client: { claimDaily: async ({ signal }) => { calls++; assert.equal(signal, c.signal); c.abort(); return { outcome: 'done' } } }, options: { resolveAccount: async () => { resolves++; return { id: 'openminds', key: 'sk-fixture' } } } })
  await assert.rejects(() => tools.claim_daily.execute({}, { abort: c.signal }), { name: 'AbortError' })
  await assert.rejects(() => tools.claim_daily.execute({}, { abort: c.signal }), { name: 'AbortError' })
  assert.equal(calls, 1)
  assert.equal(resolves, 1)
})
test('tool keeps dispatched-write ambiguity evidence when cancellation occurs after submission', async () => {
  const c = new AbortController()
  const result = { success: false, outcome: 'ambiguous', submitted: true, doNotRetry: true }
  const tools = createConsoleTools({ client: { claimDaily: async () => { c.abort(); return result } }, options: { resolveAccount: async () => ({ id: 'openminds', key: 'sk-fixture' }) } })
  assert.deepEqual(await tools.claim_daily.execute({}, { abort: c.signal }), result)
})
test('chat key normalization preserves static key shape', () => {
  assert.equal(chatKey({ key: ' Bearer sk-test ' }), 'sk-test')
})
