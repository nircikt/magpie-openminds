// Website JWTs live only in this sidecar; the host's chat-key store is read-only.
import { promises as fs, existsSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { readLocalStorageDir } from './leveldb.mjs';
import { protectSessionText, unprotectSessionText } from './session-crypto.mjs';

export const CONSOLE_ORIGIN = 'https://openminds.one';
export const SESSION_FILE = 'openminds-console-sessions.json';
const MAX_BODY = 512 * 1024;
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' ? v.trim() : '';
const scopeOK = v => typeof v === 'string' && /^openminds(?:#[^#\s]+)?$/.test(v);
const uidOf = v => (typeof v === 'string' && v.trim()) || (Number.isSafeInteger(v) && v >= 0 ? String(v) : '');
const abortError = () => Object.assign(new Error('Operation aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
function check(signal) { if (signal?.aborted) throw abortError(); }
export class SessionError extends Error {
  constructor(code, message, extra = {}) { super(message); this.name = 'SessionError'; this.code = code; Object.assign(this, extra); }
}
const fail = (code, message, extra) => new SessionError(code, message, extra);

export function configDirOf(input = {}, options = {}) {
  const explicit = options?.storeDir ?? options?.configDir ?? input?.configDir;
  if (text(explicit)) return resolve(explicit);
  const candidate = text(typeof input === 'string' ? input : input?.directory);
  if (candidate && (basename(resolve(candidate)).toLowerCase() === 'magpie' || existsSync(join(candidate, 'plugin-auth.json')))) return resolve(candidate);
  return resolve(join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie'));
}

// Only ENOENT means absent; corruption and permission failures remain explicit errors.
export async function readAuthStore(path) {
  let raw;
  try { raw = await fs.readFile(path, { encoding: 'utf8' }); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw fail('auth_store_read', 'Chat account store read failed'); }
  let store;
  try { store = JSON.parse(raw); } catch { throw fail('auth_store_corrupt', 'Chat account store contains invalid JSON'); }
  if (!plain(store)) throw fail('auth_store_corrupt', 'Chat account store must be an object');
  return store;
}
export function accountsOf(store) {
  if (!plain(store)) throw fail('auth_store_corrupt', 'Chat account store must be an object');
  return Object.entries(store).filter(([id, auth]) => scopeOK(id) && plain(auth)).map(([id, auth]) => ({
    id, scope: id, key: text(auth.key ?? auth.access).replace(/^Bearer\s+/i, '').trim(), auth,
  })).filter(a => a.key);
}
function accountOf(account) {
  const scope = account?.scope ?? account?.id ?? account?.account;
  const key = text(account?.key ?? account?.auth?.key ?? account?.auth?.access).replace(/^Bearer\s+/i, '').trim();
  if (!scopeOK(scope) || !key) throw fail('account_required', 'Select an exact OpenMinds chat account');
  return { scope, keyHash: createHash('sha256').update(key).digest('hex'), uid: uidOf(account.uid) };
}
function cleanSession(session) {
  if (!plain(session) || !text(session.token) || !uidOf(session.uid)) throw fail('session_invalid', 'Console session needs a token and verified user id');
  if (session.refresh !== undefined && typeof session.refresh !== 'string') throw fail('session_invalid', 'Invalid refresh ticket');
  const expiresAt = session.expiresAt ?? null;
  if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= 0)) throw fail('session_invalid', 'Invalid session expiration');
  return { token: text(session.token), refresh: text(session.refresh), expiresAt, uid: uidOf(session.uid), email: text(session.email) };
}
function recordValid(scope, record) {
  if (!scopeOK(scope) || !plain(record) || record.scope !== scope || !/^[a-f0-9]{64}$/.test(record.keyHash ?? '')) return false;
  try { cleanSession(record); return true; } catch { return false; }
}
async function readSessions(file, signal) {
  check(signal);
  let raw;
  try { raw = await fs.readFile(file, { encoding: 'utf8', ...(signal ? { signal } : {}) }); }
  catch (e) { check(signal); if (e.code === 'ENOENT') return { version: 1, accounts: {} }; throw fail('session_store_read', 'Console session store read failed'); }
  let data;
  try { data = JSON.parse(await unprotectSessionText(raw, { signal })); } catch (e) {
    check(signal);
    if (e.name === 'AbortError') throw e;
    throw fail('session_store_corrupt', 'Console session store is corrupt or belongs to another Windows user');
  }
  if (!plain(data) || data.version !== 1 || !plain(data.accounts) || Object.entries(data.accounts).some(([scope, value]) => !recordValid(scope, value))) {
    throw fail('session_store_corrupt', 'Console session store has an invalid schema');
  }
  return data;
}
function matching(store, binding, options) {
  const row = store.accounts[binding.scope];
  if (!row || row.keyHash !== binding.keyHash) return null;
  const uid = uidOf(options?.expectedUid) || binding.uid;
  if (uid && row.uid !== uid) throw fail('uid_mismatch', 'Console session belongs to a different user');
  return { ...row };
}
export async function loadSession(configDir, account, options = {}) {
  return matching(await readSessions(join(configDir, SESSION_FILE), options.signal), accountOf(account), options);
}
function timeoutOf(value, fallback = 15000) {
  return Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), 2147483647) : fallback;
}
async function raceAbort(promise, signal) {
  check(signal);
  let listener;
  const aborted = new Promise((_, reject) => {
    listener = () => reject(abortError());
    signal.addEventListener('abort', listener, { once: true });
  });
  try { return await Promise.race([promise, aborted]); }
  finally { signal.removeEventListener('abort', listener); }
}
async function delay(ms, signal) {
  let timer;
  try { await raceAbort(new Promise(r => { timer = setTimeout(r, ms); }), signal); }
  finally { clearTimeout(timer); }
}
// ---- cross-process lock with crash recovery (AC3: evidence + atomic rename, never TTL) ----
// The lock is a directory created with exclusive mkdir. The owner immediately writes
// owner.json {pid,createdAt,id} inside it. A contender only ever declares the lock stale
// on POSITIVE evidence of death: process.kill(pid,0) raising ESRCH. A live PID never yields
// ESRCH, so a live owner is never stolen; PID reuse can only make a dead owner look alive
// (fail-safe: we keep waiting), never make a live owner look dead. Missing/corrupt owner.json
// gives no death evidence, so we wait (the rare mkdir->write crash window stays operator
// recovery). Recovery moves the stale lock aside with an atomic rename (exactly one racer
// wins), re-reads the moved owner to confirm it is still dead, then removes it; if the owner
// looks alive again (PID reuse in the gap) it puts the lock back when the path is free.
const LOCK_OWNER_FILE = 'owner.json';
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null; // unknown -> wait
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === 'ESRCH' ? false : true; } // EPERM/other -> conservatively alive
}
async function lockStale(lock) {
  let owner;
  try { owner = JSON.parse(await fs.readFile(join(lock, LOCK_OWNER_FILE), 'utf8')); }
  catch { return false; } // absent/unreadable: no death evidence, wait
  if (!plain(owner)) return false;
  return pidAlive(owner.pid) === false;
}
async function recoverStaleLock(lock) {
  const quarantine = `${lock}.stale-${randomUUID()}`;
  try { await fs.rename(lock, quarantine); }
  catch { return; } // lost the race or it vanished: retry the acquire loop
  let owner;
  try { owner = JSON.parse(await fs.readFile(join(quarantine, LOCK_OWNER_FILE), 'utf8')); }
  catch { owner = null; }
  if (plain(owner) && pidAlive(owner.pid) === false) {
    await fs.rm(quarantine, { recursive: true, force: true }).catch(() => {});
    return; // confirmed dead: lock path is free, the loop re-acquires
  }
  // Owner looks alive again (PID reuse between judgment and rename): restore if the path is
  // free; if a new owner already took it, leave the quarantine for the operator, claim nothing.
  try { await fs.rename(quarantine, lock); } catch { /* path taken: do not claim */ }
}
async function locked(configDir, options, fn) {
  check(options.signal);
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  const lock = join(configDir, `${SESSION_FILE}.lock`);
  const ctrl = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, ctrl.signal]) : ctrl.signal;
  const timer = setTimeout(() => ctrl.abort(), timeoutOf(options.lockTimeoutMs));
  let owned = false;
  try {
    for (;;) {
      check(signal);
      try {
        await fs.mkdir(lock, { mode: 0o700 }); owned = true;
        // Best-effort owner stamp; a write failure still leaves us holding the directory.
        await fs.writeFile(join(lock, LOCK_OWNER_FILE), JSON.stringify({ pid: process.pid, createdAt: Date.now(), id: randomUUID() }), 'utf8').catch(() => {});
        break;
      }
      catch (e) { if (e.code !== 'EEXIST') throw fail('session_lock', 'Console session lock acquisition failed'); }
      if (await lockStale(lock)) { await recoverStaleLock(lock); continue; }
      await delay(25, signal);
    }
    check(signal);
    clearTimeout(timer);
    return await fn();
  } catch (e) {
    if (ctrl.signal.aborted && !options.signal?.aborted) throw fail('session_lock_busy', 'Console session store is busy; retry later', { retryable: true });
    throw e;
  } finally { clearTimeout(timer); if (owned) await fs.rm(lock, { recursive: true, force: true }).catch(() => {}); }
}
async function permissions(file, options) {
  await fs.chmod(file, 0o600);
  const stat = await fs.stat(file);
  if ((stat.mode & 0o077) !== 0) options.onWarning?.('Console session file permissions are broader than 0600; check the Windows ACL.');
}
async function writeSessions(configDir, store, options) {
  check(options.signal);
  const file = join(configDir, SESSION_FILE);
  const tmp = `${file}.${randomUUID()}.tmp`;
  let handle;
  try {
    // Backup is exclusive and must succeed before the original is replaced.
    // During plaintext migration, protect the backup too; never create another plaintext copy.
    let previous;
    try { previous = await fs.readFile(file, { encoding: 'utf8', ...(options.signal ? { signal: options.signal } : {}) }); }
    catch (e) { check(options.signal); if (e.code !== 'ENOENT') throw fail('session_backup', 'Console session backup read failed'); }
    if (previous !== undefined) {
      try {
        const backup = `${file}.bak-${Date.now()}-${randomUUID()}`;
        let contents = previous;
        if (process.platform === 'win32' && !previous.startsWith('dpapi:v1:')) contents = `dpapi:v1:${await protectSessionText(previous, { signal: options.signal })}`;
        check(options.signal);
        const backupHandle = await fs.open(backup, 'wx', 0o600);
        try { await backupHandle.writeFile(contents, { encoding: 'utf8', ...(options.signal ? { signal: options.signal } : {}) }); await backupHandle.sync(); }
        finally { await backupHandle.close(); }
        await permissions(backup, options);
      } catch (e) {
        check(options.signal);
        throw fail('session_backup', 'Console session backup failed');
      }
    }
    handle = await fs.open(tmp, 'wx', 0o600);
    const serialized = `${JSON.stringify(store, null, 2)}\n`;
    const protectedText = await protectSessionText(serialized, { signal: options.signal });
    await handle.writeFile(protectedText === serialized ? serialized : `dpapi:v1:${protectedText}`, { encoding: 'utf8', ...(options.signal ? { signal: options.signal } : {}) });
    await handle.sync();
    await handle.close(); handle = null;
    await permissions(tmp, options);
    check(options.signal);
    await fs.rename(tmp, file);
    // POSIX directory fsync persists the rename; Windows does not allow opening dirs this way.
    if (process.platform !== 'win32') { const dir = await fs.open(dirname(file), 'r'); try { await dir.sync(); } finally { await dir.close(); } }
  } finally { await handle?.close(); await fs.rm(tmp, { force: true }); }
}
async function saveInLock(configDir, binding, session, options) {
  const value = cleanSession(session);
  const expected = uidOf(options.expectedUid) || binding.uid;
  if (expected && value.uid !== expected) throw fail('uid_mismatch', 'Console session belongs to a different user');
  const store = await readSessions(join(configDir, SESSION_FILE), options.signal);
  const row = { scope: binding.scope, keyHash: binding.keyHash, ...value };
  store.accounts[binding.scope] = row;
  await writeSessions(configDir, store, options);
  return { ...row };
}
export async function saveSession(configDir, account, session, options = {}) {
  const binding = accountOf(account);
  cleanSession(session);
  return locked(configDir, options, () => saveInLock(configDir, binding, session, options));
}

