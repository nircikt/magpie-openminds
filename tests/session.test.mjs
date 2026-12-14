import test, { after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { configDirOf, readAuthStore, accountsOf, loadSession, saveSession, refreshSession, importBrowserSession, importSessionValues, verifySession, sessionSummary, SESSION_FILE, CONSOLE_ORIGIN } from '../src/session.mjs';
import { snappyUncompress, walEntries, sstableEntries, localStorageKey, readLocalStorageDir } from '../src/leveldb.mjs';

const originalFetch = globalThis.fetch;
globalThis.fetch = () => { throw new Error('Network disabled for session tests'); };
after(() => { globalThis.fetch = originalFetch; });
let root;
beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), 'openminds-session-test-')); });
afterEach(async () => {
  // Every fixture is owned by this test; enumerate before removing, never touch host credentials.
  const owned = await fs.readdir(root);
  assert.ok(owned.every(name => typeof name === 'string'));
  await fs.rm(root, { recursive: true, force: true });
});
const a = { id: 'openminds', key: 'sk-fixture-only-alpha' };
const b = { id: 'openminds#b', key: 'sk-fixture-only-beta' };
const session = (uid = '7', token = 'fixture-token-old') => ({ token, refresh: 'fixture-refresh-old', expiresAt: 1999999999999, uid, email: 'fixture@example.invalid' });
const json = (data, status = 200) => new Response(JSON.stringify({ code: 0, data }), { status, headers: { 'content-type': 'application/json' } });
const code = expected => e => e.code === expected;
function vint(value) { let n = BigInt(value); const out = []; do { const low = Number(n & 127n); n >>= 7n; out.push(low | (n ? 128 : 0)); } while (n); return Buffer.from(out); }
function batch(rows, seq = 1n) {
  const header = Buffer.alloc(12); header.writeBigUInt64LE(seq); header.writeUInt32LE(rows.length, 8);
  return Buffer.concat([header, ...rows.map(([key, value]) => { const k = Buffer.from(key, 'latin1'); return Buffer.concat([Buffer.from([value === null ? 0 : 1]), vint(k.length), k, ...(value === null ? [] : [vint(value.length), value])]); })]);
}
function wal(rows, seq = 1n) { const payload = batch(rows, seq); const header = Buffer.alloc(7); header.writeUInt16LE(payload.length, 4); header[6] = 1; return Buffer.concat([header, payload]); }
const storageValue = text => Buffer.concat([Buffer.from([1]), Buffer.from(text)]);
async function browser(name, token, uid = '7', origin = CONSOLE_ORIGIN) {
  const dir = join(root, name); await fs.mkdir(dir);
  const values = { auth_token: token, auth_user: JSON.stringify({ id: uid }), refresh_token: 'fixture-browser-refresh', token_expires_at: '1999999999999' };
  await fs.writeFile(join(dir, '000001.log'), wal(Object.entries(values).map(([k, v]) => [localStorageKey(origin, k), storageValue(v)])));
  return dir;
}
function block(entries) {
  const body = entries.map(([key, value]) => Buffer.concat([vint(0), vint(key.length), vint(value.length), key, value]));
  const restart = Buffer.alloc(8); restart.writeUInt32LE(1, 4);
  return Buffer.concat([...body, restart]);
}
function sst(rows) {
  const data = block(rows.map(([key, value, seq, type = 1]) => {
    const trailer = Buffer.alloc(8); trailer.writeBigUInt64LE((BigInt(seq) << 8n) | BigInt(type));
    return [Buffer.concat([Buffer.from(key, 'latin1'), trailer]), value];
  }));
  const dataWithTrailer = Buffer.concat([data, Buffer.alloc(5)]);
  const index = block([[Buffer.from('index'), Buffer.concat([vint(0), vint(data.length)])]]);
  const footer = Buffer.alloc(48); Buffer.concat([vint(0), vint(0), vint(dataWithTrailer.length), vint(index.length)]).copy(footer);
  Buffer.from('57fb808b247547db', 'hex').copy(footer, 40);
  return Buffer.concat([dataWithTrailer, index, Buffer.alloc(5), footer]);
}

