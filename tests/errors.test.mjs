import test from "node:test"
import assert from "node:assert/strict"
import { isAuthCode, isErrorEnvelope, normalizeVendorError, codeOf, messageOf } from "../src/errors.mjs"

test("codeOf / messageOf：兼容网关字符串码与嵌套 error 对象", () => {
  assert.equal(codeOf({ code: "INVALID_API_KEY" }), "INVALID_API_KEY")
  assert.equal(codeOf({ error: { code: "stream_required" } }), "stream_required")
  assert.equal(codeOf({ error: { type: "rate_limit_error" } }), "rate_limit_error")
  assert.equal(messageOf({ error: { message: "overloaded" } }), "overloaded")
  assert.equal(codeOf(null), "")
  assert.equal(messageOf(undefined), "")
})

test("isAuthCode：大小写不敏感，只认账号级码", () => {
  for (const c of ["INVALID_API_KEY", "invalid_api_key", "AUTH_UNAUTHORIZED", "api_key_expired", "api key required"]) {
    assert.equal(isAuthCode(c), true, c)
  }
  for (const c of ["", "stream_required", "model_unavailable", "rate_limit_error", "OK"]) {
    assert.equal(isAuthCode(c), false, c)
  }
})

test("isErrorEnvelope：不把正常响应当错误", () => {
  assert.equal(isErrorEnvelope({ code: "INVALID_API_KEY", message: "x" }), true)
  assert.equal(isErrorEnvelope({ error: { code: "stream_required", message: "x" } }), true)
  assert.equal(isErrorEnvelope({ type: "error", error: { message: "x" } }), true)
  assert.equal(isErrorEnvelope({ content: [{ type: "text", text: "hi" }] }), false)
  assert.equal(isErrorEnvelope({ choices: [] }), false)
  assert.equal(isErrorEnvelope({ }), false)
  assert.equal(isErrorEnvelope(null), false)
})

test("401 与账号码 → expired；5xx → 503 且无 signIn", () => {
  const a = normalizeVendorError(401, { code: "INVALID_API_KEY" })
  assert.equal(a.status, 401)
  assert.equal(a.signIn, "expired")
  const b = normalizeVendorError(500, { message: "boom" })
  assert.equal(b.status, 503)
  assert.equal(b.signIn, undefined)
})

test("模型级码 → 404 + kept，只有该模型被搁置", () => {
  for (const code of ["model_not_found", "model_unavailable", "unsupported_model"]) {
    const e = normalizeVendorError(400, { code })
    assert.equal(e.status, 404, code)
    assert.equal(e.signIn, "kept")
  }
})

test("stream_required / unsupported_endpoint 各自归一", () => {
  const a = normalizeVendorError(400, { error: { code: "stream_required", message: "只支持流式" } })
  assert.equal(a.status, 400)
  assert.equal(a.code, "stream_required")
  assert.equal(a.message, "只支持流式")
  const b = normalizeVendorError(404, { error: { code: "unsupported_endpoint", message: "only Responses" } })
  assert.equal(b.status, 404)
  assert.equal(b.code, "unsupported_endpoint")
})

test("403 → 403 kept（分组/白名单/风控不是账号失效）", () => {
  const e = normalizeVendorError(403, { code: "group_forbidden", message: "no group" })
  assert.equal(e.status, 403)
  // 403 必须显式 kept：宿主看到 kept 才会保留凭据（不标 expired，也不静默丢账号）
  assert.equal(e.signIn, "kept")
})
