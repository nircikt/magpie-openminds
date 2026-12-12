// 反代核心：把宿主发来的 Anthropic Messages / OpenAI Responses 请求打到 openminds.one，
// 并把站点「只吃流式」的脾气抹平：
//   · 请求侧：无条件把 stream 改成 true（站点否则回 stream_required）
//   · 响应侧：客户端要流 → 原样透传 SSE（带空闲看门狗）；客户端要一次性 → 自己把 SSE 拼回 JSON
//   · 错误侧：任何非 2xx / 200 错误信封都在构造 Response 之前抛清楚的状态码，
//             绝不把错误折成 200 正文（否则 provider test 假 ✓，全模型"能用但没输出"）。
import { createSSEParser, isKeepalive, errorFromEvent, statusFromEvent } from "./sse.mjs"
import { createAnthropicAggregator, anthropicMessageToSSE } from "./anthropic.mjs"
import { createResponsesAggregator, responsesToSSE } from "./responses.mjs"
import {
  ApiError,
  errorResponse,
  normalizeVendorError,
  isErrorEnvelope,
  parseJsonSafe,
  readTextBounded,
  numOption,
  repackHeaders,
} from "./errors.mjs"

const MAX_JSON_BYTES = 4 * 1024 * 1024
const ERR_BYTES = 64 * 1024
const MAX_BODY_BYTES = 16 * 1024 * 1024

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
  let p
  try {
    p = new URL(url).pathname
  } catch {
    p = String(url ?? "")
  }
  return p.replace(/^\/v1(?=\/|$)/, "").replace(/\/+$/, "") || "/"
}

// UTF-8 字节数：Buffer 走零拷贝路径；拿不到 Buffer 的环境退回 TextEncoder。
function utf8Bytes(text) {
  if (typeof Buffer !== "undefined" && typeof Buffer.byteLength === "function") return Buffer.byteLength(text, "utf8")
  return new TextEncoder().encode(text).byteLength
}

function withIdle(promise, idleMs, label) {
  if (!Number.isFinite(idleMs) || idleMs <= 0) return promise

  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ApiError(504, "idle_timeout", `${label} 超过 ${Math.round(idleMs / 1000)}s 没有任何数据`)), idleMs)
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

async function bodyToText(body, signal) {
  if (signal?.aborted) throw new ApiError(499, "cancelled", "请求已取消")
  if (body === undefined || body === null) return ""
  if (typeof body === "string") {
    // 字符串是最常见形态：必须在这里就拦，否则超限请求会整包上送（浪费上游配额与本机内存）。
    // 注意按 UTF-8 字节算（Buffer.byteLength 不复制），char 长度在非 ASCII 下会低估 1~3 倍。
    if (utf8Bytes(body) > MAX_BODY_BYTES) throw new ApiError(413, "request_too_large", "请求体过大")
    return body
  }
  if (body instanceof Uint8Array) {
    if (body.byteLength > MAX_BODY_BYTES) throw new ApiError(413, "request_too_large", "请求体过大")
    return new TextDecoder().decode(body)
  }
  if (typeof body === "object" && typeof body.getReader === "function") {
    const reader = body.getReader()
    const dec = new TextDecoder()
    let out = ""
    let size = 0
    let onAbort
    const abortP = signal ? new Promise((_, reject) => {
      onAbort = () => reject(new ApiError(499, "cancelled", "请求已取消"))
      signal.addEventListener("abort", onAbort, { once: true })
    }) : null
    try {
      for (;;) {
        const r = abortP ? await Promise.race([reader.read(), abortP]) : await reader.read()
        if (r.done) break
        size += r.value?.byteLength ?? 0
        if (size > MAX_BODY_BYTES) {
          void reader.cancel(new Error("request body too large")).catch(() => {})
          throw new ApiError(413, "request_too_large", "请求体过大")
        }
        out += dec.decode(r.value, { stream: true })
      }
      return out + dec.decode()
    } catch (err) {
      void reader.cancel(err).catch(() => {})
      throw err
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort)
      try { reader.releaseLock() } catch { /* cancelled stream */ }
    }
  }
  if (typeof body === "object" && typeof body.toString === "function") return String(body)
  return ""
}