// Fixed-origin HTTP, bounded streaming body, deadline + explicit race for fetches ignoring abort.
async function request(path, { token, body, ...options }) {
  check(options.signal);
  const ctrl = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, ctrl.signal]) : ctrl.signal;
  const timer = setTimeout(() => ctrl.abort(), timeoutOf(options.timeoutMs, 45000));
  let reader;
  try {
    const fetching = Promise.resolve().then(() => (options.fetch ?? globalThis.fetch)(`${CONSOLE_ORIGIN}/api/v1/auth/${path}`, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal,
      headers: { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    fetching.then(res => { if (signal.aborted) res?.body?.cancel()?.catch?.(() => {}); }, () => {});
    const res = await raceAbort(fetching, signal);
    // HTTP classification wins over malformed/hostile error bodies.
    if (res.status === 401) { res.body?.cancel()?.catch?.(() => {}); throw fail('session_required', 'Console login expired; import the browser session again', { status: 401, requiresImport: true, retryable: false }); }
    if (res.status === 429 || res.status >= 500) { res.body?.cancel()?.catch?.(() => {}); throw fail('session_upstream', 'Console service temporarily unavailable; saved tickets retained', { status: res.status, retryable: true }); }
    if (!res.ok) { res.body?.cancel()?.catch?.(() => {}); throw fail('session_http', 'Console verification returned an unexpected HTTP status', { status: res.status }); }
    if (!res.body?.getReader) throw fail('session_protocol', 'Console response has no readable body');
    reader = res.body.getReader();
    let size = 0;
    const chunks = [];
    for (;;) {
      const { done, value } = await raceAbort(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) throw fail('session_body_limit', 'Console response exceeds 512 KiB');
      chunks.push(Buffer.from(value));
    }
    let payload;
    try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw fail('session_protocol', 'Console response is not valid JSON'); }
    if (!plain(payload) || payload.code !== 0 || !plain(payload.data)) throw fail('session_protocol', 'Console response has an invalid success envelope');
    return payload.data;
  } catch (e) {
    if (options.signal?.aborted) throw abortError();
    if (ctrl.signal.aborted) throw fail('session_timeout', 'Console request timed out; saved tickets retained', { status: 504, retryable: true });
    if (e instanceof SessionError) throw e;
    throw fail('session_network', 'Console network request failed; saved tickets retained', { retryable: true });
  } finally { clearTimeout(timer); reader?.cancel()?.catch?.(() => {}); }
}
export async function verifySession(session, options = {}) {
  const data = await request('me', { ...options, token: text(session.token) });
  const user = plain(data.user) ? data.user : data;
  const uid = uidOf(user.id);
  if (!uid) throw fail('session_protocol', 'Console verification returned no user id');
  const expected = uidOf(options.expectedUid) || uidOf(session.uid);
  if (expected && expected !== uid) throw fail('uid_mismatch', 'Console verification user does not match the bound user');
  return { uid, email: text(user.email) };
}
function expiry(data, token) {
  if (Number.isFinite(data.expires_in) && data.expires_in > 0) return Date.now() + data.expires_in * 1000;
  if (Number.isFinite(data.expiresAt) && data.expiresAt > 0) return data.expiresAt;
  try { const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).exp; if (Number.isFinite(exp) && exp > 0) return exp * 1000; } catch { /* expiration is optional */ }
  return null;
}
export async function refreshSession(configDir, account, options = {}) {
  const binding = accountOf(account);
  const observed = await loadSession(configDir, account, options);
  if (!observed?.refresh) throw fail('session_required', 'Import a console session with a refresh ticket first', { requiresImport: true });
  return locked(configDir, options, async () => {
    const old = await loadSession(configDir, account, options);
    if (!old?.refresh) throw fail('session_required', 'Import a console session with a refresh ticket first', { requiresImport: true });
    if (old.uid !== observed.uid) throw fail('uid_mismatch', 'Console user changed while waiting for the session lock');
    // Another caller already rotated this generation while we were waiting.
    if (old.token !== observed.token || old.refresh !== observed.refresh) return old;
    const data = await request('refresh', { ...options, body: { refresh_token: old.refresh } });
    const token = text(data.access_token);
    const uid = uidOf(data.user?.id);
    if (!token || !uid) throw fail('session_protocol', 'Console refresh returned incomplete credentials');
    if (uid !== old.uid) throw fail('uid_mismatch', 'Console refresh user does not match the bound user');
    // Rotation is persisted under the same lock; no browser read or host auth write occurs here.
    return saveInLock(configDir, binding, { token, refresh: text(data.refresh_token) || old.refresh, expiresAt: expiry(data, token), uid, email: text(data.user.email) || old.email }, options);
  });
}

