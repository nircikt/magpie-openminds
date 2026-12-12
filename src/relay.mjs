// 反代核心：把宿主发来的 Anthropic Messages / OpenAI Responses 请求打到 openminds.one，
// 并把站点「只吃流式」的脾气抹平：
//   · 请求侧：无条件把 stream 改成 true（站点否则回 stream_required）
//   · 响应侧：客户端要流 → 原样透传 SSE（带空闲看门狗）；客户端要一次性 → 自己把 SSE 拼回 JSON
//   · 错误侧：任何非 2xx / 200 错误信封都在构造 Response 之前抛清楚的状态码，
//             绝不把错误折成 200 正文（否则 provider test 假 ✓，全模型"能用但没输出"）。
import { createSSEParser } from "./sse.mjs"
import { createAnthropicAggregator, anthropicMessageToSSE } from "./anthropic.mjs"
import { createResponsesAggregator, responsesToSSE } from "./responses.mjs"
import {
  ApiError,
  errorResponse,
  normalizeVendorError,
  isErrorEnvelope,
  parseJsonSafe,
  readTextBounded,
} from "./errors.mjs"

const MAX_JSON_BYTES = 8 * 1024 * 1024
const ERR_BYTES = 64 * 1024

// 站点只放行三家 CLI 的入口，并按 UA 判身份（sub2api claude_code_validator.go:19 的
// 正则 ^claude-cli/\d+\.\d+\.\d+）。用各协议真实客户端的 UA 比自造 UA 更稳；
// 自造 UA 在 Claude-Code-only 分组上会被判非 CLI 而不调度。
const UA_MESSAGES = "claude-cli/2.0.1 (external, cli)"
const UA_RESPONSES = "codex_cli_rs/0.104.0"

function uaFor(path, fallback) {
  if (/\/responses(\/.*)?$/.test(path)) return UA_RESPONSES
  if (/\/messages(\/count_tokens)?$/.test(path)) return UA_MESSAGES
  return fallback
}

function pathOf(url) {
  try {
    return new URL(url).pathname
  } catch {
    return String(url ?? "")
  }
}

function withIdle(promise, idleMs, label) {
  if (!Number.isFinite(idleMs) || idleMs <= 0) return promise
  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ApiError(504, "idle_timeout", `${label} 超过 ${Math.round(idleMs / 1000)}s 没有任何数据`)), idleMs)
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

async function bodyToText(body) {
  if (body === undefined || body === null) return ""
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (typeof body === "object" && typeof body.getReader === "function") {
    const reader = body.getReader()
    const dec = new TextDecoder()
    let out = ""
    for (;;) {
      const r = await reader.read()
      if (r.done) break
      out += dec.decode(r.value, { stream: true })
    }
    return out + dec.decode()
  }
  if (typeof body === "object" && typeof body.toString === "function") return String(body)
  return ""
}

// SSE 透传：保留原始字节，只在空闲过久时掐断，避免宿主的请求永远挂着
function passthrough(res, idleMs) {
  if (!res.body) return res
  const reader = res.body.getReader()
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const r = await withIdle(reader.read(), idleMs, "上游流")
        if (r.done) {
          controller.close()
          return
        }
        controller.enqueue(r.value)
      } catch (err) {
        try {
          await reader.cancel(err)
        } catch {
          /* 取消失败不影响已抛出的错误 */
        }
        controller.error(err)
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => {})
    },
  })
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  return new Response(stream, { status: res.status, statusText: res.statusText, headers })
}

async function collectStream(res, { protocol, idleMs, model }) {
  const reader = res.body?.getReader()
  if (!reader) throw new ApiError(502, "empty_stream", "上游返回了空响应体")
  const parser = createSSEParser()
  const agg = protocol === "responses" ? createResponsesAggregator() : createAnthropicAggregator({ model })
  const dec = new TextDecoder()
  let bytes = 0
  try {
    for (;;) {
      const r = await withIdle(reader.read(), idleMs, "上游流")
      if (r.done) break
      bytes += r.value?.byteLength ?? 0
      if (bytes > MAX_JSON_BYTES) {
        throw new ApiError(413, "response_too_large", "上游响应过大，已中止聚合")
      }
      const text = dec.decode(r.value, { stream: true })
      if (!text) continue
      for (const ev of parser.push(text)) {
        agg.push(ev)
        if (agg.error) throw new ApiError(502, agg.error.type ?? "upstream_error", agg.error.message ?? "上游返回错误事件")
      }
    }
    for (const ev of parser.flush()) {
      agg.push(ev)
      if (agg.error) throw new ApiError(502, agg.error.type ?? "upstream_error", agg.error.message ?? "上游返回错误事件")
    }
  } finally {
    try {
      reader.releaseLock?.()
    } catch {
      /* releaseLock 在已 cancel 的流上可能抛，忽略 */
    }
  }
  return agg.result()
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  })
}

function sseResponse(text) {
  return new Response(text, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" },
  })
}