// SSE 透传：保留原始字节，只在空闲过久时掐断，避免宿主的请求永远挂着
function passthrough(res, idleMs, signal) {
  if (!res.body) return res
  const reader = res.body.getReader()
  let onAbort
  const abortP = signal ? new Promise((_, reject) => {
    onAbort = () => reject(new ApiError(499, "cancelled", "请求已取消"))
    signal.addEventListener("abort", onAbort, { once: true })
  }) : null
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        if (signal?.aborted) throw new ApiError(499, "cancelled", "请求已取消")
        const r = await withIdle(abortP ? Promise.race([reader.read(), abortP]) : reader.read(), idleMs, "上游流")
        if (signal?.aborted) throw new ApiError(499, "cancelled", "请求已取消")
        if (r.done) {
          if (onAbort) signal.removeEventListener("abort", onAbort)
          controller.close()
          return
        }
        controller.enqueue(r.value)
      } catch (err) {
        if (onAbort) signal.removeEventListener("abort", onAbort)
        try {
          await reader.cancel(err)
        } catch {
          /* 取消失败不影响已抛出的错误 */
        }
        controller.error(err)
      }
    },
    cancel(reason) {
      if (onAbort) signal.removeEventListener("abort", onAbort)
      return reader.cancel(reason).catch(() => {})
    },
  })
  const headers = repackHeaders(res.headers)
  return new Response(stream, { status: res.status, statusText: res.statusText, headers })
}

