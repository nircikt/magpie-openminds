# OpenMinds

将 [OpenMinds](https://openminds.one) 的 Claude / GPT 模型接入 Magpie，支持双协议流式转发、动态模型与额度查询，以及每日补满、福利码兑换和官网会话导入。不注册 MCP 工具。

## 安装与登录

```powershell
magpie plugin add github:nircikt/magpie-openminds
magpie plugin login openminds api
magpie provider on openminds
magpie provider test openminds gpt-6.1-sol
```

先在 [OpenMinds](https://openminds.one/keys) 创建 API key，再执行登录命令或在供应商卡片中填写。请先登录，再启用供应商；测试时可换成当前分组可用的模型。

每日补满、福利码兑换等操作位于供应商卡片的「每日领取与兑换」面板。先在浏览器登录官网，再导入官网会话；聊天 API key 保持不变。福利码需要确认后才会提交。

详细说明：[使用与排障](docs/guide.md) · [领取协议与安全边界](docs/claim-protocol.md) · [更新记录](CHANGELOG.md)。

## 开发

```powershell
node scripts/gate-tests.mjs
node scripts/check.mjs
node scripts/verify-release.mjs .
```

## License

MIT
