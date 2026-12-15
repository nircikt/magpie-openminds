# Changelog

## 0.3.6

- 修复 Windows CI 的门禁元测试超时：完整嵌套测试套件在 Windows 使用 180 秒预算，其他平台及普通检查仍为 30 秒；新增跨平台预算回归锁，主基线 441→442。

## 0.3.5

- 参考 WorkBuddy 插件精简 README 与 Magpie 插件介绍，保留安装、登录和核心功能，详细使用、排障及安全说明移至 `docs/guide.md` 与现有协议文档。
- 安装验收改用当前分组可用的 GPT 模型，避免通用端点探测造成误判；聊天转发、领取、兑换和凭据存储行为不变。

## 0.3.4

### 修复（浏览器登录选项在宿主里「没读取到」）

- **oauth 登录回调改为独立于宿主登录作用域**：宿主把 `type:"oauth"` 登录跑在「新登录」作用域（`inScope(provider, key)`），当前 key 可能为空、账号桥可能指向新槽，导致原回调依赖 `resolveAccount` 成功而失败。现回调先试 `resolveAccount`，失败则退回磁盘唯一账号，再退回默认 `openminds` 槽（与 OmniAI `loginFromBrowser` 的 `getStoredAuth` 兜底同思路），多账号才提示先选定。
- **成功记录带回完整官网会话字段**：`access`/`refresh`/`expires`/`uid`/`accountId`/`metadata`，对齐宿主 `keptAs`/`save` 对 oauth 成功记录的保存语义（宿主源码：`"refresh" in r || "key" in r` 才保留，access 无 refresh 补空串）。聊天 Key 仍原样保留。
- 直接调 `importBrowserSession` 取完整会话（不再经工具层摘要），新增 `options.importBrowser` 测试接缝；回调 honoring 宿主传入的 `ctx.signal`。
- 失败指引细分：未登录官网 / 多账号需选定 / 浏览器存储被占用（关闭浏览器重试）。
- 新增 1 条契约回归（新登录作用域无当前账号时退回磁盘账号仍能导入）；主基线 440→441。

## 0.3.3

### 新增（账号/登录区的一键浏览器登录选项）

- **`auth.methods` 增加 `type:"oauth"` 登录方式**：在供应商设置的账号/登录区（与「API Key」「添加另一个密钥」同处）出现「导入浏览器官网登录（领取 / 兑换，保留现有 Key）」选项。点它即读取本机 Chrome/Edge 中已登录的 openminds.one 官网会话，校验后导入，聊天 API Key 原样保留。与 OmniAI 的浏览器导入登录同契约：`authorize` 即时返回 `{method:"auto", callback}`，不联网不抛错；真正读取浏览器只在用户点选后由 `callback` 执行。
- 导入成功返回 `type:"success"` 并保留 Key、标记 `metadata.sessionSource="browser"`；失败返回 `type:"failed"` 与友好指引（未登录官网 / 需先添加 API Key），不抛裸异常。
- `_internal` 暴露 `tools` 作测试接缝（不重新注册 MCP 工具面）。
- 新增 2 条契约回归（oauth 登录选项形状与即时 init、callback 成功保留 Key/失败回 failed）；`scripts/check.mjs` 增加 oauth 登录门禁。主基线 438→440。

## 0.3.2

### 改进（UI：一键从浏览器导入官网会话）

- **卡片入口新增「从浏览器导入」按钮**：不必先导航进服务页再找导入条。点它直接跳到服务页并自动完成一次浏览器导入（`?import=1`），把官网登录态导进插件。导入只读取浏览器登录并验证，不领额度、不兑换。
- **仅一个账号时自动选中**：`?import=1` 流程下若只有一个账号，自动选中并导入；多个账号时不静默挑选，提示先选账号。普通打开面板（无 `?import=1`）仍要求显式选账号，行为不变。
- 导入失败给出「先在浏览器登录 openminds.one」指引，不自动重试。
- 新增 5 条回归锁（入口按钮导航与锁定、单账号自动导入一次、导入失败不重试、多账号不静默导入、普通流程不自动选号/导入）；主基线 433→438。

