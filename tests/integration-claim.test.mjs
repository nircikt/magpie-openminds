import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenMindsPlugin } from '../index.mjs'
import { SESSION_FILE, loadSession } from '../src/session.mjs'

const status = { enabled: true, target_usd: 200, balance: 185, bonus_left: 5, claimed_today: true, claimed_amount: 20, available: 0, used_today: 20, rewards: { count: 0, usd: 0 }, astra: { enabled: true, left: 3 } }
const json = (body, statusCode = 200) => new Response(JSON.stringify(body), { status: statusCode })
async function fixture(t, { session = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'om-integration-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const key = `sk-fixture-${randomUUID()}` // isolates the real usage module's key cache
  const account = { id: 'openminds', key }
  await writeFile(join(dir, 'plugin-auth.json'), JSON.stringify({ openminds: { type: 'api', key } }))
  if (session) {
    await writeFile(join(dir, SESSION_FILE), JSON.stringify({ version: 1, accounts: { openminds: { scope: 'openminds', keyHash: createHash('sha256').update(key).digest('hex'), token: 'fixture-token', refresh: 'fixture-refresh', uid: '7', expiresAt: null, email: '' } } }))
    assert.equal((await loadSession(dir, account)).uid, '7')
    assert.equal(await loadSession(dir, { ...account, key: `${key}-rotated` }), null)
  }
  return { dir, key, getAuth: async () => ({ type: 'api', key }) }
}
const plugin = (f, fetchImpl) => OpenMindsPlugin({ directory: f.dir, magpie: { cardActions: true } }, { storeDir: f.dir, fetch: fetchImpl, ui: false })

test('real plugin falls back to console, preserves wallet separation and exposes legal actions', async t => {
  const f = await fixture(t)
  const urls = []
  const p = await plugin(f, async url => {
    urls.push(url)
    if (url.endsWith('/v1/usage')) return json({ error: { code: 'unsupported_endpoint' } }, 404)
    if (url.endsWith('/claim/api/status')) return json(status)
    if (url.endsWith('/api/v1/auth/me')) return json({ code: 0, data: { id: 7 } })
    throw Error(url)
  })
  assert.equal((await p._internal.consoleClient.status({ account: { id: 'openminds', key: f.key } })).success, true)
  const out = await p.auth.usage(f.getAuth)
  assert.equal(out.windows[0].amount, 20)
  assert.equal(out.windows[0].display, '余 $180.00')
  assert.equal(out.actions.length, 4)
  assert.equal(out.signIn, 'kept')
  assert.deepEqual(Object.keys(p.tool).sort(), ['claim_status', 'claim_daily', 'claim_rewards', 'redeem_code', 'redeem_history', 'import_browser_session', 'import_session'].sort())
  assert.equal(p.auth.methods[0].type, 'api')
  assert.equal((await p.auth.checkin(f.getAuth)).outcome, 'done')
  assert.equal(urls.filter(x => x.endsWith('/claim/api/daily')).length, 0)
})
test('true chat-key expiration is not overwritten by a successful console session', async t => {
  const f = await fixture(t)
  const urls = []
  const p = await plugin(f, async url => {
    urls.push(url)
    if (url.endsWith('/v1/usage')) return json({ error: { code: 'invalid_api_key', message: 'Invalid API key' } }, 401)
    throw Error('console fallback must not run')
  })
  const out = await p.auth.usage(f.getAuth)
  assert.equal(out.signIn, 'expired')
  assert.deepEqual(out.windows, [])
  assert.equal(urls.length, 1)
})
test('host missing-session checkin is ineligible and pre-aborted hooks perform no fetch', async t => {
  const f = await fixture(t, { session: false })
  let calls = 0
  const p = await plugin(f, async () => { calls++; throw Error('unexpected') })
  assert.equal((await p.auth.checkin(f.getAuth)).outcome, 'ineligible')
  const c = new AbortController(); c.abort()
  for (const invoke of [
    () => p.auth.checkin(f.getAuth, null, { signal: c.signal }),
    () => p.auth.usage(f.getAuth, null, { signal: c.signal }),
    () => p.auth.action(f.getAuth, null, { id: 'daily_claim', signal: c.signal }),
  ]) await assert.rejects(invoke, { name: 'AbortError' })
  assert.equal(calls, 0)
})
test('host claim adapter maps every console outcome and omits unknown credit', async t => {
  const f = await fixture(t)
  const p = await plugin(f, async () => { throw Error('unexpected') })
  const map = p._internal.hostClaimOutcome
  for (const [outcome, expected] of [['claimed', 'claimed'], ['done', 'done'], ['nothing', 'done'], ['disabled', 'inactive'], ['rejected', 'failed'], ['ambiguous', 'failed']]) {
    assert.equal(map({ outcome, credit: { amountUsd: null } }).outcome, expected)
  }
  assert.equal(Object.hasOwn(map({ outcome: 'claimed', credit: { amountUsd: null } }), 'credit'), false)
  assert.equal(map({ outcome: 'claimed', credit: { amountUsd: 0 } }).credit, 0)
  assert.equal(map({ outcome: 'claimed', credit: { amountUsd: 2.5 } }).credit, 2.5)
})
test('status card action describes absent amounts without inventing zero', async t => {
  const f = await fixture(t)
  const p = await plugin(f, async () => { throw Error('unexpected') })
  p._internal.consoleClient.status = async () => ({ success: true, status: {}, usage: {} })
  assert.equal((await p.auth.action(f.getAuth, null, { id: 'claim_status' })).message, '今日额度 待同步，已用 待同步，永久额度 待同步')
})
test('host propagates AbortError without requiring the caller signal to be aborted', async t => {
  const f = await fixture(t)
  const p = await plugin(f, async () => { throw Error('unexpected') })
  p._internal.consoleClient.claimDaily = async () => { throw new DOMException('cancelled', 'AbortError') }
  await assert.rejects(() => p.auth.checkin(f.getAuth), { name: 'AbortError' })
  await assert.rejects(() => p.auth.action(f.getAuth, null, { id: 'daily_claim' }), { name: 'AbortError' })
  await assert.rejects(() => p.auth.usage(async () => { throw new DOMException('cancelled', 'AbortError') }), { name: 'AbortError' })
})
test('host delegates each claim to persistent client journal instead of caching ambiguous outcomes', async t => {
  const f = await fixture(t)
  const p = await plugin(f, async () => { throw Error('unexpected') })
  let calls = 0
  p._internal.consoleClient.claimDaily = async () => ++calls === 1 ? { outcome: 'ambiguous' } : { outcome: 'done' }
  assert.equal((await p.auth.checkin(f.getAuth)).outcome, 'failed')
  assert.equal((await p.auth.checkin(f.getAuth)).outcome, 'done')
  assert.equal(calls, 2)
})
test('parallel host claims retain separate caller signals and cancellation does not poison a sibling', async t => {
  const f = await fixture(t)
  const p = await plugin(f, async () => { throw Error('unexpected') })
  const c = new AbortController(), other = new AbortController()
  const seen = []
  let entered
  const started = new Promise(resolve => { entered = resolve })
  p._internal.consoleClient.claimDaily = async ({ signal }) => {
    seen.push(signal)
    if (signal === c.signal) { entered(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })) }
    return { outcome: 'done' }
  }
  const first = p.auth.checkin(f.getAuth, null, { signal: c.signal })
  const rejected = assert.rejects(first, { name: 'AbortError' })
  await started
  assert.equal((await p.auth.checkin(f.getAuth, null, { signal: other.signal })).outcome, 'done')
  c.abort()
  await rejected
  assert.deepEqual(seen, [c.signal, other.signal])
})
