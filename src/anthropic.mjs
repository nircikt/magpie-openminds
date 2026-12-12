// Anthropic Messages 流 → 完整 message 对象（站点强制流式，非流式调用必须自己聚合）
//
// 只做「协议内还原」，不做跨协议翻译：请求体原样（仅把 stream 改成 true），
// 响应体把 SSE 事件按 Anthropic 规范拼回 {"type":"message",...}。
// 这样宿主拿到的仍是它认识的 Anthropic 消息，工具调用/思考块/缓存 token 全部保真。

export function createAnthropicAggregator(seed = {}) {
  const message = {
    id: seed.id ?? "msg_openminds",
    type: "message",
    role: "assistant",
    model: seed.model ?? "",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  }
  const blocks = new Map()
  let error = null
  let stopped = false

  function blockAt(index) {
    let b = blocks.get(index)
    if (!b) {
      b = { type: "text", text: "", _json: "" }
      blocks.set(index, b)
    }
    return b
  }

  return {
    get error() {
      return error
    },
    get stopped() {
      return stopped
    },
    push(ev) {
      const type = ev?.json?.type ?? ev?.event
      const data = ev?.json ?? null
      if (!data) return
      switch (type) {
        case "message_start": {
          const m = data.message ?? {}
          message.id = m.id ?? message.id
          message.model = m.model ?? message.model
          message.role = m.role ?? "assistant"
          if (m.usage && typeof m.usage === "object") message.usage = { ...message.usage, ...m.usage }
          break
        }
        case "content_block_start": {
          const idx = Number.isFinite(data.index) ? data.index : blocks.size
          const cb = data.content_block ?? {}
          blocks.set(idx, { ...cb, _json: "", _initialInput: cb.type === "tool_use" ? cb.input : undefined, ...(cb.type === "tool_use" ? { _toolOpen: true } : {}) })
          break
        }
        case "content_block_delta": {
          const idx = Number.isFinite(data.index) ? data.index : 0
          const b = blockAt(idx)
          const d = data.delta ?? {}
          switch (d.type) {
            case "text_delta":
              b.text = (b.text ?? "") + (d.text ?? "")
              break
            case "thinking_delta":
              b.thinking = (b.thinking ?? "") + (d.thinking ?? "")
              break
            case "signature_delta":
              b.signature = (b.signature ?? "") + (d.signature ?? "")
              break
            case "input_json_delta":
              b._json = (b._json ?? "") + (d.partial_json ?? "")
              break
            case "citations_delta":
              b.citations = Array.isArray(b.citations) ? [...b.citations, d.citation] : [d.citation]
              break
            default:
              // 未知增量：保留原始壳，宁可透传也别丢字段
              if (typeof d.text === "string") b.text = (b.text ?? "") + d.text
              break
          }
          break
        }
        case "content_block_stop": {
          const idx = Number.isFinite(data.index) ? data.index : 0
          const b = blocks.get(idx)
          if (b && b.type === "tool_use") {
            const raw = String(b._json ?? "").trim()
            if (raw) {
              try {
                b.input = JSON.parse(raw)
              } catch {
                error = { type: "api_error", message: "工具参数 JSON 不完整" }
              }
            } else {
              b.input = b._initialInput && typeof b._initialInput === "object" ? b._initialInput : {}
            }
            b._toolOpen = false
          }
          break
        }
        case "message_delta": {
          const d = data.delta ?? {}
          if (d.stop_reason !== undefined) message.stop_reason = d.stop_reason
          if (d.stop_sequence !== undefined) message.stop_sequence = d.stop_sequence
          if (data.usage && typeof data.usage === "object") message.usage = { ...message.usage, ...data.usage }
          break
        }
        case "message_stop":
          stopped = true
          break
        case "ping":
          break
        case "error": {
          const e = data.error ?? {}
          error = { type: e.type ?? "api_error", message: e.message ?? "stream error" }
          break
        }
        default:
          break
      }
    },
    result() {
      const content = []
      const indexes = [...blocks.keys()].sort((a, b) => a - b)
      let incompleteTool = false
      for (const idx of indexes) {
        const b = blocks.get(idx)
        if (b?._toolOpen) incompleteTool = true
        const { _json, _initialInput, _toolOpen, ...rest } = b
        content.push(rest)
      }
      return { ...message, content, _incompleteTool: incompleteTool }
    },
  }
}

function sseFrame(event, payload) {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
}

/**
 * 反向兜底：上游无视 stream:true 直接回了 JSON message，而调用方要的是流 —— 合成合法 SSE。
 * 只在「请求 stream:true 但上游给 JSON」这条冷路径上用。
 */
export function anthropicMessageToSSE(message) {
  const msg = message && typeof message === "object" ? message : {}
  const content = Array.isArray(msg.content) ? msg.content : []
  const frames = [
    sseFrame("message_start", {
      type: "message_start",
      message: { ...msg, content: [], stop_reason: null, stop_sequence: null },
    }),
  ]
  content.forEach((block, index) => {
    const { text, thinking, signature, input, citations, ...meta } = block ?? {}
    if (block?.type === "tool_use") {
      frames.push(sseFrame("content_block_start", { type: "content_block_start", index, content_block: { ...meta, input: {} } }))
      frames.push(
        sseFrame("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(input ?? {}) },
        }),
      )
    } else {
      // thinking/redacted_thinking 没有 text 字段，别塞空串进去造非法块。
      frames.push(sseFrame("content_block_start", { type: "content_block_start", index, content_block: { ...meta, ...(block?.type === "text" ? { text: "" } : {}) } }))
      if (typeof text === "string" && text) {
        frames.push(sseFrame("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text } }))
      }
      if (typeof thinking === "string" && thinking) {
        frames.push(sseFrame("content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } }))
      }
      if (typeof signature === "string" && signature) {
        frames.push(sseFrame("content_block_delta", { type: "content_block_delta", index, delta: { type: "signature_delta", signature } }))
      }
      if (Array.isArray(citations)) {
        for (const citation of citations) {
          frames.push(sseFrame("content_block_delta", { type: "content_block_delta", index, delta: { type: "citations_delta", citation } }))
        }
      }
    }
    frames.push(sseFrame("content_block_stop", { type: "content_block_stop", index }))
  })
  frames.push(
    sseFrame("message_delta", {
      type: "message_delta",
      delta: { stop_reason: msg.stop_reason ?? "end_turn", stop_sequence: msg.stop_sequence ?? null },
      usage: msg.usage ?? { output_tokens: 0 },
    }),
  )
  frames.push(sseFrame("message_stop", { type: "message_stop" }))
  return frames.join("")
}
