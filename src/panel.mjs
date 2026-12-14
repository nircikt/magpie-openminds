// OpenMinds provider-slot claim panel: a loopback transport shell only.
// Business semantics (persistent claim journal, confirm gates, code masking,
// session binding/DPAPI) live in the same-package console tools/client and
// session.mjs; this service keeps NO UI journal and never lets tokens, raw
// codes or emails reach the page. The host bridge shell is ui/claim.html
// (+claim.js); the full service page is embedded below and shares ui/claim.css.
import { createServer } from "node:http"
import { readFileSync, writeFileSync } from "node:fs"
import { randomBytes, createHash, timingSafeEqual } from "node:crypto"
import { join, resolve } from "node:path"
import { createRequire } from "node:module"
import { readAuthStore, accountsOf, loadSession } from "./session.mjs"

const VERSION = createRequire(import.meta.url)("../package.json").version
const MARKER = "magpie-openminds-claim-panel"
const MAX_BODY = 8192
const MAX_CODE = 256
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src http://127.0.0.1:* http://localhost:*; frame-ancestors wails: http://wails.localhost http://127.0.0.1:* http://localhost:*; base-uri 'none'; form-action 'none'"
const UI_STYLE = readFileSync(new URL("../ui/claim.css", import.meta.url), "utf8")

export function uiPortOf(value, fallback = 3498) {
  if (value === undefined || value === null || value === "") return fallback
  const n = typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)) ? Number(value) : NaN
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("OpenMinds uiPort 必须是 1–65535 整数")
  return n
}

// The UI gate token is a local CSRF secret, not a website credential: the page
// route already hands it to any loopback reader. Persisting it in the store dir
// keeps already-open panels valid when the plugin host reloads and a new process
// takes the port (host churn otherwise 403s every open page). First writer wins
// via wx; a corrupt file is replaced once; an unwritable store degrades to the
// old per-process token instead of failing the panel.
const TOKEN_FILE = "openminds-panel-token.json"
function persistentToken(directory) {
  const file = join(directory, TOKEN_FILE)
  const read = () => {
    try {
      const v = JSON.parse(readFileSync(file, "utf8")).token
      return typeof v === "string" && /^[0-9a-f]{64}$/.test(v) ? v : null
    } catch { return null }
  }
  const existing = read()
  if (existing) return existing
  const candidate = randomBytes(32).toString("hex")
  try {
    writeFileSync(file, JSON.stringify({ token: candidate }), { mode: 0o600, flag: "wx" })
    return candidate
  } catch (error) {
    if (error.code !== "EEXIST") return candidate
    const raced = read()
    if (raced) return raced
    try { writeFileSync(file, JSON.stringify({ token: candidate }), { mode: 0o600 }) } catch { /* keep in-memory */ }
    return candidate
  }
}

const plain = v => v !== null && typeof v === "object" && !Array.isArray(v)
const text = v => typeof v === "string" ? v.trim() : ""
const num = v => {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v)
  return null
}
const bool = v => typeof v === "boolean" ? v : null
const jsonEscape = v => JSON.stringify(v).replace(/</g, "\\u003c")

// Defense in depth: upstream text may still carry secrets; redact before the page sees it.
function safeText(value, max = 300) {
  if (typeof value !== "string") return ""
  let s = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim()
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[邮箱已隐藏]")
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, "[令牌已隐藏]")
  s = s.replace(/\bsk-[A-Za-z0-9_-]{6,}/g, "[密钥已隐藏]")
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "[凭据已隐藏]")
  s = s.replace(/\b[a-f0-9]{32,}\b/gi, "[已隐藏]")
  return s.length > max ? s.slice(0, max) + "…" : s
}
// Never echo a full code: short values become stars only, long ones keep 4+2.
const maskCode = item => {
  const raw = text(item?.code_masked) || text(item?.code)
  if (!raw) return ""
  if (raw.length <= 8) return "*".repeat(raw.length)
  return raw.slice(0, 4) + "…" + raw.slice(-2)
}
// Opaque id binds slot AND key: two slots sharing one API key stay distinct,
// so a POST can never land on the other slot's console session.
const accountID = record => createHash("sha256").update(JSON.stringify([record.id, record.key])).digest("hex").slice(0, 16)

