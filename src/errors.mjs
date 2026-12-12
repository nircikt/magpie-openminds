// 错误归一：把站点两种错误信封统一成 Anthropic 形错误响应 + magpie 能分类的状态码
//
// 站点实测（2026-12-13）：
//   · 网关级：{"code":"INVALID_API_KEY","message":"Invalid API key"}（code 是字符串）
//   · 网关级：{"code":"API_KEY_REQUIRED","message":"API key is required ..."}
//   · 站点校验：{"error":{"code":"stream_required","message":"本站只支持流式请求...","type":"invalid_request_error"}}
//   · 端点级： {"error":{"message":"本站只支持 Responses 接口...","type":"invalid_request_error","code":"unsupported_endpoint"}}
//   · 上游原样：{"type":"error","error":{"type":"rate_limit_error","message":"..."}}
//
// 分类铁律（skill §1 铁律 7）：401 才会让宿主标记整账号；模型级问题必须 403/404；
// 网络/5xx 一律 503（宿主退避重试），绝不把上游抖动写成 200 正文。

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message ?? code)
    this.name = "ApiError"
    this.status = status
    this.code = code
    Object.assign(this, extra)
  }
}

// Anthropic 错误 type 词表，避免宿主把我们的错误体当正文
const ANTHROPIC_TYPE = {
  400: "invalid_request_error",
  401: "authentication_error",
  402: "billing_error",
  403: "permission_error",
  404: "not_found_error",
  408: "timeout_error",
  413: "request_too_large",
  429: "rate_limit_error",
  500: "api_error",
  502: "api_error",
  503: "overloaded_error",
  504: "timeout_error",
}

// 账号级认证失败（大小写不敏感；站点两处大小写不一致是常态，AC4 教训）
const AUTH_CODES = new Set([
  "invalid_api_key",
  "api_key_required",
  "unauthorized",
  "auth_unauthorized",
  "invalid_token",
  "authentication_error",
  "token_expired",
  "api_key_disabled",
  "api_key_expired",
  "api_key_deleted",
])

const MODEL_CODES = [
  /^model_not_found$/,
  /^model_unavailable$/,
  /^unsupported_model$/,
  /^model_not_allowed$/,
  /^model_not_supported$/,
]

// body.type 只有长得像错误类型时才能当业务码：{type:"message",content:[]} 这种成功体
// 会被误判成错误信封（code="message"），必须排除。
const ERROR_TYPE_RE = /^(?:error|.+_error)$/i

export function codeOf(body) {
  if (!body || typeof body !== "object") return ""
  const candidates = [
    body.code,
    body.error?.code,
    body.error?.type,
    typeof body.type === "string" && ERROR_TYPE_RE.test(body.type) ? body.type : undefined,
    body.reason,
  ]
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim()
    if (typeof c === "number" && Number.isFinite(c)) return String(c)
  }
  return ""
}

export function messageOf(body) {
  if (!body || typeof body !== "object") return ""
  const candidates = [body.message, body.error?.message, typeof body.error === "string" ? body.error : undefined, body.msg, body.error_description, body.detail]
  for (const m of candidates) {
    if (typeof m === "string" && m.trim()) return m.trim()
    if (m && typeof m === "object" && typeof m.message === "string" && m.message.trim()) return m.message.trim()
  }
  return ""
}

export function isAuthCode(code) {
  const c = String(code ?? "").trim().toLowerCase()
  if (!c) return false
  if (AUTH_CODES.has(c)) return true
  // 兜底：明确指向密钥本身失效的写法；不用裸 token/expired 这种误伤面太大的词。
  // 两个方向都要认：required_api_key（修饰词在前）与 api_key_required（名词在前）。
  return /(^|[_\s-])(invalid|missing|required|disabled|revoked)[_\s-]?(api[_\s-]?key|token|auth)/.test(c)
    || /(^|[_\s-])(api[_\s-]?key|token|auth)[_\s-]?(invalid|missing|required|disabled|revoked)/.test(c)
}