async function collectStream(res, { protocol, idleMs, model, signal, log = () => {} }) {
  const reader = res.body?.getReader()
  if (!reader) throw new ApiError(502, "empty_stream", "上游返回了空响应体")
  const parser = createSSEParser()
  const agg = protocol === "responses" ? createResponsesAggregator() : createAnthropicAggregator({ model })
  const dec = new TextDecoder()
  let onAbort
  const abortP = signal ? new Promise((_, reject) => {
    onAbort = () => reject(new ApiError(499, "cancelled", "请求已取消"))
    signal.addEventListener("abort", onAbort, { once: true })
  }) : null
  let bytes = 0
  let lastProgress = Date.now()
  let unparsed = 0
  let ok = false
  try {
    for (;;) {
      // 宿主取消后必须停止继续吃上游（否则白烧配额，且 cancel 要等整段读完才生效）
      if (signal?.aborted) throw new ApiError(499, "cancelled", "请求已取消")
      let r
      try {
        r = await withIdle(abortP ? Promise.race([reader.read(), abortP]) : reader.read(), idleMs, "上游流")
        if (signal?.aborted) throw new ApiError(499, "cancelled", "请求已取消")
      } catch (err) {
        // 真实 undici 语义：abort 落在挂起的 body.read() 上时直接以 AbortError 拒绝；
        // 必须在异常落点就归 499，不能等循环顶部，否则取消会被误记成 502 aggregate_failed。
        // Only structured cancellation counts; upstream messages containing "aborted" do not.
        if (signal?.aborted || err?.name === "AbortError" || err?.code === "ABORT_ERR") {
          throw new ApiError(499, "cancelled", "请求已取消")
        }
        throw err
      }
      if (r.done) break
      bytes += r.value?.byteLength ?? 0
      // SSE 单帧/未终止行有自己的 4 MiB 护栏；这里给换行和事件壳留出余量，
      // 避免合法 4 MiB data 帧先被总流上限误杀成 response_too_large。
      if (bytes > MAX_JSON_BYTES + 64 * 1024) {
        throw new ApiError(413, "response_too_large", "上游响应过大，已中止聚合")
      }
      const text = dec.decode(r.value, { stream: true })
      if (!text) continue
      for (const ev of parser.push(text)) {
        if (ev?.unparsed) unparsed += 1
        const vendor = errorFromEvent(ev)
        if (vendor) {
          const norm = normalizeVendorError(statusFromEvent(ev, 200), vendor)
          throw new ApiError(norm.status, norm.code, norm.message, { signIn: norm.signIn, retryAfter: norm.retryAfter })
        }
        // keepalive（注释/ping）不续期：只有真实正文帧才算「有进展」，否则上游只发心跳就能把死流拖住。
        if (!isKeepalive(ev)) lastProgress = Date.now()
        else if (Number.isFinite(idleMs) && idleMs > 0 && Date.now() - lastProgress > idleMs) {
          throw new ApiError(504, "idle_timeout", `上游只发心跳超过 ${Math.round(idleMs / 1000)}s，判定为僵死流`)
        }
        agg.push(ev)
        if (agg.error) {
          const norm = normalizeVendorError(statusFromEvent(ev, 200), agg.error)
          throw new ApiError(norm.status, norm.code, norm.message, { signIn: norm.signIn, retryAfter: norm.retryAfter })
        }
      }
    }
    for (const ev of parser.flush()) {
      if (ev?.unparsed) unparsed += 1
      const vendor = errorFromEvent(ev)
      if (vendor) {
        const norm = normalizeVendorError(statusFromEvent(ev, 200), vendor)
        throw new ApiError(norm.status, norm.code, norm.message, { signIn: norm.signIn, retryAfter: norm.retryAfter })
      }
      agg.push(ev)
      if (agg.error) {
        const norm = normalizeVendorError(statusFromEvent(ev, 200), agg.error)
        throw new ApiError(norm.status, norm.code, norm.message, { signIn: norm.signIn, retryAfter: norm.retryAfter })
      }
    }
    ok = true
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
    if (!ok) {
      // 早退（错误/超限/僵死）必须 cancel 上游 body，否则连接与站点配额继续被吃掉。
      try {
        await reader.cancel(new Error("relay aborted stream")).catch(() => {})
      } catch {
        /* 取消失败不影响已抛出的错误 */
      }
    }
    try {
      reader.releaseLock?.()
    } catch {
      /* releaseLock 在已 cancel 的流上可能抛，忽略 */
    }
  }
  if (unparsed > 0) log(`warn: ${unparsed} 帧 data 不是合法 JSON（已跳过），protocol=${protocol}`)
  if (protocol === "messages") {
    if (agg.stopped === false) throw new ApiError(504, "incomplete_stream", "上游 Anthropic 流未收到 message_stop（响应被截断）")
    const result = agg.result()
    if (result?._incompleteTool) throw new ApiError(504, "incomplete_tool_call", "上游工具调用参数未收口（响应被截断）")
    delete result._incompleteTool
    return result
  }
  if (!agg.completed && !agg.incomplete) throw new ApiError(504, "incomplete_stream", "上游 Responses 流未收到 response.completed / response.incomplete（响应被截断）")
  return agg.result()
}

function errorHeaders(norm, upstreamHeaders) {
  const headers = {}
  if (norm.signIn === "expired") headers["x-magpie-sign-in"] = "expired"
  if (norm.signIn === "kept") headers["x-magpie-sign-in"] = "kept"
  if (norm.status === 429) headers["retry-after"] = String(norm.retryAfter ?? upstreamHeaders?.get?.("retry-after") ?? "5")
  return headers
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: repackHeaders({ "content-type": "application/json; charset=utf-8" }),
  })
}

function sseResponse(text) {
  return new Response(text, {
    status: 200,
    headers: repackHeaders({ "content-type": "text/event-stream; charset=utf-8" }),
  })
}

