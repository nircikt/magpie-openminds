// OpenMinds console (website JWT) business layer: daily refill, invitation rewards, benefit-code redeem.
// Website JWTs come only from ./session.mjs; the host chat-key store is read-only and chat keys are
// never sent to console endpoints nor modified here. Origin is fixed to CONSOLE_ORIGIN: the optional
// hostFile parameter is accepted for signature compatibility but deliberately NOT used to change the
// origin, because a website JWT must never be forwarded to another host.
import { promises as fs } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  CONSOLE_ORIGIN,
  loadSession,
  refreshSession,
  importBrowserSession,
  readAuthStore,
  accountsOf,
  sessionSummary,
  SessionError,
} from './session.mjs';

export const REDEEM_PATH = '/api/v1/redeem';
export const CONSOLE_PATHS = Object.freeze({
  status: '/claim/api/status',
  daily: '/claim/api/daily',
  rewards: '/claim/api/rewards',
  redeem: REDEEM_PATH,
  history: `${REDEEM_PATH}/history`,
});
export const LIMIT_JSON = 512 * 1024; // single console JSON response cap
export const LIMIT_HISTORY = 2 * 1024 * 1024; // history page cap
export const DAILY_MIN_AVAILABLE = 0.01; // docs/claim-protocol.md: enabled && !claimed_today && available >= 0.01
// No HTTP status alone proves non-execution (400/403/404/422/408/409/429/5xx all stay ambiguous).
// Only an exact observed business "not-consumed" code (redeemReleaseCodes whitelist) releases a claim.
// History item statuses that prove a redeem actually consumed the code.
const REDEEM_SUCCESS_STATUS = new Set(['used', 'success', 'redeemed', 'consumed', 'active']);
const STATUS_TTL = 60 * 1000;
const SCOPE_RE = /^openminds(?:#[^#\s]+)?$/;
const SUBMISSIONS_SUBDIR = 'openminds-console-submissions'; // runtime journal under the config dir, never under src/

const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = v => (typeof v === 'string' ? v.trim() : '');
// Finite number or non-blank numeric string only; null/bool/array/blank never become 0.
const num = v => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') { const n = Number(v); return Number.isFinite(n) ? n : null; }
  return null;
};
const truthyFlag = v => v === true || v === 1;
const sha256 = s => createHash('sha256').update(s).digest('hex');
const boundedMs = (v, fallback) => (Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), 2147483647) : fallback);
const normalizeKey = v => text(v).replace(/^Bearer\s+/i, '').trim();
const isAbort = e => e?.name === 'AbortError' || e?.code === 'ABORT_ERR' || e?.code === 'cancelled';

export class ConsoleError extends Error {
  constructor(code, message, extra = {}) { super(message); this.name = 'ConsoleError'; this.code = code; Object.assign(this, extra); }
}
const fail = (code, message, extra) => new ConsoleError(code, message, extra);
const cancelled = () => fail('cancelled', 'Operation aborted', { name: 'AbortError' });
const abortError = () => Object.assign(new Error('Operation aborted'), { name: 'AbortError', code: 'ABORT_ERR' });

// ---- masking: results never carry a full code / token / email, at any depth ----
export function maskEmail(value) {
  const s = text(value);
  if (!s) return '';
  const at = s.indexOf('@');
  if (at <= 0) return `${s.slice(0, 2)}****`;
  return `${s.slice(0, Math.min(2, at))}****${s.slice(at)}`;
}
export function maskCode(value) {
  const s = text(value);
  if (!s) return '';
  if (s.length <= 8) return '****';
  if (s.length >= 16) return `${s.slice(0, 4)}****${s.slice(-4)}`;
  return `${s.slice(0, 2)}****${s.slice(-2)}`;
}
const JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const redactString = s => s.replace(JWT_RE, '***').replace(EMAIL_RE, m => maskEmail(m));
function maskText(value, secrets = []) {
  let s = typeof value === 'string' ? value : '';
  for (const secret of secrets) {
    const t = text(secret);
    if (t && s.includes(t)) s = s.split(t).join(t.includes('@') ? maskEmail(t) : maskCode(t));
  }
  return redactString(s);
}
// Strict credential key set after normalization (lowercase, alnum only) — covers authorization/cookie/
// set-cookie/access/bare key/token/refresh/password etc. at every depth.
const CREDENTIAL_KEYS = new Set([
  'token', 'accesstoken', 'refreshtoken', 'secret', 'refresh', 'password', 'passwd', 'pwd',
  'apikey', 'key', 'access', 'authorization', 'auth', 'cookie', 'setcookie', 'credential',
  'credentials', 'private', 'jwt', 'bearer', 'session', 'sessiontoken',
]);
const normKey = k => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
// Exact set PLUS credential-shaped pattern, so api_secret / password_hash / panelToken etc. are caught.
const CREDENTIAL_PATTERN = /(token|secret|refresh|password|passwd|pwd|apikey|credential|authorization|cookie|bearer|jwt|private|session)/;
const isCredentialKey = k => { const n = normKey(k); return CREDENTIAL_KEYS.has(n) || CREDENTIAL_PATTERN.test(n); };
// Deep clone + deep sanitize: no reference passes through to the cache, nested credentials are dropped,
// email/main masked at any depth, and JWT/email echoes inside any string are redacted.
function sanitizeDeep(value) {
  if (Array.isArray(value)) return value.map(sanitizeDeep);
  if (plain(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (isCredentialKey(k)) continue;
      const nk = normKey(k);
      if (nk === 'email' || (nk === 'main' && typeof v === 'string' && v.includes('@'))) { out[k] = maskEmail(v); continue; }
      out[k] = sanitizeDeep(v);
    }
    return out;
  }
  if (typeof value === 'string') return redactString(value);
  return value;
}
const maskStatus = raw => sanitizeDeep(plain(raw) ? raw : {});
const maskItem = it => (plain(it) ? { ...sanitizeDeep(it), code: maskCode(it.code) } : it);

