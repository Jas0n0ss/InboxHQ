# InboxHQ architecture

[简体中文](ARCHITECTURE.md) · **English**

InboxHQ has no server of its own. One Cloudflare Worker does four jobs: it receives mail from Email Routing, sends mail through Resend, serves the `/api` endpoints and hosts the static frontend. Data lives in D1 (structured data) and R2 (raw messages, attachments, drive files and wallpapers).

## Overview

```mermaid
flowchart LR
    Sender[External sender] -->|SMTP| ER[Cloudflare Email Routing]
    ER -->|"email() event"| W

    Browser[Browser<br/>React SPA] -->|"HTTPS /api/*"| W
    Browser -->|static files| Assets[Workers Assets<br/>web/dist]

    subgraph W[Cloudflare Worker: inboxhq]
        direction TB
        Hono[Hono routes<br/>worker/src/routes]
        Inbound[Inbound handling<br/>lib/inbound.ts]
        Cron["Scheduled task scheduled()<br/>daily at 03:00 UTC"]
    end

    W --> D1[(D1<br/>cloud-mail-db)]
    W --> R2[(R2<br/>cloud-mail-storage)]
    W -->|REST| Resend[Resend sending API]
    W -->|REST| AI[AI providers<br/>OpenAI / Claude / Gemini / DeepSeek / compatible APIs]
    Resend -->|SMTP| Rcpt[External recipient]
```

All three Worker entry points are in [`worker/src/index.ts`](../worker/src/index.ts):

| Entry point | Triggered by | Handling |
| --- | --- | --- |
| `fetch` | Browser or API key requests | `/api/*` goes to Hono; every other path returns the frontend from Workers Assets |
| `email` | Email Routing delivery | `handleEmail()` parses, filters and stores the message |
| `scheduled` | Cron `0 3 * * *` | `purgeOldSpam()` moves expired spam to Trash |

IMAP / SMTP clients connect through the separate `gateway/` service. It listens on 993 / 465 / 587, turns protocol commands into HTTPS calls to `/api/sync/*`, and stores no data itself. See section 7 of [DEPLOY.en.md](../DEPLOY.en.md).

### IMAP UIDs

IMAP requires UIDs in a folder to increase strictly and never be reused. Migration `0003_imap_uid.sql` adds a globally increasing `uid` column to `messages`, and triggers assign a new UID in three cases: a new message is stored, a draft's content changes, or a thread changes folder (archive, delete, mark as spam). Clients see the old UID disappear and a new one appear, which matches a real move.

## Stack

| Layer | Choice | Used for |
| --- | --- | --- |
| Runtime | Cloudflare Workers | All backend logic, serverless |
| Web framework | Hono 4 | Routing, middleware, auth |
| Database | Cloudflare D1 (SQLite) | Users, mailboxes, threads, message metadata, settings |
| Object storage | Cloudflare R2 | Raw `.eml` files, attachments, drive, wallpapers |
| Receiving | Cloudflare Email Routing + `postal-mime` | Receive and parse MIME |
| Sending | Resend REST API | Send mail; Resend applies the DKIM signature |
| Frontend | React 19 + Vite 8 + Tailwind CSS 4 | Single-page app |
| Rendering | `marked` + DOMPurify + highlight.js | Markdown rendering, HTML sanitizing, code highlighting |
| Icons | lucide-react | Interface icons |
| Crypto | Web Crypto API | JWT, PBKDF2, AES-GCM, with no third-party crypto library |

## Directory layout

```text
inboxhq/
├── worker/src/
│   ├── index.ts          # three entry points: fetch / email / scheduled
│   ├── env.ts            # types for environment variables and bindings
│   ├── routes/           # Hono routes: auth, threads, compose, files, ai, contacts, settings, sync, autoconfig
│   └── lib/
│       ├── inbound.ts    # inbound mail flow
│       ├── security.ts   # spam filtering, sender lists
│       ├── threads.ts    # threading
│       ├── sender.ts     # sending providers (Resend / log)
│       ├── mime.ts       # MIME building
│       ├── ai.ts         # AI channels, model discovery and fallback, prompts
│       ├── ai-tasks.ts   # storing summaries, auto-classification
│       ├── auth.ts       # JWT / API key middleware
│       └── crypto.ts     # PBKDF2, JWT, AES-GCM
├── web/src/
│   ├── App.tsx           # layout, theme, wallpaper
│   ├── pages/            # Mail, Drive, Contacts, Settings, Login
│   ├── components/       # Reader, Composer, Sidebar, HtmlEmail, FilePreview …
│   └── lib/              # api, store, router, theme, wallpaper
├── gateway/              # IMAP / SMTP gateway (Node.js, deployed separately)
├── shared/markdown.ts    # Markdown rendering shared by frontend and backend
├── migrations/           # D1 migrations
└── wrangler.toml         # Worker, D1, R2 and Cron configuration
```

