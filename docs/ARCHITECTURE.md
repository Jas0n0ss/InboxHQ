# InboxHQ 技术架构

**简体中文** · [English](ARCHITECTURE.en.md)

InboxHQ 没有自己的服务器。一个 Cloudflare Worker 同时承担四件事：接收 Email Routing 转来的邮件、通过 Resend 发信、提供 `/api` 接口、托管前端静态页面。数据放在 D1（结构化数据）和 R2（邮件原文、附件、云盘文件、壁纸）里。

## 整体架构

```mermaid
flowchart LR
    Sender[外部发件人] -->|SMTP| ER[Cloudflare Email Routing]
    ER -->|"email() 事件"| W

    Browser[浏览器<br/>React 单页应用] -->|"HTTPS /api/*"| W
    Browser -->|静态资源| Assets[Workers Assets<br/>web/dist]

    subgraph W[Cloudflare Worker：inboxhq]
        direction TB
        Hono[Hono 路由<br/>worker/src/routes]
        Inbound[收信处理<br/>lib/inbound.ts]
        Cron["定时任务 scheduled()<br/>每天 03:00 UTC"]
    end

    W --> D1[(D1)]
    W --> R2[(R2)]
    W -->|REST| Resend[Resend 发信 API]
    W -->|REST| AI[AI 服务商<br/>OpenAI / Claude / Gemini / DeepSeek / 兼容接口]
    Resend -->|SMTP| Rcpt[外部收件人]
```

Worker 的三个入口都在 [`worker/src/index.ts`](../worker/src/index.ts)：

| 入口 | 触发方式 | 处理 |
| --- | --- | --- |
| `fetch` | 浏览器或 API Key 请求 | `/api/*` 交给 Hono，其余路径由 Workers Assets 返回前端页面 |
| `email` | Email Routing 投递 | `handleEmail()` 解析、筛选、入库 |
| `scheduled` | Cron `0 3 * * *` | `purgeOldSpam()` 把过期垃圾邮件移到垃圾箱 |

IMAP / SMTP 客户端通过独立的 `gateway/` 服务接入：它监听 993 / 465 / 587，把协议命令转成对 `/api/sync/*` 的 HTTPS 调用，自身不存数据。详见 [DEPLOY.md](../DEPLOY.md) 第 7 节。

### IMAP UID

IMAP 要求同一文件夹内 UID 严格递增、不复用。迁移 `0003_imap_uid.sql` 给 `messages` 加了全局递增的 `uid` 列，并用触发器在三种情况下分配新 UID：新邮件入库、草稿内容变化、线程换文件夹（归档、删除、标记垃圾）。客户端看到的效果是旧 UID 消失、新 UID 出现，与真实的邮件移动一致。

## 技术栈

| 层 | 选型 | 用途 |
| --- | --- | --- |
| 运行时 | Cloudflare Workers | 无服务器运行全部后端逻辑 |
| Web 框架 | Hono 4 | 路由、中间件、鉴权 |
| 数据库 | Cloudflare D1（SQLite） | 用户、邮箱、线程、邮件元数据、设置 |
| 对象存储 | Cloudflare R2 | `.eml` 原文、附件、云盘、壁纸 |
| 收信 | Cloudflare Email Routing + `postal-mime` | 接收并解析 MIME |
| 发信 | Resend REST API | 发送邮件，DKIM 由 Resend 签名 |
| 前端 | React 19 + Vite 8 + Tailwind CSS 4 | 单页应用 |
| 渲染 | `marked` + DOMPurify + highlight.js | Markdown 渲染、HTML 清洗、代码高亮 |
| 图标 | lucide-react | 界面图标 |
| 加密 | Web Crypto API | JWT、PBKDF2、AES-GCM，无第三方加密库 |

## 目录结构

```text
inboxhq/
├── worker/src/
│   ├── index.ts          # 三个入口：fetch / email / scheduled
│   ├── env.ts            # 环境变量与绑定的类型
│   ├── routes/           # Hono 路由：auth、threads、compose、files、ai、contacts、settings、sync、autoconfig
│   └── lib/
│       ├── inbound.ts    # 收信流程
│       ├── security.ts   # 垃圾邮件筛选、发件人名单
│       ├── threads.ts    # 线程聚合
│       ├── sender.ts     # 发信渠道（Resend / log）
│       ├── mime.ts       # 构建 MIME
│       ├── ai.ts         # AI 渠道、模型发现与回退、业务提示词
│       ├── ai-tasks.ts   # 摘要入库、自动分类
│       ├── auth.ts       # JWT / API Key 中间件
│       └── crypto.ts     # PBKDF2、JWT、AES-GCM
├── web/src/
│   ├── App.tsx           # 布局、主题、壁纸
│   ├── pages/            # Mail、Drive、Contacts、Settings、Login
│   ├── components/       # Reader、Composer、Sidebar、HtmlEmail、FilePreview …
│   └── lib/              # api、store、router、theme、wallpaper
├── gateway/              # IMAP / SMTP 网关（Node.js，独立部署）
├── shared/markdown.ts    # 前后端共用的 Markdown 渲染
├── migrations/           # D1 迁移脚本
└── wrangler.toml         # Worker、D1、R2、Cron 配置
```