// 200 但 body 是错误信封（new-api 栈常见）——必须归一，不能当正文
function retryAfterOf(body) {
  if (!body || typeof body !== "object") return undefined
  const raw = body.retry_after ?? body.retryAfter ?? body.error?.retry_after ?? body.error?.retryAfter
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, Math.floor(raw))
  if (typeof raw === "string" && raw.trim() && Number.isFinite(Number(raw))) return Math.max(0, Math.floor(Number(raw)))
  return undefined
}

export function isErrorEnvelope(body) {
  if (!body || typeof body !== "object") return false
  if (Array.isArray(body)) return false
  const code = codeOf(body)
  const authLike = isAuthCode(code) || /^(rate_limit|rate_limited|insufficient_balance|billing|permission|forbidden)/i.test(code)
  const numericHttp = Number.isInteger(body.code) && body.code >= 400 && body.code <= 599
  if (authLike || (numericHttp && (body.message || body.error)) || body.type === "error" || body.success === false
    || (typeof body.error === "string" && body.error.trim())
    || (body.error && typeof body.error === "object" && (body.error.message || body.error.code))) return true
  if (!code || /^(ok|success|0|200)$/i.test(code)) return false
  // 空 choices 不给豁免：空数组 + 错误码是典型 200 错误信封（AC9）
  const meaningful = ("content" in body && body.content != null && (!Array.isArray(body.content) || body.content.length > 0))
    || ("choices" in body && Array.isArray(body.choices) && body.choices.length > 0)
    || ("output" in body && body.output != null && (!Array.isArray(body.output) || body.output.length > 0))
    || ("data" in body && body.data != null && (!Array.isArray(body.data) || body.data.length > 0))
  return !meaningful
}

/**
 * 把上游（任意形状）错误归一成 {status, code, message, signIn}
 * @param {number} status HTTP 状态
 * @param {any} body 已解析的响应体（可为空）
 */