## Receiving mail

```mermaid
sequenceDiagram
    autonumber
    participant ER as Email Routing
    participant W as Worker email()
    participant R2
    participant D1
    participant AI as AI provider

    ER->>W: ForwardableEmailMessage
    W->>D1: Find the mailbox for the recipient (alias → target, catch-all, fall back to admin)
    W->>R2: Store raw message emails/{year}/{month}/{id}.eml
    W->>W: postal-mime parses body, attachments, headers
    W->>R2: Store attachments attachments/{id}/{filename}
    W->>W: Parse Authentication-Results (SPF / DKIM / DMARC)
    W->>D1: evaluateInbound() reads sender lists and filter level
    W->>D1: Assign a thread by Message-ID / In-Reply-To / References
    W->>D1: Insert into messages, refresh thread counts
    alt Classified as spam
        W->>D1: threads.ai_is_spam = 1, record spam_reason
    else Normal mail and AI_AUTO_CLASSIFY=true
        W->>AI: Summary + classification (async via ctx.waitUntil)
        AI-->>W: JSON
        W->>D1: Save summary, category, priority
    end
```

### Threading

[`lib/threads.ts`](../worker/src/lib/threads.ts) looks for a thread in this order:

1. Look up existing messages by the Message-IDs in `In-Reply-To` and `References`; on a match, use that message's thread.
2. If the subject starts with `Re:`, `Fwd:`, `回复：` or `转发：`, or the message has reference headers, match by normalized subject in the same mailbox within a time window.
3. Otherwise create a new thread.

### Spam decisions

`evaluateInbound()` in [`lib/security.ts`](../worker/src/lib/security.ts) checks rules in order, and the first match wins:

```mermaid
flowchart TD
    A[New message] --> B{On the block list?}
    B -->|yes| Spam[Junk]
    B -->|no| G{Filter level not off<br/>and DMARC fail?}
    G -->|yes, spoofed| Spam
    G -->|no| C{On the safe sender list?}
    C -->|yes| Inbox[Inbox]
    C -->|no| D{Filter level = off?}
    D -->|yes| Inbox
    D -->|no| E{Trusted contacts on<br/>and I have written to them?}
    E -->|yes| Inbox
    E -->|no| F{Upstream X-Spam-Flag?}
    F -->|yes| Spam
    F -->|no| H{SPF fail and no valid DKIM?}
    H -->|yes| Spam
    H -->|no| I{Strict mode?}
    I -->|no| Inbox
    I -->|yes| J{Failed both SPF and DKIM<br/>or display name imitates another address?}
    J -->|yes| Spam
    J -->|no| Inbox
```

The block list and the safe list accept full addresses (`a@b.com`) and domains (`@b.com`, subdomains included). An entry can only be on one list: adding it to one removes it from the other.

## Sending mail

```mermaid
sequenceDiagram
    autonumber
    participant UI as Composer
    participant W as Worker /api/compose
    participant R2
    participant RS as Resend
    participant D1

    UI->>W: From, recipients, body, mode, attachment refs
    W->>D1: Check the From address belongs to the current user
    alt Markdown mode
        W->>W: shared/markdown.ts renders HTML and a plain-text version
    else Plain mode
        W->>W: text/plain only, body unchanged
    end
    W->>R2: Read attachments (uploads / drive / original attachments / raw .eml)
    W->>RS: POST /emails (with In-Reply-To, References)
    RS-->>W: provider_id
    W->>R2: Archive the sent message as .eml built by mime.ts
    W->>D1: Insert into messages (direction=outbound), update thread and contacts
```

Two rules hold:

