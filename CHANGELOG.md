# Changelog

## 0.1.3

红队复核轮：三路独立红队（契约 / 协议 / 测试门禁）对着 0.1.2 实际二进制打，
确认 8 类缺陷（含 2 个 P1）并全部修掉，测试 143 → 182，另补 4 处门禁漏洞。

### 修复（按严重度）

- **P1 `log is not defined`：一帧坏 data 毁掉整段回答（502）**。`collectStream` 里「未解析帧」告警引用了闭包外的 `log`，任何上游发来的非 JSON `data:` 行（`data: ping`、`data: [DONE] ` 带尾空格、被截断的 JSON）都会抛 `ReferenceError` → 502 `aggregate_failed`，而正文其实已经在缓冲里。改为把 `log` 作为参数传入，并用可注入的空函数兜底；告警绝不再成为失败点。
- **P1 `windows[].used` 传了 USD 绝对值**：宿主把 `used` 当**百分比**（0–100）渲染与排序。limit 3 / used 3 的耗尽窗口原显示 `3%`，且 `used >= 98` 的「最后消耗」判定永不触发。现在 `used = used/limit*100`（保留 2 位、夹在 0–100），绝对值另放 `amount`。
- **P1 死 key 报 `403 forbidden / kept`**：401 + `{"type":"error","error":{"type":"authentication_error"}}` 落进「模型级」降级分支，宿主永远不提示重新登录。`authentication_error` 纳入 `AUTH_CODES`，并把降级收窄到真正的模型/白名单码（`model_*` / `permission_error` / `forbidden` / "not available for this group"）。
- **P2 `response.completed` 空壳 output 吞掉全部 delta**：原逻辑「`output` 非空就照抄」，而 `[{type:"message",content:[]}]`、`[{...text:""}]` 都是非空。改用 `hasReadableOutput()` 判定是否真有可读内容，空壳一律用 delta 回填。
- **P2 abort 落在挂起的 `reader.read()` 上变 502**：真实的 `AbortError` 从 `read()` 抛出时，原来被当成聚合失败。现在映射为 499 `cancelled`。
- **P2 带内 `invalid_request_error` / `permission_error` / `not_found_error` 全落 502**：站点强制流式，首字节之后的错误只能走带内帧，这三类原来没有码表映射，上下文超长/参数非法/分组受限都被宿主当上游故障重试。现在分别归一到 400 / 403 `kept` / 404 `kept`。
- **P2 GET/`count_tokens` 分支吃 `content-type` 豁免**：`200 + {"code":"INVALID_API_KEY"}` 而 content-type 是 `text/plain`/`text/html` 时被当成功正文透传。改为不论 content-type 都解析并判错误信封。
- **P3**：GET 分支带内 429 缺 `retry-after`；`text/plain` 伪 SSE 抢救路径丢 `x-magpie-sign-in` / `retry-after`；`codeOf` 把 `body.type`（如 `"message"`）当业务码，使合法空 content 被误判错误信封；目录读取出 `__proto__` id 会改模型表原型并拖垮整份目录；宿主取消目录请求会把静态兜底写进 30s 失败缓存；额度单飞共享首个调用方的 `signal`（发起方取消毒化搭车方）且取消会写 5s 失败缓存；额度手动刷新（`asked`/`printOnly`）不跳缓存。

### 门禁

- **`node --test` 空目录也全绿**：新增 `scripts/gate-tests.mjs`（`npm test` 走它），断言必需 13 个测试文件齐全 + 运行条数 ≥ 182 基线 + `pass === tests`。删掉整份回归文件或清空 `tests/` 都会红。
- **扫描器把自己豁免了**：`scripts/check.mjs` 与 `tests/contract.test.mjs` 原来互相排除，等于把最该扫的两个文件放过。现在用字符串拼接构造正则（避免自匹配），全量扫描 29 个文件，新增 `sk-` / `ghp_` / `xox` / `AKIA` / `Bearer` 五类凭据面。
- **图标只做 base64 正则**：新增解码后 SVG 结构校验（必须以 `<svg` 开头、`</svg>` 收尾、属性都带引号）。
- **`auth.maxConcurrency` 与 manifest 漂移**：新增一致性检查。
- **CI**：加 `timeout-minutes: 15` 与 `concurrency`（同 ref 只跑最新），push 限定 `main`。

### 测试

- 新增 `tests/redfix.test.mjs`（38 项）：每类修复一条锁，含坏帧三态、completed 空壳三态、挂起 read 上的 abort、8 类带内错误类型表、3×3 content-type 漂移网格、GET 带内 429 头、伪 SSE 头一致性、合法空 content、401 降级 / 不降级双例、目录取消不毒化 + 原型名 id、额度单飞取消隔离、手动刷新跳缓存、HEAD 透传。
- 更新 `usage` / `runtime` / `contract` 中把 `used` 断言成绝对值的 4 处（语义变更必须同步锁）。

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
