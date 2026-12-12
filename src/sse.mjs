// Incremental SSE parser shared by Anthropic Messages and OpenAI Responses.
// Decode UTF-8 before pushing here. The line state machine accepts LF, CR and
// CRLF split at arbitrary boundaries; complete frames may be larger than the
// unfinished-line guard, but all buffered bytes remain explicitly bounded.
const MAX_LINE_BYTES = 4 * 1024 * 1024

function utf8Bytes(text) {
  if (typeof Buffer !== "undefined" && typeof Buffer.byteLength === "function") return Buffer.byteLength(text, "utf8")
  return new TextEncoder().encode(text).byteLength
}

export class SSECarryTooLarge extends Error {
  constructor(bytes) {
    super(`SSE 行或事件超过 ${MAX_LINE_BYTES} 字节（实际 ${bytes} 字节）`)
    this.name = "SSECarryTooLarge"
    this.status = 413
    this.code = "sse_carry_too_large"
    this.bytes = bytes
  }
}



export function parseFrame(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return null
  let event = ""
  const dataLines = []
  for (const line of raw.split(/\r\n|\n|\r/)) {
    if (!line || line.startsWith(":")) continue
    const colon = line.indexOf(":")
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? "" : line.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (field === "event") event = value.trim()
    else if (field === "data") dataLines.push(value)
  }
  if (!dataLines.length && !event) return null
  const data = dataLines.join("\n")
  if (data === "[DONE]") return { event: event || "done", data, json: null, done: true }
  let json = null
  if (data) {
    try {
      json = JSON.parse(data)
    } catch {
      json = null
    }
  }
  // 没有 data: 帧的 event: 行（站点/网关常见 ping）按事件名补一个壳。
  // 这样 event: message_stop 这类只有事件名的帧也能被聚合器识别。
  return { event, data, json: json ?? (data ? null : (event ? { type: event } : null)), done: false, unparsed: Boolean(data) && json === null }
}

export function createSSEParser() {
  let carry = ""
  let event = ""
  let dataLines = []
  let dataBytes = 0
  let lastCR = false
  let atStart = true
  const reset = () => { event = ""; dataLines = []; dataBytes = 0 }
  const emit = () => {
    if (!dataLines.length && !event) return null
    const data = dataLines.join("\n")
    let json = null, done = false
    if (data === "[DONE]") { done = true; event ||= "done" }
    else if (data) { try { json = JSON.parse(data) } catch { json = null } }
    const ev = { event, data, json: json ?? (data ? null : (event ? { type: event } : null)), done, unparsed: Boolean(data) && !done && json === null }
    reset()
    return ev
  }
  const line = (raw) => {
    if (raw === "") return emit()
    if (raw.startsWith(":")) return null
    const colon = raw.indexOf(":")
    const field = colon === -1 ? raw : raw.slice(0, colon)
    let value = colon === -1 ? "" : raw.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (field === "event") event = value.trim()
    else if (field === "data") {
      dataBytes += utf8Bytes(value) + (dataLines.length ? 1 : 0)
      if (dataBytes > MAX_LINE_BYTES) throw new SSECarryTooLarge(dataBytes)
      dataLines.push(value)
    }
    return null
  }
  const consume = (chunk) => {
    const events = []
    let start = 0
    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i]
      if (lastCR) {
        lastCR = false
        if (ch === "\n") { start = i + 1; continue }
      }
      if (ch !== "\r" && ch !== "\n") continue
      const raw = carry + chunk.slice(start, i)
      carry = ""
      if (utf8Bytes(raw) > MAX_LINE_BYTES) throw new SSECarryTooLarge(utf8Bytes(raw))
      const ev = line(raw)
      if (ev) events.push(ev)
      start = i + 1
      lastCR = ch === "\r"
    }
    carry += chunk.slice(start)
    if (utf8Bytes(carry) > MAX_LINE_BYTES) throw new SSECarryTooLarge(utf8Bytes(carry))
    return events
  }
  return {
    push(chunk) {
      if (!chunk) return []
      if (atStart && chunk.startsWith("\uFEFF")) chunk = chunk.slice(1)
      atStart = false
      return consume(chunk)
    },
    flush() {
      const events = []
      if (carry) { if (utf8Bytes(carry) > MAX_LINE_BYTES) throw new SSECarryTooLarge(utf8Bytes(carry)); const ev = line(carry); carry = ""; if (ev) events.push(ev) }
      const ev = emit()
      if (ev) events.push(ev)
      lastCR = false
      return events
    },
    get pending() { return carry.length + dataBytes },
  }
}