export function normalizeVendorError(status, body) {
  let code = codeOf(body) || `http_${status}`
  const vendorMessage = messageOf(body)
  // new-api 的 200 错误信封可能把 HTTP 状态放在数字 code；只有 4xx/5xx 且带错误内容才升格。
  if (status >= 200 && status < 300 && Number.isInteger(body?.code) && body.code >= 400 && body.code <= 599 && (vendorMessage || body.error)) {
    status = body.code
    code = `http_${status}`
  }
  const lower = code.toLowerCase()

  if (status === 401 || isAuthCode(code)) {
    // 401 也优先看显式业务码：只有「模型级/白名单限制」这类明确码/文案才降级为 403，
    // 不能把 authentication_error 这种标准认证错误当作 kept，否则死 key 永远不提示重登。
    const modelOnly = /^(model_not_found|model_unavailable|unsupported_model|model_not_allowed|model_not_supported|permission_error|forbidden)$/i.test(lower)
      || /not available for this group/i.test(vendorMessage)
    if (status === 401 && !isAuthCode(code) && !/^http_401$/i.test(lower) && modelOnly) {
      return { status: 403, code: "forbidden", message: vendorMessage || "无权访问该资源", signIn: "kept" }
    }
    return { status: 401, code: "sign_in_expired", signIn: "expired", message: vendorMessage || "OpenMinds 密钥无效或已失效，请重新登录" }
  }
  if (MODEL_CODES.some((re) => re.test(lower)) || /not available for this group/i.test(vendorMessage)) {
    return { status: 404, code: "model_unavailable", message: vendorMessage || `模型不可用（${code}）`, signIn: "kept" }
  }
  if (lower === "stream_required") {
    // 站点准入检查只吃流式；插件已强制 stream:true，走到这里说明形态被上游改写。
    return { status: 400, code: "stream_required", message: vendorMessage || "上游要求流式请求" }
  }
  // 200/SSE 带内错误码表：码优先于 HTTP，避免 200 错误信封被打成 502（限流不换号）。
  if (/^(rate_limit|rate_limited|rate_limit_error|rate_limited_error)/i.test(lower)) {
    return { status: 429, code: "rate_limited", message: vendorMessage || "请求过于频繁或额度受限", retryAfter: retryAfterOf(body) }
  }
  if (/^(overloaded|overloaded_error|server_overloaded)/i.test(lower)) {
    return { status: 503, code: "upstream_unavailable", message: vendorMessage || "上游过载，请稍后再试", signIn: "kept" }
  }
  if (/^(insufficient_balance|billing|billing_error|credit_balance)/i.test(lower)) {
    return { status: 402, code: "insufficient_balance", message: vendorMessage || "余额不足", signIn: "kept" }
  }
  // 站点强制流式：首字节之后的一切错误只能走带内帧，所以这几类标准 Anthropic 错误类型
  // 必须在码表里归一，不能一律落 502（否则上下文超长/参数非法/分组权限全被当上游故障重试）。
  if (/^(invalid_request_error|invalid_parameter|bad_request)$/i.test(lower)) {
    return { status: 400, code: "invalid_request_error", message: vendorMessage || "请求参数不被接受" }
  }
  if (/^(permission_error|forbidden_error)$/i.test(lower)) {
    return { status: 403, code: "permission_error", message: vendorMessage || "无权访问该资源（分组或白名单限制）", signIn: "kept" }
  }
  if (/^(not_found_error|not_found)$/i.test(lower)) {
    return { status: 404, code: "model_unavailable", message: vendorMessage || "模型或资源不存在", signIn: "kept" }
  }
  if (lower === "unsupported_endpoint") {
    return { status: 404, code: "unsupported_endpoint", message: vendorMessage || "该站点不支持此端点", signIn: "kept" }
  }
  if (status === 402) {
    return { status: 402, code: "insufficient_balance", message: vendorMessage || "余额不足" }
  }
  if (status === 403) {
    // 分组/白名单/端点未开放：账号本身没坏，别标 expired（否则整账号下线）
    return { status: 403, code: lower === `http_403` ? "forbidden" : code, message: vendorMessage || "无权访问该资源（分组或白名单限制）", signIn: "kept" }
  }
  if (status === 404) {
    return { status: 404, code: "model_unavailable", message: vendorMessage || "模型不存在" }
  }
  if (status === 429) {
    const retry = retryAfterOf(body)
    return { status: 429, code: "rate_limited", message: vendorMessage || "请求过于频繁或额度受限", retryAfter: retry }
  }
  if (status === 408 || status === 504) {
    return { status: 504, code: "timeout", message: vendorMessage || "上游超时" }
  }
  if (status >= 500) {
    return { status: 503, code: "upstream_unavailable", message: vendorMessage || `上游 ${status}` }
  }
  return { status: status >= 400 ? status : 502, code: lower === `http_${status}` ? "upstream_error" : code, message: vendorMessage || `上游错误 ${status}` }
}

// 错误响应：Anthropic 形状 + 让宿主可分类的状态码
export function errorResponse(status, code, message, headers = {}) {
  const body = {
    type: "error",
    error: {
      type: ANTHROPIC_TYPE[status] ?? "api_error",
      message: message ?? code,
      code,
    },
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: repackHeaders({ "content-type": "application/json; charset=utf-8", ...headers }),
  })
}

export function fromApiError(err) {
  const status = Number.isFinite(err?.status) ? err.status : 502
  const headers = {}
  if (err?.signIn === "expired") headers["x-magpie-sign-in"] = "expired"
  if (err?.signIn === "kept") headers["x-magpie-sign-in"] = "kept"
  if (Number.isFinite(err?.retryAfter) && err.retryAfter >= 0) headers["retry-after"] = String(err.retryAfter)
  return errorResponse(status, err?.code ?? "upstream_error", err?.message ?? "上游错误", headers)
}

