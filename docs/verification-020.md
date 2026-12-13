# 0.2.0 验收记录

日期：2026-12-13；宿主 Magpie 0.1.5560 / Windows。

## 自动化
- Node 24.21.0 与 Node 22.24.0：`node scripts/gate-tests.mjs` 各 416/416，fail/cancelled/skipped/todo 均 0，exit 0。
- 门禁覆盖 23 个必需回归文件；隔离门禁副本扣除自身 11 条元测试，基线 405。
- `node scripts/check.mjs`：源码编码、凭据形状、工具 schema、provider panel 打包契约全过。
- 取消测试使用 fetch 入口握手，不用墙钟定时器猜 POST 时刻；pre-GET 共享任务另设 25ms mock deadline，消除默认20秒进程滞留。
- 末轮只读复审：业务65 + 会话/加密/宿主/集成47 = 112/112。

## 真实宿主五层验收
1. 服务健康：本机3498 `/health` 返回0.2.0；Host/Origin/token闸验证，非法来源或缺token为403。
2. 原生入口：OpenMinds供应商设置对话框，模型区下方的“每日领取与兑换”显示“每日补满 / 兑换福利码 / 面板”。原生密钥行仍由宿主绘制，不注入修改宿主资产。
3. iframe导航：点击“兑换福利码”，同一对话框内进入localhost服务页，未打开外部官网、未自动提交。
4. 数据加载：显式选择账号后，显示今日目标200、当前余额178.41、今日已用36.15、今天可领“已补满”；每日按钮按真实claimed_today显示“今日已补满”并禁用；Astra可用13.99。
5. 只读交互：兑换输入可聚焦，空码确认按钮禁用；点击兑换历史显示两条掩码流水（14.56、200）。没有提交真实福利码，也没有重复每日POST。

## 热重载观察
- 单纯CLI off/on后，已打开GUI的panel列表可能仍旧；重新注册本地spec、进入插件页触发loadPluginPages再回供应商设置后，面板显示。
- 宿主提取源码确认provider slot过滤使用 `e.providers?.includes(context.provider?.id) ?? 1`，缺providers不会抛异常；本轮未添加猜测性providers修补。
- 全程不重启Magpie主进程；执行后归还桌面控制。

## 结果边界
- 真实兑换成功仅由隔离mock覆盖，本轮未消耗真实券码。
- 已领当天的线上daily返回done并明确零POST，不将其宣称为新领取成功。
- host_refresh=notified只表示发出刷新通知，不证明卡片已刷新。
