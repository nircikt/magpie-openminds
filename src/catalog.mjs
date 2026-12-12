// 动态模型目录：GET /v1/models（用同一把 sk- 密钥）
// 成功 TTL 10min / 失败 TTL 30s / inflight 去重 / 按密钥隔离缓存 / 失败回退静态兜底。
// 上游目录只给 id（偶尔给 context_length / vision），拿不到的一律按保守下限，不从名字猜能力。
import { BASE, FLOOR, MODEL_DEFS, modelEntry, modelsForProvider, sdkFor } from "./provider.mjs"
import { parseJsonSafe, readTextBounded } from "./errors.mjs"

const TTL_MS = 10 * 60_000
const FAIL_TTL_MS = 30_000
const FETCH_TIMEOUT_MS = 15_000
export const FELL_BACK = Symbol.for("magpie.fellBack")

function withFellBack(models, fellBack) {
  try {
    Object.defineProperty(models, FELL_BACK, { value: fellBack, enumerable: false, configurable: true })
  } catch {
    /* 冻结对象就算了，标记只是给宿主看的 */
  }
  return models
}

export function createCatalogReader({ fetchImpl, getKey, userAgent, log = () => {} }) {
  const cache = new Map() // key → { at, models, fellBack }
  const inflight = new Map()

  // AbortSignal.any 在 Node 20+ 才有；没有就退回调用方 signal（够用，不会更糟）
  function safeAny(signals) {
    try {
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") return AbortSignal.any(signals)
    } catch {
      /* 任一 signal 异常就退回单 signal */
    }
    return signals[0]
  }

  function staticFallback() {
    return withFellBack(modelsForProvider(), true)
  }

  async function fetchLive(key, signal) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new Error("models timeout")), FETCH_TIMEOUT_MS)
    // 调用方 signal 一到就掐断（宿主切页/换 provider 时不该继续等 15s）
    const merged = signal ? safeAny([signal, ctrl.signal]) : ctrl.signal
    let res
    try {
      res = await fetchImpl(`${BASE}/models`, {
        method: "GET",
        headers: { authorization: `Bearer ${key}`, "x-api-key": key, "user-agent": userAgent, "accept-encoding": "identity" },
        signal: merged,
      })
    } finally {
      clearTimeout(timer)
    }
    if (!res.ok) {
      const text = await readTextBounded(res, { maxBytes: 64 * 1024, timeoutMs: 5000 })
      throw new Error(`models ${res.status} ${text.slice(0, 200)}`)
    }
    const text = await readTextBounded(res, { maxBytes: 2 * 1024 * 1024, timeoutMs: 10_000 })
    const payload = parseJsonSafe(text)
    const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : []
    if (!list.length) throw new Error("models 列表为空")
    const staticDefs = new Map(MODEL_DEFS.map((d) => [d.id, d]))
    const out = {}
    let known = 0
    for (const raw of list) {
      const id = typeof raw === "string" ? raw : raw?.id
      if (typeof id !== "string" || !id.trim()) continue
      // 原型名 id 会改整张表的原型（__proto__）或被数组/对象原型吃掉，必须跳过（AF4）。
      if (["__proto__", "prototype", "constructor"].includes(id)) continue
      const base = staticDefs.get(id) ?? {}
      if (staticDefs.has(id)) known += 1
      const contextNum = Number(raw?.context_length)
      const outputNum = Number(raw?.max_output_tokens)
      const context = Number.isFinite(contextNum) && contextNum > 0 ? contextNum : base.context
      const output = Number.isFinite(outputNum) && outputNum > 0 ? outputNum : base.output
      const image = typeof raw?.vision === "boolean" ? raw.vision : base.image
      const def = {
        ...base,
        id,
        name: (typeof raw === "object" && (raw.name ?? raw.display_name)) || base.name || id,
        ...(Number.isFinite(context) ? { context } : {}),
        ...(Number.isFinite(output) ? { output } : {}),
        ...(typeof raw?.reasoning === "boolean" ? { reasoning: raw.reasoning } : typeof base.reasoning === "boolean" ? { reasoning: base.reasoning } : {}),
        ...(typeof image === "boolean" ? { image } : {}),
        npm: base.npm ?? sdkFor(id),
      }
      out[id] = modelEntry(def, { dynamic: true })
    }
    if (!Object.keys(out).length) throw new Error("models 列表无可识别 id")
    log(`catalog ok: ${Object.keys(out).length} models (${known} 有静态元数据，其余按保守下限 ${FLOOR.context}/${FLOOR.output})`)
    return out
  }

  return {
    async read(key, { signal } = {}) {
      if (!key) return staticFallback()
      const hit = cache.get(key)
      const now = Date.now()
      if (hit && now - hit.at < (hit.fellBack ? FAIL_TTL_MS : TTL_MS)) return hit.models
      const running = inflight.get(key)
      if (running) return running
      const task = (async () => {
        try {
          const models = withFellBack(await fetchLive(key, signal), false)
          cache.set(key, { at: Date.now(), models, fellBack: false })
          return models
        } catch (err) {
          // 取消 ≠ 失败：宿主切页触发 abort 后不能写 30s 失败缓存，否则下一页仍只看到静态兜底。
          if (signal?.aborted || err?.name === "AbortError" || /abort/i.test(err?.message ?? "")) {
            inflight.delete(key)
            return staticFallback()
          }
          log(`catalog failed: ${err?.message ?? err}`)
          const fallback = staticFallback()
          cache.set(key, { at: Date.now(), models: fallback, fellBack: true })
          return fallback
        } finally {
          inflight.delete(key)
        }
      })()
      inflight.set(key, task)
      return task
    },
  }
}
