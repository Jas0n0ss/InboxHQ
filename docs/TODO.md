# InboxHQ 待办清单

**简体中文** · [English](TODO.en.md)

## 支持 IMAP / SMTP，在 Outlook 和手机邮件 App 里收发

**目标**：在 Outlook（桌面和移动端）、iOS 邮件、Gmail App 等客户端里添加 InboxHQ 账号，直接收发邮件，和网页版数据同步。

**难点**：Cloudflare Workers 只处理 HTTP 请求和 Email Routing 事件，不能监听 IMAP（993）、SMTP 提交（465 / 587）这类原始 TCP 端口。所以需要一个能长时间运行、接受 TCP 连接的组件。

**候选方案**：

| 方案 | 做法 | 优点 | 缺点 |
| --- | --- | --- | --- |
| A. 网关服务 | 在一台小 VPS 或 Cloudflare Containers 上运行 IMAP / SMTP 网关，把协议命令翻译成对现有 `/api` 的调用，用户用 API Key 或应用专用密码登录 | 数据仍只在 D1 / R2，网页版不用改 | 要多维护一个服务；IMAP 的 UID、FLAGS、IDLE 推送实现工作量大 |
| B. Exchange ActiveSync / JMAP | 走 HTTP 协议，可以直接跑在 Worker 上 | 不需要额外服务器 | Outlook 移动端支持 ActiveSync，但协议复杂；JMAP 主流客户端基本不支持 |

**已按方案 A 实现**（代码在 `gateway/`，部署见 DEPLOY.md 第 7 节），进度：

- [x] 应用专用密码：设置页生成，只能用于 IMAP / SMTP 登录，可单独吊销
- [x] SMTP 提交（587 STARTTLS / 465 TLS）：认证后把邮件交给现有发信流程（Resend），写入「已发送」
- [x] IMAP 只读：文件夹映射（收件箱、已发送、草稿、归档、垃圾邮件、垃圾箱）、`FETCH` 原始 `.eml`（直接读 R2）
- [x] IMAP 标记同步：已读、星标、删除、移动与 D1 双向同步；为邮件分配稳定的 UID 和 UIDVALIDITY
- [x] IMAP IDLE：新邮件到达时推送，手机端实时提醒
- [ ] TLS 证书与域名：例如 `imap.msfts.org`、`smtp.msfts.org`
- [x] 自动配置：发布 `autodiscover` / `autoconfig` 文件，让 Outlook 和 Thunderbird 输入邮箱后自动填好服务器
- [x] 文档：在 DEPLOY.md 增加网关部署和客户端配置步骤
