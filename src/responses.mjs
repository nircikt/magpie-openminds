// OpenAI Responses 流 → 完整 response 对象
//
// 站点 /v1/responses 同样只吃 stream:true；非流式调用必须自己把 SSE 拼回
// {"id":"resp_...","output":[...],"usage":{...}} 这种 Responses 对象。
// Responses 流的好处是终局事件 response.completed 自带完整对象，聚合以它为准。

export function createResponsesAggregator() {
  let created = null
  let completed = null
  let failed = null
  const textByIndex = new Map()
  const items = new Map()

  return {
    get error() {
      return failed
    },
    push(ev) {
      const data = ev?.json
      if (!data) return
      const type = data.type ?? ev?.event
      switch (type) {
        case "response.created":
        case "response.in_progress":
          if (data.response && !created) created = data.response
          break
        case "response.output_item.added":
          if (Number.isFinite(data.output_index)) items.set(data.output_index, data.item ?? {})
          break
        case "response.output_item.done":
          if (Number.isFinite(data.output_index)) items.set(data.output_index, data.item ?? {})
          break
        case "response.output_text.delta":
          if (Number.isFinite(data.output_index) && typeof data.delta === "string") {
            textByIndex.set(data.output_index, (textByIndex.get(data.output_index) ?? "") + data.delta)
          }
          break
        case "response.completed":
        case "response.incomplete":
          if (data.response) completed = data.response
          break
        case "response.failed":
          failed = data.response?.error ?? data.error ?? { message: "response failed" }
          break
        case "error":
          failed = data.error ?? { message: data.message ?? "stream error" }
          break
        default:
          break
      }
    },
    result() {
      if (completed) return completed
      // 没收到 completed：用已有片段拼一个最小可用对象，别让调用方拿到 null
      const base = created ?? { id: "resp_openminds", object: "response", status: "completed" }
      const output = []
      const indexes = [...new Set([...items.keys(), ...textByIndex.keys()])].sort((a, b) => a - b)
      for (const idx of indexes) {
        const item = items.get(idx) ?? { type: "message", role: "assistant" }
        const text = textByIndex.get(idx)
        if (typeof text === "string" && text) {
          output.push({ ...item, content: [{ type: "output_text", text }] })
        } else {
          output.push(item)
        }
      }
      return { ...base, status: "completed", output }
    },
  }
}

/**
 * 冷路径兜底：上游给 JSON 但调用方要流 —— 合成最小的 Responses SSE。
 * 只在「请求 stream:true 却收到 application/json」时使用。
 */
export function responsesToSSE(response) {
  const res = response && typeof response === "object" ? response : {}
  const frame = (event, payload) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
  return [
    frame("response.created", { type: "response.created", response: { ...res, status: "in_progress", output: [] } }),
    frame("response.completed", { type: "response.completed", response: res }),
    "data: [DONE]\n\n",
  ].join("")
}