test('config resolution ignores unrelated workspace and honors explicit options', async () => {
  assert.equal(configDirOf({ directory: root }, { configDir: join(root, 'explicit') }), resolve(root, 'explicit'));
  assert.equal(configDirOf({}, { storeDir: root }), root);
  assert.equal(configDirOf({}, { storeDir: root, configDir: join(root, 'ignored') }), root);
  assert.notEqual(configDirOf({ directory: root }), root);
  await fs.writeFile(join(root, 'plugin-auth.json'), '{}');
  assert.equal(configDirOf({ directory: root }), root);
  assert.equal(configDirOf({ directory: join(root, 'magpie') }), join(root, 'magpie'));
});
test('auth store exact account slots and malformed JSON remain explicit', async () => {
  const path = join(root, 'plugin-auth.json');
  assert.deepEqual(await readAuthStore(path), {});
  await fs.writeFile(path, '{bad');
  await assert.rejects(readAuthStore(path), code('auth_store_corrupt'));
  await fs.writeFile(path, '[]');
  await assert.rejects(readAuthStore(path), code('auth_store_corrupt'));
  const store = { openminds: { key: a.key }, 'openminds#b': { key: b.key }, openminds2: { key: 'wrong' }, 'openminds#': { key: 'wrong' }, 'openminds#b#c': { key: 'wrong' } };
  assert.deepEqual(accountsOf(store).map(x => x.id), ['openminds', 'openminds#b']);
});
test('sidecar binds scope plus hashed chat key plus uid, never writes host store', async () => {
  const host = join(root, 'plugin-auth.json'); await fs.writeFile(host, '{"sentinel":true}');
  assert.equal(await loadSession(root, a), null);
  await saveSession(root, a, session());
  const row = await loadSession(root, a);
  assert.equal(row.keyHash, createHash('sha256').update(a.key).digest('hex'));
  assert.equal(row.uid, '7');
  assert.equal(await loadSession(root, { ...a, key: 'sk-fixture-replacement' }), null);
  assert.equal(await loadSession(root, { ...a, id: 'openminds#different' }), null);
  await assert.rejects(loadSession(root, a, { expectedUid: '8' }), code('uid_mismatch'));
  assert.equal(await fs.readFile(host, 'utf8'), '{"sentinel":true}');
  assert.equal((await fs.readFile(join(root, SESSION_FILE), 'utf8')).includes(a.key), false);
});
test('corrupt sidecar rejects both load and save without overwriting', async () => {
  const file = join(root, SESSION_FILE);
  for (const raw of ['{broken', '[]', '{"version":2,"accounts":{}}', '{"version":1,"accounts":{"openminds":{}}}']) {
    await fs.writeFile(file, raw);
    await assert.rejects(loadSession(root, a), code('session_store_corrupt'));
    await assert.rejects(saveSession(root, a, session()), code('session_store_corrupt'));
    assert.equal(await fs.readFile(file, 'utf8'), raw);
  }
});
test('save backs up old contents and warning exposes no tickets', async () => {
  const warnings = [];
  await saveSession(root, a, session());
  await saveSession(root, a, session('7', 'fixture-token-new'), { onWarning: w => warnings.push(w) });
  const files = await fs.readdir(root);
  const backups = files.filter(f => f.startsWith(`${SESSION_FILE}.bak-`));
  assert.equal(backups.length, 1);
  const backupText = await fs.readFile(join(root, backups[0]), 'utf8');
  if (process.platform === 'win32') assert.ok(backupText.startsWith('dpapi:v1:'));
  else assert.equal(JSON.parse(backupText).accounts.openminds.token, 'fixture-token-old');
  assert.ok(files.every(f => !f.endsWith('.tmp') && !f.endsWith('.lock')));
  assert.ok(warnings.every(w => !w.includes('fixture-')));
  assert.equal(JSON.stringify(sessionSummary(session())).includes('fixture'), false);
});
test('parallel accounts preserve both records under directory lock', async () => {
  await Promise.all(Array.from({ length: 8 }, (_, i) => saveSession(root, { id: `openminds#${i}`, key: `sk-fixture-${i}` }, session(String(i)))));
  for (let i = 0; i < 8; i++) assert.ok(await loadSession(root, { id: `openminds#${i}`, key: `sk-fixture-${i}` }));
});
test('independent Node processes preserve cross-account RMW', async () => {
  const moduleURL = new URL('../src/session.mjs', import.meta.url).href;
  await Promise.all([a, b].map(account => promisify(execFile)(process.execPath, ['--input-type=module', '-e', `import {saveSession} from ${JSON.stringify(moduleURL)};await saveSession(${JSON.stringify(root)},${JSON.stringify(account)},${JSON.stringify(session())});`], { timeout: 10000 })));
  assert.ok(await loadSession(root, a)); assert.ok(await loadSession(root, b));
});
test('existing locks are never TTL-stolen and abort leaves another owner lock', async () => {
  const lock = join(root, `${SESSION_FILE}.lock`); await fs.mkdir(lock); await fs.writeFile(join(lock, 'owner'), 'other');
  await fs.utimes(lock, new Date(0), new Date(0));
  await assert.rejects(saveSession(root, a, session(), { lockTimeoutMs: 30 }), code('session_lock_busy'));
  const controller = new AbortController(); const saving = saveSession(root, a, session(), { signal: controller.signal }); controller.abort();
  await assert.rejects(saving, { name: 'AbortError' });
  assert.equal(await fs.readFile(join(lock, 'owner'), 'utf8'), 'other');
});
// ---- crash recovery: positive death evidence + atomic rename (AC3), never TTL ----
const moduleURL = new URL('../src/session.mjs', import.meta.url).href;
const lockDir = () => join(root, `${SESSION_FILE}.lock`);
async function deadPid() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)']);
  const pid = child.pid;
  child.kill();
  await once(child, 'exit');
  assert.throws(() => process.kill(pid, 0), e => e.code === 'ESRCH'); // provably dead, not reused
  return pid;
}
async function waitOwner(pid, ms = 4000) {
  const file = join(lockDir(), 'owner.json');
  for (let t = 0; t < ms; t += 25) {
    try { const o = JSON.parse(await fs.readFile(file, 'utf8')); if (o.pid === pid) return o; } catch { /* not yet */ }
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('owner.json never appeared');
}
test('a lock whose owner PID is provably dead is recovered, not waited on', async () => {
  const pid = await deadPid();
  await fs.mkdir(lockDir());
  await fs.writeFile(join(lockDir(), 'owner.json'), JSON.stringify({ pid, createdAt: 0, id: 'stale' }));
  await fs.utimes(lockDir(), new Date(0), new Date(0)); // ancient mtime must be irrelevant
  await saveSession(root, a, session('7', 'fixture-recovered'), { lockTimeoutMs: 5000 });
  assert.equal((await loadSession(root, a)).token, 'fixture-recovered');
  const left = await fs.readdir(root);
  assert.ok(left.every(n => !n.endsWith('.lock') && !n.includes('.stale-')));
});
test('a live owner PID is never stolen even with an ancient lock mtime', async () => {
  await fs.mkdir(lockDir());
  await fs.writeFile(join(lockDir(), 'owner.json'), JSON.stringify({ pid: process.pid, createdAt: 0, id: 'live' }));
  await fs.utimes(lockDir(), new Date(0), new Date(0));
  await assert.rejects(saveSession(root, a, session(), { lockTimeoutMs: 60 }), code('session_lock_busy'));
  assert.equal(JSON.parse(await fs.readFile(join(lockDir(), 'owner.json'), 'utf8')).pid, process.pid);
});
test('missing or corrupt owner.json gives no death evidence and stays fail-safe', async () => {
  await fs.mkdir(lockDir()); // empty dir: crashed in the mkdir->write window
  await fs.utimes(lockDir(), new Date(0), new Date(0));
  await assert.rejects(saveSession(root, a, session(), { lockTimeoutMs: 50 }), code('session_lock_busy'));
  assert.ok((await fs.readdir(root)).some(n => n.endsWith('.lock')));
  await fs.writeFile(join(lockDir(), 'owner.json'), '{corrupt');
  await assert.rejects(saveSession(root, a, session(), { lockTimeoutMs: 50 }), code('session_lock_busy'));
  assert.equal(await fs.readFile(join(lockDir(), 'owner.json'), 'utf8'), '{corrupt');
});
test('two contenders recovering one dead lock serialize without corruption or debris', async () => {
  const pid = await deadPid();
  await fs.mkdir(lockDir());
  await fs.writeFile(join(lockDir(), 'owner.json'), JSON.stringify({ pid, createdAt: 0, id: 'stale' }));
  await Promise.all([
    saveSession(root, a, session('7', 'fixture-race-a'), { lockTimeoutMs: 5000 }),
    saveSession(root, b, session('8', 'fixture-race-b'), { lockTimeoutMs: 5000 }),
  ]);
  assert.equal((await loadSession(root, a)).token, 'fixture-race-a');
  assert.equal((await loadSession(root, b)).token, 'fixture-race-b');
  assert.ok((await fs.readdir(root)).every(n => !n.endsWith('.lock') && !n.includes('.stale-')));
});
test('owner stamp carries our PID; a killed holder is recovered by the next process', async () => {
  await saveSession(root, a, session()); // refresh needs a persisted ticket
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import {refreshSession} from ${JSON.stringify(moduleURL)};await refreshSession(${JSON.stringify(root)},${JSON.stringify(a)},{fetch:()=>new Promise(()=>{}),timeoutMs:60000,lockTimeoutMs:60000});`]);
  let out = ''; child.stdout.on('data', d => { out += d; }); let err = ''; child.stderr.on('data', d => { err += d; });
  const owner = await waitOwner(child.pid);
  assert.equal(owner.pid, child.pid);
  assert.ok(Number.isFinite(owner.createdAt) && typeof owner.id === 'string');
  child.kill();
  await once(child, 'exit');
  await saveSession(root, a, session('7', 'fixture-after-crash'), { lockTimeoutMs: 5000 });
  assert.equal((await loadSession(root, a)).token, 'fixture-after-crash');
  assert.ok((await fs.readdir(root)).every(n => !n.endsWith('.lock') && !n.includes('.stale-')));
});
test('refresh rotates tickets durably and reuses latest persisted refresh', async () => {
  await saveSession(root, a, session());
  const seen = [];
  const fetch = async (url, init) => {
    assert.equal(url, `${CONSOLE_ORIGIN}/api/v1/auth/refresh`); assert.equal(init.method, 'POST');
    assert.ok(init.signal); assert.equal(init.redirect, 'error');
    seen.push(JSON.parse(init.body).refresh_token);
    return json({ access_token: `fixture-token-${seen.length}`, refresh_token: `fixture-refresh-${seen.length}`, expires_in: 3600, user: { id: '7' } });
  };
  await Promise.all([refreshSession(root, a, { fetch }), refreshSession(root, a, { fetch })]);
  assert.deepEqual(seen, ['fixture-refresh-old']);
  assert.equal((await loadSession(root, a)).refresh, 'fixture-refresh-1');
  // A genuinely later refresh reads the persisted rotated ticket, never the stale input.
  await refreshSession(root, a, { fetch });
  assert.deepEqual(seen, ['fixture-refresh-old', 'fixture-refresh-1']);
  assert.equal((await loadSession(root, a)).refresh, 'fixture-refresh-2');
  assert.equal((await loadSession(root, a)).token, 'fixture-token-2');
});
test('transient refresh statuses and terminal 401 preserve old disk tickets', async () => {
  await saveSession(root, a, session());
  const old = await fs.readFile(join(root, SESSION_FILE), 'utf8');
  for (const status of [429, 500, 503, 401]) {
    await assert.rejects(refreshSession(root, a, { fetch: async () => new Response('malformed', { status }) }), e => status === 401 ? e.requiresImport === true && e.retryable === false : e.retryable === true);
    assert.equal(await fs.readFile(join(root, SESSION_FILE), 'utf8'), old);
  }
  await assert.rejects(refreshSession(root, a, { fetch: async () => { throw new Error('secret upstream details'); } }), e => e.retryable && !e.message.includes('secret'));
});
test('refresh strict envelope token and user guards reject without writing', async () => {
  await saveSession(root, a, session());
  for (const payload of [{ code: '0', data: {} }, { code: 0, data: {} }, { code: 0, data: { access_token: 'new', user: {} } }, { code: 0, data: { access_token: 'new', user: { id: 'other' } } }]) {
    await assert.rejects(refreshSession(root, a, { fetch: async () => new Response(JSON.stringify(payload)) }), e => ['session_protocol', 'uid_mismatch'].includes(e.code));
    assert.equal((await loadSession(root, a)).token, 'fixture-token-old');
  }
});
test('auth me verifies exact token and uid', async () => {
  const result = await verifySession(session(), { fetch: async (url, init) => {
    assert.equal(url, `${CONSOLE_ORIGIN}/api/v1/auth/me`); assert.equal(init.headers.authorization, 'Bearer fixture-token-old');
    return json({ id: '7', email: 'fixture@example.invalid' });
  } });
  assert.equal(result.uid, '7');
  await assert.rejects(verifySession(session(), { fetch: async () => json({ id: '8' }) }), code('uid_mismatch'));
});
test('hard deadline wins even when fetch ignores signal, and abort removes owned lock', async () => {
  await saveSession(root, a, session());
  let upstreamSignal;
  await assert.rejects(refreshSession(root, a, { timeoutMs: 25, fetch: (_, init) => { upstreamSignal = init.signal; return new Promise(() => {}); } }), code('session_timeout'));
  assert.equal(upstreamSignal.aborted, true);
  const controller = new AbortController();
  await assert.rejects(refreshSession(root, a, { signal: controller.signal, fetch: async () => { controller.abort(); return new Promise(() => {}); } }), { name: 'AbortError' });
  assert.equal((await fs.readdir(root)).some(x => x.endsWith('.lock')), false);
});
test('body size cap and body hang are bounded and cancelled', async () => {
  await assert.rejects(verifySession(session(), { fetch: async () => new Response('x'.repeat(512 * 1024 + 1)) }), code('session_body_limit'));
  let cancelled = false;
  const body = new ReadableStream({ pull() { return new Promise(() => {}); }, cancel() { cancelled = true; } });
  await assert.rejects(verifySession(session(), { timeoutMs: 25, fetch: async () => new Response(body) }), code('session_timeout'));
  assert.equal(cancelled, true);
});
test('browser import reads only fixed origin and verifies candidates before saving', async () => {
  const other = await browser('other', 'fixture-other-origin', '8', 'https://sub.omniai.cc');
  const dir = await browser('correct', 'fixture-console-token');
  let requests = 0;
  const fetch = async (_, init) => { requests++; assert.equal(init.headers.authorization, 'Bearer fixture-console-token'); return json({ id: '7' }); };
  await importBrowserSession(root, a, { dirs: [other, dir], tmpRoot: root, fetch });
  assert.equal(requests, 1); assert.equal((await loadSession(root, a)).token, 'fixture-console-token');
  await assert.rejects(importBrowserSession(root, a, { origin: 'https://openminds.one.evil', dirs: [dir], fetch }), code('origin_invalid'));
});
test('multiple verified browser uid candidates are ambiguous; expectedUid chooses explicitly', async () => {
  const dirs = [await browser('one', 'fixture-one', '1'), await browser('two', 'fixture-two', '2')];
  const fetch = async (_, init) => json({ id: init.headers.authorization.endsWith('one') ? '1' : '2' });
  await assert.rejects(importBrowserSession(root, a, { dirs, fetch, tmpRoot: root }), code('ambiguous_accounts'));
  assert.equal(await loadSession(root, a), null);
  const chosen = await importBrowserSession(root, a, { dirs, fetch, tmpRoot: root, expectedUid: '2' });
  assert.equal(chosen.uid, '2');
});
test('browser malformed account JSON is explicit and uncertain candidate prevents arbitrary adoption', async () => {
  const dir = await browser('bad-json', 'fixture-one');
  await fs.writeFile(join(dir, '000002.log'), wal([[localStorageKey(CONSOLE_ORIGIN, 'auth_user'), storageValue('{bad')]], 100n));
  await assert.rejects(importBrowserSession(root, a, { dirs: [dir], tmpRoot: root, fetch: async () => json({ id: '7' }) }), code('browser_corrupt'));
  const dirs = [await browser('one', 'fixture-one', '1'), await browser('two', 'fixture-two', '2')];
  await assert.rejects(importBrowserSession(root, a, { dirs, tmpRoot: root, fetch: async (_, init) => init.headers.authorization.endsWith('one') ? json({ id: '1' }) : new Response('', { status: 503 }) }), code('session_upstream'));
  assert.equal(await loadSession(root, a), null);
});
test('explicit pasted session verifies uid before binding without browser discovery', async () => {
  let requests = 0;
  const imported = await importSessionValues(root, a, { token: 'fixture-pasted-access', refresh: 'fixture-pasted-refresh', expiresAt: 1999999999999 }, {
    dirs: [join(root, 'never-read-this-directory')],
    fetch: async (url, init) => { requests++; assert.equal(url, `${CONSOLE_ORIGIN}/api/v1/auth/me`); assert.equal(init.headers.authorization, 'Bearer fixture-pasted-access'); return json({ id: '91', email: 'paste@example.invalid' }); },
  });
  assert.equal(requests, 1); assert.equal(imported.uid, '91');
  assert.equal((await loadSession(root, a)).refresh, 'fixture-pasted-refresh');
  assert.equal(JSON.stringify(sessionSummary(imported)).includes('fixture-pasted'), false);
});
test('pasted session rejects oversized credentials and mismatching verified uid without writing', async () => {
  let requests = 0;
  const options = { fetch: async () => { requests++; return json({ id: '9' }); } };
  for (const values of [{ token: '' }, { token: 'x'.repeat(16385) }, { token: 'ok', refresh: 'x'.repeat(16385) }]) {
    await assert.rejects(importSessionValues(root, a, values, options), code('session_invalid'));
  }
  assert.equal(requests, 0);
  await assert.rejects(importSessionValues(root, a, { token: 'fixture-wrong-user', uid: '8' }, options), code('uid_mismatch'));
  assert.equal(await loadSession(root, a), null);
});
test('legacy plaintext migration encrypts new backup and honors null signal', async () => {
  const { unprotectSessionText } = await import('../src/session-crypto.mjs');
  const legacy = { version: 1, accounts: { openminds: { scope: 'openminds', keyHash: createHash('sha256').update(a.key).digest('hex'), ...session() } } };
  await fs.writeFile(join(root, SESSION_FILE), JSON.stringify(legacy));
  assert.equal((await loadSession(root, a, { signal: null })).uid, '7');
  await saveSession(root, a, session('7', 'fixture-migrated'), { signal: null });
  const backup = (await fs.readdir(root)).find(name => name.includes('.bak-'));
  const raw = await fs.readFile(join(root, backup), 'utf8');
  if (process.platform === 'win32') { assert.ok(raw.startsWith('dpapi:v1:')); assert.equal(raw.includes('fixture-token-old'), false); }
  const decoded = JSON.parse(await unprotectSessionText(raw));
  assert.equal(decoded.accounts.openminds.token, 'fixture-token-old');
  assert.equal((await loadSession(root, a)).token, 'fixture-migrated');
});
test('Snappy literal and overlapping copy decode with malformed input guard', () => {
  assert.equal(snappyUncompress(Buffer.from([8, 12, 97, 98, 99, 100, 1, 4])).toString(), 'abcdabcd');
  assert.throws(() => snappyUncompress(Buffer.from([1, 2, 0, 0])), /snappy/);
});
test('WAL and SST preserve sequence tombstones across file modification order', async () => {
  const key = localStorageKey(CONSOLE_ORIGIN, 'auth_token');
  const rows = walEntries(wal([[key, storageValue('old')], [key, null]], 10n));
  assert.deepEqual(rows.map(x => [x.type, x.seq]), [[1, 10], [0, 11]]);
  const table = sst([[key, storageValue('old'), 3], [key, storageValue('new'), 20], [key, Buffer.alloc(0), 21, 0]]);
  const parsed = sstableEntries(table); assert.equal(parsed[0].seq, 21); assert.equal(parsed[0].type, 0);
  await fs.writeFile(join(root, 'old.ldb'), table);
  await fs.writeFile(join(root, 'new.log'), wal([[key, storageValue('stale')]], 19n));
  assert.deepEqual(readLocalStorageDir(root, CONSOLE_ORIGIN, ['auth_token'], { tmpRoot: root }).values, {});
  await fs.writeFile(join(root, 'latest.log'), wal([[key, storageValue('latest')]], 30n));
  assert.equal(readLocalStorageDir(root, CONSOLE_ORIGIN, ['auth_token'], { tmpRoot: root }).values.auth_token, 'latest');
});
