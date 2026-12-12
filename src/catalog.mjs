// 动态模型目录：GET /v1/models（用同一把 sk- 密钥）
// 成功 TTL 10min / 失败 TTL 30s / inflight 去重 / 按密钥隔离缓存 / 失败回退静态兜底。
// 站点上游目录不带模态与上下文信息，所以合并静态 def 的元数据（否则刷新一次就把多模态/推理降级成纯文本）。
import { BASE, MODEL_DEFS, modelEntry, modelsForProvider, sdkFor } from "./provider.mjs"

const TTL_MS = 10 * 60_000
const FAIL_TTL_MS = 30_000

function guessFeatures(id) {
  const name = String(id).toLowerCase()
  const vision = !/(coder|embed|tts|whisper|audio|image-gen)/.test(name)
  const reasoning = /^claude-(opus|sonnet|haiku)|^(gpt-6|gpt-5|codex|o[1-9])/.test(name)
  return { image: vision, reasoning }
}

export function createCatalogReader({ fetchImpl, getKey, userAgent, log = () => {} }) {
  const cache = new Map() // key → { at, models, fellBack }
  const inflight = new Map()

  function staticFallback() {
    return { models: modelsForProvider(), fellBack: true }
  }

  async function fetchLive(key) {
    const res = await fetchImpl(`${BASE}/models`, {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, "x-api-key": key, "user-agent": userAgent, "accept-encoding": "identity" },
    })
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throw new Error(`models ${res.status} ${text.slice(0, 200)}`)
    }
    const payload = await res.json().catch(() => null)
    const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : []
    if (!list.length) throw new Error("models 列表为空")
    const staticDefs = new Map(MODEL_DEFS.map((d) => [d.id, d]))
    const out = {}
    for (const raw of list) {
      const id = typeof raw === "string" ? raw : raw?.id
      if (typeof id !== "string" || !id.trim()) continue
      const base = staticDefs.get(id) ?? {}
      const guessed = guessFeatures(id)
      const def = {
        ...base,
        id,
        name: (typeof raw === "object" && (raw.name ?? raw.display_name)) || base.name || id,
        context: Number.isFinite(raw?.context_length) ? raw.context_length : base.context,
        output: Number.isFinite(raw?.max_output_tokens) ? raw.max_output_tokens : base.output,
        reasoning: typeof raw?.reasoning === "boolean" ? raw.reasoning : (base.reasoning ?? guessed.reasoning),
        image: typeof raw?.vision === "boolean" ? raw.vision : (base.image ?? guessed.image),
        npm: base.npm ?? sdkFor(id),
      }
      out[id] = modelEntry(def, { dynamic: true })
    }
    if (!Object.keys(out).length) throw new Error("models 列表无可识别 id")
    return out
  }

  return {
    async read(key) {
      if (!key) return staticFallback().models
      const hit = cache.get(key)
      const now = Date.now()
      if (hit && now - hit.at < (hit.fellBack ? FAIL_TTL_MS : TTL_MS)) return hit.models
      const running = inflight.get(key)
      if (running) return running
      const task = (async () => {
        try {
          const models = await fetchLive(key)
          cache.set(key, { at: Date.now(), models, fellBack: false })
          return models
        } catch (err) {
          log(`catalog failed: ${err?.message ?? err}`)
          const fallback = staticFallback()
          cache.set(key, { at: Date.now(), models: fallback.models, fellBack: true })
          return fallback.models
        } finally {
          inflight.delete(key)
        }
      })()
      inflight.set(key, task)
      return task
    },
  }
}
