# Pack production

上线日期：2026-10-06。

- 地址：https://pack.yuweiliang.com
- Vercel project：`yuweiliang-com-pack`，team `yuwei-liangs-projects`。
- Cloudflare：`pack` DNS-only CNAME → `cname.vercel-dns.com`。
- Neon project：`tiny-queen-99444778`；独立 branch `pack-production` (`br-floral-silence-aqbvgq9b`)，database `pack`，role `pack_owner`。新数据库只存装备应用数据。
- Resend：独立 sending-only key `Pack production sending`，限定 `yuweiliang.com`；发件人 `Pack <pack@yuweiliang.com>`。
- Production env：`DATABASE_URL`、`RESEND_API_KEY`、`MAHONIA_ORIGIN`、`AUTH_EMAIL_FROM`，密钥保存在 Vercel 环境变量中，不写入本文件。

## 使用

Yuwei 使用 `fredlyw@gmail.com` 邮件链接登录；已迁移 121 件装备、24 个装备库文件夹、Big Pine 清单 50 件物品及 5 个历史快照，并将清单关联到该账户。

Molly 使用自己的邮箱登录，获得独立账户、装备库和清单。需要分担装备时，在自己的清单点「同行背负」，选择物品并填写对方的登录邮箱；对方用同一邮箱登录 `/carry` 收件箱后接受，可加入自己的旅行清单并独立分组。对方无需提前注册，也无需来源清单的编辑链接。需要共同编辑整份清单时，仍可分享编辑链接。Mahonia 的清单采用链接权限：持有编辑链接的人仍可编辑，不等同于账户私有清单。

以后使用云端地址。本地 trial 与云端使用不同数据库，后续修改不会自动互相同步。此次迁移没有包含本地密码、邀请文件、会话或测试清单。

## 发布

代码目录：`/Users/yuweiliang/workspaces/pack`。此目录是独立 Git 仓库，不属于 life 或 yuweiliang-com。

在本目录执行：

```sh
cd /Users/yuweiliang/workspaces/pack
vercel deploy --prod --yes --scope yuwei-liangs-projects
```

代码备份在 https://github.com/yuwei-liang/pack ，`origin` 指向个人 fork，`upstream` 指向 Mahonia。通用修复使用独立分支提上游 PR。

目前通过 CLI 发布；未建立 GitHub 自动部署。`.vercelignore` 排除了本地快捷入口、家庭密码登录实验、Notion 源数据和迁移工具。不要把本地凭证加入部署包或 Git。

## 验证

- 自定义域名 HTTPS 正常。
- 云端编辑 API 的 50 件物品和文件夹与本地迁移快照一致。
- 真实生产登录邮件已收到，浏览器账户确认 `fredlyw@gmail.com` / Yuwei。
- 已登录装备库显示 121 件装备；无需编辑 token 可打开 Big Pine 清单，刷新后仍能访问。
- 生产 `/trial`、`/household`、本地身份接口和临时迁移接口返回 404。
- 临时本地导出及凭证传输路由已删除。

邮件中的链接只能使用一次；其他设备需要重新申请链接。

## 同行背负数据

首次访问已登录协作接口会幂等创建 `carry_requests` 与 `carry_reservations`；使用现有独立 Neon 数据库，不迁移或覆盖原清单数据。已接受的重量从来源实时读取，分组、顺序与打包状态属于接收方。发起者可取消请求；内容/数量变化须重新确认。账户导出包含协作记录，删除账户会清除对应请求。

提醒邮件复用现有 Resend 配置，仅在用户勾选提醒时发送。邮件是收件箱入口，不含来源清单链接或登录凭证。测试使用合成账户；临时 QA 入口已移除。

## 推送通知（APNs）

心安 v0.2.16 起把手机的 APNs device token 发到 `POST /api/app/push-token`。行程（plan）的时间线有实质变化（新增/删除行程，或改了开始/结束时间、标题、状态、坐标；ownerOnly 的条目不算）时，Pack 给这趟行程的其他人推送一条；owner 也可以用 app 的 `{t:"notify"}` op 或 MCP `notify_trip` 主动推送。代码见 `server/utils/push.ts`、`server/utils/apns.ts`、`server/utils/planChanges.ts`。

需要三个 production 环境变量（缺任何一个时推送自动关闭，只记一行日志，其他功能不受影响）：

- `APNS_KEY_ID`：Apple Developer → Keys 里 APNs key 的 Key ID
- `APNS_TEAM_ID`：Apple Developer Team ID
- `APNS_KEY_P8`：那个 `.p8` 文件的完整 PEM 内容（含 BEGIN/END 行；换行写成 `\n` 也可以）

```sh
cd /Users/yuweiliang/workspaces/pack
vercel env add APNS_KEY_ID production --scope yuwei-liangs-projects
vercel env add APNS_TEAM_ID production --scope yuwei-liangs-projects
vercel env add APNS_KEY_P8 production --scope yuwei-liangs-projects < /path/to/AuthKey_XXXXXXXXXX.p8
vercel deploy --prod --yes --scope yuwei-liangs-projects
```

`push_tokens` 表在第一次访问账户相关接口时由 `ACCOUNT_DDL` 幂等创建，无需手动迁移。同一个 key 同时适用于 production 和 sandbox（Xcode 直接运行的 build）两种 token，服务器按手机上报的 `environment` 选择 APNs 主机。
