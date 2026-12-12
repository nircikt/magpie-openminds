// OpenAI Responses 流 → 完整 response 对象
//
// 站点 /v1/responses 同样只吃 stream:true；非流式调用必须自己把 SSE 拼回
// {"id":"resp_...","output":[...],"usage":{...}} 这种 Responses 对象。
// Responses 流的好处是终局事件 response.completed 自带完整对象，聚合以它为准。

export function createResponsesAggregator() {
  let created = null
  let completed = null
  let failed = null
  let incomplete = false
  let sawCompleted = false
  const textByIndex = new Map()
  const refusalByIndex = new Map()
  const items = new Map()
  // content_index 是同一 item 内多个 content part 的区别位；只按 output_index 合并会把多段拼成一段。
  const partKey = (d) => `${Number(d.output_index) ?? d.output_index}:${Number.isFinite(d.content_index) ? d.content_index : 0}`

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
            const k = partKey(data)
            textByIndex.set(k, (textByIndex.get(k) ?? "") + data.delta)
          }
          break
        case "response.refusal.delta":
          if (Number.isFinite(data.output_index) && typeof data.delta === "string") {
            const k = partKey(data)
            refusalByIndex.set(k, (refusalByIndex.get(k) ?? "") + data.delta)
          }
          break
        case "response.completed":
          if (data.response) completed = data.response
          sawCompleted = true
          break
        case "response.incomplete":
          incomplete = true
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
      const build = (base) => {
        const outIdx = new Set()
        const partsByItem = new Map()
        for (const k of [...textByIndex.keys(), ...refusalByIndex.keys()]) {
          const [o, c] = String(k).split(":")
          const oi = Number(o)
          if (!Number.isFinite(oi)) continue
          outIdx.add(oi)
          if (!partsByItem.has(oi)) partsByItem.set(oi, new Map())
          const ci = c === undefined ? 0 : Number(c)
          const slot = partsByItem.get(oi).get(ci) ?? {}
          const t = textByIndex.get(k)
          const r = refusalByIndex.get(k)
          if (typeof t === "string" && t) slot.text = t
          if (typeof r === "string" && r) slot.refusal = r
          partsByItem.get(oi).set(ci, slot)
        }
        for (const i of items.keys()) if (!outIdx.has(i)) outIdx.add(i)
        const output = []
        for (const idx of [...outIdx].sort((a, b) => a - b)) {
          const item = items.get(idx) ?? { type: "message", role: "assistant" }
          // 只有 message item 才有 content；function_call / reasoning 等保持原样。
          if (item.type && item.type !== "message") {
            output.push(item)
            continue
          }
          const parts = [...(partsByItem.get(idx) ?? new Map()).entries()].sort((a, b) => a[0] - b[0])
          if (!parts.length) {
            output.push(item)
            continue
          }
          const content = parts.map(([, p]) =>
            typeof p.refusal === "string" && p.refusal ? { type: "refusal", refusal: p.refusal } : { type: "output_text", text: p.text ?? "" },
          )
          output.push({ ...item, content })
        }
        return { ...base, status: incomplete ? "incomplete" : "completed", output }
      }
      if (completed) {
        const hasReadableOutput = (o) => Array.isArray(o) && o.some((item) => {
          if (!item || typeof item !== "object") return false
          if (item.type && item.type !== "message") return true
          return Array.isArray(item.content) && item.content.some((part) => part && typeof part === "object"
            && ((typeof part.text === "string" && part.text.trim()) || (typeof part.refusal === "string" && part.refusal.trim())))
        })
        // 标准形态：completed 带真正可读 output，直接用它（权威）。
        // 少数网关只回壳对象/空 content，正文全靠 delta：此时必须回填，否则静默 200 空回答。
        if (hasReadableOutput(completed.output)) return completed
        const filled = build(completed)
        return filled.output.length ? filled : completed
      }
      // 没收到 completed：用已有片段拼一个最小可用对象，但标记 incomplete，调用方决定是否按失败处理。
      return build(created ?? { id: "resp_openminds", object: "response", status: "completed" })
    },
    get completed() { return sawCompleted },
    get incomplete() { return incomplete },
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
