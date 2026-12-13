// Network-free unit tests for src/console-api.mjs. Every fetch is a mock; journal I/O uses tmp dirs.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  createConsoleClient, mapConsoleUsage, maskCode, maskEmail, ConsoleError,
  CONSOLE_PATHS, LIMIT_JSON, LIMIT_HISTORY, DAILY_MIN_AVAILABLE,
} from '../src/console-api.mjs';
import { CONSOLE_ORIGIN, SessionError } from '../src/session.mjs';

const sha256 = s => createHash('sha256').update(s).digest('hex');
const ACC = { id: 'openminds', key: 'sk-chat-secret-1' };
const ACC_B = { id: 'openminds#b', key: 'sk-chat-2' };
const UID = '7';
const JWT_A = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI3In0.aaa';
const JWT_B = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI3In0.bbb';
const EMAIL = 'user@example.com';
const CODE = 'GIFT-CODE-ABCDEFGH-12345678';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const hangUntilAbort = init => new Promise((_, rej) => {
  init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
});
// Deterministic cancellation: the fetch callback itself queues the caller's abort only after that
// exact request has been entered. No wall-clock timer can fire during journal/session/fsync work.
const abortAfterFetchEntry = (ac, init) => {
  queueMicrotask(() => ac.abort());
  return hangUntilAbort(init);
};
const stamp480 = (ms = Date.now()) => new Date(ms + 480 * 60000).toISOString().slice(0, 10).replace(/-/g, '');
const statusBody = (over = {}) => ({
  enabled: true, target_usd: 10, balance: 4, bonus_left: 0, claimed_today: false, claimed_amount: 0,
  available: 1.5, rewards: { count: 0, usd: 0 }, invite: { enabled: true, usd: 1 }, gift: { redeemed_today: false },
  prev_amount: 0, raise_at: null, cap_usd: 20, need_days: 3, use_ratio: 0.4, ladder: [{ usd: 10, rpm: 5 }],
  rule: 'r', rpm_rule: 'rr', linked: null, next_usd: 12, days_done: 1, rpm_now: 5, next_rpm: 6,
  used_today: 3, email: EMAIL,
  astra: { enabled: true, mode: 'balance', base_usd: 5, ratio: 1, earned: 2, used: 1, left: 1, today_used: 0.5, since: 1700000000 },
  ...over,
});
const histEnv = (items = [], total = items.length) => ({ code: 0, data: { items, total } });
const dailyCode = (uid = UID) => `gy-daily-${uid}-${stamp480()}`;
const histItem = (code, over = {}) => ({ code, type: 'daily', value: 1.5, status: 'used', used_at: '2026-12-13T05:32:00Z', created_at: '2026-12-13T05:32:00Z', validity_days: null, ...over });

function makeFetch(map) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, method: init.method, headers: { ...init.headers }, body: init.body, signal: init.signal });
    const u = new URL(url);
    const key = `${init.method} ${u.pathname}`;
    const h = map[key];
    if (!h) throw new Error(`unexpected route ${key}`);
    const res = typeof h === 'function' ? h(u, init, calls.length) : (h instanceof Response ? h.clone() : h);
    return res instanceof Promise ? await res : res;
  };
  fn.calls = calls;
  fn.count = (method, path) => calls.filter(c => c.method === method && new URL(c.url).pathname === path).length;
  return fn;
}
const K = {
  status: `GET ${CONSOLE_PATHS.status}`,
  daily: `POST ${CONSOLE_PATHS.daily}`,
  rewards: `POST ${CONSOLE_PATHS.rewards}`,
  redeem: `POST ${CONSOLE_PATHS.redeem}`,
  history: `GET ${CONSOLE_PATHS.history}`,
  refresh: 'POST /api/v1/auth/refresh',
};