// ---- public whitelists: only these fields ever cross to the page ----
// Real client envelope: {success, account, status:{...site fields...}, usage, fetchedAt, cached}.
const STATUS_NUMS = ["target_usd", "available", "balance", "bonus_left", "used_today", "claimed_amount", "prev_amount", "cap_usd", "raise_at", "next_usd", "need_days", "days_done", "use_ratio", "rpm_now", "next_rpm"]
function publicStatus(result) {
  const r = plain(result?.status) ? result.status : plain(result?.data) ? result.data : plain(result) ? result : {}
  const out = { success: result?.success !== false }
  for (const k of ["enabled", "claimed_today"]) { const b = bool(r[k]); if (b !== null) out[k] = b }
  for (const k of STATUS_NUMS) { const n = num(r[k]); if (n !== null) out[k] = n }
  if (plain(r.rewards)) {
    const rw = {}
    const count = num(r.rewards.count); if (count !== null) rw.count = count
    const usd = num(r.rewards.usd); if (usd !== null) rw.usd = usd
    out.rewards = rw
  }
  if (plain(r.invite)) {
    const enabled = bool(r.invite.enabled), usd = num(r.invite.usd)
    out.invite = { ...(enabled !== null ? { enabled } : {}), ...(usd !== null ? { usd } : {}) }
  }
  if (plain(r.astra)) {
    const a = {}
    const enabled = bool(r.astra.enabled); if (enabled !== null) a.enabled = enabled
    for (const k of ["left", "today_used", "earned", "used", "ratio", "base_usd"]) { const n = num(r.astra[k]); if (n !== null) a[k] = n }
    out.astra = a
  }
  if (plain(r.linked)) { const isMain = bool(r.linked.is_main); if (isMain !== null) out.linked_main = isMain }
  if (result?.requiresImport === true) out.requiresImport = true
  const msg = safeText(result?.message); if (msg) out.message = msg
  return out
}
const HISTORY_TYPES = new Set(["balance", "admin_balance", "concurrency", "admin_concurrency", "subscription", "daily", "bonus"])
function publicHistory(result) {
  const r = plain(result?.data) ? result.data : plain(result) ? result : {}
  const items = Array.isArray(r.items) ? r.items.slice(0, 50).filter(plain).map(item => {
    const row = { type: HISTORY_TYPES.has(item.type) ? item.type : "other", code: maskCode(item) }
    const value = num(item.value); if (value !== null) row.value = value
    const days = num(item.validity_days); if (days !== null) row.validity_days = days
    const status = safeText(item.status, 16); if (status) row.status = status
    const notes = safeText(item.notes, 120); if (notes) row.notes = notes
    const time = safeText(item.created_at ?? item.time ?? item.used_at, 32); if (time) row.time = time
    return row
  }) : []
  const out = { success: result?.success !== false, items }
  const total = num(r.total); if (total !== null) out.total = total
  const page = num(r.page); if (page !== null) out.page = page
  const size = num(r.pageSize ?? r.page_size); if (size !== null) out.page_size = size
  if (result?.requiresImport === true) out.requiresImport = true
  const msg = safeText(result?.message); if (msg) out.message = msg
  return out
}
// Frozen write contract: outcome + credit.amountUsd + doNotRetry (camelCase),
// redeem POST-401 returns ambiguous with submitted:true AND requiresImport:true.
const OUTCOMES = new Set(["claimed", "done", "nothing", "disabled", "rejected", "ambiguous", "duplicate", "needConfirm", "invalidCode", "success"])
function publicWrite(result) {
  const r = plain(result) ? result : {}
  const outcome = typeof r.outcome === "string" && OUTCOMES.has(r.outcome) ? r.outcome : undefined
  const out = { success: r.success === true }
  if (outcome) out.outcome = outcome
  if (r.ambiguous === true || outcome === "ambiguous") out.ambiguous = true
  if (r.doNotRetry === true || r.do_not_retry === true) out.do_not_retry = true
  if (typeof r.submitted === "boolean") out.submitted = r.submitted
  if (r.needConfirm === true || outcome === "needConfirm") out.needConfirm = true
  if (r.duplicate === true || outcome === "duplicate") out.duplicate = true
  if (r.requiresImport === true || r.sessionExpired === true) out.requiresImport = true
  if (r.degraded === true) out.degraded = true
  const msg = safeText(r.message); if (msg) out.message = msg
  const warn = safeText(r.warning, 120); if (warn) out.warning = warn
  // value is USD only for balance-like types; subscription/concurrency values are days/count.
  const type = text(r.type)
  if (type && HISTORY_TYPES.has(type)) out.type = type
  const usdLike = type === "" || type === "balance" || type === "admin_balance" || type === "daily" || type === "bonus"
  const amount = num(r.credit?.amountUsd ?? (usdLike ? (r.amount ?? r.value ?? (plain(r.data) ? r.data.amount ?? r.data.value : undefined)) : undefined))
  if (amount !== null) out.amount = amount
  if (!usdLike) { const v = num(r.value); if (v !== null) out.value = v }
  const days = num(r.validityDays); if (days !== null) out.validity_days = days
  const nb = num(r.newBalanceUsd); if (nb !== null) out.balance_after = nb
  for (const k of ["balance_after", "balance_delta"]) { const n = num(r[k]); if (n !== null) out[k] = n }
  const count = num(r.count); if (count !== null) out.count = count
  const cm = text(r.codeMask); if (cm) out.code = maskCode({ code_masked: cm })
  if (r.host_refresh === "notified" || r.host_refresh === "skipped") out.host_refresh = r.host_refresh
  return out
}
// Import results (auto or pasted) are masked summaries; pick presentation only.
// token/refresh/email/uid/keyHash never leave the service.
function publicImport(result) {
  const r = plain(result) ? result : {}
  if (r.success === false || r.signedIn === false) {
    const out = { success: false, signedIn: false }
    const msg = safeText(r.message); if (msg) out.message = msg
    if (r.requiresImport === true) out.requiresImport = true
    return out
  }
  const out = { success: true, signedIn: true }
  const exp = num(r.expiresAt ?? r.expires_at ?? (plain(r.session) ? r.session.expiresAt : undefined))
  if (exp !== null) out.expiresAt = exp
  return out
}