## 0.3.1

### 修复（会话锁崩溃回收）

- **宿主在刷新中途被杀不再永久砖化面板**：旧实现用独占 `mkdir` 目录锁，且明确不做 TTL 抢锁——进程在持锁期间崩溃/被杀（热装、宿主重载）会留下孤儿锁目录，之后每次会话刷新都撞 `session_lock_busy` → 面板报「Console session refresh temporarily unavailable」并禁用全部按钮，只能手工 `rmdir` 恢复。
- 新实现按 **AC3 口径**回收：持锁者立即在锁目录内写 `owner.json {pid,createdAt,id}`；竞争者**仅在拿到正向死亡证据**（`process.kill(pid,0)` 抛 `ESRCH`）时才判陈旧，活 PID 永不抛 ESRCH，故活锁永不被抢；PID 复用只会把死锁误判成活（fail-safe 继续等待），不会把活锁误判成死。`owner.json` 缺失/损坏（mkdir→写文件之间崩溃的毫秒窗口）无死亡证据，保持等待。
- 回收用**原子 rename** 把陈旧锁搬走（两个竞争者恰一个成功），搬后复读 `owner.json` 确认仍死才删除；若期间 PID 被复用显得复活，则把锁原样放回（路径已被新主占用则留给操作者，不认领）。释放改为 `rm -r` 以清掉含 `owner.json` 的锁目录。
- 新增 5 条回归锁：死 PID 回收、活 PID 不抢（即便 mtime 极旧）、缺失/损坏 owner.json fail-safe、双竞争者回收同一死锁串行无残留、owner 戳携带本进程 PID 且被杀持有者可被下一进程回收。主基线 428→433。

## 0.3.0

### 变更（精简）

- **移除插件的 MCP 工具面**：不再向宿主注册 `claim_status`、`claim_daily`、`claim_rewards`、`redeem_code`、`redeem_history`、`import_browser_session`、`import_session` 七个工具，agent 的 MCP 工具列表里不再出现 `magpie-openminds_*`，也不再占用每轮的上下文。
- 领取、兑换、邀请奖励与官网会话导入仍可在供应商卡片的面板里完成，并继续与宿主每日签到、卡片动作共用同一业务层与持久防重记录；行为不变。
- 门禁改为反向断言（工厂不返回 `tool`），`scripts/check.mjs`、`tests/selfcheck.test.mjs`、`tests/integration-claim.test.mjs` 三处锁定「无 MCP 工具」；主基线维持 428。

## 0.2.4

### 修复（UI）

- **展开的面板可以收起了**：服务页头部新增「收起」（ESC 同效），退回触发它的两行卡片入口并恢复小高度；直接单独打开服务页时给出「关闭这张卡片」提示，不空转。卡片入口改用 `location.assign` 进入面板，保留一步历史；bfcache/重新载入回到入口时重新解锁按钮并重报 34–160px 高度，可再次展开。收起过程不读取、不提交任何账号状态。
- 新增 2 条回归锁（收起回退不 POST、独立页面提示、入口恢复可再进、HTTP 页面携带收起控件共 4 处断言）；主基线 426→428（镜像夹具基线 417）。

## 0.2.3

### 变更（UI）

- **面板与卡片入口改用 OmniAI 面板的视觉语言**：zinc 中性色阶、单一实心主按钮（宿主「保存」色调）、描边次级按钮、透明三级按钮（面板 / 重新载入），禁用态一律是同一控件 45% 透明度，不再出现灰化调色板；13px / 1.45 行高，按钮 30px、字段 30px、入口字段 34px。
- **卡片入口从三枚按钮改为两行**：第一行「福利码输入框 + 兑换福利码」，第二行「每日补满（实心主按钮）+ 面板（透明）」，与 OmniAI 入口同构；输入框内容随 `?code=` 带到兑换视图，服务页填入后从地址栏清除，仍不自动提交。
- 服务页头部账号选择器与「刷新状态 / 重新载入」并排成 `.bar`，兑换码为整行密码字段，区块标题／免责脚注与 OmniAI 同规格；高度上报区间与面板一致（200–620）。
- 新增回归锁：入口带码跳转、带码不自动提交、CSS 计量与透明按钮契约；主基线 424→426。

