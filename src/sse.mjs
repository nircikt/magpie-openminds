// 增量 SSE 解析器：Anthropic Messages 与 OpenAI Responses 两种流共用
//
// 注意（C1/C4 教训）：
//  · 分片可能在任意字节处切断，CRLF 也会被切在中间，所以只用正则找事件边界，绝不逐行 readline。
//  · 只把真实 `data:` 当成推进（keepalive 注释行不算），否则上游 ping 会把空闲看门狗喂死。
//  · data 多行按规范用 "\n" 拼接后再 JSON.parse。
const BOUNDARY = /\r\n\r\n|\n\n|\r\r/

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
  return { event, data, json, done: false }
}

export function createSSEParser() {
  let buffer = ""
  return {
    /** 喂一段文本，返回本次被完整切出的事件数组 */
    push(chunk) {
      if (chunk) buffer += chunk
      const events = []
      for (;;) {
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
  const t = ev.json?.type
  return t === "ping" || t === "keepalive"
}