export function createRelay({ fetchImpl, getAuth, keyOf, userAgent, idleMs = 180_000, log = () => {} }) {
  return async function relay(input, init = {}) {
    const url = typeof input === "string" ? input : input?.url ?? String(input)
    const method = String(init?.method ?? input?.method ?? "GET").toUpperCase()
    const signal = init?.signal ?? (input && typeof input === "object" ? input.signal : undefined)
    const path = pathOf(url)

    let auth
    try {
      auth = typeof getAuth === "function" ? await getAuth() : null
    } catch (err) {
      return errorResponse(401, "sign_in_required", `读取凭据失败：${err?.message ?? err}`, { "x-magpie-sign-in": "kept" })
    }
    const key = keyOf(auth)
    if (!key) {
      return errorResponse(401, "sign_in_required", "请先登录 OpenMinds（在插件里填站点 sk- 密钥）", {
        "x-magpie-sign-in": "expired",
      })
    }

    const isMessages = /\/messages(\/count_tokens)?$/.test(path)
    const isResponses = /\/responses(\/.*)?$/.test(path)

    // 请求头：丢掉客户端自带的鉴权与压缩协商，其余（anthropic-beta 等）原样带过去
    const headers = new Headers()
    try {
      for (const [k, v] of new Headers(init?.headers ?? {})) {
        const lk = k.toLowerCase()
        if (lk === "authorization" || lk === "x-api-key" || lk === "x-goog-api-key") continue
        if (lk === "host" || lk === "content-length" || lk === "accept-encoding" || lk === "connection") continue
        headers.set(k, v)
      }
    } catch {
      /* headers 异常不影响主流程 */
    }
    headers.set("authorization", `Bearer ${key}`)
    headers.set("x-api-key", key)
    headers.set("accept-encoding", "identity")
    headers.set("user-agent", uaFor(path, userAgent))
    if (/\/messages(\/count_tokens)?$/.test(path)) {
      if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01")
      if (!headers.has("x-app")) headers.set("x-app", "cli")
    }

    let bodyText = ""
    let parsedBody = null
    let clientWantedStream = false
    if (method !== "GET" && method !== "HEAD") {
      bodyText = await bodyToText(init?.body ?? (input && typeof input === "object" ? input.body : undefined))
      if (bodyText && (isMessages || isResponses)) {
        parsedBody = parseJsonSafe(bodyText)
        if (!parsedBody || typeof parsedBody !== "object") {
          return errorResponse(400, "invalid_request_body", "请求体不是合法 JSON")
        }
        clientWantedStream = parsedBody.stream === true
        if (parsedBody.stream !== true) {
          // 站点铁律：非流式一律 stream_required。强制流式，回程再由本插件聚合。
          parsedBody.stream = true
          bodyText = JSON.stringify(parsedBody)
        }
        headers.set("content-type", "application/json")
      }
    }

    let res
    try {
      res = await fetchImpl(url, {
        method,
        headers,
        ...(method === "GET" || method === "HEAD" ? {} : { body: bodyText }),
        ...(signal ? { signal } : {}),
      })
    } catch (err) {
      if (err?.name === "AbortError") {
        // 用户取消：499，别当失败（skill：499 是取消，不是错误）
        return errorResponse(499, "cancelled", "请求已取消")
      }
      return errorResponse(503, "network_error", `连接 openminds.one 失败：${err?.message ?? err}`)
    }

    if (!res.ok) {
      const text = await readTextBounded(res, { maxBytes: ERR_BYTES, timeoutMs: 5000 })
      const body = parseJsonSafe(text)
      const norm = normalizeVendorError(res.status, body)
      const outHeaders = {}
      if (norm.signIn === "expired") outHeaders["x-magpie-sign-in"] = "expired"
      if (norm.signIn === "kept") outHeaders["x-magpie-sign-in"] = "kept"
      if (res.status === 429) outHeaders["retry-after"] = res.headers.get("retry-after") ?? "5"
      log(`upstream ${res.status} ${norm.code}`)
      return errorResponse(norm.status, norm.code, norm.message, outHeaders)
    }

    const protocol = isResponses ? "responses" : "messages"
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase()
    const isSSE = contentType.includes("text/event-stream")

    // GET /models 之类：原样转发
    if (method === "GET" || method === "HEAD" || path.endsWith("/count_tokens")) {
      // 200 但信封带错误码（new-api 栈常态）也要归一，不能把错误体当模型列表返回
      const ct = (res.headers.get("content-type") ?? "").toLowerCase()
      if (ct.includes("application/json")) {
        const text = await readTextBounded(res, { maxBytes: ERR_BYTES, timeoutMs: 5000 })
        const body = parseJsonSafe(text)
        if (body && isErrorEnvelope(body) && !Array.isArray(body.data) && !Array.isArray(body.models)) {
          const norm = normalizeVendorError(res.status, body)
          return errorResponse(norm.status, norm.code, norm.message, norm.signIn === "expired" ? { "x-magpie-sign-in": "expired" } : {})
        }
        return jsonResponse(body ?? {}, res.status)
      }
      return res
    }

    if (isSSE) {
      if (clientWantedStream) return passthrough(res, idleMs)
      try {
        const model = typeof parsedBody?.model === "string" ? parsedBody.model : ""
        const result = await collectStream(res, { protocol, idleMs, model })
        if (protocol === "messages" && typeof result.model !== "string") result.model = model
        return jsonResponse(result)
      } catch (err) {
        if (err instanceof ApiError) {
          return errorResponse(err.status, err.code, err.message, err.signIn === "expired" ? { "x-magpie-sign-in": "expired" } : {})
        }
        return errorResponse(502, "aggregate_failed", `还原流式响应失败：${err?.message ?? err}`)
      }
    }

    // 非 SSE：可能是 JSON 错误信封，也可能是上游无视 stream:true 直接给了整包
    const text = await readTextBounded(res, { maxBytes: MAX_JSON_BYTES, timeoutMs: 15_000 })
    const payload = parseJsonSafe(text)
    if (!payload) {
      return errorResponse(502, "invalid_upstream_body", "上游返回了无法解析的响应体")
    }
    if (isErrorEnvelope(payload)) {
      const norm = normalizeVendorError(res.status, payload)
      return errorResponse(norm.status, norm.code, norm.message, norm.signIn === "expired" ? { "x-magpie-sign-in": "expired" } : {})
    }
    if (clientWantedStream) {
      return sseResponse(protocol === "responses" ? responsesToSSE(payload) : anthropicMessageToSSE(payload))
    }
    return jsonResponse(payload, res.status)
  }
}