// ---- pure usage mapping (exported for cards/tests) ----
// Daily used ratio prefers the authoritative target_usd. The daily-routable wallet is balance-bonus_left
// ONLY when both are finite; otherwise it stays null (unknown) — gross is never passed off as daily.
// Missing inputs stay null — never fabricate 0. Astra is balance-only display and never joins routing.
export function mapConsoleUsage(status) {
  const s = plain(status) ? status : {};
  const used = num(s.used_today);
  const gross = num(s.balance);
  const bonus = num(s.bonus_left);
  const target = num(s.target_usd);
  const balance = gross !== null && bonus !== null ? Math.max(0, gross - bonus) : null;
  let usedRatio = null;
  let ratioBasis = null;
  if (used !== null && used >= 0) {
    if (target !== null && target > 0) { usedRatio = Math.min(1, used / target); ratioBasis = 'target'; }
    else if (balance !== null && balance >= 0 && used + balance > 0) { usedRatio = used / (used + balance); ratioBasis = 'sum'; }
  }
  const a = plain(s.astra) ? s.astra : {};
  return {
    daily: { usedUsd: used, balanceUsd: balance, grossBalanceUsd: gross, bonusUsd: bonus, targetUsd: target, usedRatio, ratioBasis },
    astra: {
      enabled: a.enabled === true,
      mode: text(a.mode) || null,
      baseUsd: num(a.base_usd),
      ratio: num(a.ratio),
      earnedUsd: num(a.earned),
      usedUsd: num(a.used),
      leftUsd: num(a.left),
      todayUsedUsd: num(a.today_used),
      since: num(a.since) ?? (text(a.since) || null),
      balanceOnly: true,
    },
    routing: { balanceUsd: balance, includesAstra: false },
  };
}

// ---- bounded HTTP with real abort races (timeout cannot later succeed) ----
function makeCtrl(timeoutMs, signal) {
  const ctrl = new AbortController();
  let cause = null;
  const timer = setTimeout(() => { cause = 'timeout'; ctrl.abort(); }, timeoutMs);
  const onAbort = () => { cause = 'cancelled'; ctrl.abort(); };
  if (signal) {
    if (signal.aborted) { cause = 'cancelled'; ctrl.abort(); }
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    ctrl,
    cause: () => cause,
    cleanup() { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); },
  };
}
function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolvePromise, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      v => { signal.removeEventListener('abort', onAbort); resolvePromise(v); },
      e => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}
async function readBounded(res, limit, ctrl) {
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    let size = 0;
    const chunks = [];
    try {
      for (;;) {
        const { done, value } = await raceAbort(reader.read(), ctrl.signal);
        if (done) break;
        size += value.byteLength;
        if (size > limit) { ctrl.abort(); throw fail('too_large', `Console response exceeds ${limit} bytes`, { limit }); }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.cancel()?.catch?.(() => {}); }
    return Buffer.concat(chunks).toString('utf8');
  }
  const body = await raceAbort(res.text(), ctrl.signal);
  if (Buffer.byteLength(body, 'utf8') > limit) throw fail('too_large', `Console response exceeds ${limit} bytes`, { limit });
  return body;
}
const UNKNOWN_WRITE_CODES = new Set(['cancelled', 'timeout', 'network', 'bad_json', 'too_large']);
const isUnknownWrite = e => UNKNOWN_WRITE_CODES.has(e?.code);

function waitSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise((resolvePromise, reject) => {
    const onAbort = () => reject(cancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      v => { signal.removeEventListener('abort', onAbort); resolvePromise(v); },
      e => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

// ---- persistent journal (wx + fsync; lock covers read-judge-write; no TTL unlock) ----
async function readRecord(file) {
  let raw;
  try { raw = await fs.readFile(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw fail('record_read', 'Submission record read failed'); }
  let doc;
  try { doc = JSON.parse(raw); } catch { return 'corrupt'; }
  if (!plain(doc) || typeof doc.state !== 'string') return 'corrupt';
  return doc;
}
async function renameRetry(tmp, file) {
  for (let i = 0; ; i++) {
    try { await fs.rename(tmp, file); return; }
    catch (e) {
      if ((e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES') && i < 6) { await new Promise(r => setTimeout(r, 10)); continue; }
      throw e;
    }
  }
}
async function writeRecordDoc(file, doc) {
  await fs.mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await fs.open(tmp, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close(); handle = null;
    await renameRetry(tmp, file);
  } finally { await handle?.close(); await fs.rm(tmp, { force: true }); }
}
async function createRecordWx(file, doc) {
  await fs.mkdir(dirname(file), { recursive: true });
  let handle;
  try {
    handle = await fs.open(file, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally { await handle?.close(); }
}
// Exclusive mkdir lock (Windows-safe) covering the whole read-judge-migrate critical section.
// A busy lock yields ambiguous (no write); a crashed lock needs explicit operator recovery (no TTL steal).
async function withJournalLock(file, fn) {
  const lock = `${file}.lock`;
  await fs.mkdir(dirname(file), { recursive: true });
  try { await fs.mkdir(lock, { mode: 0o700 }); }
  catch (e) { if (e.code === 'EEXIST') return { busy: true }; throw fail('journal_lock', 'Submission journal lock failed'); }
  try { return { value: await fn() }; }
  finally { await fs.rm(lock, { recursive: true, force: true }); }
}
async function markRecord(file, patch) {
  const old = await readRecord(file);
  const base = plain(old) ? old : {};
  await writeRecordDoc(file, { ...base, ...patch, updatedAt: Date.now() });
}

// ---- client ----
export function createConsoleClient({
  fetchImpl, storeDir, hostFile, timeoutMs = 20000, cacheTtlMs = STATUS_TTL, sessionModule,
  redeemReleaseCodes = [], // authoritative business codes proven non-consuming; empty => envelope rejections stay ambiguous
} = {}) {
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (!text(storeDir)) throw new Error('storeDir is required');
  const dir = resolve(storeDir);
  void hostFile; // accepted for signature compatibility; origin stays fixed (JWT safety)
  const S = sessionModule ?? { loadSession, refreshSession, importBrowserSession, readAuthStore, accountsOf };
  const timeout = boundedMs(timeoutMs, 20000);
  const ttl = boundedMs(cacheTtlMs, STATUS_TTL);
  const releaseCodes = new Set((Array.isArray(redeemReleaseCodes) ? redeemReleaseCodes : []).map(num).filter(v => v !== null));
  const cache = new Map(); // `${id}::${sha256(chatKey)}` -> {at, raw}
  const inflight = new Map(); // same key -> shared promise (never inherits a caller signal)
  const redeemBusy = new Set(); // in-process concurrency lock only; disk journal is the real gate
  const submissionsDir = join(dir, SUBMISSIONS_SUBDIR);

  async function httpJson({ url, method = 'GET', body, token, signal, limit }) {
    const sig = signal ?? undefined;
    if (sig?.aborted) throw cancelled();
    const { ctrl, cause, cleanup } = makeCtrl(timeout, sig);
    try {
      const fetching = Promise.resolve().then(() => fetchFn(url, {
        method,
        redirect: 'error',
        signal: ctrl.signal,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }));
      fetching.then(res => { if (ctrl.signal.aborted) res?.body?.cancel()?.catch?.(() => {}); }, () => {});
      const res = await raceAbort(fetching, ctrl.signal);
      // HTTP classification wins over hostile/malformed error bodies.
      if (res.status === 401) { res.body?.cancel()?.catch?.(() => {}); throw fail('unauthorized', 'Console session rejected', { status: 401 }); }
      const bodyText = await readBounded(res, limit, ctrl);
      let json;
      try { json = JSON.parse(bodyText); } catch { throw fail('bad_json', 'Console response is not valid JSON', { status: res.status }); }
      return { status: res.status, json };
    } catch (e) {
      if (e instanceof ConsoleError) throw e; // preserve too_large / bad_json / unauthorized codes
      if (cause() === 'cancelled' || sig?.aborted) throw cancelled();
      if (cause() === 'timeout' || ctrl.signal.aborted) throw fail('timeout', 'Console request timed out', { status: 504 });
      throw fail('network', 'Console network request failed', { cause: e?.code ?? e?.name });
    } finally { cleanup(); }
  }

  async function resolveAccount(account, signal) {
    if (plain(account)) {
      const id = text(account.id ?? account.scope);
      const key = normalizeKey(account.key ?? account.auth?.key ?? account.auth?.access);
      if (!SCOPE_RE.test(id) || !key) throw fail('invalid_account', 'account must be {id,key} with an openminds slot id');
      return { id, key };
    }
    if (account !== undefined && account !== null && typeof account !== 'string') throw fail('invalid_account', 'account must be an object or a slot id string');
    const wanted = text(account);
    const store = await S.readAuthStore(join(dir, 'plugin-auth.json'));
    if (signal?.aborted) throw cancelled();
    let slots = S.accountsOf(store);
    if (wanted) slots = slots.filter(x => x.id === wanted);
    if (!slots.length) throw fail('account_not_found', wanted ? `No OpenMinds account slot ${wanted}` : 'No OpenMinds account signed in', { status: 404 });
    if (slots.length > 1) throw fail('account_ambiguous', 'Multiple OpenMinds slots; specify the exact account', { status: 409, accounts: slots.map(x => x.id) });
    return { id: slots[0].id, key: normalizeKey(slots[0].key) };
  }

  function mapRefreshError(e) {
    if (isAbort(e)) return cancelled();
    if (e instanceof SessionError || e?.name === 'SessionError') {
      if (e.code === 'uid_mismatch') return fail('uid_mismatch', 'Console session belongs to a different user; re-select the account', { status: 409, requiresImport: true });
      if (e.requiresImport || e.code === 'session_required') return fail('session_required', 'Console login expired; import the browser session again', { status: 401, requiresImport: true });
      if (e.retryable) return fail('session_upstream', 'Console session refresh temporarily unavailable; saved tickets retained', { status: e.status, retryable: true });
      return fail('session_refresh_failed', 'Console session refresh failed', { cause: e.code, status: e.status });
    }
    return fail('session_refresh_failed', 'Console session refresh failed', { cause: e?.code });
  }

  // Load and PIN the verified website identity directly (never via a shared-task side effect). Every
  // later session load/adoption is bound to ctx.expectedUid, so a different uid is a pre-dispatch
  // failure (zero POST), not a token rotation.
  async function loadIdentity(acc, signal, ctx) {
    const sig = signal ?? undefined;
    const sess = await S.loadSession(dir, acc, { signal: sig });
    if (sig?.aborted) throw cancelled();
    if (!sess?.token || !sess.uid) throw fail('session_required', 'No console session; import the browser session first', { requiresImport: true });
    ctx.uid = sess.uid; ctx.expectedUid = sess.uid; ctx.token = sess.token; ctx.email = sess.email;
    return sess;
  }

  // One refresh budget per public call (ctx shared across its steps). On a read 401: re-read first and
  // adopt an already-rotated token from another instance (same uid only); only refresh when unchanged.
  // Writes pass retryOn401:false — a 401 POST is NEVER asserted non-executed and never auto-retried.
  async function withSession(acc, signal, ctx, fn, { retryOn401 = true } = {}) {
    const sig = signal ?? undefined; // normalize null: session.mjs fs.readFile rejects signal:null
    const bound = { signal: sig, ...(ctx.expectedUid ? { expectedUid: ctx.expectedUid } : {}) };
    let sess = await S.loadSession(dir, acc, bound);
    if (sig?.aborted) throw cancelled();
    if (!sess?.token) throw fail('session_required', 'No console session; import the browser session first', { requiresImport: true });
    if (ctx.expectedUid && sess.uid !== ctx.expectedUid) throw fail('uid_mismatch', 'Console session belongs to a different user; re-select the account', { status: 409, requiresImport: true });
    ctx.uid = sess.uid; ctx.token = sess.token; ctx.email = sess.email;
    try { return await fn(sess, false); }
    catch (e) {
      if (e?.code !== 'unauthorized') throw e;
      if (!retryOn401) throw fail('unauthorized_write', 'Console rejected the write with 401; execution is not confirmed', { status: 401, requiresImport: true });
      let next;
      try {
        const fresh = await S.loadSession(dir, acc, bound).catch(() => null);
        if (fresh?.token && fresh.token !== sess.token && (!ctx.expectedUid || fresh.uid === ctx.expectedUid)) next = fresh; // adopt same-uid rotation only
        else {
          if (ctx.refreshed) throw fail('session_required', 'Console login expired; import the browser session again', { status: 401, requiresImport: true });
          ctx.refreshed = true;
          next = await S.refreshSession(dir, acc, { fetch: fetchFn, signal: sig, timeoutMs: timeout, ...(ctx.expectedUid ? { expectedUid: ctx.expectedUid } : {}) });
        }
      } catch (re) {
        if (sig?.aborted || isAbort(re)) throw cancelled();
        throw re instanceof ConsoleError && (re.code === 'session_required' || re.code === 'uid_mismatch') ? re : mapRefreshError(re);
      }
      if (!next?.token) throw fail('session_required', 'Console login expired; import the browser session again', { status: 401, requiresImport: true });
      if (ctx.expectedUid && next.uid !== ctx.expectedUid) throw fail('uid_mismatch', 'Console session belongs to a different user; re-select the account', { status: 409, requiresImport: true });
      ctx.uid = next.uid; ctx.token = next.token; ctx.email = next.email;
      try { return await fn(next, true); }
      catch (e2) {
        if (e2?.code === 'unauthorized') throw fail('session_required', 'Console login expired; import the browser session again', { status: 401, requiresImport: true });
        throw e2;
      }
    }
  }

  const cacheKey = acc => `${acc.id}::${sha256(acc.key)}`;
  const presentStatus = (acc, raw, cached, at) => ({
    success: true, account: acc.id, status: maskStatus(raw), usage: mapConsoleUsage(raw), fetchedAt: at, cached,
  });

  // Shared status task: own timeout controller only; rider signals abort their wait, never the task.
  function fetchStatusRaw(acc, signal, force, ctx) {
    if (signal?.aborted) return Promise.reject(cancelled());
    const key = cacheKey(acc);
    if (!force) {
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.raw);
    }
    let task = inflight.get(key);
    if (!task) {
      task = withSession(acc, null, ctx, async sess => {
        const { status, json } = await httpJson({ url: `${CONSOLE_ORIGIN}${CONSOLE_PATHS.status}`, token: sess.token, limit: LIMIT_JSON });
        if (status !== 200 || !plain(json)) throw fail('protocol', 'Console status returned an unexpected response', { status });
        cache.set(key, { at: Date.now(), raw: json });
        return json;
      }).finally(() => inflight.delete(key));
      task.catch(() => {}); // riders may all cancel; the shared task must not become an unhandled rejection
      inflight.set(key, task);
    }
    return waitSignal(task, signal);
  }

  async function historyRaw(acc, page, pageSize, signal, ctx) {
    const p = num(page); const n = num(pageSize);
    if (p === null || !Number.isInteger(p) || p < 1 || p > 100000) throw fail('invalid_page', 'page must be an integer in 1..100000');
    if (n === null || !Number.isInteger(n) || n < 1 || n > 50) throw fail('invalid_page', 'pageSize must be an integer in 1..50');
    const { status, json } = await withSession(acc, signal, ctx, sess => httpJson({
      url: `${CONSOLE_ORIGIN}${CONSOLE_PATHS.history}?page=${p}&page_size=${n}`, token: sess.token, limit: LIMIT_HISTORY, signal,
    }));
    if (status !== 200 || !plain(json) || num(json.code) !== 0 || !plain(json.data)) throw fail('protocol', 'Console history returned an invalid envelope', { status });
    const data = json.data;
    const items = Array.isArray(data.items) ? data.items : Array.isArray(data.list) ? data.list : [];
    return { page: p, pageSize: n, total: num(data.total), items: items.filter(plain) };
  }
  const bestEffort = async fn => { try { return await fn(); } catch { return null; } };

  // ---- public methods ----
  async function status({ account, signal, force } = {}) {
    if (signal?.aborted) throw cancelled(); // preabort must not return a cached success
    const acc = await resolveAccount(account, signal);
    const ctx = { refreshed: false };
    const key = cacheKey(acc);
    const hit = !force ? cache.get(key) : null;
    if (hit && Date.now() - hit.at < ttl) {
      if (signal?.aborted) throw cancelled();
      return presentStatus(acc, hit.raw, true, hit.at);
    }
    const raw = await fetchStatusRaw(acc, signal, force, ctx);
    return presentStatus(acc, raw, false, cache.get(key)?.at ?? Date.now());
  }

  async function history({ account, page = 1, pageSize = 20, signal } = {}) {
    const acc = await resolveAccount(account, signal);
    const raw = await historyRaw(acc, page, pageSize, signal, { refreshed: false });
    return { success: true, account: acc.id, page: raw.page, pageSize: raw.pageSize, total: raw.total, items: raw.items.map(maskItem) };
  }

  const dayStamp = (ms, offsetMinutes) => new Date(ms + offsetMinutes * 60000).toISOString().slice(0, 10).replace(/-/g, '');
  // Strict full-string equality against the real format gy-daily-<uid>-<YYYYMMDD>; no substring matching.
  function isDailyCode(code, uid) {
    if (!uid) return false;
    const c = text(code);
    const now = Date.now();
    return c === `gy-daily-${uid}-${dayStamp(now, 480)}` || c === `gy-daily-${uid}-${dayStamp(now, 0)}`;
  }
  const dailyFile = (uid, stamp) => join(submissionsDir, `daily-${sha256(`${uid}\u0000${stamp}`)}.json`);

  async function claimDaily({ account, signal } = {}) {
    const acc = await resolveAccount(account, signal);
    const ctx = { refreshed: false };
    await loadIdentity(acc, signal, ctx); // pin verified uid BEFORE any gate/journal (not via shared task)
    const pre = await fetchStatusRaw(acc, signal, true, ctx);
    if (pre.enabled === false) return { success: true, outcome: 'disabled', credit: { amountUsd: null }, message: 'Daily refill is disabled for this account.' };
    if (!truthyFlag(pre.enabled)) return { success: false, outcome: 'ambiguous', submitted: false, degraded: true, credit: { amountUsd: null }, message: 'Daily enabled state is unknown; not claiming.' };
    if (truthyFlag(pre.claimed_today)) return { success: true, outcome: 'done', credit: { amountUsd: num(pre.claimed_amount), via: 'status', verified: true, evidence: 'confirmed' }, message: 'Already claimed today; no POST sent.' };
    const avail = num(pre.available);
    if (avail === null) return { success: false, outcome: 'ambiguous', submitted: false, degraded: true, credit: { amountUsd: null }, message: 'Available amount is unknown; cannot confirm a claim is possible.' };
    if (avail < DAILY_MIN_AVAILABLE) return { success: true, outcome: 'nothing', credit: { amountUsd: null }, available: avail, message: 'Nothing available to claim today; no POST sent.' };

    // Per-day persistent gate keyed by website uid + site day; lock covers read-judge-write.
    if (!ctx.uid) throw fail('session_required', 'Verified uid unavailable; not claiming', { requiresImport: true });
    const stamp = dayStamp(Date.now(), 480);
    const file = dailyFile(ctx.uid, stamp);
    const pendingDoc = { version: 1, kind: 'daily', state: 'pending', uid: ctx.uid, day: stamp, createdAt: Date.now() };
    const acq = await withJournalLock(file, async () => {
      const cur = await readRecord(file);
      if (cur === 'corrupt') return { kind: 'blocked', reason: 'corrupt_record' };
      if (plain(cur)) {
        if (cur.state === 'claimed' || cur.state === 'done') return { kind: 'done', record: cur };
        if (cur.state === 'pending' || cur.state === 'ambiguous') return { kind: 'reconcile', record: cur };
        if (cur.state === 'rejected') { await writeRecordDoc(file, pendingDoc); return { kind: 'acquired' }; } // definitive rejection released the day gate
        return { kind: 'blocked', reason: 'corrupt_record' };
      }
      await createRecordWx(file, pendingDoc);
      return { kind: 'acquired' };
    });
    if (acq.busy) return { success: false, outcome: 'ambiguous', submitted: false, doNotRetry: true, reason: 'locked_record', credit: { amountUsd: null }, message: 'Daily journal is locked by another process; not claiming.' };
    const gate = acq.value;
    if (gate.kind === 'blocked') return { success: false, outcome: 'ambiguous', submitted: false, doNotRetry: true, reason: gate.reason, credit: { amountUsd: null }, message: 'Daily journal record is unreadable; resolve manually.' };
    if (gate.kind === 'done') return { success: true, outcome: 'done', credit: { amountUsd: num(gate.record.amountUsd) ?? num(pre.claimed_amount), via: 'journal', verified: true, evidence: 'confirmed' }, message: 'Already claimed today (journal); no POST sent.' };

    const baseline = await bestEffort(() => historyRaw(acc, 1, 20, signal, ctx));
    const baselineCodes = baseline ? new Set(baseline.items.map(it => text(it.code))) : null;
    const softMark = async patch => { try { await markRecord(file, patch); return null; } catch (e) { return `journal update failed: ${e.code ?? e.message}`; } };

    if (gate.kind === 'reconcile') return reconcileDaily(acc, pre, baselineCodes, ctx, file, softMark);

    let dispatched = false;
    let post;
    try {
      post = await withSession(acc, signal, ctx, async sess => { dispatched = true; return httpJson({ url: `${CONSOLE_ORIGIN}${CONSOLE_PATHS.daily}`, method: 'POST', body: {}, token: sess.token, limit: LIMIT_JSON, signal }); }, { retryOn401: false });
    } catch (e) {
      if (dispatched && (isUnknownWrite(e) || e.code === 'unauthorized_write')) return reconcileDaily(acc, pre, baselineCodes, ctx, file, softMark);
      await fs.rm(file, { force: true }); // pre-dispatch failure: nothing was sent, release the gate
      throw e;
    }
    if (post.status === 200) {
      const amount = num(post.json?.amount);
      if (amount !== null && amount >= 0) {
        const verify = await bestEffort(() => fetchStatusRaw(acc, null, true, ctx));
        const warning = await softMark({ state: 'claimed', amountUsd: amount });
        return { success: true, outcome: 'claimed', credit: { amountUsd: amount, via: 'post', verified: truthyFlag(verify?.claimed_today), evidence: 'confirmed' }, ...(warning ? { warning } : {}), message: 'Daily balance claimed.' };
      }
      return reconcileDaily(acc, pre, baselineCodes, ctx, file, softMark);
    }
    // Any non-200 dispatched result is unknown: reconcile read-only, never auto-release.
    return reconcileDaily(acc, pre, baselineCodes, ctx, file, softMark);
  }

  // GET auto-credit is NOT proven (status GET measured read-only); the flip+history heuristic is labelled
  // inferred. A claimed outcome requires a real baseline set, a NEW strict-format daily entry, and a finite amount.
  async function reconcileDaily(acc, pre, baselineCodes, ctx, file, softMark) {
    const post = await bestEffort(() => fetchStatusRaw(acc, null, true, ctx));
    const hist = await bestEffort(() => historyRaw(acc, 1, 20, null, ctx));
    const flipped = truthyFlag(post?.claimed_today) && !truthyFlag(pre.claimed_today);
    const entry = baselineCodes && Array.isArray(hist?.items)
      ? hist.items.find(it => isDailyCode(it.code, ctx.uid) && !baselineCodes.has(text(it.code)))
      : null;
    const amount = [num(post?.claimed_amount), num(entry?.value)].find(v => v !== null && v >= 0) ?? null;
    if (flipped && entry && amount !== null) {
      const warning = await softMark({ state: 'claimed', amountUsd: amount, via: 'reconciled' });
      return { success: true, outcome: 'claimed', credit: { amountUsd: amount, via: 'reconciled', verified: true, evidence: 'inferred' }, autoCredit: 'inferred', ...(warning ? { warning } : {}), message: 'Status flipped to claimed and a new daily history entry appeared; auto-credit is inferred, not proven.' };
    }
    const warning = await softMark({ state: 'ambiguous' });
    return { success: false, outcome: 'ambiguous', submitted: true, doNotRetry: true, credit: { amountUsd: null }, ...(warning ? { warning } : {}), message: 'Daily claim result unknown; check status/history before any retry. Do not resend blindly.' };
  }

  // Rewards snapshot identity: prefer server stable IDs; otherwise a count:usd fingerprint. With no
  // stable IDs an unknown write locks retries until a read-only zero/reconciliation clears it.
  function rewardsIdentity(rewards) {
    const r = plain(rewards) ? rewards : {};
    const ids = Array.isArray(r.ids) ? r.ids.map(x => text(x) || (num(x) ?? '')).filter(Boolean)
      : Array.isArray(r.items) ? r.items.map(it => text(it?.id) || (num(it?.id) ?? '')).filter(Boolean) : null;
    if (ids && ids.length) return `ids:${ids.slice().sort().join(',')}`;
    return `snap:${num(r.count) ?? '?'}:${num(r.usd) ?? '?'}`;
  }
  const rewardsFile = (uid, identity) => join(submissionsDir, `rewards-${sha256(`${uid}\u0000${identity}`)}.json`);

  async function claimRewards({ account, signal } = {}) {
    const acc = await resolveAccount(account, signal);
    const ctx = { refreshed: false };
    await loadIdentity(acc, signal, ctx); // pin verified uid before any gate/journal
    const pre = await fetchStatusRaw(acc, signal, true, ctx);
    const count = num(pre.rewards?.count);
    // Missing/malformed count is unknown, never a success "nothing".
    if (count === null || count < 0) return { success: false, outcome: 'ambiguous', submitted: false, degraded: true, credit: { amountUsd: null }, count: null, message: 'Reward count is unavailable or invalid; cannot confirm there is nothing to claim.' };
    if (count === 0) return { success: true, outcome: 'nothing', credit: { amountUsd: null }, count: 0, message: 'No invitation rewards to claim; no POST sent.' };
    if (!ctx.uid) throw fail('session_required', 'Verified uid unavailable; not claiming', { requiresImport: true });

    const identity = rewardsIdentity(pre.rewards);
    const file = rewardsFile(ctx.uid, identity);
    const pendingDoc = { version: 1, kind: 'rewards', state: 'pending', uid: ctx.uid, snapshot: identity, countBefore: count, createdAt: Date.now() };
    const acq = await withJournalLock(file, async () => {
      const cur = await readRecord(file);
      if (cur === 'corrupt') return { kind: 'blocked', reason: 'corrupt_record' };
      if (plain(cur)) {
        if (cur.state === 'pending' || cur.state === 'ambiguous') return { kind: 'reconcile', record: cur }; // unknown lock: no retry until read-only convergence
        if (cur.state === 'claimed' || cur.state === 'done') {
          if (cur.snapshot !== identity) { await writeRecordDoc(file, pendingDoc); return { kind: 'acquired' }; } // distinct batch identity
          if (identity.startsWith('ids:')) return { kind: 'done', record: cur }; // stable IDs prove the same batch
          return { kind: 'collision' }; // count:usd fingerprint cannot prove batch identity while fresh count>0
        }
        if (cur.state === 'rejected') { await writeRecordDoc(file, pendingDoc); return { kind: 'acquired' }; }
        return { kind: 'blocked', reason: 'corrupt_record' };
      }
      await createRecordWx(file, pendingDoc);
      return { kind: 'acquired' };
    });
    if (acq.busy) return { success: false, outcome: 'ambiguous', submitted: false, doNotRetry: true, reason: 'locked_record', credit: { amountUsd: null }, count, message: 'Rewards journal is locked by another process; not claiming.' };
    const gate = acq.value;
    if (gate.kind === 'blocked') return { success: false, outcome: 'ambiguous', submitted: false, doNotRetry: true, reason: gate.reason, credit: { amountUsd: null }, count, message: 'Rewards journal record is unreadable; resolve manually.' };
    if (gate.kind === 'collision') return { success: false, outcome: 'ambiguous', submitted: false, doNotRetry: true, degraded: true, reason: 'snapshot_collision', credit: { amountUsd: null }, count, message: 'A prior rewards claim used the same count:usd fingerprint and the server provides no stable batch IDs; fresh claimable rewards cannot be proven new or already claimed. Not claiming silently — reconcile via history or stable IDs.' };
    const softMark = async patch => { try { await markRecord(file, patch); return null; } catch (e) { return `journal update failed: ${e.code ?? e.message}`; } };
    if (gate.kind === 'done') return { success: true, outcome: 'claimed', credit: { amountUsd: num(gate.record.amountUsd), via: 'journal', verified: true, evidence: 'confirmed' }, count, message: 'Rewards already claimed (journal); no POST sent.' };
    if (gate.kind === 'reconcile') return reconcileRewards(acc, num(gate.record.countBefore) ?? count, ctx, file, softMark);

    let dispatched = false;
    let post;
    try {
      post = await withSession(acc, signal, ctx, async sess => { dispatched = true; return httpJson({ url: `${CONSOLE_ORIGIN}${CONSOLE_PATHS.rewards}`, method: 'POST', body: {}, token: sess.token, limit: LIMIT_JSON, signal }); }, { retryOn401: false });
    } catch (e) {
      if (dispatched && (isUnknownWrite(e) || e.code === 'unauthorized_write')) return reconcileRewards(acc, count, ctx, file, softMark);
      await fs.rm(file, { force: true }); // pre-dispatch failure: nothing sent, release the gate
      throw e;
    }
    if (post.status === 200) {
      const amount = num(post.json?.amount);
      if (amount !== null && amount >= 0) {
        const verify = await bestEffort(() => fetchStatusRaw(acc, null, true, ctx));
        const after = num(verify?.rewards?.count);
        const warning = await softMark({ state: 'claimed', amountUsd: amount });
        return { success: true, outcome: 'claimed', credit: { amountUsd: amount, via: 'post', verified: after !== null && after < count, evidence: 'confirmed' }, count, ...(warning ? { warning } : {}), message: 'Invitation rewards claimed.' };
      }
      return reconcileRewards(acc, count, ctx, file, softMark);
    }
    return reconcileRewards(acc, count, ctx, file, softMark); // any non-200 dispatched result is unknown
  }
  async function reconcileRewards(acc, countBefore, ctx, file, softMark) {
    const post = await bestEffort(() => fetchStatusRaw(acc, null, true, ctx));
    const after = num(post?.rewards?.count);
    if (after !== null && after >= 0 && after < countBefore) {
      const warning = await softMark({ state: 'claimed', via: 'reconciled' });
      return { success: true, outcome: 'claimed', credit: { amountUsd: null, via: 'reconciled', verified: true, evidence: 'inferred' }, count: after, ...(warning ? { warning } : {}), message: 'Reward count decreased after the write; credit amount unavailable from status.' };
    }
    const warning = await softMark({ state: 'ambiguous' });
    return { success: false, outcome: 'ambiguous', submitted: true, doNotRetry: true, credit: { amountUsd: null }, count: countBefore, ...(warning ? { warning } : {}), message: 'Reward claim result unknown; check status before any retry. Do not resend blindly.' };
  }

  async function redeem({ account, code, confirm, signal } = {}) {
    if (confirm !== true) return { success: false, outcome: 'needConfirm', needConfirm: true, submitted: false, message: 'Set confirm=true after checking the code and target account. No request was sent.' };
    const trimmed = typeof code === 'string' ? code.trim() : '';
    if (!trimmed || trimmed.length > 256) return { success: false, outcome: 'invalidCode', submitted: false, message: 'code must be a non-empty string of at most 256 characters after trim.' };
    const acc = await resolveAccount(account, signal);
    const sig = signal ?? undefined;
    const sess0 = await S.loadSession(dir, acc, { signal: sig });
    if (sig?.aborted) throw cancelled();
    if (!sess0?.token || !sess0.uid) throw fail('session_required', 'No console session; import the browser session first', { requiresImport: true });
    // Journal keyed by website uid (the code is consumed once per site account), stable across re-login/slots.
    const uid = sess0.uid;
    const hash = sha256(`${uid}\u0000${trimmed}`);
    const file = join(submissionsDir, `${hash}.json`);
    const codeMask = maskCode(trimmed);
    if (redeemBusy.has(hash)) return { success: false, outcome: 'ambiguous', submitted: false, doNotRetry: true, reason: 'inflight', codeMask, message: 'The same code is being submitted in this process; wait for it.' };
    redeemBusy.add(hash);
    const ctx = { refreshed: false, uid, expectedUid: uid };
    const secrets = () => [trimmed, ctx.token, ctx.email];
    const amb = (reason, extra = {}) => ({ success: false, outcome: 'ambiguous', submitted: false, doNotRetry: true, reason, codeMask, ...extra, message: 'A previous submission outcome is unknown; check history before any retry.' });
    try {
      const pendingDoc = { version: 1, kind: 'redeem', state: 'pending', uid, account: acc.id, codeHash: hash, codeMask, createdAt: Date.now() };
      const acq = await withJournalLock(file, async () => {
        const cur = await readRecord(file);
        if (cur === 'corrupt') return { kind: 'blocked', reason: 'corrupt_record' };
        if (plain(cur)) {
          if (cur.state === 'success') return { kind: 'duplicate', record: cur };
          if (cur.state === 'pending' || cur.state === 'ambiguous') return { kind: 'blocked', reason: `${cur.state}_record` };
          if (cur.state === 'rejected') { await writeRecordDoc(file, pendingDoc); return { kind: 'acquired' }; }
          return { kind: 'blocked', reason: 'corrupt_record' };
        }
        await createRecordWx(file, pendingDoc);
        return { kind: 'acquired' };
      });
      if (acq.busy) return amb('locked_record');
      const gate = acq.value;
      if (gate.kind === 'blocked') return amb(gate.reason);
      if (gate.kind === 'duplicate') return { success: true, outcome: 'duplicate', submitted: false, codeMask, ...(plain(gate.record.result) ? gate.record.result : {}), verified: gate.record.verified === true, message: 'This code was already submitted successfully; not resent.' };

      const softMark = async patch => { try { await markRecord(file, patch); return null; } catch (e) { return `record update failed: ${e.code ?? e.message}`; } };
      if (sig?.aborted) { await fs.rm(file, { force: true }); throw cancelled(); } // known: never dispatched
      let dispatched = false;
      let resp;
      try {
        resp = await withSession(acc, sig, ctx, async sess => { dispatched = true; return httpJson({ url: `${CONSOLE_ORIGIN}${CONSOLE_PATHS.redeem}`, method: 'POST', body: { code: trimmed }, token: sess.token, limit: LIMIT_JSON, signal: sig }); }, { retryOn401: false });
      } catch (e) {
        if (!dispatched) { await fs.rm(file, { force: true }); throw e; } // nothing was sent: release the claim
        // A 401 POST is NOT confirmed non-executed: keep ambiguous, never auto-release or retry.
        const reason = e.code === 'unauthorized_write' ? 'unauthorized' : (e.code ?? 'error');
        const warning = await softMark({ state: 'ambiguous', reason });
        return { success: false, outcome: 'ambiguous', submitted: true, doNotRetry: true, reason, codeMask, ...(e.code === 'unauthorized_write' ? { sessionExpired: true, requiresImport: true } : {}), ...(warning ? { warning } : {}), message: 'Redeem result unknown; check history. Never resend automatically.' };
      }
      if (resp.status !== 200) {
        // No HTTP status alone proves non-execution: retain the dispatched unknown in the journal.
        const reason = `http_${resp.status}`;
        const warning = await softMark({ state: 'ambiguous', reason });
        return { success: false, outcome: 'ambiguous', submitted: true, doNotRetry: true, reason, codeMask, ...(warning ? { warning } : {}), message: 'Redeem hit a non-success HTTP status; result unknown. Check history before any retry.' };
      }
      const env = resp.json;
      if (!plain(env) || num(env.code) === null) {
        const warning = await softMark({ state: 'ambiguous', reason: 'bad_envelope' });
        return { success: false, outcome: 'ambiguous', submitted: true, doNotRetry: true, reason: 'bad_envelope', codeMask, ...(warning ? { warning } : {}), message: 'Redeem response envelope is unreadable; result unknown.' };
      }
      const envCode = num(env.code);
      if (envCode !== 0) {
        const msg = maskText(text(env.message ?? env.data?.message), secrets());
        if (releaseCodes.has(envCode)) {
          const warning = await softMark({ state: 'rejected', reason: `code_${envCode}`, envelopeCode: envCode, message: msg });
          return { success: false, outcome: 'rejected', submitted: true, released: true, envelopeCode: envCode, codeMask, message: msg || 'Redeem was rejected by the site.', ...(warning ? { warning } : {}) };
        }
        // Unknown business code: not proven non-consuming -> ambiguous (same principle as 401).
        const warning = await softMark({ state: 'ambiguous', reason: `code_${envCode}`, envelopeCode: envCode, message: msg });
        return { success: false, outcome: 'ambiguous', submitted: true, doNotRetry: true, reason: `code_${envCode}`, envelopeCode: envCode, codeMask, message: msg || 'Redeem returned an unrecognised business code; result unknown.', ...(warning ? { warning } : {}) };
      }
      const data = plain(env.data) ? env.data : {};
      const result = sanitizeDeep({
        type: text(data.type) || null,
        value: num(data.value) ?? (text(data.value) || null),
        message: maskText(text(data.message), secrets()),
        newBalanceUsd: num(data.new_balance),
        newConcurrency: num(data.new_concurrency),
        groupName: text(data.group_name) || null,
        validityDays: num(data.validity_days),
      });
      // HTTP 200 + code:0 alone is not proof: reconcile against read-only history with a success status.
      const hist = await bestEffort(() => historyRaw(acc, 1, 20, null, ctx));
      const verified = Array.isArray(hist?.items) && hist.items.some(it => text(it.code) === trimmed && REDEEM_SUCCESS_STATUS.has(text(it.status).toLowerCase()));
      const warning = await softMark({ state: 'success', result, verified });
      return { success: true, outcome: 'success', submitted: true, verified, codeMask, ...result, ...(warning ? { warning } : {}) };
    } finally { redeemBusy.delete(hash); }
  }

  async function importBrowser({ account, expectedUid, signal } = {}) {
    const acc = await resolveAccount(account, signal);
    if (typeof S.importBrowserSession !== 'function') throw fail('unsupported', 'Browser session import is not available');
    const session = await S.importBrowserSession(dir, acc, { fetch: fetchFn, signal: signal ?? undefined, expectedUid });
    return { success: true, account: acc.id, session: sessionSummary(session) };
  }

  return { fetchImpl: fetchFn, status, claimDaily, claimRewards, redeem, history, importBrowser };
}