async function browserDirs(options) {
  if (Array.isArray(options.dirs)) return options.dirs;
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const cfg = env.XDG_CONFIG_HOME || join(home, '.config');
  const roots = process.platform === 'win32'
    ? ['Google/Chrome', 'Microsoft/Edge', 'BraveSoftware/Brave-Browser', 'Chromium'].map(x => join(local, x, 'User Data'))
    : process.platform === 'darwin'
      ? ['Google/Chrome', 'Microsoft Edge', 'BraveSoftware/Brave-Browser', 'Chromium'].map(x => join(home, 'Library', 'Application Support', x))
      : ['google-chrome', 'microsoft-edge', 'chromium', 'BraveSoftware/Brave-Browser'].map(x => join(cfg, x));
  const dirs = [];
  for (const root of roots) {
    check(options.signal);
    let profiles;
    try { profiles = await fs.readdir(root, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') continue; throw fail('browser_read', 'Browser profiles could not be read'); }
    for (const p of profiles) if (p.isDirectory() && /^(Default|Profile \d+|Guest Profile)$/.test(p.name)) dirs.push(join(root, p.name, 'Local Storage', 'leveldb'));
  }
  return dirs;
}
export async function importBrowserSession(configDir, account, options = {}) {
  accountOf(account);
  if (options.origin !== undefined && options.origin !== CONSOLE_ORIGIN) throw fail('origin_invalid', 'Browser import supports only the OpenMinds origin');
  // This is the only entry point that discovers/reads browser data, and is explicitly user-invoked.
  const candidates = [], seen = new Set();
  for (const dir of await browserDirs(options)) {
    check(options.signal);
    const { values, skipped } = readLocalStorageDir(dir, CONSOLE_ORIGIN, ['auth_token', 'auth_user', 'refresh_token', 'token_expires_at'], { tmpRoot: options.tmpRoot, signal: options.signal });
    if (skipped.length) throw fail('browser_corrupt', 'Some browser storage records could not be read; retry after closing the browser');
    const token = text(values.auth_token);
    if (!token || seen.has(token)) continue;
    seen.add(token);
    let user = {};
    try { user = values.auth_user ? JSON.parse(values.auth_user) : {}; } catch { throw fail('browser_corrupt', 'Browser account data contains invalid JSON'); }
    if (!plain(user)) throw fail('browser_corrupt', 'Browser account data has an invalid schema');
    const expires = Number(values.token_expires_at);
    candidates.push({ token, refresh: text(values.refresh_token), uid: uidOf(user.id), expiresAt: Number.isFinite(expires) && expires > 0 ? expires : expiry({}, token) });
  }
  const valid = [];
  let uncertain;
  for (const candidate of candidates) {
    try {
      const verified = await verifySession(candidate, { ...options, expectedUid: undefined });
      if (options.expectedUid !== undefined && verified.uid !== uidOf(options.expectedUid)) continue;
      valid.push({ ...candidate, ...verified });
    } catch (e) {
      check(options.signal);
      if (e.code === 'session_required' || e.code === 'uid_mismatch') continue;
      uncertain = e;
    }
  }
  if (new Set(valid.map(v => v.uid)).size > 1) throw fail('ambiguous_accounts', 'Multiple browser accounts verified; specify expectedUid');
  if (uncertain) throw uncertain; // unresolved candidates might be another valid account
  if (!valid.length) throw fail('session_required', 'No matching verified browser session; sign in to OpenMinds and import again', { requiresImport: true });
  return saveSession(configDir, account, valid[0], options);
}
// Explicit paste fallback for browsers whose on-disk LocalStorage is stale.
// Validation and binding are identical to browser imports; no profile discovery happens here.
export async function importSessionValues(configDir, account, values, options = {}) {
  accountOf(account);
  if (!plain(values) || !text(values.token) || Buffer.byteLength(values.token, 'utf8') > 16 * 1024) {
    throw fail('session_invalid', 'Paste a console access token of at most 16 KiB');
  }
  if (values.refresh !== undefined && (typeof values.refresh !== 'string' || Buffer.byteLength(values.refresh, 'utf8') > 16 * 1024)) {
    throw fail('session_invalid', 'Refresh ticket must be a string of at most 16 KiB');
  }
  const candidate = { token: text(values.token), refresh: text(values.refresh), uid: uidOf(values.uid), expiresAt: values.expiresAt ?? expiry({}, text(values.token)) };
  if (values.uid !== undefined && !candidate.uid) throw fail('session_invalid', 'Invalid pasted user id');
  if (candidate.expiresAt !== null && (!Number.isFinite(candidate.expiresAt) || candidate.expiresAt <= 0)) throw fail('session_invalid', 'Invalid session expiration');
  const verified = await verifySession(candidate, options);
  return saveSession(configDir, account, { ...candidate, ...verified }, options);
}
// Presentation only; raw session helpers above are for internal authenticated operations.
export function sessionSummary(session) {
  if (!session) return { signedIn: false };
  return { signedIn: true, uid: session.uid ? '***' : '', email: session.email ? '***' : '', token: '***', refresh: session.refresh ? '***' : '', expiresAt: session.expiresAt ?? null };
}
