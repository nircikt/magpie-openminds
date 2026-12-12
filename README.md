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
- 额度卡片兼容 `GET /v1/usage` 的既有字段（USD 余额 / 5h·1d·7d 限额）。**实测当前 key 分组下该端点已关闭**（404 `unsupported_endpoint`），所以卡片显示站点提示而不是数字；插件不会把「读不到额度」标成账号过期，也不会把未知用量填 0。
- 模型存在 ≠ 对你的分组可用：站内会按分组白名单过滤，`Model "xxx" is not available for this group` 属于分组级 404，只影响该模型。

## 故障排查

| 现象 | 原因与处理 |
|---|---|
| `sign_in_expired` / 401 | key 错、被禁用、过期或额度耗尽；去 `/keys` 页检查状态并重新登录 |
| 额度卡片没有数字 | 站点关了 `/v1/usage`；这是站点行为，不影响聊天 |
| 404 `model_unavailable` | 模型不在你的分组白名单里；换站内可用模型或调整 key 分组 |
| 400 `stream_required` | 站点准入检查只接受流式；插件正常路径会自动把请求改成 `stream:true`；若仍出现，说明请求绕过了 relay 或插件版本过旧 |
| 503 `network_error` | 本机到 openminds.one 的网络不通；检查代理/网络 |
| 模型能列出但聊天报错 | 站点会改分组/白名单；`magpie quota refresh openminds` 刷新额度后重试 |

## 开发

```powershell
npm test                                   # = node --test（自动发现 tests/*.test.mjs，PowerShell 不展开 glob）
npm run check                              # 编码/路径/契约/模型形状门禁
node scripts/verify-release.mjs .          # 发布验收（省略 tag 时按 package.json 版本推导 vX.Y.Z）
node scripts/verify-release.mjs . v0.1.0 "github:nircikt/magpie-openminds"
```

> PowerShell 与 cmd 都不会展开 `tests/*.test.mjs`，所以不要用 `node --test tests/*.test.mjs` 当门禁命令；CI 与本地都走 `npm test`。

源码结构：`index.mjs`（装配）→ `src/provider.mjs`（模型与协议分叉）→ `src/relay.mjs`（强制流式与错误归一）→ `src/{anthropic,responses,sse}.mjs`（SSE 聚合）→ `src/{catalog,usage,errors}.mjs`（目录/额度/错误）。

## License

MIT