function fakeSession(opts = {}) {
  const slots = opts.slots ?? [{ id: 'openminds', key: 'sk-chat-secret-1' }];
  const state = {
    session: opts.session === null ? null : { token: JWT_A, uid: UID, email: EMAIL, refresh: 'r1', expiresAt: null, ...(opts.session ?? {}) },
    refreshCalls: 0, loadCalls: 0, storeReads: 0,
  };
  return {
    state,
    readAuthStore: async () => { state.storeReads++; return Object.fromEntries(slots.map(s => [s.id, { key: s.key }])); },
    accountsOf: store => Object.entries(store)
      .filter(([id, a]) => /^openminds(?:#[^#\s]+)?$/.test(id) && a && a.key)
      .map(([id, a]) => ({ id, scope: id, key: a.key, auth: a })),
    loadSession: async (dir, acc, opt = {}) => {
      if (opt.signal === null) throw new TypeError('signal:null must be normalized to undefined');
      state.loadCalls++;
      if (!state.session) return null;
      const token = opts.rotateOnReload && state.loadCalls > 1 ? JWT_B : state.session.token;
      const uid = opts.uidOnReload && state.loadCalls > 1 ? opts.uidOnReload : state.session.uid;
      if (opt.expectedUid && uid !== opt.expectedUid) throw new SessionError('uid_mismatch', 'Console session belongs to a different user', { status: 409 });
      return { scope: acc.id, keyHash: sha256(acc.key), ...state.session, token, uid };
    },
    refreshSession: opts.refresh ?? (async () => { state.refreshCalls++; throw new SessionError('session_required', 'no refresh ticket', { requiresImport: true }); }),
    importBrowserSession: opts.importBrowser ?? (async () => { throw new SessionError('session_required', 'none', { requiresImport: true }); }),
  };
}
const okRefresh = mod => async (dir, acc) => {
  mod.state.refreshCalls++;
  mod.state.session = { ...mod.state.session, token: JWT_B };
  return { scope: acc.id, keyHash: sha256(acc.key), ...mod.state.session };
};

describe('console-api', () => {
  let tmp;
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'om-console-')); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });
  const client = (fetchImpl, sessionModule, extra = {}) => createConsoleClient({ fetchImpl, storeDir: tmp, sessionModule, ...extra });
  const subDir = () => join(tmp, 'openminds-console-submissions');
  const recordFile = (code = CODE, uid = UID) => join(subDir(), `${sha256(`${uid}\u0000${code}`)}.json`);
  const dailyFile = (uid = UID, stamp = stamp480()) => join(subDir(), `daily-${sha256(`${uid}\u0000${stamp}`)}.json`);
  const rewardsFile = (uid = UID, identity = 'snap:2:1') => join(subDir(), `rewards-${sha256(`${uid}\u0000${identity}`)}.json`);

  // ---------- mapConsoleUsage (pure) ----------
  test('mapConsoleUsage prefers authoritative target ratio', () => {
    const u = mapConsoleUsage(statusBody());
    assert.equal(u.daily.usedRatio, 0.3);
    assert.equal(u.daily.ratioBasis, 'target');
    assert.equal(u.daily.balanceUsd, 4); // bonus_left 0 -> net 4
    assert.equal(u.routing.balanceUsd, 4);
    assert.equal(u.routing.includesAstra, false);
    assert.equal(u.astra.leftUsd, 1);
    assert.equal(u.astra.balanceOnly, true);
  });
  test('mapConsoleUsage daily net is balance-bonus_left only when both finite, else unknown', () => {
    const u = mapConsoleUsage(statusBody({ balance: 10, bonus_left: 3, target_usd: null, used_today: 2 }));
    assert.equal(u.daily.grossBalanceUsd, 10);
    assert.equal(u.daily.bonusUsd, 3);
    assert.equal(u.daily.balanceUsd, 7);
    assert.equal(u.routing.balanceUsd, 7);
    assert.equal(u.daily.usedRatio, 2 / 9);
    assert.equal(u.daily.ratioBasis, 'sum');
    assert.equal(mapConsoleUsage(statusBody({ balance: 2, bonus_left: 5 })).daily.balanceUsd, 0);
    const noBonus = mapConsoleUsage({ balance: 5 });
    assert.equal(noBonus.daily.balanceUsd, null); // unknown, never gross-as-daily
    assert.equal(noBonus.daily.grossBalanceUsd, 5);
    assert.equal(noBonus.routing.balanceUsd, null);
  });
  test('mapConsoleUsage never fabricates 0 for missing inputs', () => {
    const u = mapConsoleUsage({ balance: 5, bonus_left: 0 });
    assert.equal(u.daily.usedUsd, null);
    assert.equal(u.daily.usedRatio, null);
    assert.equal(u.daily.ratioBasis, null);
    assert.equal(mapConsoleUsage(null).daily.balanceUsd, null);
    assert.equal(mapConsoleUsage(undefined).astra.leftUsd, null);
  });
  test('mapConsoleUsage real zero, clamp, numeric strings, hostile types', () => {
    assert.equal(mapConsoleUsage(statusBody({ used_today: 0 })).daily.usedRatio, 0);
    assert.equal(mapConsoleUsage(statusBody({ used_today: 99 })).daily.usedRatio, 1);
    assert.equal(mapConsoleUsage({ used_today: '3.5', target_usd: '10' }).daily.usedRatio, 0.35);
    assert.equal(mapConsoleUsage({ used_today: true, target_usd: 10 }).daily.usedUsd, null);
    assert.equal(mapConsoleUsage({ used_today: '  ', target_usd: 10 }).daily.usedUsd, null);
    assert.equal(mapConsoleUsage({ used_today: [], balance: 4 }).daily.usedUsd, null);
  });

  // ---------- masking ----------
  test('maskCode / maskEmail hide secrets', () => {
    assert.equal(maskCode('short'), '****');
    assert.equal(maskCode(CODE), `${CODE.slice(0, 4)}****${CODE.slice(-4)}`);
    assert.ok(!maskCode(CODE).includes(CODE));
    assert.equal(maskEmail(EMAIL), 'us****@example.com');
    assert.equal(maskEmail(''), '');
  });
  test('status deep-sanitizes nested credentials, masks email/main, and never leaks references to cache', async () => {
    const mod = fakeSession();
    const raw = statusBody({
      rewards: { count: 2, usd: 1, nested: { password: 'p', access_token: 't' } },
      linked: { is_main: false, main: 'boss@example.com', refresh_token: 'r' },
      meta: [{ access_token: 'x', note: 'hi' }],
      authorization: 'Bearer leak', cookie: 'c', access: 'a', key: 'k',
      rule: `echo ${JWT_A} and ${EMAIL}`,
    });
    const f = makeFetch({ [K.status]: jsonRes(raw) });
    const c = client(f, mod);
    const r1 = await c.status({ account: ACC });
    assert.equal(r1.status.email, 'us****@example.com');
    assert.equal(r1.status.linked.main, 'bo****@example.com');
    assert.equal(r1.status.linked.refresh_token, undefined);
    assert.equal(r1.status.rewards.nested.password, undefined);
    assert.equal(r1.status.rewards.nested.access_token, undefined);
    assert.equal(r1.status.meta[0].access_token, undefined);
    assert.equal(r1.status.authorization, undefined);
    assert.equal(r1.status.cookie, undefined);
    assert.equal(r1.status.access, undefined);
    assert.equal(r1.status.key, undefined);
    assert.ok(!r1.status.rule.includes(JWT_A));
    assert.ok(!r1.status.rule.includes(EMAIL));
    assert.ok(!JSON.stringify(r1).includes(EMAIL));
    // mutating the returned copy must not poison the cache
    r1.status.rewards.count = 999;
    const r2 = await c.status({ account: ACC });
    assert.equal(r2.status.rewards.count, 2);
    assert.equal(r2.cached, true);
  });

  // ---------- account resolution ----------
  test('multiple slots without account is ambiguous', async () => {
    const mod = fakeSession({ slots: [{ id: 'openminds', key: 'k1' }, { id: 'openminds#b', key: 'k2' }] });
    const f = makeFetch({ [K.status]: jsonRes(statusBody()) });
    await assert.rejects(client(f, mod).status(), e => e.code === 'account_ambiguous' && e.status === 409 && e.accounts.length === 2);
    assert.equal(f.calls.length, 0);
  });
  test('string slot selects; unknown slot not found; single slot auto-selects', async () => {
    const mod = fakeSession({ slots: [{ id: 'openminds', key: 'k1' }, { id: 'openminds#b', key: 'k2' }] });
    const f = makeFetch({ [K.status]: jsonRes(statusBody()) });
    const c = client(f, mod);
    assert.equal((await c.status({ account: 'openminds#b' })).account, 'openminds#b');
    await assert.rejects(c.status({ account: 'openminds#zz' }), e => e.code === 'account_not_found');
    const single = fakeSession();
    assert.equal((await client(makeFetch({ [K.status]: jsonRes(statusBody()) }), single).status()).account, 'openminds');
  });
  test('explicit {id,key} bypasses the store; invalid objects rejected', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes(statusBody()) });
    await client(f, mod).status({ account: ACC });
    assert.equal(mod.state.storeReads, 0);
    await assert.rejects(client(f, mod).status({ account: { id: 'evil', key: 'k' } }), e => e.code === 'invalid_account');
    await assert.rejects(client(f, mod).status({ account: { id: 'openminds', key: '' } }), e => e.code === 'invalid_account');
    await assert.rejects(client(f, mod).status({ account: 42 }), e => e.code === 'invalid_account');
  });

  // ---------- missing session ----------
  test('no session throws session_required with requiresImport for status and claimDaily', async () => {
    const mod = fakeSession({ session: null });
    const f = makeFetch({ [K.status]: jsonRes(statusBody()) });
    const c = client(f, mod);
    await assert.rejects(c.status({ account: ACC }), e => e instanceof ConsoleError && e.code === 'session_required' && e.requiresImport === true);
    await assert.rejects(c.claimDaily({ account: ACC }), e => e.code === 'session_required' && e.requiresImport === true);
    assert.equal(f.calls.length, 0);
  });

  // ---------- status cache / inflight / signal ----------
  test('status caches 60s, force bypasses, ttl expiry refetches', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes(statusBody()) });
    const c = client(f, mod, { cacheTtlMs: 25 });
    await c.status({ account: ACC });
    assert.equal((await c.status({ account: ACC })).cached, true);
    assert.equal(f.count('GET', CONSOLE_PATHS.status), 1);
    await c.status({ account: ACC, force: true });
    assert.equal(f.count('GET', CONSOLE_PATHS.status), 2);
    await sleep(30);
    await c.status({ account: ACC });
    assert.equal(f.count('GET', CONSOLE_PATHS.status), 3);
  });
  test('preabort status does not return a cached success', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes(statusBody()) });
    const c = client(f, mod);
    await c.status({ account: ACC });
    const ac = new AbortController(); ac.abort();
    await assert.rejects(c.status({ account: ACC, signal: ac.signal }), e => e.code === 'cancelled');
  });
  test('cache isolated by account and key hash', async () => {
    const mod = fakeSession({ slots: [{ id: 'openminds', key: 'k1' }, { id: 'openminds#b', key: 'k2' }] });
    const f = makeFetch({ [K.status]: jsonRes(statusBody()) });
    const c = client(f, mod);
    await c.status({ account: { id: 'openminds', key: 'k1' } });
    await c.status({ account: { id: 'openminds', key: 'k1' } });
    await c.status({ account: { id: 'openminds', key: 'CHANGED' } });
    await c.status({ account: { id: 'openminds#b', key: 'k2' } });
    assert.equal(f.count('GET', CONSOLE_PATHS.status), 3);
  });
  test('concurrent status shares one inflight fetch; rider cancel does not abort the task', async () => {
    const mod = fakeSession();
    const ac = new AbortController();
    let finish;
    const responseGate = new Promise(resolve => { finish = resolve; });
    const f = makeFetch({ [K.status]: async () => {
      queueMicrotask(() => ac.abort()); // cancel this rider only after the shared fetch was entered
      await responseGate;
      return jsonRes(statusBody());
    } });
    const c = client(f, mod);
    const p1 = c.status({ account: ACC, signal: ac.signal });
    const p2 = c.status({ account: ACC });
    await assert.rejects(p1, e => e.code === 'cancelled');
    assert.equal(f.count('GET', CONSOLE_PATHS.status), 1);
    assert.equal(f.calls[0].signal.aborted, false);
    finish();
    assert.equal((await p2).success, true);
  });
  test('already-aborted signal cancels before any fetch', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes(statusBody()) });
    const ac = new AbortController(); ac.abort();
    await assert.rejects(client(f, mod).status({ account: ACC, signal: ac.signal }), e => e.code === 'cancelled');
    assert.equal(f.calls.length, 0);
  });

  // ---------- timeout / cancel / limits ----------
  test('timeout races a fetch that ignores abort', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: () => new Promise(() => {}) });
    await assert.rejects(client(f, mod, { timeoutMs: 20 }).status({ account: ACC }), e => e.code === 'timeout' && e.status === 504);
  });
  test('timeout races the body read and cannot later succeed', async () => {
    const mod = fakeSession();
    let ctrl;
    const stream = new ReadableStream({ start(c) { ctrl = c; } });
    const f = makeFetch({ [K.status]: () => new Response(stream) });
    await assert.rejects(client(f, mod, { timeoutMs: 20 }).status({ account: ACC }), e => e.code === 'timeout');
    try { ctrl.enqueue(new TextEncoder().encode(JSON.stringify(statusBody()))); ctrl.close(); } catch { /* stream already cancelled */ }
    await sleep(15); // releasing the body afterwards must not flip the settled outcome
  });
  test('user cancel aborts a direct request fetch (history)', async () => {
    const mod = fakeSession();
    const ac = new AbortController();
    const f = makeFetch({ [K.history]: (u, init) => abortAfterFetchEntry(ac, init) });
    const p = client(f, mod).history({ account: ACC, signal: ac.signal });
    await assert.rejects(p, e => e.code === 'cancelled' && e.name === 'AbortError');
    assert.equal(f.calls[0].signal.aborted, true);
  });
  test('status body over 512KiB rejected and download aborted; history over 2MiB rejected', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes({ pad: 'x'.repeat(LIMIT_JSON) }) });
    await assert.rejects(client(f, mod).status({ account: ACC }), e => e.code === 'too_large');
    assert.equal(f.calls[0].signal.aborted, true);
    const f2 = makeFetch({ [K.history]: jsonRes({ code: 0, data: { items: [], pad: 'x'.repeat(LIMIT_HISTORY) } }) });
    await assert.rejects(client(f2, mod).history({ account: ACC }), e => e.code === 'too_large');
  });
  test('malformed JSON status surfaces bad_json', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: new Response('not json', { status: 200 }) });
    await assert.rejects(client(f, mod).status({ account: ACC }), e => e.code === 'bad_json');
  });

  // ---------- 401 / refresh ----------
  test('read 401 refreshes once then retries with the new token', async () => {
    const mod = fakeSession();
    mod.refreshSession = okRefresh(mod);
    let n = 0;
    const f = makeFetch({ [K.status]: () => (n++ === 0 ? jsonRes({}, 401) : jsonRes(statusBody())) });
    const r = await client(f, mod).status({ account: ACC });
    assert.equal(r.success, true);
    assert.equal(mod.state.refreshCalls, 1);
    assert.equal(f.calls[1].headers.authorization, `Bearer ${JWT_B}`);
  });
  test('adopt an already-rotated token without refreshing again', async () => {
    const mod = fakeSession({ rotateOnReload: true });
    mod.refreshSession = async () => { mod.state.refreshCalls++; throw new Error('must not refresh'); };
    let n = 0;
    const f = makeFetch({ [K.status]: () => (n++ === 0 ? jsonRes({}, 401) : jsonRes(statusBody())) });
    assert.equal((await client(f, mod).status({ account: ACC })).success, true);
    assert.equal(mod.state.refreshCalls, 0);
    assert.equal(f.calls[1].headers.authorization, `Bearer ${JWT_B}`);
  });
  test('refresh failure requiring import surfaces session_required; chat key untouched', async () => {
    const mod = fakeSession();
    const storeBefore = JSON.stringify(await mod.readAuthStore());
    const f = makeFetch({ [K.status]: jsonRes({}, 401) });
    await assert.rejects(client(f, mod).status({ account: ACC }), e => e.code === 'session_required' && e.requiresImport === true);
    assert.equal(mod.state.refreshCalls, 1);
    assert.equal(JSON.stringify(await mod.readAuthStore()), storeBefore);
  });
  test('double 401 exhausts the single refresh budget', async () => {
    const mod = fakeSession();
    mod.refreshSession = okRefresh(mod);
    const f = makeFetch({ [K.status]: jsonRes({}, 401) });
    await assert.rejects(client(f, mod).status({ account: ACC }), e => e.code === 'session_required');
    assert.equal(mod.state.refreshCalls, 1);
    assert.equal(f.count('GET', CONSOLE_PATHS.status), 2);
  });
  test('retryable refresh failure keeps tickets; refresh cancel maps to cancelled', async () => {
    const mod = fakeSession();
    mod.refreshSession = async () => { mod.state.refreshCalls++; throw new SessionError('session_upstream', 'busy', { status: 503, retryable: true }); };
    const f = makeFetch({ [K.status]: jsonRes({}, 401) });
    await assert.rejects(client(f, mod).status({ account: ACC }), e => e.code === 'session_upstream' && e.retryable === true);
    const mod2 = fakeSession();
    mod2.refreshSession = async () => { mod2.state.refreshCalls++; throw Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' }); };
    const f2 = makeFetch({ [K.status]: jsonRes({}, 401) });
    await assert.rejects(client(f2, mod2).status({ account: ACC }), e => e.code === 'cancelled');
  });
  test('authorization always carries the website JWT, never the chat key', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes(statusBody()), [K.history]: jsonRes(histEnv()) });
    const c = client(f, mod);
    await c.status({ account: ACC });
    await c.history({ account: ACC });
    for (const call of f.calls) {
      assert.equal(call.headers.authorization, `Bearer ${JWT_A}`);
      assert.ok(!JSON.stringify(call.headers).includes('sk-chat-secret-1'));
    }
  });

  // ---------- claimDaily gate + journal ----------
  test('already claimed returns done with zero POST', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes(statusBody({ claimed_today: true, claimed_amount: 1.5 })) });
    const r = await client(f, mod).claimDaily({ account: ACC });
    assert.equal(r.outcome, 'done');
    assert.equal(r.credit.amountUsd, 1.5);
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 0);
  });
  test('disabled / unknown enabled / unknown available never POST', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes(statusBody({ enabled: false })) });
    assert.equal((await client(f, mod).claimDaily({ account: ACC })).outcome, 'disabled');
    const f2 = makeFetch({ [K.status]: jsonRes(statusBody({ enabled: undefined })) });
    const r2 = await client(f2, mod).claimDaily({ account: ACC });
    assert.equal(r2.outcome, 'ambiguous'); assert.equal(r2.submitted, false);
    const f3 = makeFetch({ [K.status]: jsonRes(statusBody({ available: null })) });
    const r3 = await client(f3, mod).claimDaily({ account: ACC });
    assert.equal(r3.outcome, 'ambiguous'); assert.equal(r3.submitted, false);
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 0);
    assert.equal(f2.count('POST', CONSOLE_PATHS.daily), 0);
    assert.equal(f3.count('POST', CONSOLE_PATHS.daily), 0);
  });
  test('available below threshold returns nothing with zero POST', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes(statusBody({ available: 0 })) });
    const r = await client(f, mod).claimDaily({ account: ACC });
    assert.equal(r.outcome, 'nothing');
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 0);
    assert.ok(DAILY_MIN_AVAILABLE === 0.01);
  });
  test('claimable POST with finite amount returns claimed, verifies, and journals', async () => {
    const mod = fakeSession();
    let statusCalls = 0;
    const f = makeFetch({
      [K.status]: () => jsonRes(statusBody(statusCalls++ === 0 ? {} : { claimed_today: true, claimed_amount: 1.5 })),
      [K.history]: jsonRes(histEnv()),
      [K.daily]: jsonRes({ amount: 1.5 }),
    });
    const r = await client(f, mod).claimDaily({ account: ACC });
    assert.equal(r.outcome, 'claimed');
    assert.equal(r.credit.amountUsd, 1.5);
    assert.equal(r.credit.via, 'post');
    assert.equal(r.credit.verified, true);
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 1);
    assert.equal(JSON.parse(readFileSync(dailyFile(), 'utf8')).state, 'claimed');
  });
  test('daily journal claimed/done blocks POST; pending reconciles without POST', async () => {
    const mod = fakeSession();
    mkdirSync(subDir(), { recursive: true });
    writeFileSync(dailyFile(), JSON.stringify({ version: 1, kind: 'daily', state: 'claimed', amountUsd: 2 }));
    const f = makeFetch({ [K.status]: jsonRes(statusBody()), [K.history]: jsonRes(histEnv()), [K.daily]: jsonRes({ amount: 1 }) });
    const r = await client(f, mod).claimDaily({ account: ACC });
    assert.equal(r.outcome, 'done');
    assert.equal(r.credit.amountUsd, 2);
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 0);
    writeFileSync(dailyFile(), JSON.stringify({ version: 1, kind: 'daily', state: 'pending' }));
    const r2 = await client(f, mod).claimDaily({ account: ACC });
    assert.equal(r2.outcome, 'ambiguous');
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 0);
  });
  test('daily journal serializes cross-process: only one POST', async () => {
    const mod = fakeSession();
    let release;
    const gate = new Promise(r => { release = r; });
    let entered; const enteredP = new Promise(r => { entered = r; });
    const f = makeFetch({
      [K.status]: jsonRes(statusBody()),
      [K.history]: jsonRes(histEnv()),
      [K.daily]: async () => { entered(); await gate; return jsonRes({ amount: 1.5 }); },
    });
    const c1 = client(f, mod);
    const c2 = client(f, mod);
    const p1 = c1.claimDaily({ account: ACC });
    await enteredP; // POST entered => pending journal already fsynced; no wall-clock guess
    const r2 = await c2.claimDaily({ account: ACC });
    assert.equal(r2.outcome, 'ambiguous'); // sees pending journal, reconciles, no POST
    release();
    const r1 = await p1;
    assert.equal(r1.outcome, 'claimed');
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 1);
  });
  test('POST 200 without finite amount reconciles to inferred auto-credit (real baseline + strict code)', async () => {
    const mod = fakeSession();
    let statusCalls = 0;
    const f = makeFetch({
      [K.status]: () => jsonRes(statusBody(statusCalls++ === 0 ? {} : { claimed_today: true, claimed_amount: 1.5 })),
      [K.history]: (() => { let hn = 0; return () => jsonRes(histEnv(hn++ === 0 ? [] : [histItem(dailyCode())])); })(),
      [K.daily]: jsonRes({}),
    });
    const r = await client(f, mod).claimDaily({ account: ACC });
    assert.equal(r.outcome, 'claimed');
    assert.equal(r.credit.via, 'reconciled');
    assert.equal(r.credit.evidence, 'inferred');
    assert.equal(r.autoCredit, 'inferred');
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 1);
  });
  test('POST 500 with flip + new strict daily entry is inferred claimed, never resent', async () => {
    const mod = fakeSession();
    let statusCalls = 0;
    const f = makeFetch({
      [K.status]: () => jsonRes(statusBody(statusCalls++ === 0 ? {} : { claimed_today: true, claimed_amount: 2 })),
      [K.history]: (() => { let hn = 0; return () => jsonRes(histEnv(hn++ === 0 ? [] : [histItem(dailyCode(), { value: 2 })])); })(),
      [K.daily]: jsonRes({ error: 'boom' }, 500),
    });
    const r = await client(f, mod).claimDaily({ account: ACC });
    assert.equal(r.outcome, 'claimed');
    assert.equal(r.credit.evidence, 'inferred');
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 1);
  });
  test('wrong-format daily code is not matched; unknown baseline cannot prove new entry', async () => {
    const mod = fakeSession();
    let statusCalls = 0;
    const wrong = `gy-daily-prefix-${UID}-wrong-${stamp480()}`;
    const f = makeFetch({
      [K.status]: () => jsonRes(statusBody(statusCalls++ === 0 ? {} : { claimed_today: true, claimed_amount: 9 })),
      [K.history]: (() => { let hn = 0; return () => jsonRes(histEnv(hn++ === 0 ? [] : [histItem(wrong, { value: 9 })])); })(),
      [K.daily]: jsonRes({}, 500),
    });
    assert.equal((await client(f, mod).claimDaily({ account: ACC })).outcome, 'ambiguous');
    // baseline history fails -> null -> cannot claim a new entry even with flip
    let sc2 = 0;
    const f2 = makeFetch({
      [K.status]: () => jsonRes(statusBody(sc2++ === 0 ? {} : { claimed_today: true, claimed_amount: 9 })),
      [K.history]: () => { throw new Error('history down'); },
      [K.daily]: jsonRes({}, 500),
    });
    assert.equal((await client(f2, mod).claimDaily({ account: ACC })).outcome, 'ambiguous');
  });
  test('POST 500 and POST 400 without flip are both ambiguous (no HTTP-only release)', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes(statusBody()), [K.history]: jsonRes(histEnv()), [K.daily]: jsonRes({}, 500) });
    const r = await client(f, mod).claimDaily({ account: ACC });
    assert.equal(r.outcome, 'ambiguous');
    assert.equal(r.doNotRetry, true);
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 1);
    rmSync(dailyFile(), { force: true }); // clear part-1 journal so part-2 can POST
    const f2 = makeFetch({ [K.status]: jsonRes(statusBody()), [K.history]: jsonRes(histEnv()), [K.daily]: jsonRes({ message: 'nope' }, 400) });
    const r2 = await client(f2, mod).claimDaily({ account: ACC });
    assert.equal(r2.outcome, 'ambiguous'); // 400 alone is not proof of non-execution
    assert.equal(r2.doNotRetry, true);
    assert.equal(f2.count('POST', CONSOLE_PATHS.daily), 1);
  });
  test('POST 401 never asserted non-executed: no retry, reconcile to ambiguous', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes(statusBody()), [K.history]: jsonRes(histEnv()), [K.daily]: jsonRes({}, 401) });
    const r = await client(f, mod).claimDaily({ account: ACC });
    assert.equal(r.outcome, 'ambiguous');
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 1);
    assert.equal(mod.state.refreshCalls, 0);
  });
  test('cancel during pre-GET throws cancelled zero POST; abort during POST is ambiguous', async () => {
    const mod = fakeSession();
    // Abort fires in a microtask queued by the fetch callback itself, so it can never precede
    // journal/session/fsync work the way a wall-clock timer could under parallel load.
    const ac = new AbortController();
    const f = makeFetch({ [K.status]: (u, init) => abortAfterFetchEntry(ac, init), [K.daily]: jsonRes({ amount: 1 }) });
    // Shared status deliberately outlives its cancelled rider; bound its mock deadline.
    const p = client(f, mod, { timeoutMs: 25 }).claimDaily({ account: ACC, signal: ac.signal });
    await assert.rejects(p, e => e.code === 'cancelled');
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 0);
    const ac2 = new AbortController();
    const f2 = makeFetch({ [K.status]: jsonRes(statusBody()), [K.history]: jsonRes(histEnv()), [K.daily]: (u, init) => abortAfterFetchEntry(ac2, init) });
    const p2 = client(f2, mod).claimDaily({ account: ACC, signal: ac2.signal });
    const r2 = await p2;
    assert.equal(r2.outcome, 'ambiguous');
    assert.equal(r2.submitted, true);
    assert.equal(f2.count('POST', CONSOLE_PATHS.daily), 1);
  });
  test('refresh budget shared across claim steps (at most one refresh)', async () => {
    const mod = fakeSession();
    mod.refreshSession = okRefresh(mod);
    let statusN = 0;
    const f = makeFetch({
      [K.status]: () => { statusN++; return statusN === 1 ? jsonRes({}, 401) : statusN === 2 ? jsonRes(statusBody()) : jsonRes({}, 401); },
      [K.history]: jsonRes(histEnv()),
      [K.daily]: jsonRes({}, 401),
    });
    const r = await client(f, mod).claimDaily({ account: ACC });
    assert.equal(r.outcome, 'ambiguous');
    assert.equal(mod.state.refreshCalls, 1);
  });

  // ---------- claimRewards ----------
  test('rewards count 0 returns nothing zero POST; missing/malformed/negative is unknown not nothing', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes(statusBody({ rewards: { count: 0, usd: 0 } })) });
    assert.equal((await client(f, mod).claimRewards({ account: ACC })).outcome, 'nothing');
    assert.equal(f.count('POST', CONSOLE_PATHS.rewards), 0);
    for (const rewards of [{}, { count: 'abc' }, { count: -1 }, { count: null }]) {
      const fx = makeFetch({ [K.status]: jsonRes(statusBody({ rewards })) });
      const r = await client(fx, mod).claimRewards({ account: ACC });
      assert.equal(r.outcome, 'ambiguous');
      assert.equal(r.submitted, false);
      assert.equal(r.degraded, true);
      assert.equal(fx.count('POST', CONSOLE_PATHS.rewards), 0);
    }
  });
  test('rewards count>0 POSTs and claims with verification', async () => {
    const mod = fakeSession();
    let statusCalls = 0;
    const f = makeFetch({
      [K.status]: () => jsonRes(statusBody(statusCalls++ === 0 ? { rewards: { count: 2, usd: 1 } } : { rewards: { count: 0, usd: 0 } })),
      [K.rewards]: jsonRes({ amount: 0.5 }),
    });
    const r = await client(f, mod).claimRewards({ account: ACC });
    assert.equal(r.outcome, 'claimed');
    assert.equal(r.credit.amountUsd, 0.5);
    assert.equal(r.credit.verified, true);
    assert.equal(f.count('POST', CONSOLE_PATHS.rewards), 1);
  });
  test('rewards POST 500 reconciles by count decrease; unchanged is ambiguous', async () => {
    const mod = fakeSession();
    let statusCalls = 0;
    const f = makeFetch({
      [K.status]: () => jsonRes(statusBody(statusCalls++ === 0 ? { rewards: { count: 2, usd: 1 } } : { rewards: { count: 0, usd: 0 } })),
      [K.rewards]: jsonRes({}, 500),
    });
    const r = await client(f, mod).claimRewards({ account: ACC });
    assert.equal(r.outcome, 'claimed');
    assert.equal(r.credit.evidence, 'inferred');
    rmSync(rewardsFile(UID, 'snap:2:1'), { force: true }); // clear part-1 journal so part-2 can POST
    const f2 = makeFetch({ [K.status]: jsonRes(statusBody({ rewards: { count: 2, usd: 1 } })), [K.rewards]: jsonRes({}, 500) });
    const r2 = await client(f2, mod).claimRewards({ account: ACC });
    assert.equal(r2.outcome, 'ambiguous');
    assert.equal(f2.count('POST', CONSOLE_PATHS.rewards), 1);
  });
  test('rewards persistent journal: sequential unknown writes POST once, then lock until reconciliation', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes(statusBody({ rewards: { count: 2, usd: 1 } })), [K.rewards]: jsonRes({}, 500) });
    const c = client(f, mod);
    const r1 = await c.claimRewards({ account: ACC });
    assert.equal(r1.outcome, 'ambiguous');
    const r2 = await c.claimRewards({ account: ACC }); // journal ambiguous -> reconcile, no POST
    assert.equal(r2.outcome, 'ambiguous');
    assert.equal(r2.submitted, true);
    assert.equal(f.count('POST', CONSOLE_PATHS.rewards), 1);
    assert.equal(JSON.parse(readFileSync(rewardsFile(UID, 'snap:2:1'), 'utf8')).state, 'ambiguous');
  });
  test('rewards journal serializes cross-process: only one POST', async () => {
    const mod = fakeSession();
    let release;
    const gate = new Promise(r => { release = r; });
    let entered; const enteredP = new Promise(r => { entered = r; });
    const f = makeFetch({
      [K.status]: jsonRes(statusBody({ rewards: { count: 2, usd: 1 } })),
      [K.rewards]: async () => { entered(); await gate; return jsonRes({ amount: 0.5 }); },
    });
    const c1 = client(f, mod); const c2 = client(f, mod);
    const p1 = c1.claimRewards({ account: ACC });
    await enteredP; // POST entered => pending journal already fsynced
    const r2 = await c2.claimRewards({ account: ACC });
    assert.equal(r2.outcome, 'ambiguous'); // sees pending journal, no POST
    release();
    assert.equal((await p1).outcome, 'claimed');
    assert.equal(f.count('POST', CONSOLE_PATHS.rewards), 1);
  });
  test('rewards stable IDs scope the journal; claimed snapshot blocks POST', async () => {
    const mod = fakeSession();
    mkdirSync(subDir(), { recursive: true });
    const identity = 'ids:r1,r2';
    writeFileSync(rewardsFile(UID, identity), JSON.stringify({ version: 1, kind: 'rewards', state: 'claimed', snapshot: identity, amountUsd: 0.5 }));
    const f = makeFetch({ [K.status]: jsonRes(statusBody({ rewards: { count: 2, usd: 1, ids: ['r2', 'r1'] } })), [K.rewards]: jsonRes({ amount: 0.5 }) });
    const r = await client(f, mod).claimRewards({ account: ACC });
    assert.equal(r.outcome, 'claimed');
    assert.equal(r.credit.via, 'journal');
    assert.equal(f.count('POST', CONSOLE_PATHS.rewards), 0);
  });
  test('P2: fingerprint snapshot collision after a successful claim is ambiguous degraded, no second POST', async () => {
    const mod = fakeSession();
    let sn = 0;
    const f = makeFetch({
      // sn1 pre count2 -> sn2 verify count0 (claimed) -> sn3 pre count2 again (new batch, same fingerprint)
      [K.status]: () => jsonRes(statusBody(sn++ === 1 ? { rewards: { count: 0, usd: 0 } } : { rewards: { count: 2, usd: 1 } })),
      [K.rewards]: jsonRes({ amount: 0.5 }),
    });
    const c = client(f, mod);
    const r1 = await c.claimRewards({ account: ACC });
    assert.equal(r1.outcome, 'claimed'); // first fallback batch claimed
    assert.equal(JSON.parse(readFileSync(rewardsFile(UID, 'snap:2:1'), 'utf8')).state, 'claimed');
    const r2 = await c.claimRewards({ account: ACC }); // same count/usd still positive
    assert.equal(r2.outcome, 'ambiguous');
    assert.equal(r2.degraded, true);
    assert.equal(r2.submitted, false);
    assert.equal(r2.reason, 'snapshot_collision');
    assert.equal(r2.credit.amountUsd, null);
    assert.notEqual(r2.outcome, 'claimed'); // never silent already-claimed success
    assert.equal(f.count('POST', CONSOLE_PATHS.rewards), 1); // no second POST
  });

  // ---------- redeem ----------
  test('confirm!==true is needConfirm zero network no record; invalid codes zero network', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.redeem]: jsonRes({ code: 0, data: {} }) });
    const c = client(f, mod);
    const r = await c.redeem({ account: ACC, code: CODE });
    assert.equal(r.outcome, 'needConfirm');
    assert.equal(r.submitted, false);
    for (const code of ['   ', '', 'x'.repeat(257), 42, null]) assert.equal((await c.redeem({ account: ACC, code, confirm: true })).outcome, 'invalidCode');
    assert.equal(f.calls.length, 0);
    assert.equal(existsSync(subDir()), false);
  });
  test('successful balance redeem journals success, verifies via history status, masks code; duplicate blocked', async () => {
    const mod = fakeSession();
    const f = makeFetch({
      [K.redeem]: jsonRes({ code: 0, data: { message: 'ok', type: 'balance', value: 5, new_balance: 12 } }),
      [K.history]: jsonRes(histEnv([histItem(CODE, { type: 'balance', value: 5, status: 'used' })])),
    });
    const c = client(f, mod);
    const r = await c.redeem({ account: ACC, code: CODE, confirm: true });
    assert.equal(r.outcome, 'success');
    assert.equal(r.submitted, true);
    assert.equal(r.verified, true);
    assert.equal(r.type, 'balance');
    assert.equal(r.value, 5);
    assert.equal(r.newBalanceUsd, 12);
    assert.ok(!JSON.stringify(r).includes(CODE));
    const raw = readFileSync(recordFile(), 'utf8');
    assert.ok(!raw.includes(CODE));
    assert.equal(JSON.parse(raw).state, 'success');
    const before = f.count('POST', CONSOLE_PATHS.redeem);
    const dup = await c.redeem({ account: ACC, code: CODE, confirm: true });
    assert.equal(dup.outcome, 'duplicate');
    assert.equal(dup.submitted, false);
    assert.equal(f.count('POST', CONSOLE_PATHS.redeem), before);
  });
  test('same code across slots bound to one website uid shares the journal', async () => {
    const mod = fakeSession({ slots: [{ id: 'openminds', key: 'k1' }, { id: 'openminds#b', key: 'k2' }] });
    const f = makeFetch({
      [K.redeem]: jsonRes({ code: 0, data: { type: 'balance', value: 5 } }),
      [K.history]: jsonRes(histEnv([histItem(CODE, { status: 'used' })])),
    });
    const c = client(f, mod);
    assert.equal((await c.redeem({ account: ACC, code: CODE, confirm: true })).outcome, 'success');
    const dup = await c.redeem({ account: ACC_B, code: CODE, confirm: true });
    assert.equal(dup.outcome, 'duplicate'); // same uid '7'
    assert.equal(f.count('POST', CONSOLE_PATHS.redeem), 1);
  });
  test('concurrency and group redeem types surface their fields', async () => {
    const mod = fakeSession();
    const f = makeFetch({
      [K.redeem]: (u, init) => JSON.parse(init.body).code === 'CONC-1'
        ? jsonRes({ code: 0, data: { type: 'concurrency', value: 2, new_concurrency: 6 } })
        : jsonRes({ code: 0, data: { type: 'group', value: 0, group_name: 'vip', validity_days: 30 } }),
      [K.history]: jsonRes(histEnv()),
    });
    const c = client(f, mod);
    const r1 = await c.redeem({ account: ACC, code: 'CONC-1', confirm: true });
    assert.equal(r1.type, 'concurrency'); assert.equal(r1.newConcurrency, 6);
    const r2 = await c.redeem({ account: ACC, code: 'GROUP-1', confirm: true });
    assert.equal(r2.type, 'group'); assert.equal(r2.groupName, 'vip'); assert.equal(r2.validityDays, 30);
  });
  test('verified requires a success history status, not mere code presence', async () => {
    const mod = fakeSession();
    for (const [status, expected] of [['used', true], ['failed', false], ['pending', false], [undefined, false]]) {
      const code = `VERIF-${status}-123456789`;
      const f = makeFetch({
        [K.redeem]: jsonRes({ code: 0, data: { type: 'balance', value: 1 } }),
        [K.history]: jsonRes(histEnv([histItem(code, { status })])),
      });
      const r = await client(f, mod).redeem({ account: ACC, code, confirm: true });
      assert.equal(r.outcome, 'success');
      assert.equal(r.verified, expected, `status=${status}`);
    }
  });
  test('no HTTP-only release: 400/408 ambiguous; unknown business code ambiguous; whitelist releases', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.redeem]: jsonRes({ message: 'bad' }, 400), [K.history]: jsonRes(histEnv()) });
    const r = await client(f, mod).redeem({ account: ACC, code: 'HTTP400-CODE-123456789', confirm: true });
    assert.equal(r.outcome, 'ambiguous'); assert.equal(r.doNotRetry, true); assert.notEqual(r.released, true);
    assert.equal(JSON.parse(readFileSync(recordFile('HTTP400-CODE-123456789'), 'utf8')).state, 'ambiguous');
    const f2 = makeFetch({ [K.redeem]: jsonRes({ code: 1001, message: 'invalid' }), [K.history]: jsonRes(histEnv()) });
    const r2 = await client(f2, mod).redeem({ account: ACC, code: 'BIZ-CODE-123456789', confirm: true });
    assert.equal(r2.outcome, 'ambiguous'); assert.equal(r2.envelopeCode, 1001); assert.notEqual(r2.released, true);
    const f3 = makeFetch({ [K.redeem]: jsonRes({}, 408), [K.history]: jsonRes(histEnv()) });
    assert.equal((await client(f3, mod).redeem({ account: ACC, code: 'HTTP408-CODE-123456789', confirm: true })).outcome, 'ambiguous');
    const f4 = makeFetch({ [K.redeem]: jsonRes({ code: 1001, message: 'invalid' }), [K.history]: jsonRes(histEnv()) });
    const r4 = await client(f4, mod, { redeemReleaseCodes: [1001] }).redeem({ account: ACC, code: 'WL-CODE-123456789', confirm: true });
    assert.equal(r4.outcome, 'rejected'); assert.equal(r4.released, true); // exact observed business not-consumed signal
  });
  test('HTTP 500 / timeout / abort / bad JSON are ambiguous and block resubmission', async () => {
    const mod = fakeSession();
    const cases = [
      { route: jsonRes({}, 500), reason: 'http_500' },
      { route: (u, init) => hangUntilAbort(init), reason: 'timeout', extra: { timeoutMs: 25 } },
      { route: new Response('oops', { status: 200 }), reason: 'bad_json' },
    ];
    for (const [i, case_] of cases.entries()) {
      const code = `AMBIG-CASE-${i}-123456789`;
      const f = makeFetch({ [K.redeem]: case_.route, [K.history]: jsonRes(histEnv()) });
      const c = client(f, mod, case_.extra ?? {});
      const r = await c.redeem({ account: ACC, code, confirm: true });
      assert.equal(r.outcome, 'ambiguous', case_.reason);
      assert.equal(r.doNotRetry, true);
      assert.equal(r.submitted, true);
      assert.equal(JSON.parse(readFileSync(recordFile(code), 'utf8')).state, 'ambiguous');
      const again = await c.redeem({ account: ACC, code, confirm: true });
      assert.equal(again.outcome, 'ambiguous');
      assert.equal(again.submitted, false);
      assert.equal(f.count('POST', CONSOLE_PATHS.redeem), 1);
    }
    const ac = new AbortController();
    const f = makeFetch({ [K.redeem]: (u, init) => abortAfterFetchEntry(ac, init), [K.history]: jsonRes(histEnv()) });
    const p = client(f, mod).redeem({ account: ACC, code: 'ABORT-CODE-123456789', confirm: true, signal: ac.signal });
    const r = await p;
    assert.equal(r.outcome, 'ambiguous');
    assert.equal(r.submitted, true);
    assert.equal(r.reason, 'cancelled'); // dispatched abort keeps the cancelled reason via e.code
    assert.equal(f.count('POST', CONSOLE_PATHS.redeem), 1);
  });
  test('pre-existing pending / success / corrupt records block resubmission zero POST', async () => {
    const mod = fakeSession();
    mkdirSync(subDir(), { recursive: true });
    const f = makeFetch({ [K.redeem]: jsonRes({ code: 0, data: {} }), [K.history]: jsonRes(histEnv()) });
    const c = client(f, mod);
    writeFileSync(recordFile(), JSON.stringify({ version: 1, state: 'pending' }));
    assert.equal((await c.redeem({ account: ACC, code: CODE, confirm: true })).reason, 'pending_record');
    writeFileSync(recordFile(), JSON.stringify({ version: 1, state: 'success', result: { type: 'balance', value: 5 }, verified: true }));
    const r2 = await c.redeem({ account: ACC, code: CODE, confirm: true });
    assert.equal(r2.outcome, 'duplicate'); assert.equal(r2.value, 5);
    writeFileSync(recordFile(), '{corrupt');
    assert.equal((await c.redeem({ account: ACC, code: CODE, confirm: true })).reason, 'corrupt_record');
    assert.equal(f.count('POST', CONSOLE_PATHS.redeem), 0);
  });
  test('rejected journal retry is exclusive cross-process: exactly one POST', async () => {
    const mod = fakeSession();
    mkdirSync(subDir(), { recursive: true });
    writeFileSync(recordFile(), JSON.stringify({ version: 1, state: 'rejected' }));
    let release;
    const gate = new Promise(r => { release = r; });
    const f = makeFetch({
      [K.redeem]: async () => { await gate; return jsonRes({ code: 0, data: { type: 'balance', value: 1 } }); },
      [K.history]: jsonRes(histEnv()),
    });
    const clients = Array.from({ length: 6 }, () => client(f, mod));
    // Deterministic barrier: while the winner's POST is gated, the other five must settle as
    // ambiguous against the pending journal. Wait for exactly those five settlements, then release.
    let settled = 0; let fiveSettled; const barrier = new Promise(r => { fiveSettled = r; });
    const pending = clients.map(c => c.redeem({ account: ACC, code: CODE, confirm: true })
      .then(r => { if (++settled === 5) fiveSettled(); return r; }, e => { if (++settled === 5) fiveSettled(); throw e; }));
    await barrier;
    release();
    const results = await Promise.all(pending);
    const posts = f.count('POST', CONSOLE_PATHS.redeem);
    assert.equal(posts, 1, `expected exactly one POST, got ${posts}`);
    assert.equal(results.filter(r => r.outcome === 'success').length, 1);
    assert.ok(results.every(r => r.outcome === 'success' || r.outcome === 'ambiguous'));
  });
  test('redeem POST 401 returns ambiguous (not thrown), never released, flags requiresImport', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.redeem]: jsonRes({}, 401), [K.history]: jsonRes(histEnv()) });
    const c = client(f, mod);
    const r = await c.redeem({ account: ACC, code: CODE, confirm: true });
    assert.equal(r.outcome, 'ambiguous');
    assert.equal(r.submitted, true);
    assert.equal(r.sessionExpired, true);
    assert.equal(r.requiresImport, true);
    assert.equal(JSON.parse(readFileSync(recordFile(), 'utf8')).state, 'ambiguous');
    const again = await c.redeem({ account: ACC, code: CODE, confirm: true });
    assert.equal(again.outcome, 'ambiguous');
    assert.equal(again.submitted, false);
    assert.equal(f.count('POST', CONSOLE_PATHS.redeem), 1);
    assert.equal(mod.state.refreshCalls, 0);
  });
  test('server messages echoing code / email / token are masked, including nested', async () => {
    const mod = fakeSession();
    const f = makeFetch({
      [K.redeem]: jsonRes({ code: 0, data: { type: 'balance', value: 1, message: `redeemed ${CODE} for ${EMAIL} with ${JWT_A}` } }),
      [K.history]: jsonRes(histEnv()),
    });
    const r = await client(f, mod).redeem({ account: ACC, code: CODE, confirm: true });
    assert.ok(!r.message.includes(CODE));
    assert.ok(!r.message.includes(EMAIL));
    assert.ok(!r.message.includes(JWT_A));
    assert.ok(!JSON.stringify(r).includes(CODE));
  });
  test('code trimmed before hashing/posting; concurrent same code inflight-blocked', async () => {
    const mod = fakeSession();
    let release;
    const gate = new Promise(r => { release = r; });
    let entered; const enteredP = new Promise(r => { entered = r; });
    const f = makeFetch({
      [K.redeem]: async () => { entered(); await gate; return jsonRes({ code: 0, data: { type: 'balance', value: 1 } }); },
      [K.history]: jsonRes(histEnv()),
    });
    const c = client(f, mod);
    const p1 = c.redeem({ account: ACC, code: `  ${CODE}  `, confirm: true });
    await enteredP; // POST entered => redeemBusy + pending journal already in place
    const r2 = await c.redeem({ account: ACC, code: CODE, confirm: true });
    assert.equal(r2.outcome, 'ambiguous'); assert.equal(r2.reason, 'inflight');
    release();
    assert.equal((await p1).outcome, 'success');
    assert.equal(JSON.parse(f.calls.find(x => x.method === 'POST').body).code, CODE);
    assert.ok(existsSync(recordFile(CODE)));
  });

  // ---------- history ----------
  test('history masks codes, surfaces pagination; bad envelope is protocol error', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.history]: jsonRes(histEnv([histItem(CODE), histItem(dailyCode())], 42)) });
    const r = await client(f, mod).history({ account: ACC, page: 2, pageSize: 10 });
    assert.equal(r.page, 2); assert.equal(r.pageSize, 10); assert.equal(r.total, 42);
    assert.equal(r.items[0].code, maskCode(CODE));
    assert.ok(!JSON.stringify(r).includes(CODE));
    assert.ok(f.calls[0].url.includes('page=2&page_size=10'));
    const f2 = makeFetch({ [K.history]: jsonRes({ code: 7, message: 'no' }) });
    await assert.rejects(client(f2, mod).history({ account: ACC }), e => e.code === 'protocol');
  });
  test('invalid pagination rejected zero fetch', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.history]: jsonRes(histEnv()) });
    const c = client(f, mod);
    await assert.rejects(c.history({ account: ACC, page: 0 }), e => e.code === 'invalid_page');
    await assert.rejects(c.history({ account: ACC, pageSize: 51 }), e => e.code === 'invalid_page');
    assert.equal(f.calls.length, 0);
  });

  // ---------- importBrowser ----------
  test('importBrowser delegates to session module with fetchImpl and expectedUid', async () => {
    const mod = fakeSession();
    let seen;
    mod.importBrowserSession = async (dir, acc, opt) => {
      seen = { dir, acc, opt };
      return { scope: acc.id, keyHash: sha256(acc.key), token: JWT_A, uid: UID, email: EMAIL, refresh: 'r1', expiresAt: null };
    };
    const f = makeFetch({});
    const r = await client(f, mod).importBrowser({ account: ACC, expectedUid: UID });
    assert.equal(r.success, true);
    assert.equal(seen.dir, tmp);
    assert.equal(seen.opt.fetch, f);
    assert.equal(seen.opt.expectedUid, UID);
    assert.equal(r.session.token, '***');
    assert.ok(!JSON.stringify(r).includes(JWT_A));
  });

  // ---------- P1 regressions: identity pin, cross-process daily, credential pattern ----------
  test('P1: concurrent claimDaily on one client pins uid and POSTs once (no undefined journal)', async () => {
    const mod = fakeSession();
    let release; const gate = new Promise(r => { release = r; });
    let entered; const enteredP = new Promise(r => { entered = r; });
    const f = makeFetch({
      [K.status]: jsonRes(statusBody()),
      [K.history]: jsonRes(histEnv()),
      [K.daily]: async () => { entered(); await gate; return jsonRes({ amount: 1.5 }); },
    });
    const c = client(f, mod);
    const p1 = c.claimDaily({ account: ACC });
    await enteredP; // POST entered => pending journal already fsynced under the pinned uid
    const r2 = await c.claimDaily({ account: ACC });
    assert.equal(r2.outcome, 'ambiguous'); // pending journal -> reconcile, no POST
    release();
    assert.equal((await p1).outcome, 'claimed');
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 1);
    assert.ok(existsSync(dailyFile(UID)));
    assert.ok(!existsSync(dailyFile('undefined')));
  });
  test('credential-shaped keys stripped at depth (api_secret / password_hash / panelToken)', async () => {
    const mod = fakeSession();
    const f = makeFetch({ [K.status]: jsonRes(statusBody({ api_secret: 'OPAQUE-SECRET', password_hash: 'HASH', panelToken: 'TOKEN', nested: { panelToken: 'T2' } })) });
    const r = await client(f, mod).status({ account: ACC });
    assert.equal(r.status.api_secret, undefined);
    assert.equal(r.status.password_hash, undefined);
    assert.equal(r.status.panelToken, undefined);
    assert.equal(r.status.nested.panelToken, undefined);
    assert.ok(!JSON.stringify(r).includes('OPAQUE-SECRET'));
  });
  test('redeem uid TOCTOU: session changes uid before dispatch -> zero POST, journal released', async () => {
    const mod = fakeSession({ uidOnReload: '8' });
    const f = makeFetch({ [K.redeem]: jsonRes({ code: 0, data: { type: 'balance', value: 1 } }), [K.history]: jsonRes(histEnv()) });
    await assert.rejects(client(f, mod).redeem({ account: ACC, code: CODE, confirm: true }), e => e.code === 'uid_mismatch');
    assert.equal(f.count('POST', CONSOLE_PATHS.redeem), 0);
    assert.equal(existsSync(recordFile(CODE)), false);
  });
  test('daily uid TOCTOU: account change before dispatch -> zero POST', async () => {
    const mod = fakeSession({ uidOnReload: '8' });
    const f = makeFetch({ [K.status]: jsonRes(statusBody()), [K.history]: jsonRes(histEnv()), [K.daily]: jsonRes({ amount: 1 }) });
    await assert.rejects(client(f, mod).claimDaily({ account: ACC }), e => e.code === 'uid_mismatch');
    assert.equal(f.count('POST', CONSOLE_PATHS.daily), 0);
  });
});