## 收信流程

```mermaid
sequenceDiagram
    autonumber
    participant ER as Email Routing
    participant W as Worker email()
    participant R2
    participant D1
    participant AI as AI 服务商

    ER->>W: ForwardableEmailMessage
    W->>D1: 按收件地址找邮箱（别名 → 目标邮箱，catch-all；未匹配则 5.1.1 拒信）
    W->>R2: 存原文 emails/{年}/{月}/{id}.eml
    W->>W: postal-mime 解析正文、附件、邮件头
    W->>R2: 存附件 attachments/{id}/{文件名}
    W->>W: 解析 Authentication-Results（SPF / DKIM / DMARC）
    W->>D1: evaluateInbound() 读取发件人名单与过滤级别
    W->>D1: 按 Message-ID / In-Reply-To / References 归入线程
    W->>D1: 写入 messages，刷新 threads 计数
    alt 判定为垃圾邮件
        W->>D1: threads.ai_is_spam = 1，记录 spam_reason
    else 正常邮件且 AI_AUTO_CLASSIFY=true
        W->>AI: 摘要 + 分类（ctx.waitUntil 异步执行）
        AI-->>W: JSON
        W->>D1: 写回摘要、分类、优先级
    end
```

### 线程聚合

[`lib/threads.ts`](../worker/src/lib/threads.ts) 按以下顺序找线程：

1. 用 `In-Reply-To` 和 `References` 里的 Message-ID 查已有邮件，命中就用它的线程。
2. 主题以 `Re:`、`Fwd:`、`回复：`、`转发：` 开头，或者带了引用头，就在同一邮箱里按规范化主题、在时间窗口内匹配。
3. 都没命中则新建线程。

### 垃圾邮件判定

[`lib/security.ts`](../worker/src/lib/security.ts) 里的 `evaluateInbound()` 按顺序判断，先命中的规则生效：

```mermaid
flowchart TD
    A[新邮件] --> B{在拦截名单？}
    B -->|是| Spam[进入垃圾邮件]
    B -->|否| G{过滤级别不是关闭<br/>且 DMARC fail？}
    G -->|是，仿冒| Spam
    G -->|否| C{在安全发件人名单？}
    C -->|是| Inbox[进入收件箱]
    C -->|否| D{过滤级别 = 关闭？}
    D -->|是| Inbox
    D -->|否| E{开启信任联系人<br/>且我给对方发过信？}
    E -->|是| Inbox
    E -->|否| F{上游标记 X-Spam-Flag？}
    F -->|是| Spam
    F -->|否| H{SPF fail 且无有效 DKIM？}
    H -->|是| Spam
    H -->|否| I{严格模式？}
    I -->|否| Inbox
    I -->|是| J{SPF 和 DKIM 都没通过<br/>或显示名冒充其他地址？}
    J -->|是| Spam
    J -->|否| Inbox
```

拦截名单和安全名单支持完整地址（`a@b.com`）和域名（`@b.com`，含子域名）。同一条目在两个名单里互斥，加入一边会自动从另一边删除。

## 发信流程

```mermaid
sequenceDiagram
    autonumber
    participant UI as 写信台
    participant W as Worker /api/compose
    participant R2
    participant RS as Resend
    participant D1

    UI->>W: 每个附件单独上传（请求体直接是文件，X-File-Name，最多 3 个并发）
    W->>R2: 请求体流式写入 uploads/，不解析 multipart、不整体缓冲
    UI->>W: 发件地址、收件人、正文、模式、附件引用
    W->>D1: 校验发件地址属于当前用户
    alt Markdown 模式
        W->>W: shared/markdown.ts 渲染 HTML，同时生成纯文本
    else 原样发送
        W->>W: 只发 text/plain，正文逐字不改
    end
    W->>R2: 流式读取附件（本地上传 / 云盘 / 原邮件附件 / 原始 .eml），Resend 禁止的扩展名先打包成 zip
    W->>RS: POST /emails（附 In-Reply-To、References，JSON 请求体流式构造）
    RS-->>W: provider_id
    W->>R2: 用 mime.ts 流式生成发出邮件的 .eml 存档，并流式复制附件
    W->>D1: 写入 messages（direction=outbound），更新线程与联系人
```

两条约束：

- 原样发送模式必须只发纯文本，服务端不改任何字符，也不追加签名。
- Markdown 预览和实际发送都调用 [`shared/markdown.ts`](../shared/markdown.ts)，所见即所发。