/** 只有真实正文帧才推进空闲计时：注释/ping/空 data 不算 */
export function isKeepalive(ev) {
  if (!ev) return true
  if (ev.event === "ping" && !ev.data) return true
  if (!ev.data) return true
  if (ev.done) return true
  const t = ev.json?.type
  return t === "ping" || t === "keepalive"
}

/** 带内错误帧：error-first，必须在正常字段之前判。 */
export function errorFromEvent(ev) {
  if (!ev?.json || typeof ev.json !== "object") return null
  const d = ev.json
  if (d.type === "error" && d.error) return d.error
  if (ev.event === "error" || d.type === "error" || d.event === "error") return d.error ?? d
  if (d.success === false) return d.error ?? d
  const nested = d.error && typeof d.error === "object" ? d.error : null
  if (nested && (nested.code || /^(?:error|.+_error)$/i.test(String(nested.type ?? "")))) return nested
  if (typeof d.error === "string" && d.error.trim()) return d.error
  const response = d.response && typeof d.response === "object" ? d.response : null
  if (response && (response.error || /^(failed|cancelled)$/i.test(String(response.status ?? "")))) return response.error ?? { code: response.status, message: response.error_description ?? "response failed" }
  const code = typeof d.code === "string" ? d.code.toLowerCase()
    : Number.isInteger(d.code) && d.code >= 400 && d.code <= 599 ? String(d.code) : ""
  const type = typeof d.type === "string" ? d.type.toLowerCase() : ""
  const hasText = typeof d.text === "string" && d.text.length > 0
  const hasOutput = Array.isArray(d.output) && d.output.length > 0
  const hasContent = Array.isArray(d.content) && d.content.length > 0
  const numericHttp = Number.isInteger(d.code) && d.code >= 400 && d.code <= 599
  const nestedStatus = statusFromEvent(ev, 200)
  if (nestedStatus >= 400 && nestedStatus <= 599 && (nested || d.message)) return nested ?? d
  if ((code && /^(auth_|unauthorized|sign_in_expired|invalid_api_key|api_key_required|rate_limit|rate_limited|insufficient_balance|billing|model_not_found|model_unavailable|unsupported_model|stream_required|unsupported_endpoint)/.test(code))
    || (numericHttp && (d.message || d.error))) {
    return d.error ?? d
  }
  if (/^(error|authentication_error|rate_limit_error|overloaded_error|insufficient_balance|billing_error)$/.test(type)) return d.error ?? d
  if (d.type === "error" && (d.error || (!hasText && !hasOutput && !hasContent))) return d.error ?? d
  return null
}

/** HTTP 200 + SSE 帧里的非成功状态也要能拿到，供错误归一保留 retry-after 等字段。 */
export function statusFromEvent(ev, fallback = 200) {
  const d = ev?.json
  if (!d || typeof d !== "object") return fallback
  for (const key of ["status", "http_status", "httpStatus"]) {
    const raw = d[key]
    const v = typeof raw === "number" || (typeof raw === "string" && /^\d{3}$/.test(raw.trim())) ? Number(raw) : NaN
    if (Number.isInteger(v) && v >= 100 && v <= 599) return v
  }
  return fallback
}