// 超时旋钮：空串/undefined/null 回落默认，0=禁用，上夹 2^31-1（AG6/X4）。
export function numOption(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback
  if (typeof value !== "number" && typeof value !== "string") return fallback
  if (typeof value === "string" && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  if (n <= 0) return 0
  return Math.min(Math.floor(n), 2 ** 31 - 1)
}

/**
 * 有界读取响应体：错误诊断要读，但绝不无限读。
 * reader 直读 + 总时限 + 单块空闲上限 + maxBytes 真上限；超时/超限一律 cancel，
 * 返回已经读到的 prefix（让上游 code/message 不丢），不留挂死连接。
 */
export async function readTextBounded(res, { maxBytes = 64 * 1024, timeoutMs = 5000, idleMs = 2000, signal } = {}) {
  if (!res || typeof res.text !== "function") return ""
  const cancelErr = () => (signal?.reason instanceof Error ? signal.reason : new DOMException("aborted", "AbortError"))
  const cancelBody = (reason = cancelErr()) => { try { void res.body?.cancel?.(reason)?.catch?.(() => {}) } catch { /* ignore */ } }
  const bounded = (text) => typeof text === "string" ? text.slice(0, Math.max(0, maxBytes)) : ""
  if (signal?.aborted) { cancelBody(); throw cancelErr() }
  if (!res.body || typeof res.body.getReader !== "function") {
    let timer
    let onAbort
    const guard = new Promise((resolve) => { timer = setTimeout(() => { cancelBody(new Error("readTextBounded timeout")); resolve("") }, timeoutMs) })
    const abortP = signal ? new Promise((_, reject) => {
      onAbort = () => { cancelBody(); reject(cancelErr()) }
      signal.addEventListener("abort", onAbort, { once: true })
    }) : null
    try {
      return bounded(await Promise.race([res.text().catch(() => ""), guard, ...(abortP ? [abortP] : [])]))
    } finally {
      clearTimeout(timer)
      if (onAbort) signal.removeEventListener("abort", onAbort)
    }
  }
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  const pieces = []
  let size = 0
  let done = false
  let timeoutTimer
  let idleTimer
  let onAbort
  const stop = (reason) => { void reader.cancel(reason).catch(() => {}) }
  const armIdle = (reject) => {
    clearTimeout(idleTimer)
    if (Number.isFinite(idleMs) && idleMs > 0) idleTimer = setTimeout(() => {
      const err = new Error("readTextBounded idle timeout")
      stop(err)
      reject(err)
    }, idleMs)
  }
  const deadline = new Promise((resolve) => {
    timeoutTimer = setTimeout(() => {
      if (!done) { stop(new Error("readTextBounded timeout")); resolve("__timeout__") }
    }, timeoutMs)
  })
  const abortP = signal ? new Promise((resolve) => {
    onAbort = () => { stop(cancelErr()); resolve("__abort__") }
    signal.addEventListener("abort", onAbort, { once: true })
  }) : null
  try {
    for (;;) {
      let r
      const idleP = new Promise((_, reject) => armIdle(reject))
      try {
        r = await Promise.race([reader.read(), deadline, idleP, ...(abortP ? [abortP] : [])])
      } catch (err) {
        if (signal?.aborted) throw err
        break
      } finally { clearTimeout(idleTimer) }
      if (r === "__abort__" || signal?.aborted) throw cancelErr()
      if (r === "__timeout__" || !r || r.done) break
      const chunk = r.value
      size += chunk?.byteLength ?? 0
      pieces.push(dec.decode(chunk, { stream: true }))
      if (size >= maxBytes) { stop(new Error("readTextBounded too large")); break }
    }
    return bounded(pieces.join("") + dec.decode())
  } finally {
    done = true
    clearTimeout(timeoutTimer)
    clearTimeout(idleTimer)
    if (onAbort) signal.removeEventListener("abort", onAbort)
    try { reader.releaseLock?.() } catch { /* cancelled stream */ }
  }
}

// 重建 Response 时删掉所有压缩/长度头，否则下游会把明文按 gzip 解或按旧 content-length 截断。
export function repackHeaders(source) {
  const h = new Headers(source ?? {})
  h.delete("content-length")
  h.delete("content-encoding")
  h.delete("transfer-encoding")
  h.set("cache-control", "no-store")
  return h
}

export function parseJsonSafe(text) {
  if (typeof text !== "string" || !text.trim()) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