## 0.2.2

### 修复

- **只读请求瞬断自动重试**：面板页 `api()` 按端点白名单（账号/状态/历史）判幂等，不以 method 判读写；网络失败或 502/503/504 按 400ms/800ms 退避重试至多 2 次。兑换、领取、导入绝不自动重试，维持「发出不明即待核实」语义。
- **网络中断中文提示与一次性自愈**：账号读取三次均网络失败时显示中文重载提示，并在 2.5s 后补读一次（仅一次，不成循环）；成功后清除旧提示。改善重开卡片后偶发英文 `Failed to fetch` 与下拉停在「正在读取…」的表现。待核实写请求只提示核对历史，不诱导整页重载。
- 新增 5 条回归锁（账号瞬断自愈 / 兑换不重试且待核实文案不诱导重载 / 持续失败仅一次补读 / 只读 POST 状态重试 / 502 重试）；主基线 419→424。

## 0.2.1

### 修复

- **面板 UI 门禁令牌持久化**：令牌改为存储目录内 `openminds-panel-token.json`（首写者赢、损坏一次性替换、不可写时退化为进程内令牌）。宿主插件进程重载/端口所有权移交后，已打开的面页令牌不再失效，消除「页面已更新/已过期」403 抖动。
- **403 提示区分门禁与业务**：页面 `api()` 保留业务 `code`；仅无 code 的门禁 403 才提示「重新载入」，带 code 的业务 403（分组/白名单等）直接显示服务端文案，不再误导用户重载。
- 新增令牌持久化/损坏修复/跨实例共享回归锁，以及门禁 403 与业务 403 提示分流回归锁；主基线 416→419。

## 0.2.0

- 新增官网每日补满、升级进度、永久额度、Astra 自动累计余额与邀请奖励查询/领取；数值与规则来自服务端。
- 新增福利码确认兑换及分页历史；写前持久占位、跨入口防重，含糊结果先核查记录，不自动重发 POST。
- 新增供应商设置卡片「每日补满 / 兑换福利码」双入口、领取/兑换面板与七个同包工具；使用宿主每日签到调度，无额外定时器。
- 官网票据与聊天 key 分离：固定 origin 浏览器导入、身份核验、显式会话 JSON 导入、刷新轮换和账号绑定；Windows DPAPI 加密 sidecar，保留迁移前备份。
- `/v1/usage` 不可用时回退官网状态；每日余额扣除永久余额，额外钱包不伪造 used，官网会话失效不误伤聊天 key。
- 新增会话、加密、业务、面板、宿主账号及集成回归锁；发行包携带 UI 与验收门禁。

## 0.1.5

### 修复

- **SSE 行与帧按 UTF-8 字节限为 4 MiB**：旧解析器对合法大数据行误用 1 MiB carry 护栏；改逐行状态机，单行/帧均以 4 MiB 为界，总流聚合另留 64 KiB 事件壳余量。
- **流与错误边界收紧**：保留 HEAD 响应头且不消费空 body；SSE 剥离首个 BOM，CR 后普通字符清除 CRLF 折叠状态；透传取消监听保留到流终止，首块后的挂读也能取消；数字状态和字符串错误信封统一归类。
- **额度与信封归一**：inflight 元数据不再与普通账号键冲突；HTTP 错误保留标准化账号分类；HTTP 200 下的字符串错误与数字错误码提升为失败，不再伪装空额度成功；数值校验拒绝指数形式和非十进制输入，同时保留合法零值与 `Retry-After: 0`。
- **超时、取消与 Responses 边界**：有界读取执行 idle 预算并在超时取消底层 body；无 reader 的超时同样取消 body；拒绝布尔/数组超时参数；Responses 索引限制为非负整数，失败终局事件不被当成功，completed 中的 text done 事件保留；GET 空 data 数组不豁免鉴权错误，取消路径及时返回 499。
- **测试门禁与说明对齐**：主基线提高为 251 条，`audit3.test.mjs` 纳入 REQUIRED；门禁元测试副本排除自身 9 条后，将副本 MIN_TESTS 从主基线动态下调为 242，断言从门禁脚本读取基线，不再依赖旧的 182 常量。
- **README 更正**：明确 `OPENMINDS_IDLE_MS=0` 是合法的禁用值；说明 401 只在明确的 key 鉴权失败时标记过期，额度限制按相应额度/限流错误展示；更新 SSE 4 MiB 说明并补充 audit3 测试分层。

