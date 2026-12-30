<div align="center">

<img src="web/public/favicon.svg" width="88" height="88" alt="InboxHQ" />

# InboxHQ

[English](README.md) · **简体中文**

**跑在 Cloudflare 上的多域名邮件与文件工作台**

不用自己的服务器：一个 Worker 加上 D1、R2、Email Routing 和 Resend，就能收发邮件、存文件、用 AI 处理邮件。<br/>
需要在 Outlook 和手机上收发时，再加一个可选的 IMAP / SMTP 网关。

<p>
  <img alt="Cloudflare Workers" src="https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white" />
  <img alt="React" src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white" />
</p>

<img src="docs/images/mail-light.jpg" alt="InboxHQ 收件箱（浅色，山峦壁纸）" width="100%" />

</div>

## 功能

| 模块 | 说明 |
| --- | --- |
| 邮件 | 多域名、邮箱别名、共享邮箱、catch-all；线程视图，仿 Outlook 的工具栏 |
| 写信 | Markdown 渲染成 HTML 发送，或原样发送纯文本；格式工具栏与快捷键、AI 快捷动作、可拖动浮窗；附件流式上传并显示进度，可来自本地、R2 云盘或原邮件；支持任意格式（发信服务禁止的格式自动打包为 zip）；草稿自动保存 |
| AI | 线程摘要与待办、自动分类、按语气起草回复、润色和中英互译；模型自动发现；多渠道故障自动切换并邮件告警 |
| 垃圾邮件与安全 | 按 SPF / DKIM / DMARC 判定；拦截名单与安全发件人名单；可疑邮件禁用链接和图片 |
| 邮件客户端 | 可选的 IMAP / SMTP 网关，在 Outlook、iPhone 邮件、Gmail App 里收发 |
| R2 云盘 | 上传、管理、在线预览图片、PDF、Markdown、代码；文件直接作为附件发送 |
| 服务监控 | D1、R2、MX、IMAP 网关、发信渠道与 AI 服务的状态、延迟、最后检查；异常时自动由 `alert@` 发模板邮件给管理员，支持测试告警 |
| 外观 | 浅色、深色、跟随系统；10 款内置壁纸，可上传自己的图片 |
| PWA | 可安装到桌面或主屏幕，独立窗口运行；设置 → 通用提供安装入口，iOS 用 Safari 分享菜单添加 |
| 账号 | 公开注册默认关闭，可在设置里开启并限定域名；PBKDF2 密码哈希、JWT 会话、可吊销的 API Key；TOTP 两步验证与一次性恢复码 |
| 身份源 | 支持 Azure AD / Entra ID、Google Workspace、Keycloak、Okta 等 OIDC 登录与 LDAP 企业账号登录，首次登录可按邮箱自动建号 |

完整功能说明见 [docs/FEATURES.md](docs/FEATURES.md)。

## 最近更新（2026-12-05）

- **登录与身份**：TOTP 两步验证与一次性恢复码；企业身份源支持 Azure AD / Entra ID、Google Workspace、Keycloak、Okta 等 OIDC 和 LDAP，首次登录可按邮箱自动建号。
- **写信体验**：Markdown 格式工具栏、AI 快捷动作（润色 / 扩写 / 正式 / 中英互译）、可拖动浮窗；窄屏分栏预览改为上下排列。
- **服务监控**：D1、R2、MX、IMAP、Resend、AI 服务的状态与延迟；异常由 `alert@` 自动告警，状态页支持发送测试告警。
- **AI 高可用**：Gemini 等渠道不可用时自动切换到其他已配置渠道并邮件通知管理员；同一组故障 30 分钟内只通知一次。
- **设置导航**：设置页改为左侧分组导航，账户设置与管理功能分开。

## 截图

<table>
  <tr>
    <td width="50%"><img src="docs/images/compose-ai.jpg" alt="写信台：格式工具栏与 AI 快捷动作" /></td>
    <td width="50%"><img src="docs/images/status.jpg" alt="服务状态与告警" /></td>
  </tr>
  <tr>
    <td align="center"><sub>写信：格式工具栏与 AI 快捷动作</sub></td>
    <td align="center"><sub>服务状态与告警</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/identity.jpg" alt="企业身份源" /></td>
    <td width="50%"><img src="docs/images/mfa.jpg" alt="两步验证" /></td>
  </tr>
  <tr>
    <td align="center"><sub>企业身份源（OIDC / LDAP）</sub></td>
    <td align="center"><sub>两步验证</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/login-sso.jpg" alt="企业账号登录" /></td>
    <td width="50%"><img src="docs/images/mail-dark.jpg" alt="深色模式" /></td>
  </tr>
  <tr>
    <td align="center"><sub>企业账号登录入口</sub></td>
    <td align="center"><sub>深色模式</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/pwa.jpg" alt="安装为应用（PWA）" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>安装为应用：设置 → 通用 → 安装到桌面</sub></td>
  </tr>
