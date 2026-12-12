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
  const argumentsByIndex = new Map()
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
        case "response.function_call_arguments.delta":
          if (Number.isFinite(data.output_index) && typeof data.delta === "string") {
            const k = data.output_index
            argumentsByIndex.set(k, (argumentsByIndex.get(k) ?? "") + data.delta)
          }
          break
        case "response.function_call_arguments.done":
          // 终局完整参数优先；只有 delta 的网关仍可从 argumentsByIndex 回填。
          if (Number.isFinite(data.output_index) && typeof data.arguments === "string") {
            argumentsByIndex.set(data.output_index, data.arguments)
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
        // 按 output_index 定位（保留空洞），供与 completed.output 逐位合并；
        // 无 completed 的冷路径在返回前过滤空洞，保证 JSON 里没有 null 项。
        const output = []
        for (const idx of [...outIdx].sort((a, b) => a - b)) {
          const item = items.get(idx) ?? { type: "message", role: "assistant" }
          // 只有 message item 才有 content；function_call 要拼回 arguments，reasoning 保持原样。
          if (item.type && item.type !== "message") {
            const args = argumentsByIndex.get(idx)
            output[idx] = item.type === "function_call" && typeof args === "string" && args && !item.arguments
              ? { ...item, arguments: args }
              : item
            continue
          }
          const parts = [...(partsByItem.get(idx) ?? new Map()).entries()].sort((a, b) => a[0] - b[0])
          if (!parts.length) {
            output[idx] = item
            continue
          }
          const content = parts.map(([, p]) =>
            typeof p.refusal === "string" && p.refusal ? { type: "refusal", refusal: p.refusal } : { type: "output_text", text: p.text ?? "" },
          )
          output[idx] = { ...item, content }
        }
        return { ...base, status: incomplete ? "incomplete" : "completed", output }
      }
      if (completed) {
        const readableText = (item) => Array.isArray(item?.content) && item.content.some((p) =>
          p && typeof p === "object" && ((typeof p.text === "string" && p.text.trim()) || (typeof p.refusal === "string" && p.refusal.trim())))
        // completed 完整可读时原样返回（对象身份保持，权威路径不二次次次拼装）。
        // 只有「壳/空 content/缺 item」才需要与 delta 累积合并。
        const deltaIdx = new Set()
        for (const k of [...textByIndex.keys(), ...refusalByIndex.keys()]) deltaIdx.add(Number(String(k).split(":")[0]))
        for (const k of argumentsByIndex.keys()) deltaIdx.add(k)
        const covered = Array.isArray(completed.output)
          && [...deltaIdx].every((i) => Number.isInteger(i) && i >= 0 && i < completed.output.length)
        const completeOutput = covered
          && completed.output.length > 0
          && completed.output.every((item, idx) => {
            if (!item || typeof item !== "object") return false
            if (item.type && item.type !== "message") {
              // function_call 的 arguments 为空但 delta 已拼出参数时，仍需合并回填。
              if (item.type === "function_call") {
                const args = argumentsByIndex.get(idx)
                return !(typeof args === "string" && args && !item.arguments)
              }
              return true
            }
            return readableText(item)
          })
        const anyDelta = textByIndex.size > 0 || refusalByIndex.size > 0 || argumentsByIndex.size > 0
        if (completeOutput) return completed
        if (!Array.isArray(completed.output) && !anyDelta) return completed
        const filled = build(completed)
        const mergeItem = (authoritative, supplement) => {
          if (!authoritative) return supplement
          if (!supplement) return authoritative
          const authType = authoritative.type
          const supType = supplement.type
          if (authType && authType !== "message") {
            // function_call：completed 参数为空时用 delta 拼回的参数补
            if (authType === "function_call" && typeof supplement.arguments === "string" && supplement.arguments && !authoritative.arguments) {
              return { ...authoritative, arguments: supplement.arguments }
            }
            return authoritative
          }
          if (supType && supType !== "message") return authoritative
          const existing = Array.isArray(authoritative.content) ? authoritative.content : []
          const additions = Array.isArray(supplement.content) ? supplement.content : []
          const content = [...existing]
          for (let i = 0; i < additions.length; i += 1) {
            const part = additions[i]
            const prior = content[i]
            if (!prior) content[i] = part
            else if (prior && typeof prior === "object" && part && typeof part === "object") {
              const hasText = typeof prior.text === "string" && prior.text.length > 0
              const hasRefusal = typeof prior.refusal === "string" && prior.refusal.length > 0
              if (!hasText && !hasRefusal) content[i] = { ...prior, ...part }
            }
          }
          return { ...authoritative, ...(!Array.isArray(authoritative.content) ? supplement : {}), content }
        }
        const authoritative = Array.isArray(completed.output) ? completed.output : []
        const supplemental = Array.isArray(filled.output) ? filled.output : []
        const length = Math.max(authoritative.length, supplemental.length)
        const output = Array.from({ length }, (_, index) => mergeItem(authoritative[index], supplemental[index]))
          .filter((item) => item !== undefined && item !== null)
        return { ...completed, output }
      }
      // 没收到 completed：用已有片段拼一个最小可用对象，但标记 incomplete，调用方决定是否按失败处理。
      const cold = build(created ?? { id: "resp_openminds", object: "response", status: "completed" })
      return { ...cold, output: cold.output.filter((item) => item !== undefined && item !== null) }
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
