# OpenMinds 使用与排障

## 协议与模型

站点只接受流式请求，不提供 `/v1/chat/completions`。插件按模型族选择协议：`claude-*` 走 Anthropic `/v1/messages`，`gpt-*`、`codex-*`、`o*` 走 OpenAI `/v1/responses`。

聊天请求强制使用 `stream:true`。流式响应直接透传；非流式调用将 SSE 聚合为完整 JSON，保留工具调用、thinking 和 usage。密钥失效才标记账号过期，模型级 404 只影响该模型，网络和 5xx 错误交给宿主重试。

模型目录通过 `/v1/models` 获取，实际可用性取决于 key 的分组权限。额度优先读取 `/v1/usage`；接口不可用时，可在面板导入官网会话读取每日额度、永久余额和 Astra。官网会话到期不影响聊天 key。

## 安装与登录

```powershell
magpie plugin add github:nircikt/magpie-openminds
magpie plugin login openminds api
magpie provider on openminds
magpie provider test openminds gpt-6.1-sol
```

在 [OpenMinds](https://openminds.one/keys) 创建 API key，再通过命令或供应商卡片登录。未登录时启用供应商会报 `no provider "openminds"`。测试时可换成当前分组可用的模型；不带模型的测试也会探测站点不支持的通用端点，不能据此判断所有模型均不可用。

聊天 key 保存在 Magpie 的 plugin-auth 中，按 `openminds` 隔离。插件不记录或上传密钥。

## 每日补满与兑换

供应商卡片的「每日领取与兑换」提供福利码输入、每日补满和完整面板。

1. 在浏览器登录 [OpenMinds](https://openminds.one/custom/claim)，选择对应聊天账号，再导入浏览器官网会话。多账号必须明确选择。
2. 浏览器磁盘会话落后于活动页面时，可展开面板中的会话 JSON 导入说明，粘贴当前会话。凭据不会回显。
3. 面板显示每日余额、当日已用、永久余额、升级进度、下一档额度与 RPM、Astra 和邀请奖励，具体规则以服务端为准。
4. 每日补满是补足当前档位，不是额外发放固定金额；北京时间零点重置。已领取、活动关闭或可补金额不足 `$0.01` 时不提交。
5. Astra 由站点自动累计；邀请奖励使用独立入口。福利码必须确认后才会兑换，结果不确定时先查历史，不盲目重发。

面板默认监听本机端口 `3498`，可通过插件选项 `uiPort` 修改，`ui:false` 可关闭。按「收起」或 ESC 返回卡片入口。领取、兑换与宿主每日签到共享业务层和持久防重记录，不创建额外定时器，也不注册 MCP 工具。

官网会话独立保存在 Magpie 配置目录的 sidecar，按账号槽位、聊天 key 指纹和官网 uid 绑定。Windows 使用当前用户 DPAPI 加密，其他平台使用受限文件权限。不要分享会话文件或备份。更多细节见[领取协议与安全边界](claim-protocol.md)。

## 可选参数

| 环境变量 | 默认值 | 作用 |
|---|---|---|
| `OPENMINDS_IDLE_MS` | `180000` | 无正文数据的空闲超时；`0` 关闭看门狗。对应插件选项 `idleMs` / `timeoutMs`。 |
| `OPENMINDS_CONTEXT` | `200000` | 覆盖模型上下文上限。 |
| `OPENMINDS_OUTPUT` | `32000` | 覆盖单次输出上限。 |

参数均可选。非法数值及上下文、输出的非正数会被忽略；空闲超时的非正数表示关闭。

## 常见问题

| 现象 | 处理 |
|---|---|
| `sign_in_expired` / 401 | 检查 key 是否失效、禁用或过期；额度不足不等于密钥失效。 |
| `sign_in_required` / 401 | 先登录并填写 API key。 |
| 503 `credential_unavailable` | 宿主暂时无法读取凭据，稍后重试，不会因此标记账号过期。 |
| 403 `permission_error` | key 的分组不允许该端点，检查分组权限。 |
| 404 `model_unavailable` | 模型不在分组白名单中，换可用模型或调整分组。 |
| 额度没有数字 | 先导入官网会话，再刷新；聊天仍使用原 API key。 |
| 400 `stream_required` | 更新插件并确认请求经过插件转发。 |
| 413 | 请求体超过 16 MiB，或非流式聚合超过限制；缩小输入或分段请求。 |
| 499 `cancelled` | 请求被主动取消，属于正常结束。 |
| 504 `idle_timeout` | 上游长时间无数据，检查网络或适当调大空闲超时。 |
| 504 `incomplete_stream` / `incomplete_tool_call` | 上游流缺少终局事件，重试，不使用半截回答。 |
| 503 `network_error` | 检查本机到 openminds.one 的网络与代理。 |

## 开发与验收

```powershell
node scripts/gate-tests.mjs
node scripts/check.mjs
node scripts/verify-release.mjs .
```

测试门禁同时检查必需文件、运行条数和结果摘要。PowerShell 与 cmd 不展开 `tests/*.test.mjs`，请使用上述入口。发布验收还会核对 tag、版本、GitHub Release、Magpie 安装状态及运行时文件指纹。

源码入口为 `index.mjs`；协议分叉、流式转发与聚合分别位于 `src/provider.mjs`、`src/relay.mjs` 和 `src/{anthropic,responses,sse}.mjs`。