// Provably-not-submitted only for pre-gates and local tool validation codes.
// Anything else on a write path is ambiguous: the request may already be upstream.
const LOCAL_CODES = new Set(["invalid_arguments", "invalid_account", "invalid_code", "invalid_page", "invalid_session", "account_not_found", "account_ambiguous", "account_required", "origin_invalid", "uid_mismatch", "session_invalid"])
function toolError(e, write) {
  const aborted = e?.name === "AbortError" || e?.code === "ABORT_ERR" || e?.code === "cancelled"
  if (aborted && !write) return { status: 499, body: { success: false, submitted: false, message: "操作已取消" } }
  if (e?.code === "session_required" || e?.requiresImport === true) {
    return { status: 200, body: { success: false, submitted: false, requiresImport: true, message: safeText(e.message) || "官网会话缺失或已过期，请导入已登录的官网会话。" } }
  }
  const st = typeof e?.status === "number" && e.status >= 400 && e.status < 600 ? e.status : 0
  if (LOCAL_CODES.has(e?.code) || (st >= 400 && st < 500 && !write)) {
    return { status: st || 400, body: { success: false, submitted: false, message: safeText(e.message) || "请求被拒绝，本次未提交" } }
  }
  if (write) return { status: 200, body: { success: false, ambiguous: true, do_not_retry: true, message: "处理意外结束，结果待核实：请先查兑换历史，不要重复提交。" } }
  return { status: st >= 500 ? st : 502, body: { success: false, message: safeText(e.message) || "查询失败，请稍后重试" } }
}

async function bodyOf(req) {
  let length = 0
  const chunks = []
  for await (const chunk of req) {
    length += chunk.length
    if (length > MAX_BODY) throw Object.assign(new Error("请求内容超过 8KiB"), { status: 413 })
    chunks.push(chunk)
  }
  try {
    const out = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (!plain(out)) throw new Error()
    return out
  } catch { throw Object.assign(new Error("请求必须是 JSON 对象"), { status: 400 }) }
}