</table>

<sub>截图中的邮箱地址已做马赛克处理。</sub>

## 架构

```mermaid
flowchart LR
    Sender[外部发件人] --> ER[Email Routing] --> W
    Browser[浏览器<br/>React 应用] --> W
    Client[Outlook / 手机邮件 App] -.->|IMAP · SMTP| GW[网关<br/>可选，Docker]
    GW -.->|HTTPS| W

    subgraph CF[Cloudflare]
        W[Worker<br/>Hono]
        D1[(D1)]
        R2[(R2)]
    end

    W --> D1
    W --> R2
    W --> Resend[Resend 发信]
    W --> AI[AI 服务商]
```

| 层 | 选型 |
| --- | --- |
| 后端 | Cloudflare Workers、Hono 4、D1、R2、Email Routing、`postal-mime` |
| 发信 | Resend |
| 前端 | React 19、Vite 8、Tailwind CSS 4、lucide-react |
| 渲染 | `marked`、DOMPurify、highlight.js |
| AI | OpenAI、Claude、Gemini、DeepSeek、任意 OpenAI 兼容接口 |
| 客户端网关 | Node.js、`smtp-server`、自研 IMAP4rev1 服务端 |
| 加密 | Web Crypto：PBKDF2、HS256 JWT、AES-GCM |

## 快速开始

```bash
npm install
cp .env.example .dev.vars   # 填入管理员账号、JWT_SECRET、ENCRYPTION_KEY
npm run db:migrate:local
npm run dev
```

打开 `http://localhost:5173`，用 `.dev.vars` 里的 `ADMIN_EMAIL` 和 `ADMIN_PASSWORD` 登录。本地开发可设 `SEND_PROVIDER=log`，邮件只打印到控制台，不会真正发出。

部署到 Cloudflare：

```bash
npm run setup     # 创建 D1 / R2 并执行远程迁移
npm run deploy    # 构建并部署
```

再配置 Email Routing 和 Resend，完整步骤见 [DEPLOY.md](DEPLOY.md)。

### 可选：IMAP / SMTP 网关

网关镜像由 GitHub Actions 自动构建（`ghcr.io/jas0n0ss/inboxhq-gateway`），证书由 compose 里的 certbot 容器通过 Cloudflare DNS 验证自动申请和续期。服务器上只需要 Docker：

```bash
cd gateway
cp .env.example .env    # 填 MAIL_HOST、INBOXHQ_URL、CF_API_TOKEN
docker compose up -d
```

DNS、防火墙、API 令牌权限、WAF 放行等完整步骤见 [DEPLOY.md 第 7 节](DEPLOY.md#7-imap--smtp-网关outlook手机邮件-app)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [DEPLOY.md](DEPLOY.md) | 本地开发、部署、DNS 与 Resend、API 接口、IMAP / SMTP 网关部署 |
| [docs/FEATURES.md](docs/FEATURES.md) | 全部功能和入口 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构图、收发信流程、数据模型、IMAP UID 设计、安全设计 |
| [docs/AI.md](docs/AI.md) | AI 渠道、模型自动回退、全部提示词原文与设计理由 |
| [docs/TODO.md](docs/TODO.md) | 待办清单 |

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 本地开发（Worker :8787 + Vite :5173） |
| `npm run build` | 类型检查并构建前端 |
| `npm run setup` | 创建 D1 / R2 并执行远程迁移 |
| `npm run db:migrate:local` / `:remote` | 应用数据库迁移 |
| `npm run admin:init:local` / `:remote` | 初始化或重置管理员 |
| `npm run deploy` | 构建并部署到 Cloudflare |

## 安全提示

`.dev.vars`、`.env` 已在 `.gitignore` 中，不要提交。线上的管理员密码、`JWT_SECRET`、`ENCRYPTION_KEY`、`RESEND_API_KEY` 用 `wrangler secret put` 设置。
