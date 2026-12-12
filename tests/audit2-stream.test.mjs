// Focused audit regressions against the real OpenMinds stream modules.
import test from "node:test"
import assert from "node:assert/strict"
import { createSSEParser } from "../src/sse.mjs"
import { createAnthropicAggregator, anthropicMessageToSSE } from "../src/anthropic.mjs"
import { createResponsesAggregator, responsesToSSE } from "../src/responses.mjs"

const frame = (type, body = {}) => ({ json: { type, ...body } })

test("Responses completed reasoning/message shells do not suppress a text delta", () => {
  const agg = createResponsesAggregator()
  agg.push(frame("response.output_text.delta", { output_index: 1, content_index: 0, delta: "AB" }))
  agg.push(frame("response.completed", {
    response: {
      id: "resp_shells", status: "completed",
      output: [
        { type: "reasoning", summary: [] },
        { type: "message", role: "assistant", content: [] },
      ],
    },
  }))
  const result = agg.result()
  assert.equal(result.output[1]?.content?.[0]?.text, "AB")
})

test("Responses partial completed output keeps already completed content and backfills delta-only items", () => {
  const agg = createResponsesAggregator()
  agg.push(frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "alpha" }))
  agg.push(frame("response.output_text.delta", { output_index: 1, content_index: 0, delta: "beta" }))
  agg.push(frame("response.completed", {
    response: {
      id: "resp_partial", status: "completed",
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "alpha" }] },
        { type: "message", role: "assistant", content: [] },
      ],
    },
  }))
  const output = agg.result().output
  assert.equal(output.length, 2)
  assert.equal(output[0]?.content?.[0]?.text, "alpha")
  assert.equal(output[1]?.content?.[0]?.text, "beta")
})

test("SSE parser preserves a UTF-8 scalar split across byte chunks", () => {
  const bytes = new TextEncoder().encode("data: {\"text\":\"中🙂\"}\n\n")
  const parser = createSSEParser()
  const first = parser.push(new TextDecoder().decode(bytes.slice(0, 14), { stream: true }))
  const decoder = new TextDecoder()
  // Rebuild the same byte slicing with a streaming decoder, as relay does.
  const parser2 = createSSEParser()
  const text1 = decoder.decode(bytes.slice(0, 14), { stream: true })
  const text2 = decoder.decode(bytes.slice(14), { stream: true }) + decoder.decode()
  const events = [...parser2.push(text1), ...parser2.push(text2), ...parser2.flush()]
  assert.deepEqual(first, [])
  assert.equal(events[0]?.json?.text, "中🙂")
})

test("SSE flush emits a final frame without a trailing blank line exactly once", () => {
  const parser = createSSEParser()
  assert.deepEqual(parser.push('data: {"ok":true}\n'), [])
  assert.deepEqual(parser.flush().map((ev) => ev.json), [{ ok: true }])
  assert.deepEqual(parser.flush(), [])
})

test("SSE recognizes [DONE] as a terminal sentinel at EOF", () => {
  const parser = createSSEParser()
  const events = parser.push("data: [DONE]")
  assert.deepEqual(events, [])
  assert.deepEqual(parser.flush().map((ev) => ({ done: ev.done, data: ev.data })), [{ done: true, data: "[DONE]" }])
})

test("Anthropic tool JSON deltas assemble across fragments and finalize at block stop", () => {
  const agg = createAnthropicAggregator()
  agg.push(frame("content_block_start", { index: 0, content_block: { type: "tool_use", id: "tool1", name: "lookup", input: {} } }))
  agg.push(frame("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: '{"q":"caf' } }))
  agg.push(frame("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: 'é"}' } }))
  agg.push(frame("content_block_stop", { index: 0 }))
  const result = agg.result()
  assert.deepEqual(result.content[0].input, { q: "café" })
  assert.equal(agg.error, null)
})

test("Anthropic tool JSON syntax errors remain visible rather than silently becoming empty input", () => {
  const agg = createAnthropicAggregator()
  agg.push(frame("content_block_start", { index: 0, content_block: { type: "tool_use", id: "tool1", name: "lookup", input: {} } }))
  agg.push(frame("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: '{"q":' } }))
  agg.push(frame("content_block_stop", { index: 0 }))
  assert.equal(agg.error?.message, "工具参数 JSON 不完整")
})

test("Responses function-call argument deltas assemble across fragments", () => {
  const agg = createResponsesAggregator()
  agg.push(frame("response.output_item.added", { output_index: 0, item: { type: "function_call", call_id: "c1", name: "lookup", arguments: "" } }))
  agg.push(frame("response.function_call_arguments.delta", { output_index: 0, item_id: "fc1", delta: '{"q":"caf' }))
  agg.push(frame("response.function_call_arguments.delta", { output_index: 0, item_id: "fc1", delta: 'é"}' }))
  agg.push(frame("response.completed", { response: { id: "resp_tool", status: "completed", output: [{ type: "function_call", call_id: "c1", name: "lookup", arguments: "" }] } }))
  assert.equal(agg.result().output[0].arguments, '{"q":"café"}')
})

test("Responses JSON fallback emits a completed response event and done sentinel", () => {
  const text = responsesToSSE({ id: "resp1", output: [] })
  const parser = createSSEParser()
  const decoder = new TextDecoder()
  const events = [...parser.push(decoder.decode(new TextEncoder().encode(text), { stream: true })), ...parser.flush()]
  assert.equal(events.some((ev) => ev.event === "response.completed"), true)
  assert.equal(events.some((ev) => ev.done), true)
})

test("Anthropic JSON fallback round-trips text and tool arguments through the SSE aggregator", () => {
  const source = { id: "msg1", model: "m", content: [
    { type: "text", text: "hello" },
    { type: "tool_use", id: "tool1", name: "lookup", input: { q: "café" } },
  ], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 2 } }
  const parser = createSSEParser()
  const text = anthropicMessageToSSE(source)
  const events = [...parser.push(text), ...parser.flush()]
  const agg = createAnthropicAggregator()
  for (const ev of events) agg.push(ev)
  assert.equal(agg.result().content[0].text, "hello")
  assert.deepEqual(agg.result().content[1].input, { q: "café" })
})
