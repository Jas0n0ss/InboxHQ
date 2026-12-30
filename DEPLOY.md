# InboxHQ 部署指南

**简体中文** · [English](DEPLOY.en.md)

InboxHQ 跑在一个 Cloudflare Worker 上：Hono 提供 `/api/*` 接口，Workers Assets 托管 React 前端，`email()` 处理器接收 Email Routing 转来的邮件。元数据存 D1，原始 `.eml`、附件和云盘文件存 R2，发信走 Resend。

本文按这个顺序组织：快速开始 → 部署教程 → 环境配置 → 邮件发送 → AI 接入与系统设置 → API 接口。

本项目的预设值：

| 项目 | 值 |
| --- | --- |
| 项目目录 | `inboxhq` |
| 工作台名称 / 默认发件人名称 | `InboxHQ` |
| 邮箱域名 | `msfts.org` |
| 访问地址 | `https://mail.msfts.org`（Workers 自定义域名，已关闭 workers.dev 地址） |
| D1 数据库 | `cloud-mail-db` |
| R2 存储桶 | `cloud-mail-storage` |
| 初始管理员 | `admin@msfts.org`（密码在 `.dev.vars` / Secret 中设置） |
| 发信渠道 | Resend（`RESEND_API_KEY`） |
| 鉴权 | JWT（网页登录）+ API Key（外部调用），公开注册默认关闭 |

```mermaid
flowchart LR
    S[外部发件人] -->|SMTP| ER[Cloudflare Email Routing]
    ER -->|email 事件| W[Worker: inboxhq]
    U[浏览器] -->|HTTPS| W
    W -->|/api/*| H[Hono API]
    W -->|其余路径| A[Workers Assets<br/>React SPA]
    H --> D1[(D1: cloud-mail-db)]
    H --> R2[(R2: cloud-mail-storage)]
    H -->|发信| RS[Resend API]
    H -->|摘要/回复/润色| AI[OpenAI / Claude / Gemini / DeepSeek / 兼容接口]
```

---

## 1. 快速开始（本地开发）

需要 Node.js 20 或更高版本。

```bash
cd InboxHQ
```

```bash
npm install
```

复制环境变量示例，再填入管理员账号，并为 `JWT_SECRET`、`ENCRYPTION_KEY` 生成随机值（`.dev.vars` 不会提交到仓库）：

```bash
cp .env.example .dev.vars
```

初始化本地 D1：

```bash
npm run db:migrate:local
```

启动开发环境（先构建一次前端，然后同时启动 `wrangler dev :8787` 和 `vite :5173`）：

```bash
npm run dev
```

打开 `http://localhost:5173`，用 `admin@msfts.org` 和 `.dev.vars` 里的 `ADMIN_PASSWORD` 登录。管理员在第一次请求 API 时自动创建；也可以手动执行：

```bash
npm run admin:init:local
```

本地模拟收信（`wrangler dev` 提供的测试入口）：

```bash
curl -X POST "http://localhost:8787/cdn-cgi/handler/email?from=alice@example.net&to=admin@msfts.org" --data-binary @test.eml
```

本地不想真的发信时，加上 `--var SEND_PROVIDER:log`，发信内容只打印到终端：

```bash
npx wrangler dev --port 8787 --var SEND_PROVIDER:log
```

> 8787 端口被占用时，换一个端口启动 Worker，再让 Vite 指过去：`API_TARGET=http://localhost:8788 npm run dev:web`。

### 目录结构

```text
inboxhq/
├── wrangler.toml            # Worker、D1、R2、Assets 配置
├── .env.example             # 环境变量说明（本地复制为 .dev.vars）
├── migrations/0001_init.sql # D1 表结构与索引
├── scripts/
│   ├── setup.mjs            # 一键创建 D1 / R2 并写回 database_id
│   └── init-admin.mjs       # 初始化或重置管理员
├── shared/markdown.ts       # Markdown → 邮件 HTML（写信预览与发信共用）
├── worker/src/
│   ├── index.ts             # 入口：fetch + email
│   ├── lib/                 # 鉴权、加密、收信解析、线程聚合、MIME、Resend、AI 适配器
│   └── routes/              # auth / threads / compose / files / contacts / settings / ai
└── web/                     # React + Vite + Tailwind 前端
```

---

## 2. 部署教程

### 2.1 登录 Cloudflare

```bash
npx wrangler login
```

### 2.2 创建 D1 和 R2

可以用一键脚本，它会创建资源、把 `database_id` 写回 `wrangler.toml`，并执行远程迁移：

```bash
npm run setup
```

也可以手动执行：

```bash
npx wrangler d1 create cloud-mail-db
```

把输出里的 `database_id` 填进 `wrangler.toml` 的 `[[d1_databases]]`，然后：

```bash
npx wrangler r2 bucket create cloud-mail-storage
```

```bash
npm run db:migrate:remote
```

### 2.3 设置密钥

敏感配置不要写进 `wrangler.toml`，逐个用 Secret 设置：

```bash
npx wrangler secret put JWT_SECRET
```

```bash
npx wrangler secret put ENCRYPTION_KEY
```

```bash
npx wrangler secret put ADMIN_PASSWORD
```

```bash
npx wrangler secret put RESEND_API_KEY
```

```bash
npx wrangler secret put AI_API_KEY
```

`JWT_SECRET` 和 `ENCRYPTION_KEY` 用随机串，例如 `openssl rand -base64 48` 的输出。`ENCRYPTION_KEY` 用来加密数据库里的 AI API Key，设置后不要更换，否则已保存的 Key 无法解密，需要重新填写。

### 2.4 部署

```bash
npm run deploy
```

这条命令会先做类型检查、构建前端，再执行 `wrangler deploy`。部署完成后访问 `https://mail.msfts.org`。

第一次打开任意 API 时，Worker 会用 `ADMIN_EMAIL` / `ADMIN_PASSWORD` 创建管理员（仅在 `users` 表为空时执行一次）。如果想在部署前就建好账号，或忘记了密码需要重置：

```bash
npm run admin:init:remote
```

### 2.5 自定义域名

`wrangler.toml` 已配置自定义域名，部署时 Cloudflare 会自动创建 `mail.msfts.org` 的 DNS 记录和证书（`msfts.org` 需托管在 Cloudflare）：

```toml
workers_dev = false
routes = [
  { pattern = "mail.msfts.org", custom_domain = true }
]
```

`workers_dev = false` 会关闭 `*.workers.dev` 默认地址，只能通过 `https://mail.msfts.org` 访问。

### 2.6 配置 Email Routing（收信）

