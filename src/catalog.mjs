// 动态模型目录：GET /v1/models（用同一把 sk- 密钥）
// 成功 TTL 10min / 失败 TTL 30s / inflight 去重 / 按密钥隔离缓存 / 失败回退静态兜底。
// 上游目录只给 id（偶尔给 context_length / vision），拿不到的一律按保守下限，不从名字猜能力。
//
// 取消语义（AC8 同型）：共享任务只绑内部 AbortController + 硬 deadline；
// 每个调用方的 signal 只进入各自的 race，不直连底层 fetch。
// 引用计数归零才 abort 内部 ctrl（并 cancel body）；仍有搭车方时只让该调用方退出。
// 缓存记账全部收在共享任务内部；所有返回路径给深拷贝，杜绝调用方改值穿透缓存。
import { BASE, FLOOR, MODEL_DEFS, modelEntry, modelsForProvider, sdkFor } from "./provider.mjs"
import { parseJsonSafe, readTextBounded, isErrorEnvelope } from "./errors.mjs"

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

// 深拷贝且保留 FELL_BACK symbol（structuredClone 会丢 symbol，必须显式补回）。
function cloneModels(models) {
  const copy = structuredClone(models)
  return withFellBack(copy, models?.[FELL_BACK] === true)
}

function abortError(reason) {
  return reason instanceof Error ? reason : new DOMException(String(reason ?? "aborted"), "AbortError")
}

// 只认结构化取消信号；TimeoutError / 文案带 abort 字样都不是用户取消。
function isCancel(err) {
  return err?.name === "AbortError" || err?.code === "ABORT_ERR"
}

// 只认有限 number 或非空纯数字字符串；true/[7]/对象一律丢弃，不洗成 1/7。
function positiveNum(v) {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v
  if (typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim())) {
    const n = Number(v.trim())
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

function pickName(...candidates) {
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim()
  }
  return undefined
}

export function createCatalogReader({ fetchImpl, getKey, userAgent, log = () => {} }) {
  const cache = new Map() // key → { at, models, fellBack }
  const inflight = new Map() // key → { promise, ctrl, refs }

  function staticFallback() {
    return withFellBack(modelsForProvider(), true)
  }

  async function fetchLive(key, signal) {
    const res = await fetchImpl(`${BASE}/models`, {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, "x-api-key": key, "user-agent": userAgent, "accept-encoding": "identity" },
      signal,
    })
    if (!res.ok) {
      const text = await readTextBounded(res, { maxBytes: 64 * 1024, timeoutMs: 5000, signal })
      throw new Error(`models ${res.status} ${text.slice(0, 200)}`)
    }
    const text = await readTextBounded(res, { maxBytes: 2 * 1024 * 1024, timeoutMs: 10_000, signal })
    const payload = parseJsonSafe(text)
    // 200 错误信封（success:false / 认证码）不能当成功目录缓存 10min。
    if (payload && isErrorEnvelope(payload)) throw new Error(`models 错误信封 ${payload.code ?? payload.error?.code ?? ""}`)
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
      const context = positiveNum(raw?.context_length) ?? base.context
      const output = positiveNum(raw?.max_output_tokens) ?? base.output
      const image = typeof raw?.vision === "boolean" ? raw.vision : base.image
      const name = pickName(typeof raw === "object" ? raw?.name : undefined, typeof raw === "object" ? raw?.display_name : undefined, base.name, id) ?? id
      const def = {
        ...base,
        id,
        name,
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

  // 共享任务：内部 ctrl + 硬 deadline race；忽略 signal 的传输也能到点落定，迟到响应 cancel body。
  function startTask(key) {
    const ctrl = new AbortController()
    let timer
    let settled = false
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        settled = true
        ctrl.abort(new DOMException("models timeout", "TimeoutError"))
        reject(new DOMException("models timeout", "TimeoutError"))
      }, FETCH_TIMEOUT_MS)
    })
    const run = fetchLive(key, ctrl.signal)
    // 迟到响应（传输忽略 signal）：deadline 已落定后到达的 res 必须 cancel body，不留挂死连接。
    run.catch(() => {})
    const promise = Promise.race([run, deadline])
      .then((models) => {
        const marked = withFellBack(models, false)
        cache.set(key, { at: Date.now(), models: marked, fellBack: false })
        return marked
      })
      .catch((err) => {
        if (isCancel(err)) return staticFallback() // 取消不写失败缓存
        log(`catalog failed: ${err?.message ?? err}`)
        const fallback = staticFallback()
        cache.set(key, { at: Date.now(), models: fallback, fellBack: true })
        return fallback
      })
      .finally(() => {
        settled = true
        clearTimeout(timer)
        // 只删自己这一代：取消后可能已有新任务接管同 key，误删会把新任务变成孤儿。
        if (inflight.get(key) === entryRef) inflight.delete(key)
      })
    const entryRef = { promise, ctrl, refs: 0, isSettled: () => settled }
    return entryRef
  }

  // 调用方独立 race：共享结果 vs 自己的 abort；abort 时 refs--，归零才掐断共享任务并摘除 inflight。
  function join(entry, signal, key) {
    entry.refs += 1
    const release = () => {
      entry.refs -= 1
      if (entry.refs === 0) {
        entry.ctrl.abort(abortError("cancelled"))
        if (inflight.get(key) === entry) inflight.delete(key)
      }
    }
    if (!signal) return entry.promise.finally(release)
    if (signal.aborted) {
      release()
      return Promise.resolve(staticFallback())
    }
    return new Promise((resolve) => {
      let done = false
      const finish = (v) => {
        if (done) return
        done = true
        signal.removeEventListener("abort", onAbort)
        release()
        resolve(v)
      }
      const onAbort = () => finish(staticFallback())
      signal.addEventListener("abort", onAbort, { once: true })
      entry.promise.then(finish, () => finish(staticFallback()))
    })
  }

  return {
    async read(key, { signal } = {}) {
      if (!key) return staticFallback()
      if (signal?.aborted) return staticFallback() // preabort：不发上游请求
      const hit = cache.get(key)
      const now = Date.now()
      if (hit && now - hit.at < (hit.fellBack ? FAIL_TTL_MS : TTL_MS)) return cloneModels(hit.models)
      let entry = inflight.get(key)
      if (!entry) {
        entry = startTask(key)
        inflight.set(key, entry)
      }
      const models = await join(entry, signal, key)
      return cloneModels(models)
    },
  }
}
