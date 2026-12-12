import test from "node:test"
import assert from "node:assert/strict"
import { createSSEParser, parseFrame } from "../src/sse.mjs"
import { createAnthropicAggregator, anthropicMessageToSSE } from "../src/anthropic.mjs"
import { createResponsesAggregator, responsesToSSE } from "../src/responses.mjs"

function frame(event, payload) {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
}

function feedAll(text, chunkSize = Infinity) {
  const parser = createSSEParser()
  const agg = createAnthropicAggregator()
  let out = []
  if (chunkSize === Infinity) {
    out = parser.push(text)
    for (const ev of out) agg.push(ev)
  } else {
    for (let i = 0; i < text.length; i += chunkSize) {
      for (const ev of parser.push(text.slice(i, i + chunkSize))) agg.push(ev)
    }
  }
  for (const ev of parser.flush()) agg.push(ev)
  return agg
}

const TEXT_STREAM = [
  frame("message_start", {
    type: "message_start",
    message: { id: "msg_1", model: "claude-sonnet-4-5", role: "assistant", content: [], usage: { input_tokens: 12, cache_read_input_tokens: 5, output_tokens: 0 } },
  }),
  frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "He" } }),
  frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "llo" } }),
  frame("content_block_stop", { type: "content_block_stop", index: 0 }),
  frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } }),
  frame("message_stop", { type: "message_stop" }),
].join("")

test("SSE 解析器：CRLF 与任意切片都不丢帧", () => {
  const crlf = TEXT_STREAM.replace(/\n/g, "\r\n")
  for (const size of [1, 3, 7, 13, Infinity]) {
    const agg = feedAll(crlf, size)
    const msg = agg.result()
    assert.equal(msg.content[0].text, "Hello", `chunk=${size}`)
  }
})

test("聚合：文本 + usage（含缓存 token）保真", () => {
  const msg = feedAll(TEXT_STREAM).result()
  assert.equal(msg.id, "msg_1")
  assert.equal(msg.model, "claude-sonnet-4-5")
  assert.equal(msg.type, "message")
  assert.equal(msg.stop_reason, "end_turn")
  assert.deepEqual(msg.usage, { input_tokens: 12, cache_read_input_tokens: 5, output_tokens: 7 })
})

test("聚合：tool_use 的 partial_json 被解析成对象", () => {
  const stream = [
    frame("message_start", { type: "message_start", message: { id: "m", model: "claude", content: [], usage: { input_tokens: 1, output_tokens: 0 } } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"ci' } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: 'ty":"SH"}' } }),
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
    frame("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } }),
    frame("message_stop", { type: "message_stop" }),
  ].join("")
  const msg = feedAll(stream).result()
  assert.equal(msg.content[0].type, "tool_use")
  assert.equal(msg.content[0].name, "get_weather")
  assert.deepEqual(msg.content[0].input, { city: "SH" })
  assert.equal(msg.stop_reason, "tool_use")
  assert.equal("_json" in msg.content[0], false)
  assert.equal("_initialInput" in msg.content[0], false)
})

test("聚合：半截 JSON 不炸，input 仍是对象并报不完整", () => {
  const stream = [
    frame("message_start", { type: "message_start", message: { id: "m", model: "c", content: [], usage: {} } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "n", input: {} } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"a":' } }),
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
  ].join("")
  const agg = feedAll(stream)
  const block = agg.result().content[0]
  assert.deepEqual(block.input, {})
  // 新契约：半截工具参数必须显式报错，不把空壳工具当有效调用。
  assert.ok(agg.error, "半截 JSON 必须留下错误标记")
  assert.equal(agg.error.type, "api_error")
})

test("聚合：thinking / signature 增量", () => {
  const stream = [
    frame("message_start", { type: "message_start", message: { id: "m", model: "c", content: [], usage: {} } }),
    frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "想了" } }),
    frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } }),
    frame("content_block_stop", { type: "content_block_stop", index: 0 }),
  ].join("")
  const block = feedAll(stream).result().content[0]
  assert.equal(block.type, "thinking")
  assert.equal(block.thinking, "想了")
  assert.equal(block.signature, "sig")
})

test("聚合：error 事件被记录（外层据此抛错，不折成正文）", () => {
  const agg = feedAll(frame("error", { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }))
  assert.deepEqual(agg.error, { type: "overloaded_error", message: "Overloaded" })
})

test("parseFrame：多行 data 用换行拼接、注释行忽略", () => {
  const ev = parseFrame(": keepalive\nevent: message_delta\ndata: {\"type\":\"message_delta\",\ndata: \"delta\":{}}")
  assert.equal(ev.event, "message_delta")
  assert.deepEqual(ev.json, { type: "message_delta", delta: {} })
})

test("parseFrame：[DONE] 被识别为终止帧", () => {
  const ev = parseFrame("data: [DONE]")
  assert.equal(ev.done, true)
})

test("反向：message → SSE 再生能还原文本与 usage", () => {
  const msg = { id: "m1", model: "c", role: "assistant", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 4 } }
  const round = feedAll(anthropicMessageToSSE(msg)).result()
  assert.equal(round.content[0].text, "hi")
  assert.equal(round.stop_reason, "end_turn")
  assert.equal(round.usage.input_tokens, 3)
  assert.equal(round.usage.output_tokens, 4)
})

test("Responses 聚合：以 response.completed 的完整对象为准", () => {
  const stream = [
    frame("response.created", { type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress", output: [] } }),
    frame("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, delta: "hi" }),
    frame("response.completed", { type: "response.completed", response: { id: "resp_1", object: "response", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "hi" }] }], usage: { input_tokens: 5, output_tokens: 2 } } }),
  ].join("")
  const parser = createSSEParser()
  const agg = createResponsesAggregator()
  for (const ev of parser.push(stream)) agg.push(ev)
  const res = agg.result()
  assert.equal(res.id, "resp_1")
  assert.equal(res.status, "completed")
  assert.equal(res.usage.input_tokens, 5)
})

test("Responses 聚合：缺 completed 时用增量拼最小对象", () => {
  const stream = [
    frame("response.created", { type: "response.created", response: { id: "resp_2", status: "in_progress" } }),
    frame("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant" } }),
    frame("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, delta: "abc" }),
  ].join("")
  const parser = createSSEParser()
  const agg = createResponsesAggregator()
  for (const ev of parser.push(stream)) agg.push(ev)
  const res = agg.result()
  assert.equal(res.output[0].content[0].text, "abc")
})

test("Responses 反向：JSON → SSE 包含 created/completed 与 [DONE]", () => {
  const text = responsesToSSE({ id: "resp_3", output: [] })
  assert.match(text, /response\.created/)
  assert.match(text, /response\.completed/)
  assert.match(text, /\[DONE\]/)
})