## 0.1.4

第二轮全面自检：对着 0.1.3 已发布二进制再打一遍，确认 12 类缺陷（含 1 个 P1）并全部修掉，
测试 182 → 231（新增 3 份审计回归锁 49 条），门禁本身也补了 4 处假绿向量。
所有修复均经变异验证：新回归锁在 0.1.3 旧源码上 28/36 红、门禁元测试在旧脚本上 6/9 红；
Node 24.21.0 与 Node 22.24.0 双运行时全量门禁 + check 均 exit 0。

### 修复（按严重度）

- **P1 上游服务端断流被误判用户取消（499）**：`collectStream` 用 `/abort/i.test(err.message)` 判取消，上游错误文案里带 "aborted" 字样（如 `upstream transaction aborted by server`）会被当成用户取消落 499 `cancelled`，既不 cancel body 也不如实报上游故障。改为只认结构化信号 `signal.aborted || err.name === "AbortError" || err.code === "ABORT_ERR"`；服务端断流回归 502 类并保留原文。catalog/usage 同型 `/abort/i` 一并移除（内部 `TimeoutError` 不再被误判取消而跳过失败缓存）。
- **P2 HTTP 200 错误信封被当成功额度缓存 60s**：`/v1/usage` 回 `200 + {success:false,code:"INVALID_API_KEY"}`（new-api 栈常态）时，原逻辑映射成 `{windows:[]}` 干净空窗、无 `error`/`signIn`，按成功缓存 60s，账号失效被静默抹掉。现在解析信封归一：鉴权类才 `signIn:"expired"`，其余 `kept` + 上游 message，按失败短缓存 5s。
- **P2 200 错误信封被当成功模型目录缓存 10min**：catalog 同样把 `{success:false,code:...}` 当 live 目录（`FELL_BACK=false`）。现在 `isErrorEnvelope` 命中即抛错走静态兜底 + 失败短 TTL。
- **P2 目录单飞共享首个调用方 signal，取消毒化搭车方**：A 取消会掐断 B 的共享 fetch；搭车方取消不即时；拿到响应头后取消既不落定也不 cancel body。重写为引用计数共享任务：共享 fetch 只绑内部 `AbortController` + 硬 deadline，每个调用方 signal 只进各自 race；引用归零才 abort 内部并 cancel body，仍有搭车方时只让该调用方即时退出。取消后同步摘除 inflight（带世代守卫），下一次读取重新打上游而非复用已取消任务。
- **P2 内部超时只 abort 不 race，传输忽略 signal 时调用方永不落定**：catalog/usage 改为 `Promise.race([run, deadline])`，到点必落定；迟到响应（传输忽略 signal）经 `readTextBounded` 的 signal 支持立即 cancel body，不留挂死连接。
- **P2 Responses `reasoning`/`message` 空壳吞掉 delta、`function_call_arguments.delta` 被忽略**：completed 带 `[{type:"reasoning"},{type:"message",content:[]}]` 时原「非 message 即可读」判定把真实正文 `AB` 吞掉；工具参数 delta 完全没累积，`arguments` 恒空。现在按 `output_index` 定位合并（保留空洞、逐位回填），完整可读的 completed 仍原样透传返回（对象身份不变）；`function_call_arguments.delta/done` 按 index 累积拼回 `arguments`。
- **P2 loader/usage 的 `getAuth()` 异常未受控**：loader 裸 `await getAuth()` 抛错会炸宿主；usage 用 `getAuth().catch()` 对同步 getter 直接 `TypeError`、对 reject 静默空窗。两处统一 `try { await getAuth() } catch`：loader 给受控 503 `credential_unavailable` + `kept`，usage 给可见 `error` + `kept`，绝不误标 expired。
- **P3 目录数值/名称类型污染**：`context_length:true→1`、`[7]→7`、`name:{text:…}` 泄漏对象。改为只认有限 number 或非空纯数字字符串，名称只取非空字符串，缓存返回深拷贝（保留 `FELL_BACK` symbol）杜绝引用外泄。
- **P3 额度窗口名原型键、坏日期透传**：`windowName` 对象字面量查表会被 `constructor`/`__proto__` 命中原型函数/对象；改 `Map`。`isoOf("not-a-date")` 原样透传；改为 `Date.parse` 校验，坏值省略，有效字符串保留原口径。