1. Cloudflare 控制台 → 选择 `msfts.org` → **Email** → **Email Routing** → 启用。Cloudflare 会提示添加 MX 和 SPF 记录，点击自动添加。
2. **Routing rules** → **Catch-all address** → Action 选 **Send to a Worker** → 选择 `inboxhq` → 启用。
3. 只想接收部分地址时，不开 Catch-all，改为给每个地址（如 `admin@msfts.org`）单独建一条 **Send to a Worker** 规则。

收到的邮件处理流程：

1. 原始邮件存入 R2：`emails/{year}/{month}/{message_id}.eml`
2. `postal-mime` 解析正文和附件，附件存入 R2：`attachments/{message_id}/{filename}`
3. 按 `Message-ID` / `In-Reply-To` / `References` 聚合线程（找不到时退回到"主题 + 30 天窗口"），写入 D1 并更新未读数

收件地址匹配顺序：邮箱 → 别名（投递到目标邮箱）→ 域名的 Catch-all 邮箱 → 拒信。没有匹配到邮箱且未配置 Catch-all 时，Worker 调用 `setReject()` 返回永久 5xx（`5.1.1 Recipient address rejected: User unknown`），发件方会收到退信；不会转投管理员。

---

### 2.7 自动部署（GitHub Actions）

仓库自带两个工作流：

| 工作流 | 触发 | 做什么 |
| --- | --- | --- |
| `.github/workflows/deploy.yml` | 推送到 `main`（只改 `gateway/`、`docs/`、`*.md` 时不触发），或在 Actions 页面手动运行 | 类型检查、构建前端、执行 D1 远程迁移、`wrangler deploy` |
| `.github/workflows/gateway-image.yml` | `gateway/` 有改动，或推送 `gateway-v*` 标签 | 构建网关镜像并推送到 `ghcr.io/<owner>/inboxhq-gateway` |

部署工作流需要一个 Cloudflare API 令牌。Cloudflare 后台「我的个人资料 → API 令牌 → 创建令牌」，选「编辑 Cloudflare Workers」模板，再补一项权限：

| 类型 | 资源 | 权限 |
| --- | --- | --- |
| 账户 | D1 | 编辑 |

账户资源选你的账号，区域资源选 `msfts.org`（自定义域名需要）。创建后到 GitHub 仓库 Settings → Secrets and variables → Actions → New repository secret，名称填 `CLOUDFLARE_API_TOKEN`。账号 ID 已写在 `wrangler.toml` 的 `account_id` 里，不需要另外配置。

没有配置令牌时，工作流只做类型检查和构建，跳过部署。Worker 的密钥（`JWT_SECRET`、`RESEND_API_KEY` 等）保存在 Cloudflare 里，部署不会覆盖它们。

## 3. 环境配置

| 变量 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `APP_NAME` | var | `InboxHQ` | 侧边栏和登录页显示的名称 |
| `MAIL_DOMAINS` | var | `msfts.org` | 启动时写入的域名，逗号分隔 |
| `DEFAULT_FROM_NAME` | var | `InboxHQ` | 邮箱未设置显示名时的发件人名称 |
| `ADMIN_EMAIL` | var | `admin@msfts.org` | 初始管理员邮箱 |
| `ADMIN_PASSWORD` | secret | — | 初始管理员密码 |
| `JWT_SECRET` | secret | — | JWT 签名密钥，至少 16 位，建议 32 位以上 |
| `ENCRYPTION_KEY` | secret | 回退为 `JWT_SECRET` | AES-GCM 加密 AI API Key |
| `JWT_EXPIRES_HOURS` | var | `168` | 登录有效期（小时） |
| `SEND_PROVIDER` | var | `resend` | `resend` 或 `log`（只记录不发送） |
| `RESEND_API_KEY` | secret | — | Resend API Key |
| `RESEND_API_URL` | var | `https://api.resend.com` | 可选，自建代理或本地测试时替换 Resend API 地址 |
| `ARCHIVE_SENT_TO_R2` | var | `true` | 发件是否生成标准 MIME 存档到 R2 |
| `AI_PROVIDER` | var | `openai` | `openai` / `anthropic` / `gemini` / `deepseek` / `openai_compatible` |
| `AI_BASE_URL` | var | `https://api.openai.com/v1` | 默认 AI 接口地址 |
| `AI_API_KEY` | secret | — | 默认 AI Key；不设置时只使用「设置 → AI 助手」中的渠道 |
| `AI_MODEL` | var | 空 | 模型名；留空则自动获取并使用最新可用模型，模型下线时自动切换 |
| `AI_AUTO_CLASSIFY` | var | `false` | 收信时自动生成摘要、分类、重要度和垃圾判断 |

`var` 写在 `wrangler.toml` 的 `[vars]`，`secret` 用 `wrangler secret put` 设置；本地开发统一写在 `.dev.vars`。

### 账号与注册

- 公开注册默认关闭：登录页只有邮箱和密码，`/api/auth/register` 返回 `403`。
- 管理员可以在「设置 → 用户 → 公开注册」打开开关，并选择允许注册的域名。打开后登录页出现「注册」入口，访客自己创建成员账号和同名邮箱。admin、postmaster、noreply 等系统地址不能注册，已被占用的地址也不行；密码至少 8 位；同一 IP 每小时最多注册 5 次。
- 新注册的地址要能收信，Email Routing 里需要把它（或该域名的 Catch-all）路由到 `inboxhq` Worker，见 2.6 节。
- 其他账号来源：首次启动时根据 `ADMIN_EMAIL` 自动创建、`scripts/init-admin.mjs`、管理员在「设置 → 用户」中创建。
- 修改密码、停用账号或调整角色后，该用户已签发的 JWT 立即失效（`token_version` 递增）。

---

## 4. 邮件发送

### 4.1 在 Resend 中验证域名