// The full service page. Inline script/style are allowed by THIS service's CSP
// (keyruo-verified in the host WebView after iframe navigation).
function page(token) {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>OpenMinds 领取</title>
<style>${UI_STYLE}</style></head>
<body>
<div class="bar"><button id="collapse" type="button" class="ghost" title="回到卡片里的两行入口">收起</button><select id="account" aria-label="目标账号"><option value="">正在读取…</option></select><button id="refresh" type="button" disabled>刷新状态</button><button id="reload" type="button" class="ghost">重新载入</button></div>
<p id="hint" class="note"></p>
<div id="importbar" class="bar" hidden><button id="import" type="button">从当前浏览器导入</button><span class="note">需要官网登录态才能领取/兑换；这里不需要输入密码。</span></div>
<details id="paste-box"><summary>磁盘导入失败时粘贴会话</summary>
<p class="note">在官网 openminds.one 已登录标签页按 F12 打开控制台，执行下面这行（只复制到剪贴板，不会自动读取），再回到这里粘贴。输入框已掩码，捕获后立即清空。</p>
<code>copy(JSON.stringify({access:localStorage.getItem('auth_token'),refresh:localStorage.getItem('refresh_token'),expires:Number(localStorage.getItem('token_expires_at')),user:JSON.parse(localStorage.getItem('auth_user'))}))</code>
<input id="session-json" type="password" autocomplete="off" spellcheck="false" placeholder="粘贴 copy(...) 得到的会话 JSON">
<div class="bar" style="margin-top:8px"><button id="import-paste" type="button">导入会话</button></div>
</details>
<div id="cards" hidden>
<div class="grid">
<div class="tile">今日目标<b id="target">—</b></div>
<div class="tile">当前余额<b id="balance">—</b></div>
<div class="tile">今日已用<b id="used">—</b></div>
<div class="tile">今天可领<b id="available">—</b></div>
</div>
<div id="upgrade" class="note"></div>
<div id="astra" class="note"></div>
<div id="invite" class="note"></div>
</div>
<p id="daily-head" class="section-head">每日补满</p>
<div class="bar"><button id="daily" type="button" disabled>领取今日额度</button><button id="rewards" type="button" disabled>领取邀请</button></div>
<p id="redeem-head" class="section-head">兑换福利码</p>
<input id="code" class="code-field" type="password" aria-label="福利码" autocomplete="off" spellcheck="false" maxlength="${MAX_CODE}" placeholder="粘贴福利码，不是 sk- API key">
<p class="note">福利码区分大小写，每个码只能使用一次</p>
<div class="bar"><button id="redeem" type="button" disabled>确认兑换</button><button id="lookup" type="button" disabled>兑换历史</button></div>
<p id="status" role="status" aria-live="polite"></p>
<div id="history" role="status" aria-live="polite"></div>
<p class="note footnote">领取/兑换成功后会通知宿主刷新额度卡片 · 结果待核实时请先查兑换历史，不要重复提交</p>
<script>
const TOKEN=${jsonEscape(token)};
const $=function(id){return document.getElementById(id)};
let busy=false,ready=false,sessionOK=false,current=null,gen=0,netRetry=false;
const uncertain=new Set();
// Entry view hint (?view=daily|redeem): highlight + scroll the matching section and
// focus its control once usable. Never selects an account, never POSTs.
const VIEW=(function(){const m=/[?&]view=(daily|redeem)(?:&|$)/.exec(location.search||'');return m?m[1]:''})();
// A benefit code pasted in the provider card arrives as ?code=…; fill the field,
// then drop it from the address bar so it does not linger in history. Never
// auto-submits: the redeem button still requires an explicit click.
const PRESET=(function(){const m=/[?&]code=([^&]*)/.exec(location.search||'');if(!m)return '';try{return decodeURIComponent(m[1]).trim()}catch(e){return ''}})();
// One-click browser import from the card entry (?import=1): auto-select the sole
// account and run the browser import once. Explicit user click on the entry button
// is the consent; import only reads the browser login and verifies it (no quota write).
const IMPORT=/[?&]import=1(?:&|$)/.test(location.search||'');
if(PRESET){$('code').value=PRESET;try{if(typeof history!=='undefined'&&history.replaceState)history.replaceState(null,'',location.pathname+(VIEW?'?view='+VIEW:''))}catch(e){}}
// Collapse back to the two-row card entry. The entry reaches this page with a
// push (location.assign), so one step back restores it together with its small
// height; standing alone in a tab there is nothing behind, so say that instead
// of navigating nowhere. ESC does the same. Never touches an account or a POST.
const collapse=function(){
try{if(typeof history!=='undefined'&&history.length>1){history.back();return}}catch(e){}
$('status').textContent='已是最外层页面：关闭这张卡片即可收起。';
};
if($('collapse'))$('collapse').onclick=collapse;
try{if(document&&document.addEventListener)document.addEventListener('keydown',function(e){if(e&&e.key==='Escape')collapse()})}catch(e){}
let viewFocused=false;
function applyView(){
if(!VIEW||viewFocused)return;
const head=$(VIEW==='redeem'?'redeem-head':'daily-head');
if(head&&head.classList&&typeof head.classList.add==='function')head.classList.add('active');
const target=VIEW==='redeem'?$('code'):$('daily');
if(target&&!target.disabled&&typeof target.focus==='function'){viewFocused=true;target.focus()}
}
const resize=function(){parent.postMessage({magpie:1,method:'size',params:{height:Math.min(620,Math.max(200,Math.ceil(document.body.getBoundingClientRect().height)))}},'*')};
new ResizeObserver(resize).observe(document.body);resize();
const money=function(v){return typeof v==='number'&&Number.isFinite(v)?'$'+v.toFixed(2):'—'};
const errorMessage=function(e){return e.status===403&&!e.code?'页面已更新，请点击「重新载入」后重新选择账号。':(e.message||'请求失败')};
function controls(){
const a=$('account').value,s=current;
const canDaily=!!(a&&ready&&sessionOK&&!busy&&s&&s.enabled===true&&s.claimed_today!==true&&typeof s.available==='number'&&s.available>=0.01);
const canRewards=!!(a&&ready&&sessionOK&&!busy&&s&&s.rewards&&typeof s.rewards.count==='number'&&s.rewards.count>0);
$('daily').disabled=!canDaily;
$('rewards').disabled=!canRewards;
$('refresh').disabled=busy||!ready||!a||!sessionOK;
$('redeem').disabled=busy||!ready||!a||!sessionOK||!$('code').value.trim()||uncertain.has(a);
$('lookup').disabled=busy||!ready||!a||!sessionOK;
$('import').disabled=busy||!a;
$('import-paste').disabled=busy||!a;
$('session-json').disabled=busy;
$('account').disabled=busy;
$('code').disabled=busy||!sessionOK;
$('reload').disabled=busy;
applyView();
}
const RETRY_PATHS=['api/accounts','api/status','api/history'];
async function api(path,body){
const init={method:body?'POST':'GET',headers:{'x-openminds-ui-token':TOKEN,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})};
const url=new URL(path,location.href);
const retryable=RETRY_PATHS.indexOf(path)>=0;
let r;
for(let attempt=0;;attempt++){
try{r=await fetch(url,init)}
catch(e){
// Read-only endpoints (accounts/status/history) ride out transient failures; writes never retry.
if(!retryable||attempt>=2)throw Object.assign(new Error('网络中断：宿主可能刚重载，请点「重新载入」。'),{network:true,cause:e});
await new Promise(function(res){setTimeout(res,400*(attempt+1))});continue;
}
if(retryable&&attempt<2&&(r.status===502||r.status===503||r.status===504)){await new Promise(function(res){setTimeout(res,400*(attempt+1))});continue}
break;
}
let out;try{out=await r.json()}catch(e){if(r.ok)throw e}
if(!r.ok)throw Object.assign(new Error(out&&out.message||'请求失败'),{status:r.status,code:out&&out.code});
return out;
}
function renderStatus(s){
current=s;
$('daily').textContent=s.claimed_today===true?'今日已补满':'领取今日额度';
$('cards').hidden=false;
$('target').textContent=money(s.target_usd);
$('balance').textContent=money(s.balance);
$('used').textContent=money(s.used_today);
$('available').textContent=s.claimed_today===true?'已补满':money(s.available);
const up=[];
if(s.linked_main===false)up.push('系统识别到一人多号，此账号不提额，照常每日领取。');
else if(typeof s.cap_usd==='number'){
if(typeof s.target_usd==='number'&&s.target_usd>=s.cap_usd-0.005)up.push('已是最高每日额度 '+money(s.cap_usd)+(typeof s.rpm_now==='number'?'，每分钟 '+s.rpm_now+' 次':''));
else if(typeof s.raise_at==='number'&&typeof s.next_usd==='number'){
const done=typeof s.days_done==='number'?s.days_done:0,need=typeof s.need_days==='number'?s.need_days:0;
up.push('升级进度：已连续达标 '+done+(need?'/'+need:'')+' 天 · 今天用满 '+money(s.raise_at)+' 后，明日额度升至 '+money(s.next_usd)+'（上限 '+money(s.cap_usd)+'）');
}}
$('upgrade').textContent=up.join('\\n');
$('astra').textContent=s.astra&&s.astra.enabled===true?'Astra 余额：可用 '+money(s.astra.left)+' · 今日已用 '+money(s.astra.today_used):'';
const rw=s.rewards||{};
$('invite').textContent=(typeof rw.count==='number'&&rw.count>0)?'邀请待领 '+money(rw.usd)+'（'+rw.count+' 位）':(s.invite&&s.invite.enabled===true?'邀请奖励：每邀请 1 位得 '+money(s.invite.usd)+'，达标后在这里领取。':'');
controls();resize();
}
async function loadStatus(){
const a=$('account').value;if(!a)return;
const g=++gen;
try{
const r=await api('api/status',{account:a});
if(g!==gen)return;
if(r.requiresImport){sessionOK=false;current=null;$('cards').hidden=true;$('importbar').hidden=false;$('status').textContent=r.message||'请先导入官网会话。';controls();resize();return}
sessionOK=true;$('importbar').hidden=true;renderStatus(r);
}catch(e){
if(g!==gen)return;
sessionOK=false;current=null;$('cards').hidden=true;$('status').textContent=errorMessage(e);
}
controls();resize();
}
async function selectAccount(){
const a=$('account').value;
gen++;current=null;sessionOK=false;$('cards').hidden=true;$('history').textContent='';$('status').textContent='';
const opt=$('account').selectedOptions[0];
const hasSession=!!(opt&&opt.dataset.session==='1');
$('importbar').hidden=hasSession||!a;
controls();
if(a&&hasSession)await loadStatus();
else if(a)$('status').textContent='这个账号还没有官网会话，请点「从当前浏览器导入」，或展开下方粘贴会话。';
resize();
}
async function load(){
try{
const r=await api('api/accounts');
const sel=$('account');sel.replaceChildren();
const first=document.createElement('option');first.value='';first.textContent='请选择账号';sel.append(first);
for(const a of r.accounts){const o=document.createElement('option');o.value=a.id;o.textContent=a.label;o.dataset.session=a.session?'1':'0';sel.append(o)}
ready=true;netRetry=false;$('status').textContent='';
$('hint').textContent=r.accounts.length?'':'请先在 magpie 的 OpenMinds 登录方式中填入站点 API key。';
}catch(e){$('status').textContent=errorMessage(e);if(e.network&&!ready&&!netRetry){netRetry=true;setTimeout(function(){if(!ready)load()},2500)}}
controls();resize();
}
async function write(path,body,okText){
if(busy)return;
const a=$('account').value;busy=true;controls();$('status').textContent='正在处理，请勿重复提交…';
try{
const r=await api(path,{account:a,...body});
if(r.success){
const credited=(r.outcome==='done'||r.outcome==='duplicate')?'此前已到账 ':'已到账 ';
const extra=(typeof r.amount==='number'?'\\n'+credited+money(r.amount):'')+(r.type==='subscription'&&typeof r.value==='number'?'\\n订阅 +'+r.value+' 天':'')+(r.type==='concurrency'&&typeof r.value==='number'?'\\n并发 +'+r.value:'')+(typeof r.balance_after==='number'?'\\n兑换后余额 '+money(r.balance_after):'');
$('status').textContent=(r.message||okText)+extra+(r.duplicate?'\\n这是之前提交的结果，没有再次提交。':'')+(r.host_refresh==='notified'?'\\n已通知宿主刷新额度卡片':'');
if(path==='api/redeem')$('code').value='';
await loadStatus();
}else{
if(r.ambiguous||r.do_not_retry){uncertain.add(a);if(path==='api/redeem')$('code').value='';}
if(r.requiresImport){sessionOK=false;$('importbar').hidden=false;}
$('status').textContent=(r.message||'未完成')+(r.ambiguous?'\\n结果待核实：请先点「兑换历史」，不要重复提交。':'')+(r.requiresImport?'\\n官网会话已失效：请重新导入；若导入失败，先在浏览器登录 openminds.one。':'');
}
}catch(e){
if(e.status>=400&&e.status<500){$('status').textContent=errorMessage(e)+'\\n本次未提交，请处理提示后手动操作。';}
else{uncertain.add(a);if(path==='api/redeem')$('code').value='';const msg=e.network?'网络中断：连接失败。':errorMessage(e);$('status').textContent=msg+'\\n提交结果待核实，请先查兑换历史。';}
}finally{busy=false;controls();resize()}
}
$('daily').onclick=function(){if(!$('daily').disabled)write('api/claim_daily',{},'领取成功')};
$('rewards').onclick=function(){if(!$('rewards').disabled)write('api/claim_rewards',{},'邀请奖励已领取')};
$('redeem').onclick=function(){if(!$('redeem').disabled)write('api/redeem',{code:$('code').value,confirm:true},'兑换成功')};
$('refresh').onclick=async function(){if(busy||$('refresh').disabled)return;busy=true;controls();try{await loadStatus()}finally{busy=false;controls();resize()}};
$('lookup').onclick=async function(){
if(busy||$('lookup').disabled)return;busy=true;controls();
try{
const r=await api('api/history',{account:$('account').value});
const items=Array.isArray(r.items)?r.items:[];
const label=function(t){return t==='balance'?'余额':t==='subscription'?'订阅':t==='daily'?'每日补满':t==='admin_balance'?'管理员调整':t==='concurrency'?'并发':t==='admin_concurrency'?'管理员并发':'其他'};
$('history').textContent=items.length?items.map(function(x){return [x.code,label(x.type),typeof x.value==='number'?(x.value>=0?'+':'')+x.value:'',x.time,x.notes].filter(function(v){return v!==null&&v!==undefined&&v!==''}).join(' · ')}).join('\\n'):'暂无兑换记录';
if(r.success!==false&&!r.requiresImport&&Array.isArray(r.items)&&r.items.length>0)uncertain.delete($('account').value);
else if(r.success!==false&&!r.requiresImport&&Array.isArray(r.items))$('status').textContent='历史为空，不能证明未消费：请检查分页或稍后再查，待核实锁定保持。';
else $('status').textContent='历史未确认加载，待核实锁定保持：请稍后重试查询。';
}catch(e){$('history').textContent=errorMessage(e)}
finally{busy=false;controls();resize()}
};
$('import').onclick=async function(){
if(busy||!$('account').value)return;busy=true;controls();$('status').textContent='正在从浏览器导入官网会话…';
try{
const r=await api('api/import',{account:$('account').value});
if(r.success){sessionOK=true;$('importbar').hidden=true;$('status').textContent='官网会话已导入。';await loadStatus();}
else{$('status').textContent=(r.message||'导入失败')+'\\n请先在浏览器登录 openminds.one 再导入；磁盘票据陈旧时，可展开下方「粘贴会话」从已登录标签页复制。';}
}catch(e){$('status').textContent=errorMessage(e)+'\\n请先在浏览器登录 openminds.one 再导入，或使用下方粘贴会话。';}
finally{busy=false;controls();resize()}
};
var doBrowserImport=$('import').onclick;
$('import-paste').onclick=async function(){
if(busy||!$('account').value)return;
const raw=$('session-json').value.trim();
$('session-json').value='';
if(!raw){$('status').textContent='请先粘贴会话 JSON。';return}
busy=true;controls();$('status').textContent='正在验证并导入会话…';
try{
const r=await api('api/import-session',{account:$('account').value,session:raw});
if(r.success){sessionOK=true;$('importbar').hidden=true;$('status').textContent='官网会话已导入。';await loadStatus();}
else{$('status').textContent=(r.message||'导入失败')+'\\n若票据已过期，请在官网重新登录后再复制粘贴。';}
}catch(e){$('status').textContent=errorMessage(e)}
finally{busy=false;controls();resize()}
};
$('account').onchange=function(){if(!busy)selectAccount()};
$('code').oninput=controls;
$('reload').onclick=function(){if(!busy)location.reload()};
load().then(async function(){
if(!IMPORT)return;
const sel=$('account');
if(sel.children.length===2){sel.value=sel.children[1].value;await selectAccount();}
if(sel.value)await doBrowserImport();
else if(sel.children.length>1)$('status').textContent='请先在上方选择账号，再点「从当前浏览器导入」。';
});
if(PRESET)setTimeout(function(){if($('code').value)$('code').focus()},60);
if(VIEW){const h=$(VIEW==='redeem'?'redeem-head':'daily-head');if(h&&typeof h.scrollIntoView==='function')h.scrollIntoView({block:'start'})}
</script></body></html>`
}

// tools: the same-package createConsoleTools() result (business layer owns the
// persistent claim journal and masking). readStore is an in-memory test seam.
// client is accepted for contract parity; all calls go through tools.execute.
export async function startClaimPanel({ port = 3498, client, tools, storeDir, readStore, version = VERSION, gatewayPort = 3425, refreshHost, followerIntervalMs = 1000 } = {}) {
  void client
  const requestedPort = port === 0 ? 0 : uiPortOf(port)
  for (const name of ["claim_status", "claim_daily", "claim_rewards", "redeem_code", "redeem_history", "import_browser_session"]) {
    if (typeof tools?.[name]?.execute !== "function") throw new Error("OpenMinds 面板缺少领取工具 " + name)
  }
  const directory = resolve(String(storeDir || "."))
  const storeIdentity = createHash("sha256").update(directory.toLowerCase()).digest("hex")
  const token = persistentToken(directory)
  const pending = new Set()
  const active = new Set()
  const waitingBody = new Set()
  const sockets = new Set()
  const load = async () => {
    let store
    try { store = readStore ? await readStore() : await readAuthStore(join(directory, "plugin-auth.json")) }
    catch { throw Object.assign(new Error("账号文件读取失败，请检查登录状态"), { status: 503 }) }
    try { return accountsOf(store) }
    catch { throw Object.assign(new Error("账号文件损坏，请检查登录状态"), { status: 503 }) }
  }
  const labelOf = record => {
    const h = accountID(record)
    const suffix = record.id.includes("#") ? safeText(record.id.slice(record.id.indexOf("#") + 1), 24) : ""
    return suffix ? "账号 " + suffix + " · " + h.slice(0, 6) : "OpenMinds 账号 " + h.slice(0, 8)
  }
  const sessionOf = async record => {
    try { return !!(await loadSession(directory, record)) } catch { return false }
  }
  const notifyRefresh = () => {
    try {
      if (typeof refreshHost === "function") {
        Promise.resolve().then(() => refreshHost()).catch(() => {})
        return "notified"
      }
      let lanKey
      try { lanKey = JSON.parse(readFileSync(join(directory, "settings.json"), "utf8")).lanKey } catch { return "skipped" }
      if (typeof lanKey !== "string" || !lanKey.trim()) return "skipped"
      const gw = uiPortOf(gatewayPort, 3425)
      void fetch("http://127.0.0.1:" + gw + "/v1/magpie/quotas/refresh?provider=openminds", {
        method: "POST", headers: { authorization: "Bearer " + lanKey }, signal: AbortSignal.timeout(6000),
      }).then(r => r.body?.cancel()).catch(() => {})
      return "notified"
    } catch { return "skipped" }
  }
  // Pasted-session import: prefer the same-package import_session tool
  // ({account, token, refresh, expires_at}); fall back to session.mjs
  // importSessionValues when the tool is not wired yet. Secrets never echo.
  const importSession = async (record, session, ctx) => {
    const token = text(session.access ?? session.token)
    if (!token) throw Object.assign(new Error("粘贴内容缺少 access（auth_token），请重新复制"), { status: 400, code: "invalid_arguments" })
    const refresh = text(session.refresh ?? session.refresh_token)
    let expires = num(session.expires ?? session.expires_at ?? session.token_expires_at)
    if (expires !== null && expires > 0 && expires < 1e12) expires *= 1000 // seconds epoch -> ms
    if (typeof tools?.import_session?.execute === "function") {
      return tools.import_session.execute({ account: record.id, token, refresh, ...(expires !== null ? { expires_at: expires } : {}) }, ctx)
    }
    const mod = await import("./session.mjs")
    if (typeof mod.importSessionValues !== "function") throw Object.assign(new Error("会话导入功能尚未就绪，请更新插件后重试"), { status: 503 })
    const uid = text(session.user?.id ?? session.uid)
    return mod.importSessionValues(directory, record, { token, refresh, ...(expires !== null ? { expiresAt: expires } : {}), ...(uid ? { uid } : {}) }, { signal: ctx.abort })
  }
  const baseHeaders = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" }
  const handle = async (req, res) => {
    const actualPort = server.address()?.port
    const allowedHosts = new Set(["127.0.0.1:" + actualPort, "localhost:" + actualPort])
    const reply = (status, value, extra = {}) => {
      if (!res.destroyed) { res.writeHead(status, { ...baseHeaders, "content-type": "application/json; charset=utf-8", ...extra }); res.end(JSON.stringify(value)) }
    }
    if (!allowedHosts.has(req.headers.host)) return reply(403, { message: "Host 不匹配" })
    // Origin-form only: protocol-relative/absolute-form targets are rejected before URL parsing.
    if (typeof req.url !== "string" || !req.url.startsWith("/") || req.url.startsWith("//")) return reply(400, { message: "请求路径不合法" })
    let path
    try { path = new URL(req.url, "http://127.0.0.1:" + actualPort).pathname }
    catch { return reply(400, { message: "请求路径不合法" }) }
    if (path === "/health" && req.method === "GET") return reply(200, { service: MARKER, version, storeIdentity })
    if (path === "/" && req.method === "GET") {
      res.writeHead(200, { ...baseHeaders, "content-type": "text/html; charset=utf-8", "content-security-policy": CSP })
      return res.end(page(token))
    }
    if (!path.startsWith("/api/")) return reply(404, { message: "入口不存在" })
    const origin = req.headers.origin
    if (origin !== "null" && origin !== "http://127.0.0.1:" + actualPort && origin !== "http://localhost:" + actualPort) return reply(403, { message: "页面来源不匹配" })
    const cors = { "access-control-allow-origin": origin, vary: "Origin" }
    if (req.method === "OPTIONS") return reply(204, null, { ...cors, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type, x-openminds-ui-token" })
    const given = req.headers["x-openminds-ui-token"]
    if (typeof given !== "string" || !/^[0-9a-f]{64}$/.test(given) || !timingSafeEqual(Buffer.from(given), Buffer.from(token))) return reply(403, { message: "页面已过期，请重新打开 OpenMinds 面板" }, cors)
    try {
      if (path === "/api/accounts" && req.method === "GET") {
        const accounts = []
        for (const record of await load()) accounts.push({ id: accountID(record), label: labelOf(record), session: await sessionOf(record) })
        return reply(200, { accounts }, cors)
      }
      const POSTS = ["/api/status", "/api/claim_daily", "/api/claim_rewards", "/api/redeem", "/api/history", "/api/import", "/api/import-session"]
      if (req.method !== "POST" || !POSTS.includes(path)) return reply(404, { message: "入口不存在" }, cors)
      if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) return reply(415, { message: "请求必须使用 application/json" }, cors)
      waitingBody.add(req)
      let args
      try { args = await bodyOf(req) } finally { waitingBody.delete(req) }
      const opaqueID = typeof args.account === "string" ? args.account : ""
      const record = (await load()).find(x => accountID(x) === opaqueID)
      if (!opaqueID || !record) return reply(400, { message: "请明确选择当前存在的 OpenMinds 账号" }, cors)
      const account = record.id
      const ctrl = new AbortController()
      active.add(ctrl)
      res.once("close", () => { if (!res.writableEnded) ctrl.abort() })
      const ctx = { directory, abort: ctrl.signal }
      try {
        if (path === "/api/status") {
          let result
          try { result = await tools.claim_status.execute({ account }, ctx) } catch (e) { const m = toolError(e, false); return reply(m.status, m.body, cors) }
          return reply(200, publicStatus(result), cors)
        }
        if (path === "/api/history") {
          const pageN = args.page === undefined ? 1 : args.page
          const size = args.page_size === undefined ? 20 : args.page_size
          if (!Number.isInteger(pageN) || pageN < 1 || pageN > 100000 || !Number.isInteger(size) || size < 1 || size > 50) return reply(400, { message: "分页参数不合法" }, cors)
          let result
          try { result = await tools.redeem_history.execute({ account, page: pageN, page_size: size }, ctx) } catch (e) { const m = toolError(e, false); return reply(m.status, m.body, cors) }
          return reply(200, publicHistory(result), cors)
        }
        if (path === "/api/import" || path === "/api/import-session") {
          let session = null
          if (path === "/api/import-session") {
            session = args.session
            if (typeof session === "string") { try { session = JSON.parse(session) } catch { return reply(400, { message: "粘贴内容不是合法 JSON" }, cors) } }
            if (!plain(session)) return reply(400, { message: "请粘贴会话 JSON 对象" }, cors)
          }
          if (pending.has(account)) return reply(409, { message: "该账号正在处理，请等待当前结果" }, cors)
          pending.add(account)
          try {
            let result
            try { result = session ? await importSession(record, session, ctx) : await tools.import_browser_session.execute({ account }, ctx) }
            catch (e) { const m = toolError(e, false); return reply(m.status, m.body, cors) }
            return reply(200, publicImport(result), cors)
          } finally { pending.delete(account) }
        }
        if (path === "/api/redeem") {
          if (args.confirm !== true) return reply(200, { success: false, needConfirm: true, submitted: false, message: "请核对兑换码与目标账号后，点击「确认兑换」。" }, cors)
          if (typeof args.code !== "string" || !args.code.trim() || args.code.trim().length > MAX_CODE) return reply(400, { message: "兑换码必须是 1–256 字符的字符串", submitted: false }, cors)
        }
        if (pending.has(account)) return reply(409, { message: "该账号正在处理，请等待当前结果" }, cors)
        pending.add(account)
        try {
          let result
          try {
            if (path === "/api/claim_daily") result = await tools.claim_daily.execute({ account }, ctx)
            else if (path === "/api/claim_rewards") result = await tools.claim_rewards.execute({ account }, ctx)
            else result = await tools.redeem_code.execute({ account, code: args.code, confirm: true }, ctx)
          } catch (e) { const m = toolError(e, true); return reply(m.status, m.body, cors) }
          const out = publicWrite(result)
          if (out.success) out.host_refresh = notifyRefresh()
          return reply(200, out, cors)
        } finally { pending.delete(account) }
      } finally { active.delete(ctrl) }
    } catch (error) {
      reply(error.status || 500, { message: error.status ? safeText(error.message) : "领取页面服务异常，请重新打开页面" }, cors)
    }
  }
  // Async handler rejections must never become unhandledRejection (host process exit).
  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      try {
        if (!res.destroyed && !res.headersSent) { res.writeHead(500, { ...baseHeaders, "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ message: "领取页面服务异常，请重新打开页面" })) }
        else if (!res.destroyed) res.end()
      } catch { /* socket already gone */ }
    })
  })
  server.on("connection", s => { sockets.add(s); s.once("close", () => sockets.delete(s)) })
  server.requestTimeout = 50_000
  server.headersTimeout = 10_000
  server.keepAliveTimeout = 1000
  let closed = false, owned = false, watcher, inflight, closing
  const interval = Number.isFinite(followerIntervalMs) && followerIntervalMs > 0 ? Math.min(2_147_483_647, Math.max(1, followerIntervalMs)) : 1000
  const matches = r => r?.service === MARKER && r?.version === version && r?.storeIdentity === storeIdentity
  const probe = () => fetch("http://127.0.0.1:" + requestedPort + "/health", { signal: AbortSignal.timeout(2000) }).then(x => x.json()).catch(() => null)
  const listen = () => new Promise((resolvePromise, reject) => {
    const cleanup = () => { server.off("error", failed); server.off("listening", listening) }
    const failed = error => { cleanup(); reject(error) }
    const listening = () => {
      cleanup()
      // Only a successful bind grants ownership; a matching health response never does.
      owned = true
      server.unref()
      resolvePromise()
    }
    server.once("error", failed)
    try { server.listen(requestedPort, "127.0.0.1", listening) } catch (error) { failed(error) }
  })
  const close = () => {
    if (closing) return closing
    closed = true
    clearTimeout(watcher)
    closing = (async () => {
      // A pending listen can succeed after close starts: drain it first.
      await inflight
      for (const ctrl of active) ctrl.abort()
      active.clear()
      // Requests stuck mid-body never reached the abort set: drop them now.
      for (const req of waitingBody) req.destroy()
      waitingBody.clear()
      if (owned) await new Promise(resolvePromise => {
        // Give aborted work a brief grace to settle, then force-close any socket
        // still holding the listener open (partial headers/body, ignored abort).
        const grace = setTimeout(() => { for (const s of sockets) s.destroy() }, 200)
        grace.unref()
        server.once("close", () => clearTimeout(grace))
        server.close(resolvePromise)
        server.closeIdleConnections?.()
      })
      owned = false
    })()
    return closing
  }
  const watch = () => {
    if (closed || owned) return
    watcher = setTimeout(() => {
      if (closed || owned) return
      inflight = (async () => {
        try { await listen() }
        catch (error) {
          if (error.code !== "EADDRINUSE" || closed) return
          const current = await probe()
          // Unreadable/disappearing peer is inconclusive: retry bind, never infer ownership.
          // A positively identified different service/version/store ends this follower.
          if (!closed && (current === null || matches(current))) watch()
        }
      })()
    }, interval)
    watcher.unref()
  }
  let reused = false
  try { await listen() }
  catch (error) {
    if (error.code !== "EADDRINUSE") throw error
    if (!matches(await probe())) throw new Error("OpenMinds 领取端口 " + requestedPort + " 已被其他服务或版本占用，请配置 uiPort")
    reused = true
    watch()
  }
  const actualPort = reused ? requestedPort : server.address().port
  return { url: "http://localhost:" + actualPort + "/", port: actualPort, reused, get owned() { return owned }, close }
}