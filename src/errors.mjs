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

export function codeOf(body) {
  if (!body || typeof body !== "object") return ""
  const candidates = [body.code, body.error?.code, body.error?.type, body.type, body.reason]
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim()
    if (typeof c === "number" && Number.isFinite(c)) return String(c)
  }
  return ""
}

export function messageOf(body) {
  if (!body || typeof body !== "object") return ""
  const candidates = [body.message, body.error?.message, body.msg, body.error_description, body.detail]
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
export function isErrorEnvelope(body) {
  if (!body || typeof body !== "object") return false
  if (Array.isArray(body)) return false
  if (body.type === "error" && body.error) return true
  if (body.error && typeof body.error === "object" && (body.error.message || body.error.code)) return true
  const code = codeOf(body)
  if (!code) return false
  if (/^(ok|success|0|200)$/i.test(code)) return false
  // 有 code 且没有模型正常字段 → 当错误
  return !("content" in body) && !("choices" in body) && !("output" in body) && !("data" in body)
}

/**
 * 把上游（任意形状）错误归一成 {status, code, message, signIn}
 * @param {number} status HTTP 状态
 * @param {any} body 已解析的响应体（可为空）
 */
export function normalizeVendorError(status, body) {
  const code = codeOf(body) || `http_${status}`
  const vendorMessage = messageOf(body)
  const lower = code.toLowerCase()

  if (status === 401 || isAuthCode(code)) {
    return { status: 401, code: "sign_in_expired", signIn: "expired", message: vendorMessage || "OpenMinds 密钥无效或已失效，请重新登录" }
  }
  if (MODEL_CODES.some((re) => re.test(lower))) {
    return { status: 404, code: "model_unavailable", message: vendorMessage || `模型不可用（${code}）` }
  }
  if (lower === "stream_required") {
    // 站点只吃流式。插件已强制 stream:true，走到这里说明形态被上游改写，按请求错误报出来便于定位。
    return { status: 400, code: "stream_required", message: vendorMessage || "上游要求流式请求" }
  }
  if (lower === "unsupported_endpoint") {
    return { status: 404, code: "unsupported_endpoint", message: vendorMessage || "该站点不支持此端点" }
  }
  if (status === 402) {
    return { status: 402, code: "insufficient_balance", message: vendorMessage || "余额不足" }
  }
  if (status === 403) {
    // 分组/白名单/风控：账号本身没坏，别标 expired（否则整账号下线）
    return { status: 403, code: lower === `http_403` ? "forbidden" : code, message: vendorMessage || "无权访问该资源（分组或白名单限制）" }
  }
  if (status === 404) {
    return { status: 404, code: "model_unavailable", message: vendorMessage || "模型不存在" }
  }
  if (status === 429) {
    return { status: 429, code: "rate_limited", message: vendorMessage || "请求过于频繁或额度受限" }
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
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  })
}

export function fromApiError(err) {
  const status = Number.isFinite(err?.status) ? err.status : 502
  const headers = {}
  if (err?.signIn === "expired") headers["x-magpie-sign-in"] = "expired"
  if (err?.signIn === "kept") headers["x-magpie-sign-in"] = "kept"
  if (err?.retryAfter) headers["retry-after"] = String(err.retryAfter)
  return errorResponse(status, err?.code ?? "upstream_error", err?.message ?? "上游错误", headers)
}

/**
 * 有界读取响应体：错误诊断要读，但绝不无限读（X1 教训）。
 * 超过 maxBytes 或超时即截断/中止，返回已读文本。
 */
export async function readTextBounded(res, { maxBytes = 64 * 1024, timeoutMs = 5000 } = {}) {
  if (!res || typeof res.text !== "function") return ""
  let timer
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => resolve(""), timeoutMs)
  })
  try {
    const text = await Promise.race([res.text().catch(() => ""), guard])
    if (typeof text !== "string") return ""
    return text.length > maxBytes ? text.slice(0, maxBytes) : text
  } finally {
    clearTimeout(timer)
  }
}

export function parseJsonSafe(text) {
  if (typeof text !== "string" || !text.trim()) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
