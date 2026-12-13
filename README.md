# OpenMinds

把 [OpenMinds 公益站](https://openminds.one) 的 Claude / GPT 模型接入 Magpie。

## 它解决什么问题

站点只接受**流式**请求，并禁用了 `/v1/chat/completions`（只留 Anthropic `/v1/messages` 与 OpenAI `/v1/responses`）。普通 OpenAI 兼容客户端会直接撞上 `stream_required` 或 `unsupported_endpoint`。

这个插件替你抹平：

- 按模型族自动分协议：`claude-*` 走 `/v1/messages`，`gpt-*` / `codex-*` / `o*` 走 `/v1/responses`，不再碰被禁用的 Chat Completions。
- 无条件把请求改成 `stream:true`；非流式调用由插件把 SSE 聚合回完整 JSON，流式调用原样透传（含工具调用、thinking 块、usage）。
- 动态模型目录 + 额度卡片都直接用同一把站点 key 拉取（`/v1/models`、`/v1/usage`）。
- 错误按宿主契约归一：密钥失效才标账号过期；模型级 404 只搁置该模型；5xx/网络错误留给宿主重试。

## 安装

```powershell
magpie plugin add github:nircikt/magpie-openminds
magpie plugin login openminds api     # 粘贴站点 key（也可在 GUI 插件卡片里登录）
magpie provider on openminds
```

> 先登录、后 `provider on`。magpie 的 `providers`/`provider on` 只列「有账号」的 provider，未登录时会报 `no provider "openminds"`（工作区 KNOWN_ISSUES 陷阱 #70）。

## 登录

1. 打开 https://openminds.one/keys ，创建一个 API key（可设置分组、额度、过期时间、5h/1d/7d 限额）。
2. 在 magpie 里登录 `openminds`，粘贴那把 key（`sk-…` 或自定义 key 都行；粘 `Bearer xxx` 整段也能识别）。
3. `magpie provider test openminds` 应该输出 chat ✓。

key 存在 Magpie 原有的 plugin-auth 里，按 provider id `openminds` 隔离；插件不写日志文件、不上传密钥。

## 模型与额度

- 模型列表实时拉取 `GET /v1/models`，只显示**你这个 key 的分组**真正放行的 id（实测当前分组是 `gpt-6.1-sol`、`gpt-6-astra`）。失败时回退内置的同名两条。
- 额度卡片优先使用 `GET /v1/usage`；部分分组返回 404 `unsupported_endpoint` 时，使用已导入的官网会话读取每日额度、永久余额和 Astra。没有官网会话时显示说明；未知用量保持未知，官网会话到期不影响聊天 key。
- 模型存在 ≠ 对你的分组可用：站内会按分组白名单过滤，`Model "xxx" is not available for this group` 属于分组级 404，只影响该模型。

## 每日领取、升级与兑换

在 OpenMinds 供应商设置卡片的 **每日领取与兑换** 区域，入口与 OmniAI 插件同构：第一行是「福利码输入框 + 兑换福利码」，第二行是「每日补满 + 面板」。福利码可先粘进输入框，点兑换会带着 `?code=` 进入兑换视图、由服务页填入后从地址栏清除，仍然要再点一次「确认兑换」才提交；直接点「每日补满」进入领取视图。读取今日状态后，已领取显示「今日已补满」，不会重复 POST。原生密钥行仅由宿主渲染额度与签到，双入口通过同一设置卡片内的 provider panel 提供。面板默认使用本机端口 `3498`，只监听 loopback；插件选项 `uiPort` 可调整，`ui:false` 可关闭服务。展开后的面板左上角有「收起」（ESC 同效），直接回到这两行入口并恢复卡片高度；单独打开面板时提示关闭卡片即可。

1. 浏览器先登录 [OpenMinds 官网](https://openminds.one/custom/claim)，在面板选择对应聊天账号，再点「导入浏览器会话」。仅导入 OpenMinds origin 的票据，并调用官网身份接口验证。
2. Chromium 磁盘会话可能落后于正在打开的页面。导入失败时，展开面板的会话 JSON 导入说明，从已登录页面复制当前会话再粘贴；凭据不会回显。多账号必须明确选择，聊天 key 始终保留原形状。
3. 面板展示每日剩余、当日已用、永久余额、升级门槛与天数、下一档额度/RPM、Astra 累积余额及邀请奖励。规则全部读取服务端，不固定某一档数字。
4. 「每日领取」是**补满到当前档位**，不是每天额外发固定金额。北京时间零点重置；当天已领、活动关闭或可补金额不足 `$0.01` 时不提交。每日余额不累积，永久余额另算。
5. Astra 由站点按使用情况自动累计，不存在本插件额外手动领取 Astra 的操作。邀请奖励使用独立领取入口。
6. 福利码输入后须确认再兑换，结果支持余额、并发数、订阅类型；兑换历史支持翻页。结果不确定时先查历史，插件会保留持久提交记录并阻止重复 POST，而不是超时后盲目重发。

插件接入宿主每日签到调度，不创建额外常驻定时任务。官网页面加载只观察到 GET 状态请求；插件不会把「打开页面」当成已领取证据。

同包工具：`claim_status`、`claim_daily`、`claim_rewards`、`redeem_code`、`redeem_history`、`import_browser_session`、`import_session`。兑换工具必须 `confirm:true`；没有确认时零提交。查询、签到与面板共享同一业务层和持久防重记录。

官网 access/refresh 独立保存在 Magpie 配置目录的 sidecar，按账号槽位、聊天 key 指纹和官网 uid 绑定；Windows 使用当前用户 DPAPI 加密，其他平台使用受限文件权限。旧明文存档下次保存时迁移，Windows 上新建迁移备份也加密；更早的历史备份保留原格式。不要分享会话文件或其备份。API key 与官网会话是两套认证；官网续期失败不会把聊天账号标过期。

详见 [协议与证据](docs/claim-protocol.md)。

## 可调参数

三个环境变量都可选，不设就走默认值；`OPENMINDS_IDLE_MS` 的非正数关闭空闲看门狗，布尔、数组或非十进制输入回退默认值。`OPENMINDS_CONTEXT` / `OPENMINDS_OUTPUT` 的 0、负数及非法数值被忽略。

| 变量 | 默认 | 作用 |
|---|---|---|
| `OPENMINDS_IDLE_MS` | `180000` | 上游「多久没有任何正文数据」就判定僵死流（504）。`0` = 关掉看门狗（不推荐，只用于排障）。等价于插件选项 `idleMs` / `timeoutMs`。 |
| `OPENMINDS_CONTEXT` | `200000` | 覆盖模型上下文上限。站点 `/v1/models` 不声明上限，不同分组实际额度可能不同；按你的分组实测值调高/调低。 |
| `OPENMINDS_OUTPUT` | `32000` | 覆盖单次输出上限，规则同上。 |

## 故障排查

| 现象 | 原因与处理 |
|---|---|
| `sign_in_expired` / 401 | 上游明确判定 key 无效、被禁用或过期时才标记重新登录；额度限制通常按 402/429 或额度接口错误呈现，不会仅因额度文案就判 key 失效。去 `/keys` 检查 key 与额度状态 |
| `sign_in_required` / 401 | 还没填 key；插件不会用空 key 去撞站点 |
| 503 `credential_unavailable` | Magpie 自己读凭据失败（宿主侧瞬态）；插件特意不返回 401，避免把你踢下线，重试即可 |
| 403 `permission_error` | key 所在**分组**不放行该端点（实测当前分组禁用 `/v1/messages`）。这是站内权限，不是账号失效，插件回 `signIn: kept` |
| 额度卡片没有数字 | 分组的 `/v1/usage` 已关闭时，在领取面板导入官网会话，再刷新额度；聊天仍走原 key |
| 404 `model_unavailable` | 模型不在你的分组白名单里；换站内可用模型或调整 key 分组 |
| 400 `stream_required` | 站点准入检查只接受流式；插件正常路径会自动把请求改成 `stream:true`；若仍出现，说明请求绕过了 relay 或插件版本过旧 |
| 413 `request_too_large` / `response_too_large` / `sse_carry_too_large` | 请求体 > 16 MiB；非流式 SSE 聚合总量 > 4 MiB + 64 KiB（含事件壳余量），或解析器单行/帧数据 > 4 MiB（UTF-8 字节）。流式透传不做聚合大小检查；缩小输入或分段请求 |
| 499 `cancelled` | 你（或宿主）主动取消了请求，属正常结束，不是故障 |
| 504 `idle_timeout` | 上游连心跳都不发；调大 `OPENMINDS_IDLE_MS` 或换网络 |
| 504 `incomplete_stream` / `incomplete_tool_call` | 上游流被截断且没给终局事件；重试。插件宁可报错也不返回半截回答 |
| 503 `network_error` | 本机到 openminds.one 的网络不通；检查代理/网络 |
| 模型能列出但聊天报错 | 站点会改分组/白名单；`magpie quota refresh openminds` 刷新额度后重试 |

## 开发

```powershell
npm test                                   # = scripts/gate-tests.mjs（跑 node --test 并断言条数下限 + 必需文件齐全）
npm run test:raw                           # 只跑 node --test，不做门禁
npm run check                              # 编码/路径/凭据/契约/模型形状/图标门禁
node scripts/verify-release.mjs .          # 发布验收（省略 tag 时按 package.json 版本推导 vX.Y.Z）
node scripts/verify-release.mjs . v0.1.0 "github:nircikt/magpie-openminds"
```

> PowerShell 与 cmd 都不会展开 `tests/*.test.mjs`，所以不要用 `node --test tests/*.test.mjs` 当门禁命令；CI 与本地都走 `npm test`。
`node --test` 自身对「空目录 / 删掉整份测试文件」都返回 0，因此主门禁核对**运行条数**（当前基线 424）与必需文件清单；门禁元测试运行隔离副本时，会从副本基线中扣除被排除的 11 条元测试，避免把副本自身排除误报成回归。

测试分层：

| 文件 | 管什么 |
|---|---|
| `tests/audit-fixes.test.mjs` | 历史审计发现的每条 P0–P3 缺陷的回归锁 |
| `tests/behavior.test.mjs` | 两种协议的真实请求形状：强制流式、SSE 聚合、工具调用、错误还原、请求头 |
| `tests/selfcheck.test.mjs` | 交付自检：导出形状、config/auth 契约、fallback 标记、凭据不外泄、版本一致 |
| `tests/models.test.mjs` | 模型表形状门禁：静态/动态同源、五类布尔、limit 合法、上限覆盖环境变量 |
| `tests/patches-012.test.mjs` | 字节级护栏（UTF-8 计数）、调用方取消传播、额度 TTL 与瞬态文案、Responses 空 output 回填 |
| `tests/redfix.test.mjs` | 红队复核轮：坏帧容错、completed 空壳回填、挂起 read 上的 abort、带内 8 类错误码表、content-type 漂移、`used` 百分比、目录/额度取消隔离 |
| `tests/audit2-cache.test.mjs` | 第二轮：200 错误信封（额度/目录）、单飞取消隔离、硬 deadline、迟到 body cancel、preabort 零上游、TimeoutError 失败 TTL、原型键、坏日期、缓存克隆隔离 |
| `tests/audit2-stream.test.mjs` | 第二轮：reasoning/message 壳保正文、partial completed 回填、UTF-8 跨分片、flush-once、工具参数 delta、JSON 与 SSE 往返 |
| `tests/audit2-gates.test.mjs` | 第二轮门禁元测试：真实门禁副本正控/删除/pass 摘要缺失/伪造摘要/失败传播、SVG 真入口与解析矩阵、verify-release 装机字节指纹双分支；副本基线按元测试数动态下调 |
| `tests/audit3.test.mjs` | 第三轮审计：HEAD/取消与流读取、SSE BOM/错误归类/大帧边界、usage 信封/并发键/数值校验、Responses 索引与终局事件、超时参数和取消传播 |

源码结构：`index.mjs`（装配）→ `src/provider.mjs`（模型与协议分叉）→ `src/relay.mjs`（强制流式与错误归一）→ `src/{anthropic,responses,sse}.mjs`（SSE 聚合）→ `src/{catalog,usage,errors}.mjs`（目录/额度/错误）。

## License

MIT
