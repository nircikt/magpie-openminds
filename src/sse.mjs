// 增量 SSE 解析器：Anthropic Messages 与 OpenAI Responses 两种流共用
//
// 注意（C1/C4 教训）：
//  · 分片可能在任意字节处切断，CRLF 也会被切在中间，所以只用正则找事件边界，绝不逐行 readline。
//  · 只把真实 `data:` 当成推进（keepalive 注释行不算），否则上游 ping 会把空闲看门狗喂死。
//  · data 多行按规范用 "\n" 拼接后再 JSON.parse。
const BOUNDARY = /\r\n\r\n|\n\n|\r\r/
// carry 上限按 **UTF-8 字节** 计（1 MiB），不是字符：中文/emoji 一个字占 3~4 字节，
// 只按 char 计会让真实内存占用放大到 3~4 倍。
const MAX_CARRY_BYTES = 1024 * 1024
// 每字节最多对应 1 个 UTF-16 码元（BMP 1:1，代理对 2 码元/4 字节），
// 所以 char 长度没超过 MAX_CARRY_BYTES/3 时字节一定不超限，可以跳过昂贵计算。
const CARRY_CHAR_FASTPATH = Math.floor(MAX_CARRY_BYTES / 3)

function utf8Bytes(text) {
  if (typeof Buffer !== "undefined" && typeof Buffer.byteLength === "function") return Buffer.byteLength(text, "utf8")
  return new TextEncoder().encode(text).byteLength
}

export class SSECarryTooLarge extends Error {
  constructor(bytes) {
    super(`未终止 SSE 事件超过 ${MAX_CARRY_BYTES} 字节（实际 ${bytes} 字节）`)
    this.name = "SSECarryTooLarge"
    this.status = 413
    this.code = "sse_carry_too_large"
    this.bytes = bytes
  }
}

// 只在 char 长度越过快路径阈值时才真算字节，避免逐帧 O(n) 复制
function assertCarry(buffer) {
  if (buffer.length <= CARRY_CHAR_FASTPATH) return
  const bytes = utf8Bytes(buffer)
  if (bytes > MAX_CARRY_BYTES) throw new SSECarryTooLarge(bytes)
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
  let buffer = ""
  return {
    /** 喂一段文本，返回本次被完整切出的事件数组 */
    push(chunk) {
      if (chunk) buffer += chunk
      const events = []
      for (;;) {
        // carry 护栏必须在任何 continue / 边界查找之前，防止无换行长行无限膨胀。
        assertCarry(buffer)
        const m = BOUNDARY.exec(buffer)
        if (!m) break
        const raw = buffer.slice(0, m.index)
        buffer = buffer.slice(m.index + m[0].length)
        const ev = parseFrame(raw)
        if (ev) events.push(ev)
      }
      return events
    },
    /** 流结束时把残余（无空行结尾的最后一帧）吐出来 */
    flush() {
      assertCarry(buffer)
      const rest = buffer
      buffer = ""
      const ev = parseFrame(rest)
      return ev ? [ev] : []
    },
    get pending() {
      return buffer.length
    },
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
  const code = typeof d.code === "string" ? d.code.toLowerCase() : ""
  const type = typeof d.type === "string" ? d.type.toLowerCase() : ""
  const hasText = typeof d.text === "string" && d.text.length > 0
  const hasOutput = Array.isArray(d.output) && d.output.length > 0
  const hasContent = Array.isArray(d.content) && d.content.length > 0
  if (code && /^(auth_|unauthorized|sign_in_expired|invalid_api_key|api_key_required|rate_limit|rate_limited|insufficient_balance|billing|model_not_found|model_unavailable|unsupported_model|stream_required|unsupported_endpoint)/.test(code)) {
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
    const v = Number(d[key])
    if (Number.isInteger(v) && v >= 100 && v <= 599) return v
  }
  return fallback
}