### 门禁

- **缺必需文件却 exit 0**：`failed` 计数没并进最终 `bad`，删掉必需测试文件仍打印「门禁通过」。现在 `bad = failed` 起步。
- **Node 22 默认 TAP 摘要解析信封析不到**：`node --test` 在 Node 22 默认 TAP（`# tests`）、Node 24 默认 spec（`ℹ tests`），原门禁只认 spec → Node 22 实跑 182 全绿却报「实际运行 0 条」exit 1。现在固定 `--test-reporter=spec`。
- **伪造 runner 摘要假绿**：测试自身顶格 `console.log("ℹ tests 9999")` 能骗过首次匹配。改为只取子进程 stdout 末份摘要 + `pass+fail+cancelled+skipped+todo === tests` 自洽校验。
- **SVG 只做开闭标签正则**：`<svg …><g></svg>` 这类错配也判「结构完整」。新增 `scripts/svg-check.mjs` 严格子集栈校验（单根 + xmlns、标签配对、属性带引号且去重、拒 `on*`/script/DOCTYPE/注释、实体白名单、拒 `]]>`）。
- **verify-release 不验装机字节**：同版本同 HEAD 下把装机 `index.mjs` 换成抛错模块仍 `RESULT: 0 fail`。新增运行时指纹（`package.json`/`index.mjs`/`src/**` 排序 + 长度 framing SHA-256），local 与 github 两分支都比源码↔装机。
- **回归锁收编**：`audit2-cache`/`audit2-stream` 进 gate REQUIRED（15 文件）；门禁元测试 `audit2-gates` 因副本排除自身不入 REQUIRED，改由 check 断言存在性。

### 测试

- 新增 `tests/audit2-cache.test.mjs`（26 条）：200 信封额度/目录、单飞取消隔离、硬 deadline、迟到 body cancel、preabort 零上游、TimeoutError 失败 TTL、原型键、坏日期、缓存克隆隔离。
- 新增 `tests/audit2-stream.test.mjs`（10 条）：reasoning/message 壳保正文、partial completed 回填、UTF-8 跨分片、flush-once、`[DONE]`、Anthropic 工具 delta、Responses 工具参数 delta、JSON↔SSE 往返。
- 新增 `tests/audit2-gates.test.mjs`（13 条）：真实门禁副本正控/删除/pass 摘要缺失/伪造摘要/失败传播、SVG 真入口 + 解析信封析矩阵、verify-release local/github 正控→变异负控。

## 0.1.3

红队复核轮：三路独立红队（契约 / 协议 / 测试门禁）对着 0.1.2 实际二进制打，
确认 8 类缺陷（含 2 个 P1）并全部修掉，测试 143 → 182，另补 4 处门禁漏洞。

### 修复（按严重度）