1. 登录 [Resend](https://resend.com) → **Domains** → **Add Domain**，填写 `msfts.org`。
2. 按 Resend 给出的记录在 Cloudflare DNS 中添加（以 Resend 控制台显示的值为准）：

| 类型 | 名称 | 内容 | 用途 |
| --- | --- | --- | --- |
| MX | `send` | `feedback-smtp.<region>.amazonses.com`（优先级 10） | 退信处理 |
| TXT | `send` | `v=spf1 include:amazonses.com ~all` | 发信 SPF |
| TXT | `resend._domainkey` | `p=MIGfMA0GCSq...` | DKIM 签名 |

3. 等待 Resend 显示 **Verified**。
4. **API Keys** → 创建一个 Sending access 的 Key → `npx wrangler secret put RESEND_API_KEY`。

### 4.2 SPF / DKIM / DMARC 汇总

| 记录 | 名称 | 推荐值 | 说明 |
| --- | --- | --- | --- |
| MX | `@` | `route1/2/3.mx.cloudflare.net` | Email Routing 自动添加 |
| SPF | `@` | `v=spf1 include:_spf.mx.cloudflare.net ~all` | Email Routing 自动添加；根域只能有一条 SPF |
| SPF | `send` | `v=spf1 include:amazonses.com ~all` | Resend 发信子域 |
| DKIM | `resend._domainkey` | Resend 提供的公钥 | 发信签名 |
| DMARC | `_dmarc` | `v=DMARC1; p=quarantine; rua=mailto:admin@msfts.org; adkim=r; aspf=r` | 建议先用 `p=none` 观察一两周再收紧 |

Resend 使用 `send.msfts.org` 作为 Return-Path，SPF 在子域上对齐；DKIM 签名域是 `msfts.org`，DMARC 可以通过。管理员可以在「设置 → 域名」中点击「检测 DNS」，确认 MX、SPF、DKIM、DMARC 是否生效。

### 4.3 两种正文模式

写信台、快捷回复和 `/api/send` 都区分两种模式：

| 模式 | 发出的内容 | 适合 |
| --- | --- | --- |
| Markdown | Markdown 源渲染为带内联样式的 HTML 作为 `text/html`，Markdown 原文作为 `text/plain` 回退 | 需要标题、列表、表格、代码块的邮件 |
| 原样发送 | 只有 `text/plain`，内容就是输入框里的原始字符、空格和换行，不解析、不改写、不追加任何内容 | 纯文本、命令、需要逐字保留的内容 |

写信预览和发信使用同一份渲染代码（`shared/markdown.ts`），预览里看到的就是收件人收到的样子。签名不会在服务端自动追加，需要时在写信台点「插入签名」：Markdown 模式插入签名 HTML，原样模式插入签名的纯文本。

每封发出的邮件都会生成标准 MIME 报文存入 R2（`emails/{year}/{month}/{message_id}.eml`），附件复制到 `attachments/{message_id}/`，在阅读区可以下载 `.eml`。

---

## 5. AI 接入与系统设置

### 5.1 AI 渠道

两种配置方式，可以同时存在：

1. 环境变量：`AI_PROVIDER`、`AI_BASE_URL`、`AI_API_KEY`、`AI_MODEL`，作为兜底渠道。
2. 「设置 → AI 助手」：可添加多个渠道，分为个人渠道和全局渠道（仅管理员可建，所有成员可用），每个渠道可单独测试连接、设为默认、填写系统提示词和温度。API Key 用 AES-GCM 加密后存入 D1，界面只显示脱敏值。

选择顺序：请求指定的渠道 → 个人默认渠道 → 全局默认渠道 → 环境变量。

| 服务商 | `provider` | 默认 Base URL | 默认模型 |
| --- | --- | --- | --- |
| OpenAI | `openai` | `https://api.openai.com/v1` | `gpt-4o-mini` |
| Claude | `anthropic` | `https://api.anthropic.com` | `claude-sonnet-5-5` |
| Gemini | `gemini` | `https://generativelanguage.googleapis.com/v1beta` | `gemini-2.5-flash` |
| DeepSeek | `deepseek` | `https://api.deepseek.com/v1` | `deepseek-chat` |
| 兼容接口 | `openai_compatible` | 自填（请求 `{base}/chat/completions`） | 自填 |

模型名都可以改，填服务商当前提供的模型即可。

### 5.2 AI 功能

| 位置 | 功能 |
| --- | --- |
| 阅读区「AI 摘要」 | 线程摘要、行动项（To-Do）、分类、重要度、垃圾邮件判断，结果保存到线程 |
| 邮件列表 ✨ | 批量为最多 10 个会话生成摘要和分类，列表中直接显示摘要 |
| 快捷回复「AI 起草」 | 按语气（简洁 / 专业 / 友好 / 正式）生成回复；输入框里已有的文字会作为回复要点 |
| 写信台「AI」菜单 | 润色、扩写、纠错、精简、更正式、更友好、中英互译，可撤销 |
| `AI_AUTO_CLASSIFY=true` | 收信后在后台自动执行摘要与分类 |

### 5.3 其他设置

- **域名**（管理员）：添加域名、检测 DNS、设置 Catch-all 邮箱和域名默认签名。
- **邮箱与别名**（管理员）：创建邮箱，分配给用户或设为团队共享；别名的来信进入目标邮箱，别名也能作为发件地址。
- **用户**（管理员）：创建账号、设置角色、停用、重置密码。
- **签名**：个人签名，可关联特定发件地址。
- **通用**：浅色 / 深色 / 跟随系统；深色模式下 HTML 邮件默认做深色适配，阅读时可一键切回原始配色；默认正文模式。

### 5.4 垃圾邮件与安全

在「设置 → 垃圾邮件与安全」中配置，参照 Outlook 的垃圾邮件筛选：

- **筛选级别**：关闭（只处理拦截名单）、标准（默认：DMARC 失败、SPF 失败且无有效 DKIM、上游已标记的邮件进入垃圾邮件）、严格（另外拦截未通过 SPF 和 DKIM 验证、显示名称冒充其他地址的邮件）。
- **拦截名单 / 安全发件人**：可以是完整地址，也可以是整个域名。拦截名单优先级最高；安全发件人永远不会进入垃圾邮件。
- **信任我发过邮件的联系人**：给对方发过邮件后，对方的来信不会被误判。
- **一键操作**：阅读邮件时可标记为垃圾邮件、标记并拦截发件人、报告钓鱼；在垃圾邮件中可一键「不是垃圾邮件」移回收件箱，或同时信任发件人。列表批量操作同样支持。
- **安全阅读**：垃圾邮件中的链接和外部图片默认禁用；每封来信显示 SPF / DKIM / DMARC 结果，未通过验证或显示名称冒充其他地址时会有提醒。
- **自动清理**：超过设定天数（默认 30 天）的垃圾邮件每天自动移到垃圾箱，依赖 `wrangler.toml` 里的 `[triggers] crons`。

升级已有部署时，先执行 `npm run db:migrate:remote` 应用 `0002_junk_security.sql`。

### 5.5 安全说明

- 外部 HTML 邮件先用 DOMPurify 清洗，再放进不允许脚本的沙盒 iframe（附带 CSP），邮件中的脚本不会执行。
- 附件和云盘文件下载带 `Content-Security-Policy: sandbox` 和 `X-Content-Type-Options: nosniff`，HTML / SVG 附件不能在本域执行脚本。
- 文件下载通过带鉴权头的请求获取 Blob，Token 不会出现在 URL 里。
- 密码使用 PBKDF2-SHA256（10 万次迭代），API Key 只存 SHA-256 哈希。

---

## 6. API 接口

所有接口前缀 `/api`，返回 JSON，错误格式为 `{"error": "..."}`。

鉴权方式任选其一：

```text
Authorization: Bearer <JWT>          # 网页登录后获得
Authorization: Bearer cm_xxxxxxxx    # API Key
X-API-Key: cm_xxxxxxxx               # API Key
```

API Key 在「设置 → API Key」创建，完整值只显示一次。

### 6.1 认证

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/auth/login` | `{email, password}` → `{token, user}` |
| GET | `/auth/config` | 无需鉴权：应用名称、是否开放注册、可注册的域名 |
| POST | `/auth/register` | `{name?, email, password}` → `{token, user}`；未开放注册时返回 `403` |
| GET | `/auth/me` | 当前用户与可用发件地址 |
| POST | `/auth/password` | `{oldPassword, newPassword}` |
| PATCH | `/auth/profile` | `{name?, default_from?}` |

### 6.2 邮件与线程

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/threads?folder=inbox&mailbox=all&q=&unread=1&page=1&pageSize=50` | `folder`：`inbox` `sent` `starred` `archive` `spam` `trash` `all` |
| GET | `/threads/counts?mailbox=` | 未读数、垃圾邮件未读数、草稿数 |
| GET | `/threads/:id` | 线程详情与全部邮件（默认标记已读，`?markRead=0` 不标记） |
| PATCH | `/threads/:id` | `{is_starred?, is_archived?, is_trashed?, read?, labels?, ai_is_spam?, block_sender?, trust_sender?}` |
| POST | `/threads/batch` | `{ids, action, block_sender?, trust_sender?}`，`action`：`read` `unread` `star` `unstar` `archive` `unarchive` `trash` `restore` `spam` `notspam` `phishing` `delete` |
| POST | `/threads/empty-spam?mailbox=` | 把垃圾邮件全部移到垃圾箱 |
| DELETE | `/threads/:id` | 彻底删除（只能删除垃圾箱中的线程） |
| GET | `/messages/:id/raw` | 下载原始 `.eml` |
| GET | `/attachments/:id` | 下载附件（`?inline=1` 内联） |

### 6.3 发信与草稿

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/send` 或 `/compose/send` | 发送邮件 |
| POST | `/compose/upload` | 上传附件。推荐直接把文件内容作为请求体（可带 `?raw=1` 强制此模式），用 `X-File-Name`（`encodeURIComponent`）或 `?filename=` 传文件名；也兼容 `multipart/form-data`（字段 `file`）。返回附件 `key` |
| GET | `/compose/drafts` | 草稿列表 |
| GET | `/compose/drafts/:id` | 草稿详情 |
| POST | `/compose/drafts` | 新建或更新草稿（带 `draftId` 时更新） |
| DELETE | `/compose/drafts/:id` | 删除草稿 |

发信请求体：

```json
{
  "from": "admin@msfts.org",
  "to": "Alice <alice@example.com>, bob@example.com",
  "cc": [],
  "bcc": [],
  "subject": "周报",
  "mode": "markdown",
  "body": "# 本周进展\n- 完成收信模块",
  "attachments": [{ "key": "uploads/usr_xxx/abc/report.pdf", "filename": "report.pdf" }],
  "replyToMessageId": null
}
```

`to` / `cc` / `bcc` 可以是逗号分隔的字符串，也可以是 `[{name, address}]` 数组。`mode` 为 `plain` 时 `body` 原样作为纯文本发送。附件 `key` 可以是 `/compose/upload` 返回的上传文件、云盘文件（`drive/<userId>/...`）或可访问邮件的附件。

附件说明：

- 单个文件和整封邮件的附件总量上限都是 25MB（Resend 整封邮件编码后限制 40MB，这里留出 base64 与正文的余量）。
- 浏览器端每个文件单独上传、最多 3 个并发并显示进度；Worker 边收请求体边写入 R2，不再先解析 multipart 或整体缓冲。
- 任意格式都可以添加。Resend 禁止直接发送的扩展名（`.exe`、`.js` 等）会在发信时自动打包为 `<原文件名>.zip`，收件人解压即可。
- 附件超过 8MB 时跳过服务端「撤销发送」等待队列，在当前请求里直接发送，避免 WaitUntil 后台时限导致失败。
- 发信时附件从 R2 流式读取并编码，归档 `.eml` 和复制附件也走流式；归档/复制失败不会把已经发出的邮件报成失败。

示例：

```bash
curl -X POST https://mail.msfts.org/api/send -H "X-API-Key: cm_xxx" -H "Content-Type: application/json" -d '{"from":"admin@msfts.org","to":"someone@example.com","subject":"Hello","mode":"plain","body":"原样内容\n第二行"}'
```

### 6.4 R2 云盘

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/files?path=docs/` | 列出文件夹和文件 |
| GET | `/files/usage` | 已用空间 |
| POST | `/files/upload` | `multipart/form-data`：`path`、`file`（可多个） |
| POST | `/files/folder` | `{path}` |
| POST | `/files/rename` | `{path, name}` |
| GET | `/files/download?path=docs/a.pdf` | 下载（`&inline=1` 内联） |
| DELETE | `/files?path=docs/a.pdf` | 删除文件；路径以 `/` 结尾时删除整个文件夹 |
| POST | `/files/save-attachment` | `{attachmentId, path?}` 把邮件附件存到云盘 |

### 6.5 AI

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/ai/summarize` | `{threadId, configId?}` → 摘要、行动项、分类、重要度、是否垃圾 |
| POST | `/ai/batch-summarize` | `{threadIds}`（最多 10 个） |
| POST | `/ai/reply` | `{threadId, tone, instructions?, mode}` → 回复草稿 |
| POST | `/ai/rewrite` | `{text, action, mode}`，`action`：`polish` `expand` `fix` `shorten` `formal` `friendly` `translate_en` `translate_zh` |

### 6.6 通讯录与设置

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET / POST / PATCH / DELETE | `/contacts`、`/contacts/:id` | 通讯录 |
| GET / POST / PATCH / DELETE | `/settings/signatures` | 签名 |
| GET / POST / PATCH / DELETE | `/settings/ai-configs` | AI 渠道 |
| POST | `/settings/ai-configs/test` | `{id}` / `{env: true}` / 临时配置，测试连接 |
| GET / POST / DELETE | `/settings/api-keys` | API Key |
| GET / POST / PATCH / DELETE | `/settings/domains` | 域名（写操作需管理员） |
| POST | `/settings/domains/:id/check` | DNS 检测（管理员） |
| GET / POST / PATCH / DELETE | `/settings/mailboxes` | 邮箱与别名（写操作需管理员） |
| GET / POST / PATCH / DELETE | `/settings/users` | 用户（管理员） |
| GET / PATCH | `/settings/registration` | 公开注册开关与可注册域名 `{enabled, domains}`（管理员） |
| GET / PATCH | `/settings/junk` | 垃圾邮件筛选设置与拦截 / 安全名单 |
| POST / DELETE | `/settings/sender-rules` | 添加 `{kind: 'block'|'safe', pattern}` / 删除名单条目 |
| GET | `/health` | 健康检查（无需鉴权） |

### 6.7 IMAP / SMTP 网关接口

供 `gateway/` 调用，也可以自己写同步工具。文件夹名：`INBOX` `Sent` `Drafts` `Archive` `Junk` `Trash`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/sync/folders` | 各文件夹的邮件数、未读数、`uidNext`、`uidValidity` |
| GET | `/sync/folders/:folder/messages` | 文件夹内全部邮件：`id` `uid` `seen` `flagged` `draft` `size` `date` |
| GET | `/sync/messages/:id/raw` | 邮件原文（`message/rfc822`） |
| POST | `/sync/messages/raw` | 批量取原文，`{ids}` 最多 50 封；响应为连续的 `<id> <字节数>\n` + 原文 |
| GET | `/sync/state` | 变化标记，邮件新增、移动、删除、已读、星标变化时改变 |
| POST | `/sync/flags` | `{ids, seen?, flagged?}` |
| POST | `/sync/move` | `{ids, folder}`，移动所在线程 |
| POST | `/sync/expunge` | `{ids, folder}`：垃圾箱里彻底删除，其他文件夹移到垃圾箱，草稿直接删除 |
| POST | `/sync/send` | `{raw(base64), mailFrom?, rcptTo?}`：发送客户端提交的 MIME 邮件 |
| POST | `/sync/append` | `{folder, raw(base64), seen?}`：保存草稿或导入副本，按 Message-ID 去重 |
| GET | `/sync/client-config` | 网关主机名与端口 |
| GET | `/sync/mobileconfig` | iPhone / Mac 配置描述文件 |

## 7. IMAP / SMTP 网关（Outlook、手机邮件 App）

Worker 只能处理 HTTP 请求，不能监听 IMAP（993）和 SMTP（465 / 587）端口。`gateway/` 是一个独立的 Node.js 服务，把 IMAP / SMTP 命令翻译成对 `/api/sync/*` 的调用。它不存任何邮件，数据仍然只在 D1 和 R2 里。

```mermaid
flowchart LR
    Client[Outlook / iPhone 邮件 / Gmail App] -->|"IMAP 993 · SMTP 465/587"| GW[gateway<br/>Node.js]
    GW -->|"HTTPS /api/sync/*<br/>X-API-Key"| W[InboxHQ Worker]
    W --> D1[(D1)]
    W --> R2[(R2)]
    W --> Resend[Resend]
```

### 7.1 登录方式

客户端里用户名填邮箱地址，密码填「客户端密码」。客户端密码就是 API Key，在 设置 → 邮件客户端 里生成，每台设备一个，丢了设备在 设置 → API Key 里吊销。网页登录密码不能用于客户端。同一 IP 连续 5 次登录失败会被拒绝 15 分钟。

### 7.2 部署位置

| 位置 | 是否可行 | 说明 |
| --- | --- | --- |
| 一台小 VPS（推荐） | 可行 | 每月约 4–6 美元，直接监听 993 / 465 / 587 |
| Azure Container Apps | 可行 | 环境需建在自定义 VNet 里才能对外开放 TCP 端口；按量计费，空闲时每月约 4–6 美元 |
| Cloudflare Containers | 需要 Enterprise | 容器不能直接接收公网 TCP，只能经 Spectrum（Enterprise 付费项）转给 Worker 的 `connect()`，再转给容器 |

### 7.3 用 Docker Compose 部署

`gateway/docker-compose.yml` 包含三个容器：网关、负责申请和续期证书的 certbot、可选的 watchtower（自动更新镜像）。准备好 DNS、防火墙和一个 Cloudflare API 令牌，填好 `.env` 后 `docker compose up -d` 就能跑起来。下面以 `imap.msfts.org` 为例。

#### 第 1 步：DNS 与防火墙

- 在 Cloudflare 添加 A 记录 `imap.msfts.org`，指向服务器 IP，**代理状态设为「仅 DNS」（灰云）**。橙云只代理 HTTP，IMAP / SMTP 连不上。
- 云安全组（Azure NSG、AWS 安全组等）和服务器自身防火墙都放行入站 TCP `993`、`465`、`587`。证书用 DNS 验证，不需要开放 `80`。

RHEL / Rocky / Alma 系统用 firewalld：

```bash
sudo firewall-cmd --permanent --add-port={993,465,587}/tcp && sudo firewall-cmd --reload
```

#### 第 2 步：准备 compose 文件

网关镜像由 GitHub Actions 自动构建，发布在 `ghcr.io/jas0n0ss/inboxhq-gateway`（`linux/amd64` 和 `linux/arm64`），服务器上不用装 Node，也不用自己构建。只需要 `gateway/` 里的两个文件：

```bash
mkdir -p ~/inboxhq-gateway && cd ~/inboxhq-gateway
git clone --depth 1 https://github.com/Jas0n0ss/InboxHQ.git /tmp/inboxhq
cp /tmp/inboxhq/gateway/docker-compose.yml /tmp/inboxhq/gateway/.env.example . && rm -rf /tmp/inboxhq
cp .env.example .env
```

已经克隆过整个仓库的话，直接在 `inboxhq/gateway` 目录操作即可。

> 仓库是私有的，镜像默认也是私有的。服务器拉镜像前先登录：`echo <GitHub 令牌> | docker login ghcr.io -u <GitHub 用户名> --password-stdin`，令牌只需要 `read:packages` 权限。想让别人免登录使用，到 GitHub 个人主页 → Packages → inboxhq-gateway → Package settings，把可见性改成 Public。

#### 第 3 步：创建 Cloudflare API 令牌

证书由 compose 里的 certbot 容器通过 Cloudflare DNS 验证申请：它临时写一条 `_acme-challenge` TXT 记录来证明域名归属，不需要开放 80 端口，续期也走同样的方式。

Cloudflare 后台「我的个人资料 → API 令牌 → 创建令牌 → 创建自定义令牌」：

| 类型 | 资源 | 权限 |
| --- | --- | --- |
| 区域 | 区域 | 读取 |
| 区域 | DNS | 编辑 |

区域资源选「包括 → 特定区域 → msfts.org」。两项缺一不可：只有「区域：读取」时，certbot 能找到区域，但写 TXT 记录会报 `10000 Authentication error`。

自检令牌权限（在任意装了 curl 的机器上运行，按提示粘贴令牌，不回显）：

```bash
read -rsp "Cloudflare API Token: " T && echo
Z=$(curl -s "https://api.cloudflare.com/client/v4/zones?name=msfts.org" -H "Authorization: Bearer $T" | grep -o '"id":"[a-f0-9]*"' | head -1 | cut -d'"' -f4)
echo "zone: ${Z:-读取失败}"
curl -s "https://api.cloudflare.com/client/v4/zones/$Z/dns_records?per_page=1" -H "Authorization: Bearer $T" | grep -o '"success":[a-z]*'
unset T Z
```

输出 `zone: <一串 ID>` 和 `"success":true` 说明权限齐全。`zone` 读取失败是缺「区域：读取」或区域范围不对；`"success":false` 是缺「DNS：编辑」。

#### 第 4 步：填写 .env 并启动

`.env`：

| 变量 | 示例 | 说明 |
| --- | --- | --- |
| `MAIL_HOST` | `imap.msfts.org` | 网关主机名，也是证书的域名 |
| `INBOXHQ_URL` | `https://mail.msfts.org` | InboxHQ 网页地址 |
| `CF_API_TOKEN` | | 第 3 步创建的令牌 |
| `ACME_EMAIL` | 可留空 | Let's Encrypt 账号邮箱，接收到期提醒 |
| `GATEWAY_IMAGE` | 可留空 | 指定镜像或版本，默认 `ghcr.io/jas0n0ss/inboxhq-gateway:latest` |

`.env` 里有令牌，限制好权限：

```bash
chmod 600 .env
docker compose up -d
docker compose logs -f
```

首次启动约一分钟：certbot 申请证书，网关等证书出现后再开始监听。日志里依次出现下面几行即成功：

```text
inboxhq-gateway  | [gateway] waiting for certificate /certs/fullchain.pem ...
inboxhq-certbot  | [certbot] certificate published for imap.msfts.org
inboxhq-gateway  | [imap] listening on 0.0.0.0:1993 (TLS)
inboxhq-gateway  | [smtp] listening on 0.0.0.0:1465 (TLS)
inboxhq-gateway  | [smtp] listening on 0.0.0.0:1587 (STARTTLS)
```

容器以非 root 用户运行，不能监听 1024 以下的端口，所以内部用 1993 / 1465 / 1587，compose 再映射到主机的 993 / 465 / 587。客户端连的仍然是 993、465、587。

开机自启：compose 里已设置 `restart: unless-stopped`，只要 Docker 服务本身开机启动，网关就会随系统自动起来：

```bash
sudo systemctl enable --now docker containerd
```

从另一台机器验证端口和证书：

```bash
openssl s_client -connect imap.msfts.org:993 -servername imap.msfts.org </dev/null 2>/dev/null | grep -E "subject=|issuer="
```

#### 第 5 步：证书续期与镜像更新

**证书续期是自动的。** certbot 容器每 12 小时运行一次 `certbot renew`，证书到期前 30 天内会续期，并把新证书复制给网关；网关每分钟检查一次证书文件，变化后自动重新加载，不用重启，已有连接也不会断。演练一次续期：

```bash
docker compose exec certbot certbot renew --dry-run
```

**健康检查与告警。** 镜像自带 Docker 健康检查，每分钟在容器里连一次 IMAP 端口，`docker compose ps` 能看到 `healthy` / `unhealthy`。Worker 每 5 分钟检查一轮核心服务：D1、R2、主域名 MX、`MAIL_CLIENT_HOST:993` 和 Resend。任一服务连续 3 次失败后，由自动创建的 `alert@<主域名>` 给 `ADMIN_EMAIL` 发模板邮件（`service-alert-v1`），恢复后再发一封，同一故障 6 小时内不重复。管理员在「设置 → 服务状态」能看到每项的状态、延迟和最后检查时间，也可以手动触发一次检查。

**更新网关镜像。** 手动更新：

```bash
docker compose pull && docker compose up -d
```

想自动更新，启用 compose 里的 watchtower（每 6 小时检查一次新镜像，只管网关容器）：

```bash
docker compose --profile autoupdate up -d
```

镜像私有时，watchtower 会读取宿主机 `~/.docker/config.json` 里的登录信息，需要另外把它挂进容器，或者把镜像设为 Public。

**镜像标签。** `latest` 跟随 main 分支；每次构建还有 `sha-xxxxxxx`；推送 `gateway-v1.2.3` 形式的 git 标签会生成 `1.2.3` 和 `1.2`。想固定版本时在 `.env` 里设置 `GATEWAY_IMAGE=ghcr.io/jas0n0ss/inboxhq-gateway:1.2`。

**使用宿主机已有的证书。** 已经在宿主机用 certbot 管理证书时，可以不用 certbot 容器：先 `sudo ./sync-cert.sh` 把证书复制到 `./certs`，再新建 `docker-compose.override.yml`：

```yaml
services:
  gateway:
    volumes: !override
      - ./certs:/certs:ro
  certbot:
    profiles: ["disabled"]
```

并把 `sync-cert.sh` 登记为宿主机 certbot 的 deploy hook：

```bash
printf '#!/bin/sh\nexec %s/sync-cert.sh\n' "$(pwd)" \
  | sudo tee /etc/letsencrypt/renewal-hooks/deploy/inboxhq-gateway.sh >/dev/null
sudo chmod +x /etc/letsencrypt/renewal-hooks/deploy/inboxhq-gateway.sh
```

#### 第 6 步：Worker 侧配置

1. 在 `wrangler.toml` 设置 `MAIL_CLIENT_HOST = "imap.msfts.org"`。
2. 执行远程迁移（给邮件分配 IMAP UID），再部署：

   ```bash
   npm run db:migrate:remote
   npm run deploy
   ```

部署后，设置 → 邮件客户端 会显示服务器地址，Thunderbird / Outlook 的自动配置和 iPhone 描述文件同时生效。

#### 第 7 步：Cloudflare WAF 放行

网关通过 HTTPS 调用 Worker 的 `/api/sync/*` 和 `/api/auth/me`。站点开着质询规则、Bot 防护或较高的安全级别时，这些请求会被拦下，网关日志里是 `HTTP 403`，响应头带 `cf-mitigated: challenge`。需要放行两类请求：

| 来源 | 放行什么 | 为什么 |
| --- | --- | --- |
| 网关服务器 | 来自网关 IP 的全部请求 | 云厂商机房 IP（Azure、AWS 等）信誉分低，会被「安全级别」质询，按路径排除管不到 |
| 邮件客户端 | 自动配置地址 | Thunderbird、Outlook 输入邮箱后会请求这些地址，它们只返回主机名和端口 |

**规则 A：放行网关服务器 IP（必需）。** Security → WAF → 自定义规则 → 创建规则，点「编辑表达式」粘贴：

```text
(ip.src eq 20.212.49.154)
```

把 IP 换成你的网关服务器公网 IP。操作选「跳过」（Skip），勾选所有剩余自定义规则、所有速率限制规则、所有托管规则、超级 Bot Fight Mode；展开「更多组件」全部勾上，重点是「安全级别」和「浏览器完整性检查」。保存后拖到规则列表第一位。

**规则 B：放行自动配置和带 API Key 的请求。** 分两种情况：

- 已经有一条对整个域名质询的规则（例如 `(http.host wildcard r"*.msfts.org")`）：编辑这条规则，在原表达式后面加 `and not (...)`，操作保持质询不变：

  ```text
  (http.host wildcard r"*.msfts.org") and not (((starts_with(http.request.uri.path, "/api/sync/") or http.request.uri.path eq "/api/auth/me") and len(http.request.headers["x-api-key"]) > 0) or starts_with(http.request.uri.path, "/.well-known/autoconfig/") or http.request.uri.path eq "/mail/config-v1.1.xml" or starts_with(lower(http.request.uri.path), "/autodiscover/"))
  ```

- 没有这样的规则：新建一条，表达式用括号里的部分，操作选「跳过」，勾选项同规则 A。

注意三点：

- 排除条件要用 `and not (...)`。写成 `or` 会让这些地址反而被质询。
- 粘贴后 Cloudflare 会提示「当前表达式不受表达式生成器支持」。这只是说图形界面显示不了嵌套条件，规则本身有效。不要切回表达式生成器，直接保存。
- 普通版 Bot Fight Mode 不能被规则跳过，开着的话需要在 Security → Bots 关掉。

**验证。** 在网关服务器上运行：

```bash
curl -s -o /dev/null -D - -H "X-API-Key: cm_test" https://mail.msfts.org/api/auth/me | grep -iE "^HTTP|cf-mitigated|cf-ray"
```

返回 `HTTP/2 401` 说明请求已经到达 Worker（`cm_test` 是假密钥，401 是预期结果）。返回 `403` 且带 `cf-mitigated: challenge` 说明仍被拦截，到 Security → Events 用 `cf-ray` 的值搜索，能看到是哪条规则或哪个组件拦的。

#### 第 8 步：添加账号

到 设置 → 邮件客户端 点「生成客户端密码」，每台设备生成一个。管理员可以先在「为谁生成」下拉里搜索并选择用户，为任意用户代建；普通用户只能给自己生成。这个密码以 `cm_` 开头，只显示一次，复制好再关闭弹窗。

在手机或 Outlook 里添加账号：用户名填完整邮箱地址，密码填客户端密码，收件（IMAP）和发件（SMTP）两处都要填。**不能用网页登录密码**，网关会直接拒绝。设置页里有各客户端的分步说明。

#### 常用运维命令

```bash
docker compose ps                                # 查看状态
docker compose logs -f --tail 100                # 查看日志
docker compose logs --tail 50 gateway | grep auth   # 查看登录记录
docker compose pull && docker compose up -d      # 更新网关镜像
docker compose restart gateway                   # 重启（同时清除登录失败锁定）
docker build -t inboxhq-gateway . && GATEWAY_IMAGE=inboxhq-gateway docker compose up -d   # 用本地代码构建
```

### 7.4 网关环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `INBOXHQ_URL` | `http://localhost:8787` | Worker 地址 |
| `TLS_CERT` / `TLS_KEY` | 无 | 证书和私钥路径；不设置则以明文端口运行，只用于本地开发 |
| `IMAP_PORT` | 993（无证书时 1143） | IMAP 隐式 TLS |
| `SMTP_PORT` | 465（无证书时 1465） | SMTP 隐式 TLS |
| `SUBMISSION_PORT` | 587 | SMTP STARTTLS，仅在有证书时启用 |
| `HOSTNAME_PUBLIC` | `localhost` | SMTP 问候语里的主机名 |
| `BIND_HOST` | 有证书时 `0.0.0.0`，否则 `127.0.0.1` | 监听地址 |
| `IMAP_IDLE_POLL_MS` | 5000 | IDLE 时检查变化的间隔；只请求一次轻量的 `/sync/state`，有变化才重新拉列表 |
| `IMAP_CACHE_MB` | 128 | 邮件原文内存缓存上限 |
| `IMAP_FETCH_BATCH` | 25 | 一次批量请求下载的邮件数 |
| `IMAP_FETCH_CONCURRENCY` | 4 | 同时在途的批量请求数 |
| `IMAP_PREFETCH` | 50 | 选中文件夹后后台预取的最新邮件数，0 关闭 |

Docker 镜像里 `IMAP_PORT`、`SMTP_PORT`、`SUBMISSION_PORT` 分别设为 1993、1465、1587，由 compose 映射到主机的 993、465、587。

### 7.5 本地开发

```bash
npx wrangler dev --port 8788 --var SEND_PROVIDER:log
cd gateway && npm install && npm run dev
```

网关监听 `127.0.0.1:1143`（IMAP）和 `1465`（SMTP），用 Thunderbird 或 Python 的 `imaplib` / `smtplib` 连接测试。

### 7.6 行为说明

- 文件夹固定为 收件箱、已发送、草稿、归档、垃圾邮件、垃圾箱，不能新建。
- InboxHQ 按会话管理文件夹，所以在客户端移动或删除一封邮件，会移动它所在的整个会话。
- 在垃圾箱里删除是彻底删除；在其他文件夹删除是移到垃圾箱。
- 客户端发出的邮件经 Resend 投递，出现在「已发送」；客户端再往「已发送」存副本时按 Message-ID 去重。
- 支持 IDLE，新邮件约 5 秒内推送。

---

### 7.7 部署排错

下面是实际部署时遇到过的问题，按出现顺序排列。

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| certbot standalone 报 `Timeout during connect (likely firewall problem)` | 80 端口被云安全组或防火墙挡住 | 用 compose 里的 certbot 容器（Cloudflare DNS 验证），不需要 80 端口 |
| certbot 日志 `10000 Authentication error` | API 令牌缺「区域：DNS：编辑」权限，只能读区域、不能写 TXT 记录 | 编辑令牌补上该权限，用第 3 步的命令自检，然后 `docker compose restart certbot` |
| 网关一直停在 `waiting for certificate` | certbot 没能申请到证书 | 看 `docker compose logs certbot`，多半是令牌权限或 `MAIL_HOST` 不在令牌的区域范围内 |
| `docker compose pull` 报 `denied` 或 `unauthorized` | 镜像是私有的 | 先 `docker login ghcr.io`，或把镜像设为 Public（见第 2 步） |
| 网关日志 `EACCES: permission denied, open '/etc/letsencrypt/live/...'` | `/etc/letsencrypt` 只有 root 可读，容器以 `node` 用户运行 | 当前 compose 由 certbot 容器复制证书并改好权限；用宿主机证书时运行 `sudo ./sync-cert.sh` |
| 网关日志 `listen EACCES: permission denied 0.0.0.0:993` | 非 root 用户不能监听 1024 以下端口 | 容器内监听 1993 / 1465 / 1587，由 compose 映射，已是默认配置 |
| 外部连不上 993 / 465 / 587 | 云安全组（如 Azure NSG）或 firewalld 没放行 | 两处都放行入站 TCP 993、465、587 |
| 客户端提示用户名或密码无效，日志 `password is not a client password (cm_...)` | 填的是网页登录密码 | 到 设置 → 邮件客户端 生成客户端密码，收件和发件两处都换成它 |
| 日志 `client password rejected by InboxHQ` | 客户端密码已吊销或复制不完整 | 重新生成一个 |
| 日志 `[auth] error ... HTTP 403` | 网关调用 Worker 时被 Cloudflare 质询 | 按第 7 步加 WAF 规则，用验证命令确认返回 401 |
| 日志 `locked out` 或客户端提示失败次数过多 | 同一 IP 连续失败 5 次，锁定 15 分钟 | 修好原因后 `docker compose restart gateway` 清除锁定 |
| 客户端同步、下载邮件很慢 | 每封邮件都要经网关请求一次 Worker，Worker 再查好几次 D1，网关、Worker、D1 不在一个地区时延迟会叠加 | 更新到最新镜像：网关批量并发下载、预取最新邮件、缓存登录结果；Worker 缓存 Key 校验、文件夹统计一次查询；`wrangler.toml` 开启 `[placement] mode = "smart"` 让 Worker 靠近 D1 运行 |
| 服务器重启后网关没起来 | Docker 服务没设开机启动 | `sudo systemctl enable --now docker containerd` |

查看登录相关日志：

```bash
docker compose logs --tail 50 | grep auth
```

每次登录都会记录结果和原因（不记录密码），例如：

```text
[auth] ok user="admin@msfts.org" ip=203.0.113.5
[auth] failed user="admin@msfts.org" ip=203.0.113.5: password is not a client password (cm_...), length 14 (1/5)
```

## 8. 企业身份源（OIDC / LDAP）

入口：设置 → 用户 → 企业身份源（仅管理员）。先执行 `npm run db:migrate:remote` 应用 `0011_identity.sql`。

### 8.1 Azure AD / Entra ID（OIDC）

1. 在 Entra 管理中心注册应用，平台选 **Web**。
2. Redirect URI 填 `https://<你的域名>/api/auth/oidc/<身份源 ID>/callback`。身份源 ID 在保存后打开「编辑」可见，界面提供复制按钮。
3. 在 InboxHQ 添加身份源：类型选 OIDC，Discovery URL 用 `https://login.microsoftonline.com/<tenant-id>/v2.0/.well-known/openid-configuration`，填 Client ID 与 Client Secret。
4. 点「测试」确认 Discovery 正常，再让成员从登录页的「公司 Azure AD」入口登录。首次登录按 IdP 返回的邮箱自动建号；邮箱域名必须是已启用的邮件域名。

Google Workspace、Keycloak、Okta 的流程相同，只是 Discovery URL 与回调地址的注册位置不同。

### 8.2 LDAP

- 地址用 `ldaps://host:636`；Worker 直接通过 TLS 连接，不支持 StartTLS。`ldap://` 仅建议在可信内网使用。
- Worker 的 TLS 使用公共信任链，内网自签 CA 无法通过校验；这类环境请换成公开证书，或只在可信内网用 `ldap://`。
- Bind DN 模板用 `{username}` 占位。AD 可用 `{username}@corp.example.com`；OpenLDAP 可用 `uid={username},ou=people,dc=example,dc=com`。
- 用户只输入用户名时，用「邮箱后缀」补成完整邮箱；留空则必须输入完整邮箱。
- 登录只做简单绑定，不搜索目录；用户改名、OU 迁移后需要同步调整模板。
- 点「测试」只会建立 TLS 连接并尝试匿名绑定：返回成功或错误码 49 都说明网络可达。

> 企业登录不经过本地密码与本地两步验证；若需要 MFA，请在 Azure AD / LDAP 侧配置。本地密码登录仍然保留，可作为应急入口。

## 常见问题

**收不到邮件**：确认 Email Routing 已启用、Catch-all 或地址规则指向 `inboxhq` Worker；在 Worker 的 Observability 日志里查看 `email` 事件。收件地址没有对应邮箱时会直接退信；如果这是预期的地址，请先在「设置 → 邮箱与别名」创建邮箱，或显式配置域名 Catch-all。

**发信报 `RESEND_API_KEY 未配置`**：执行 `npx wrangler secret put RESEND_API_KEY`。报 `domain is not verified` 时，回到 Resend 检查域名状态。

**带附件的邮件发送失败 / 被退回**：单个附件和整封邮件的附件总量上限是 25MB（Resend 编码后 40MB），超限时上传阶段就会提示。`.exe`、`.js` 等 Resend 禁发的扩展名会自动打包为 `.zip` 后发送；个别收件方（如 Outlook.com）自己的附件限制更低，这种情况请改用云盘链接。

**页面提示数据库尚未初始化**：执行 `npm run db:migrate:remote`（本地为 `:local`）。

**客户端登录失败**：用户名必须是完整邮箱地址，密码是 设置 → 邮件客户端 里生成的客户端密码。具体原因看网关日志 `docker compose logs --tail 50 | grep auth`，对照 7.7 节排错。

**忘记管理员密码**：`npm run admin:init:remote -- --password '新密码'`。

**更换了 `ENCRYPTION_KEY`**：已保存的 AI Key 无法解密，到「设置 → AI 助手」重新填写即可。