- Plain mode sends plain text only. The server changes no characters and adds no signature.
- The Markdown preview and the actual send both call [`shared/markdown.ts`](../shared/markdown.ts), so what you see is what is sent.

For local development set `SEND_PROVIDER` to `log`: mail is printed to the console and never sent.

## Data model

```mermaid
erDiagram
    users ||--o{ mailboxes : owns
    domains ||--o{ mailboxes : contains
    mailboxes ||--o{ threads : holds
    threads ||--o{ messages : contains
    messages ||--o{ attachments : has
    users ||--o{ contacts : keeps
    users ||--o{ signatures : keeps
    users ||--o{ ai_configs : configures
    users ||--o{ api_keys : holds
    users ||--o{ sender_rules : sets

    users {
        text id PK
        text email
        text role "admin | member"
        int token_version "incremented on password change, old JWTs stop working"
    }
    mailboxes {
        text id PK
        text address
        text alias_of "non-null means alias"
        int is_shared "shared with the team"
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
        text pattern "address or @domain"
    }
```

A `settings` key-value table holds configuration that does not need its own table:

| Key | Contents |
| --- | --- |
| `junk:{userId}` | Spam filter level, trusted contacts, cleanup days |
| `wallpaper:{userId}` | Wallpaper id, dimming, R2 key of a custom image |
| `registration` | Public sign-up switch and allowed domains |
| `ai_model:{provider}:{baseUrl}:{model}` | The model that last worked for this AI channel |

### R2 layout

| Prefix | Contents |
| --- | --- |
| `emails/{year}/{month}/` | Raw `.eml` of received and sent mail |
| `attachments/{messageId}/` | Extracted attachments |
| `drive/{userId}/` | R2 drive files |
| `wallpapers/{userId}/` | Uploaded wallpapers |

## Frontend

- **Routing**: a small hash router ([`lib/router.ts`](../web/src/lib/router.ts)), for example `#/mail/inbox/{threadId}` and `#/settings/junk`.
- **State**: React Context ([`lib/store.tsx`](../web/src/lib/store.tsx)) holds the current user, mailboxes and unread counts. The sidebar shows only the signed-in account's mailbox.
- **Styles**: Tailwind CSS 4. Colors map through CSS variables and `@theme inline`, so light and dark share one set of class names. Custom component classes go in `@layer components`; otherwise they override utilities such as `md:hidden`.
- **Responsive toolbar**: the reader toolbar uses an `@container` query and shows text labels only when it is at least 770 px wide; narrower toolbars show icons only.
- **Overlays**: modals and the immersive reader are mounted on `body` with `createPortal`, so a parent's `transform` or `backdrop-filter` cannot clip them.
- **Wallpaper**: the wallpaper is the root background, with an `inset box-shadow` overlay to keep text readable. When a wallpaper is set, `.has-wallpaper` switches lists and cards to translucent frosted glass.

## Security

| Area | Approach |
| --- | --- |
| Sign-up | Off by default and `/api/auth/register` returns 403; when an admin turns it on, it is limited to chosen domains, system addresses are reserved, and requests are rate-limited per IP |
| Passwords | PBKDF2-SHA256, 100,000 iterations (the most Workers allows) |
| Sessions | HS256 JWTs signed with Web Crypto; incrementing `token_version` revokes all older tokens |
| API keys | Only the SHA-256 hash is stored; the UI shows only a prefix |
| AI keys | Encrypted with AES-GCM before storage; the UI shows only a masked fragment |
| HTML mail | Sanitized with DOMPurify and shown in a sandboxed iframe with a CSP |
| Suspicious mail | Spam opens in safe mode: links are not clickable and remote images do not load |
| External images | Mail from senders who are neither safe senders nor contacts loads no remote images, fonts or styles by default, to stop tracking; links in mail send no referrer |
| Spoofing | Mail that fails DMARC goes to Junk even if it imitates a safe sender or contact; verification results are read only from the topmost headers, written by the receiving server |
| Ordering | Mail is sorted by the time it actually arrived, not the sender-supplied Date header |
| File downloads | R2 file responses carry `X-Content-Type-Options: nosniff` and a sandbox CSP |
| Secrets | The admin password, JWT secret and Resend key live only in `.dev.vars` (never committed) and Cloudflare Secrets |
