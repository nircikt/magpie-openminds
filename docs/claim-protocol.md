# OpenMinds 领取协议与证据

核对日期：2026-12-13。证据来自公开前端源代码、已登录账号的只读请求及隔离 mock 测试。未消耗真实福利码；当天已领取，因此没有重复调用线上 daily POST。

## 认证域

- 模型目录/聊天：站点 API key。
- 官网领取/兑换：浏览器 access token，refresh token 经 `/api/v1/auth/refresh` 轮换；身份验证 `/api/v1/auth/me`。
- 实测聊天 key 对官网身份、领取状态、兑换历史均为 401；两种票据互不替代。
- Chromium 落盘 Local Storage 可滞后于活动标签页：旧票据 401，活动页面票据身份与状态请求 200。故提供显式浏览器导入与显式会话 JSON 导入两个入口。

## 领取与状态

- `GET /claim/api/status`：官网状态。前端加载时只观察到此 GET；未发现加载时自动 POST，不据此声称自动领取。
- `POST /claim/api/daily`：每日补满。
- `POST /claim/api/rewards`：邀请奖励。
- 每日操作前读取状态：`enabled && !claimed_today && available >= 0.01` 才提交。
- `target_usd` 是当前档位目标，POST 的 `amount` 是实际补入差额。
- `balance` 包括永久余额；每日余额显示 `balance - bonus_left`，永久余额独立显示。
- 升级展示取 `used_today`、`raise_at`、`use_ratio`、`days_done`、`need_days`、`next_usd`、`next_rpm`、`cap_usd`、`ladder` 等服务端字段。缺失值保留未知，不伪造进度。
- Astra 自动累计：前端说明为使用比例收益与使用站点时的每日基础收益；以服务端 ratio/base/earned/used/left 为准，没有额外手动领取接口证据。

## 兑换

官网兑换页为 `/redeem`；实际 API 路径为 `/api/v1/redeem`，历史为该路径加 `/history`，由 console client 常量集中声明。写入体 `{code}`；历史支持 `page`、`page_size`。成功 envelope 为 `{code:0,data}`，结果可为余额、并发数、订阅。

所有入口共用持久提交日志：上游写入前独占 `wx` 并 `fsync`；pending、success 或损坏记录阻止重复提交；没有 TTL 自动解锁。POST 后 401、超时、5xx、断流或畸形回包不证明未执行，需用只读状态/历史收敛，不自动重发。

## 只读观察快照

当时账号状态：目标 200 USD、今日已领、实际补入 14.56 USD、可补 0、当日已用 33.71 USD、升级门槛 160 USD、进度 0/2 天、下一档 400 USD、RPM 30→90、档位上限 1000 USD；Astra 收益约 13.41、已用约 0.04、剩余约 13.38 USD。数据随使用变化，仅用于证据示例，不构成全站固定规则。

历史有两条每日流水，金额分别为 14.56 与 200 USD；再次 GET 状态未新增历史。

## 本机集成

- provider id 固定 `openminds`；聊天账号仍 `{type:'api',key}`。
- 官网 sidecar 单独保存并按 scope/key 指纹/uid 绑定；Windows DPAPI，其他系统受限文件权限。
- provider panel 为宿主桥接入口，用户点击后进入本机页面；Host/Origin/请求令牌校验与 CSP 限定本机交互。
- 不创建额外签到定时器；宿主 checkin、卡片动作、同包工具共享业务层。
- 额度路由只使用权威 used 百分比；永久和 Astra 钱包只报告 balance，不填伪造 used=0。