本地开发时把 `SEND_PROVIDER` 设为 `log`，邮件只打印到控制台，不会真正发出。

## 数据模型

```mermaid
erDiagram
    users ||--o{ mailboxes : 拥有
    domains ||--o{ mailboxes : 包含
    mailboxes ||--o{ threads : 收纳
    threads ||--o{ messages : 包含
    messages ||--o{ attachments : 附带
    users ||--o{ contacts : 维护
    users ||--o{ signatures : 维护
    users ||--o{ ai_configs : 配置
    users ||--o{ api_keys : 持有
    users ||--o{ sender_rules : 设置

    users {
        text id PK
        text email
        text role "admin | member"
        int token_version "改密码时递增，旧 JWT 失效"
    }
    mailboxes {
        text id PK
        text address
        text alias_of "非空表示别名"
        int is_shared "团队共享"
    }
    threads {
        text id PK
        text normalized_subject
        int ai_is_spam
        text spam_reason
        text ai_summary
        text ai_category
    }
    messages {
        text id PK
        text message_id_header
        text direction "inbound | outbound"
        text status "received | sent | draft | failed"
        text body_mode "markdown | plain | html"
        text auth_results "SPF/DKIM/DMARC JSON"
    }
    sender_rules {
        text id PK
        text kind "block | safe"
        text pattern "地址或 @域名"
    }
```

另有一张 `settings` 键值表，存放不值得单独建表的配置：

| 键 | 内容 |
| --- | --- |
| `junk:{userId}` | 垃圾邮件过滤级别、信任联系人、自动清理天数 |
| `wallpaper:{userId}` | 壁纸 id、遮罩强度、自定义图片的 R2 key |
| `registration` | 公开注册开关与可注册的域名 |
| `ai_model:{provider}:{baseUrl}:{model}` | 该 AI 渠道上次成功的模型 |

### R2 目录约定

| 前缀 | 内容 |
| --- | --- |
| `emails/{年}/{月}/` | 收发邮件的 `.eml` 原文 |
| `attachments/{messageId}/` | 解析出的附件 |
| `drive/{userId}/` | R2 云盘文件 |
| `wallpapers/{userId}/` | 用户上传的壁纸 |

## 前端结构

- **路由**：基于 hash 的轻量路由（[`lib/router.ts`](../web/src/lib/router.ts)），例如 `#/mail/inbox/{threadId}`、`#/settings/junk`。
- **状态**：React Context（[`lib/store.tsx`](../web/src/lib/store.tsx)）保存当前用户、邮箱、未读计数。侧边栏只显示登录账号对应的邮箱。
- **样式**：Tailwind CSS 4，颜色通过 CSS 变量和 `@theme inline` 映射，浅色和深色共用一套类名。自定义组件类放在 `@layer components` 里，否则会覆盖 `md:hidden` 这类工具类。
- **工具栏自适应**：阅读区工具栏用 `@container` 容器查询，宽度够 770 px 才显示文字标签，窄屏只显示图标。
- **弹层**：Modal 和沉浸式阅读用 `createPortal` 挂到 `body`，避免被父元素的 `transform` 和 `backdrop-filter` 裁剪。
- **壁纸**：壁纸作为根节点背景，用 `inset box-shadow` 叠一层遮罩保证文字可读；有壁纸时，`.has-wallpaper` 把列表和卡片切换成半透明毛玻璃。

## 安全设计

| 项 | 做法 |
| --- | --- |
| 注册 | 默认关闭，`/api/auth/register` 返回 403；管理员打开后限定域名、保留系统地址、按 IP 限速 |
| 密码 | PBKDF2-SHA256，10 万次迭代（Workers 允许的上限） |
| 会话 | Web Crypto 签发 HS256 JWT；`token_version` 递增即可让旧令牌全部失效 |
| API Key | 只存 SHA-256 哈希，展示时只给前缀 |
| AI Key | AES-GCM 加密后入库，界面只显示脱敏片段 |
| HTML 邮件 | DOMPurify 清洗后放进 sandbox iframe，配 CSP |
| 可疑邮件 | 垃圾邮件默认安全模式：链接不可点击，远程图片不加载 |
| 外部图片 | 非安全发件人、非联系人的邮件默认不加载远程图片、字体和样式，防止追踪；邮件里的链接不带来源信息 |
| 仿冒 | DMARC 失败的邮件即使冒充安全发件人或联系人也进入垃圾邮件；验证结果只取最上方（接收服务器写入）的邮件头 |
| 排序 | 按实际收到时间排序，不信任发件人填写的 Date 头 |
| 文件下载 | R2 文件响应带 `X-Content-Type-Options: nosniff` 和沙盒 CSP |
| 密钥 | 管理员密码、JWT 密钥、Resend Key 只放在 `.dev.vars`（不入库）和 Cloudflare Secrets |
