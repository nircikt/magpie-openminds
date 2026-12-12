// provider 事实 + 模型工厂 —— 不放协议细节
//
// 站点事实（2026-12-13 实测 openminds.one）：
//   · 网关基址 /v1，鉴权 header 支持 Authorization: Bearer / x-api-key / x-goog-api-key。
//   · POST /v1/messages（Anthropic Messages）与 POST /v1/responses（OpenAI Responses）存在；
//     POST /v1/chat/completions 被站点主动拒绝（404 + unsupported_endpoint），文案要求改用 Responses。
//   · 两者都只接受 stream:true，否则回 {"error":{"code":"stream_required"}}。
//   · GET /v1/models 用同一把 sk- 密钥可读；GET /v1/usage 当前 key 分组实测 404 unsupported_endpoint（仍保留兼容映射）。
//
// 因此本插件不实现 OpenAI Chat Completions，而是按模型族给宿主指定 npm：
//   claude / 其它 Anthropic 系 → @ai-sdk/anthropic → {BASE}/messages
//   gpt / codex / oN           → @ai-sdk/openai    → {BASE}/responses
// 站点强制流式的补丁在 src/relay.mjs（强制 stream:true，非流式调用由 SSE 聚合还原）。
import { createRequire } from "node:module"

export const PROVIDER = "openminds"
export const PROVIDER_NAME = "OpenMinds" // 只是本插件的 JS 常量，不是 magpie 契约；改名时与 package.json magpie.name 同步
export const BASE = "https://openminds.one/v1"
export const SDK_ANTHROPIC = "@ai-sdk/anthropic"
export const SDK_RESPONSES = "@ai-sdk/openai"
export const SDK = SDK_ANTHROPIC // provider 级默认协议
// 图标从 package.json 读，与 magpie.icon 保持一处真源
export const ICON = createRequire(import.meta.url)("../package.json").magpie.icon

// capabilities.input/output 五类布尔；只写 {text:true} 不算厂商表态，会被 models.dev 投票误判
export const TEXT_ONLY = { text: true, image: false, audio: false, video: false, pdf: false }

// 协议按模型族决定（站点两条端点互不通用，见文件头）
export function sdkFor(id) {
  const name = String(id ?? "")
  return /^(gpt|codex|o[1-9])/i.test(name) ? SDK_RESPONSES : SDK_ANTHROPIC
}

// 静态兜底模型：只在动态目录拉不到时展示。
// 只放站点自己提示过的 id（gpt-6.1-sol / gpt-6-astra 来自站点 404 文案）。
// context/output/image/reasoning 是保守缺省，不是站点 /v1/models 声明的字段；动态目录没给元数据时也按此兜底。
// 上限只说站点/厂商真报了的值；动态目录里没元数据的 id 用保守下限，绝不按名字编能力（skill §P4.2）。
export const FLOOR = { context: 32000, output: 8192 }

// 站点 /v1/models 不声明 context/output 元数据，不同分组的上限可能不同。
// 两个环境变量允许本机按实际分组调高/调低（不写死、也不假装是厂商声明）：
//   OPENMINDS_CONTEXT=1000000  OPENMINDS_OUTPUT=64000
function envLimit(name) {
  const raw = typeof process !== "undefined" ? process.env?.[name] : undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 10_000_000) : undefined
}
const CONTEXT_OVERRIDE = envLimit("OPENMINDS_CONTEXT")
const OUTPUT_OVERRIDE = envLimit("OPENMINDS_OUTPUT")
if (CONTEXT_OVERRIDE) FLOOR.context = CONTEXT_OVERRIDE
if (OUTPUT_OVERRIDE) FLOOR.output = OUTPUT_OVERRIDE

export const MODEL_DEFS = [
  // 站点实测：当前 key 的分组只暴露这两条 GPT id。
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", context: CONTEXT_OVERRIDE ?? 200000, output: OUTPUT_OVERRIDE ?? 32000, reasoning: true, image: true },
  { id: "gpt-6-astra", name: "GPT-6 Astra", context: CONTEXT_OVERRIDE ?? 200000, output: OUTPUT_OVERRIDE ?? 32000, reasoning: true, image: true },
]

// 统一产模型条目：静态(config)与动态(provider.models)共用，避免两处字段漂移。
// 上游真正接受的 id 用 api.id 表达；顶层工具字段按位置选 toolcall(动态)/tool_call(静态)。
export function modelEntry(def, { dynamic = false } = {}) {
  const topToolKey = dynamic ? "toolcall" : "tool_call"
  const upstreamId = def.upstreamId ?? def.id
  const contextLimit = typeof def.context === "number" ? def.context : FLOOR.context
  const outputLimit = typeof def.output === "number" ? def.output : FLOOR.output
  const npm = def.npm ?? sdkFor(def.id)
  const image = def.image === true
  return {
    id: def.id,
    name: def.name ?? def.id,
    api: { id: upstreamId, url: def.url ?? BASE, npm },
    status: "active",
    limit: { context: contextLimit, output: outputLimit },
    [topToolKey]: def.toolcall ?? true,
    attachment: def.attachment ?? image,
    free: def.free === true, // 只认厂商声明，不从 rate 反推
    ...(Number.isFinite(def.rate) ? { rate: def.rate } : {}),
    // cost 没有声明就整键省略（宿主对 undefined 会当对象/null 处理，序列化也不干净）
    ...(def.free ? { cost: { input: 0, output: 0 } } : def.cost ? { cost: def.cost } : {}),
    capabilities: {
      reasoning: def.reasoning ?? false,
      attachment: def.attachment ?? image,
      toolcall: def.toolcall ?? true, // capabilities 内恒为 toolcall
      input: { ...TEXT_ONLY, image, pdf: false, ...(def.inputCaps ?? {}) },
      output: { ...TEXT_ONLY, image: false, ...(def.outputCaps ?? {}) },
    },
    modalities: {
      input: image ? ["text", "image"] : ["text"],
      output: ["text"],
    },
  }
}

export const modelsForConfig = () => Object.fromEntries(MODEL_DEFS.map((d) => [d.id, modelEntry(d)]))
export const modelsForProvider = () => Object.fromEntries(MODEL_DEFS.map((d) => [d.id, modelEntry(d, { dynamic: true })]))