export function createRelay({ fetchImpl, getAuth, keyOf, userAgent, idleMs = 180_000, log = () => {} }) {
  const idle = numOption(idleMs, 180_000)
  return async function relay(input, init = {}) {
    const url = typeof input === "string" ? input : input?.url ?? String(input)
    const method = String(init?.method ?? input?.method ?? "GET").toUpperCase()
    const signal = init?.signal ?? (input && typeof input === "object" ? input.signal : undefined)
    if (signal?.aborted) return errorResponse(499, "cancelled", "请求已取消")
    const path = pathOf(url)

    let auth
    try {
      auth = typeof getAuth === "function" ? await getAuth() : null
    } catch (err) {
      // 读凭据失败是宿主侧瞬态问题：不能回 401（宿主会当成「需要重新登录」把人踢下线）
      return errorResponse(503, "credential_unavailable", `读取凭据失败：${err?.message ?? err}`, { "x-magpie-sign-in": "kept" })
    }
    const key = keyOf(auth)
    if (!key) {
      return errorResponse(401, "sign_in_required", "请先登录 OpenMinds（在插件里填站点 sk- 密钥）", {
        "x-magpie-sign-in": "expired",
      })
    }

    const isCountTokens = path.endsWith("/count_tokens")
    const messagesMatch = path.match(/^\/messages(?:\/(.+))?$/)
    const responsesMatch = path.match(/^\/responses(?:\/(.+))?$/)
    const isMessages = messagesMatch ? (messagesMatch[1] === undefined || messagesMatch[1] === "count_tokens") : false
    const isResponses = responsesMatch ? (responsesMatch[1] === undefined || ["get", "compact"].includes(responsesMatch[1])) : false
    const isSupported = isMessages || isResponses || /^\/models(?:\/[^/]+)?$/.test(path) || path === "/usage"
    if (!isSupported) {
      return errorResponse(404, "unsupported_endpoint", `OpenMinds 不支持本机路径 ${path}`)
    }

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
    // 客户端自己带的 request-id 优先保留（便于上游排障对齐）；没有才补一个。
    if (!headers.has("x-client-request-id")) {
      const rid = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`
      headers.set("x-client-request-id", rid)
    }
    if (path.startsWith("/messages")) {
      if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01")
      if (!headers.has("x-app")) headers.set("x-app", "cli")
    }

    let bodyText = ""
    let parsedBody = null
    let clientWantedStream = false
    if (method !== "GET" && method !== "HEAD") {
      try {
        bodyText = await bodyToText(init?.body ?? (input && typeof input === "object" ? input.body : undefined), signal)
      } catch (err) {
        // 请求体过大要回 Response（413），不能把异常抛给宿主（宿主会把 reject 当插件崩）。
        if (err instanceof ApiError) return errorResponse(err.status, err.code, err.message)
        throw err
      }
      if (bodyText && (isMessages || isResponses)) {
        parsedBody = parseJsonSafe(bodyText)
        if (!parsedBody || typeof parsedBody !== "object") {
          return errorResponse(400, "invalid_request_body", "请求体不是合法 JSON")
        }
        clientWantedStream = parsedBody.stream === true
        // /messages/count_tokens、/responses/compact、/responses/get 是站点放行的非流端点，强制 stream 会出错。
        // 只有根端点 /messages 与 /responses 需要强制流式。
        const needsForcedStream = path === "/messages" || path === "/responses"
        if (needsForcedStream && parsedBody.stream !== true) {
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
      if (err?.name === "AbortError" || signal?.aborted) {
        // 用户取消：499，别当失败（skill：499 是取消，不是错误）
        return errorResponse(499, "cancelled", "请求已取消")
      }
      if (err?.name === "TimeoutError") return errorResponse(504, "timeout", "连接 openminds.one 超时")
      return errorResponse(503, "network_error", `连接 openminds.one 失败：${err?.message ?? err}`)
    }

    try {
      if (!res.ok) {
        // 304 Not Modified / 204 No Content 是正常语义，不是错误（/v1/models 支持 ETag）。
        if (res.status === 304 || res.status === 204) return passthrough(res, idle, signal)
        const text = await readTextBounded(res, { maxBytes: ERR_BYTES, timeoutMs: 5000, signal })
        const body = parseJsonSafe(text)
        const norm = normalizeVendorError(res.status, body)
        log(`upstream ${res.status} ${norm.code}`)
        return errorResponse(norm.status, norm.code, norm.message, errorHeaders(norm, res.headers))
      }

      const protocol = isResponses ? "responses" : "messages"
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase()
      const isSSE = contentType.includes("text/event-stream")

      if (res.status === 204 || res.status === 304) return passthrough(res, idle, signal)
      // GET /models: valid JSON passes through; empty arrays never exempt error envelopes.
      if (method === "GET" || method === "HEAD" || isCountTokens) {
        if (method === "HEAD") return passthrough(res, idle, signal)
        const text = await readTextBounded(res, { maxBytes: MAX_JSON_BYTES, timeoutMs: 15_000, signal })
        const body = parseJsonSafe(text)
        if (body && isErrorEnvelope(body)) {
          const norm = normalizeVendorError(res.status, body)
          return errorResponse(norm.status, norm.code, norm.message, errorHeaders(norm, res.headers))
        }
        if (body && (contentType.includes("application/json") || /^\s*[{[]/.test(text))) return jsonResponse(body, res.status)
        return errorResponse(502, "invalid_upstream_body", "上游返回了无法解析的响应体")
      }

    if (isSSE) {
      if (clientWantedStream) return passthrough(res, idle, signal)
      try {
        const model = typeof parsedBody?.model === "string" ? parsedBody.model : ""
        const result = await collectStream(res, { protocol: protocol, idleMs: idle, model, signal, log })
        if (protocol === "messages" && typeof result.model !== "string") result.model = model
        return jsonResponse(result)
      } catch (err) {
        if (err instanceof ApiError) {
          const headers = errorHeaders(err, res.headers)
          return errorResponse(err.status, err.code, err.message, headers)
        }
        // SSE carry 溢出等自带 status/code 的护栏错误要原样映射（不能一律 502）。
        if (Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599 && typeof err.code === "string") {
          return errorResponse(err.status, err.code, err?.message ?? "上游流解析失败")
        }
        return errorResponse(502, "aggregate_failed", `还原流式响应失败：${err?.message ?? err}`)
      }
    }

    // 非 SSE：可能是 JSON 错误信封，也可能是上游无视 stream:true 直接给了整包
    const text = await readTextBounded(res, { maxBytes: MAX_JSON_BYTES, timeoutMs: 15_000, signal })
    let payload = parseJsonSafe(text)
    if (!payload && /^\s*(?:event|data|id|retry):/m.test(text)) {
      // content-type 被网关改成 text/plain 的 SSE：仍按 SSE 聚合，别当坏 JSON 丢掉整段回答。
      const fake = new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
      try {
        const model = typeof parsedBody?.model === "string" ? parsedBody.model : ""
        const result = await collectStream(fake, { protocol: protocol, idleMs: idle, model, signal, log })
        if (protocol === "messages" && typeof result.model !== "string") result.model = model
        return jsonResponse(result)
      } catch (err) {
        if (err instanceof ApiError) return errorResponse(err.status, err.code, err.message, errorHeaders(err, res.headers))
        if (Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599 && typeof err.code === "string") {
          return errorResponse(err.status, err.code, err?.message ?? "上游流解析失败")
        }
        return errorResponse(502, "aggregate_failed", `还原流式响应失败：${err?.message ?? err}`)
      }
    }
    if (!payload) {
      return errorResponse(502, "invalid_upstream_body", "上游返回了无法解析的响应体")
    }
    if (isErrorEnvelope(payload)) {
      const norm = normalizeVendorError(res.status, payload)
      return errorResponse(norm.status, norm.code, norm.message, errorHeaders(norm, res.headers))
    }
    if (clientWantedStream) {
      return sseResponse(protocol === "responses" ? responsesToSSE(payload) : anthropicMessageToSSE(payload))
    }
      return jsonResponse(payload, res.status)
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError" || err?.code === "ABORT_ERR" || err?.status === 499) {
        return errorResponse(499, "cancelled", "请求已取消")
      }
      throw err
    }
  }
}