- **P1 `log is not defined`：一帧坏 data 毁掉整段回答（502）**。`collectStream` 里「未解析信封析帧」告警引用了闭包外的 `log`，任何上游发来的非 JSON `data:` 行（`data: ping`、`data: [DONE] ` 带尾空格、被截断的 JSON）都会抛 `ReferenceError` → 502 `aggregate_failed`，而正文其实已经在缓冲里。改为把 `log` 作为参数传入，并用可注入的空函数兜底；告警绝不再成为失败点。
- **P1 `windows[].used` 传了 USD 绝对值**：宿主把 `used` 当**百分比**（0–100）渲染与排序。limit 3 / used 3 的耗尽窗口原显示 `3%`，且 `used >= 98` 的「最后消耗」判定永不触发。现在 `used = used/limit*100`（保留 2 位、夹在 0–100），绝对值另放 `amount`。
- **P1 死 key 报 `403 forbidden / kept`**：401 + `{"type":"error","error":{"type":"authentication_error"}}` 落进「模型级」降级分支，宿主永远不提示重新登录。`authentication_error` 纳入 `AUTH_CODES`，并把降级收窄到真正的模型/白名单码（`model_*` / `permission_error` / `forbidden` / "not available for this group"）。
- **P2 `response.completed` 空壳 output 吞掉全部 delta**：原逻辑「`output` 非空就照抄」，而 `[{type:"message",content:[]}]`、`[{...text:""}]` 都是非空。改用 `hasReadableOutput()` 判定是否真有可读内容，空壳一律用 delta 回填。
- **P2 abort 落在挂起的 `reader.read()` 上变 502**：真实的 `AbortError` 从 `read()` 抛出时，原来被当成聚合失败。现在映射为 499 `cancelled`。
- **P2 带内 `invalid_request_error` / `permission_error` / `not_found_error` 全落 502**：站点强制流式，首字节之后的错误只能走带内帧，这三类原来没有码表映射，上下文超长/参数非法/分组受限都被宿主当上游故障重试。现在分别归一到 400 / 403 `kept` / 404 `kept`。
- **P2 GET/`count_tokens` 分支吃 `content-type` 豁免**：`200 + {"code":"INVALID_API_KEY"}` 而 content-type 是 `text/plain`/`text/html` 时被当成功正文透传。改为不论 content-type 都解析信封析并判错误信封。
- **P3**：GET 分支带内 429 缺 `retry-after`；`text/plain` 伪 SSE 抢救路径丢 `x-magpie-sign-in` / `retry-after`；`codeOf` 把 `body.type`（如 `"message"`）当业务码，使合法空 content 被误判错误信封；目录读取出 `__proto__` id 会改模型表原型并拖垮整份目录；宿主取消目录请求会把静态兜底写进 30s 失败缓存；额度单飞共享首个调用方的 `signal`（发起方取消毒化搭车方）且取消会写 5s 失败缓存；额度手动刷新（`asked`/`printOnly`）不跳缓存。

### 门禁

- **`node --test` 空目录也全绿**：新增 `scripts/gate-tests.mjs`（`npm test` 走它），断言必需 13 个测试文件齐全 + 运行条数 ≥ 182 基线 + `pass === tests`。删掉整份回归文件或清空 `tests/` 都会红。
- **扫描器把自己豁免了**：`scripts/check.mjs` 与 `tests/contract.test.mjs` 原来互相排除，等于把最该扫的两个文件放过。现在用字符串拼接构造正则（避免自匹配），全量扫描 29 个文件，新增 `sk-` / `ghp_` / `xox` / `AKIA` / `Bearer` 五类凭据面。
- **图标只做 base64 正则**：新增解析信封码后 SVG 结构校验（必须以 `<svg` 开头、`</svg>` 收尾、属性都带引号）。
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
- 补 keepalive-only 僵死流检测、504 `incomplete_stream`/`incomplete_tool_call`、未解析信封析帧告警、304/204 透传、`text/plain` SSE 抢救、429 `retry-after`。

## 0.1.0

首发：API Key 登录、Anthropic Messages + OpenAI Responses 双协议反代、强制流式、SSE 聚合、工具调用、模型目录、额度卡片。
