# Changelog

## 0.1.2

收尾轮：把「已知但不阻塞」的小项全部补上，并给每条补丁加回归锁（测试 93 → 143）。

### 修复

- **请求体上限按字节而非字符算**：`bodyToText` 原来用 `text.length` 判 16 MiB，中文/emoji 会被严重低估（1 个汉字 3 字节）。改为 `Buffer.byteLength(text, "utf8")`，非 ASCII 大包现在会被正确 413。
- **SSE carry 护栏同样按字节**：原来 1 MiB 上限按字符算，35 万个汉字（1.05 MB）能混过去并吃满内存。改为 UTF-8 字节计数，ASCII 走快速路径不额外分配。
- **只有根端点强制 `stream:true`**：`/responses/get`、`/responses/compact`、`/messages/count_tokens` 被误加 `stream:true` 会让站点报错。改为只对 `/messages` 与 `/responses` 强制。
- **读凭据失败不再回 401**：`getAuth()` 抛错时原返回 401 + `signIn: expired`，宿主会当成「需要重新登录」把人踢下线。改为 503 `credential_unavailable` + `signIn: kept`。
- **宿取消即停**：`collectStream` 增加 `signal` 透传，请求被取消时立刻终止读流并回 499 `cancelled`，不再白烧上游配额到流自然结束。
- **目录请求跟随宿主取消**：`provider.models` 的 `ctx.signal`/`ctx.abort` 现在真正并入目录 fetch 的 AbortSignal（`AbortSignal.any`），切页/换 provider 时不再占着 15s 超时。
- **Responses 空 output 回填**：少数网关的 `response.completed` 只回 `{id, usage, status}`（output 为 `[]` 或缺字段），原实现直接照抄该对象，导致整段回答凭空消失。现在只用 delta 累积补回 `output`，其余字段仍以 completed 为准。

### 变更

- **额度缓存窗口**：成功 30s → 60s，失败 15s → 5s。成功时少打站点，失败时能更快自愈。
- **额度错误文案带重试时间**：429/5xx 且上游给了 `retry-after` 时，卡片文案追加「（Ns 后可重试）」；仍然绝不标 `expired`。
- **上限可调**：新增 `OPENMINDS_CONTEXT` / `OPENMINDS_OUTPUT`，用于按实际分组调整上下文与输出上限（站点 `/v1/models` 不声明这两个值）。非法值被忽略。
- **README** 补「可调参数」「故障排查」全量错误码（413/499/504/403/503 等）与测试分层表。
- `scripts/check.mjs` 的编码门禁提示词如实描述扫描面（原来把 md/json/yml 也算成「JS 文件」）。

### 测试

- 新增 `tests/behavior.test.mjs`（13 项）：两种协议的真实请求形状、强制流式、SSE 聚合、工具调用拼装、401/403/429/404 错误还原、`text/plain` 伪 SSE、请求 id 保留、响应头去 `content-length`。
- 新增 `tests/selfcheck.test.mjs`（13 项）：单一插件导出、`config(cfg)` 只补缺、`auth.methods` 形状、无凭据回退标记、`_internal` 不泄密、版本一致。
- 新增 `tests/models.test.mjs`（10 项）：静态/动态模型同源、五类布尔齐全、`tool_call`/`toolcall` 位置、limit 合法、`cost` 不写 `undefined`、上限覆盖环境变量生效与非法值忽略。
- 新增 `tests/patches-012.test.mjs`（14 项）：字节级 carry 护栏、取消传播、额度 TTL 与瞬态文案、`completed` 缺 output 的三种回填场景。

## 0.1.1

- 修 `isAuthCode` 词序（`api key required` 这类「名词在前」的文案不再漏判）。
- 修 `check.mjs` 在 Windows 上用裸盘符路径动态 import 报 `ERR_UNSUPPORTED_ESM_URL_SCHEME`。
- 修 `catalog.test.mjs` 语法错误与模型数量断言。
- 修 relay TDZ（`isCountTokens` 在初始化前被引用）。
- 修 `normalizeVendorError(200, rate_limit_error)` 被误判 502，改为 429。
- 补 keepalive-only 僵死流检测、504 `incomplete_stream`/`incomplete_tool_call`、未解析帧告警、304/204 透传、`text/plain` SSE 抢救、429 `retry-after`。

## 0.1.0

首发：API Key 登录、Anthropic Messages + OpenAI Responses 双协议反代、强制流式、SSE 聚合、工具调用、模型目录、额度卡片。
