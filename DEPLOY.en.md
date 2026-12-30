# InboxHQ deployment guide

**English** · [简体中文](DEPLOY.md)

InboxHQ runs on one Cloudflare Worker: Hono serves the `/api/*` endpoints, Workers Assets hosts the React frontend, and the `email()` handler receives mail from Email Routing. Metadata is stored in D1; raw `.eml` files, attachments and drive files are stored in R2; mail is sent through Resend.

The guide runs in this order: quick start, deployment, configuration, sending mail, AI and settings, then the API. The web interface is in Chinese, so menu paths give the Chinese label in parentheses.

This project's presets:

| Item | Value |
| --- | --- |
| Project directory | `inboxhq` |
| Workspace name / default sender name | `InboxHQ` |
| Mail domain | `msfts.org` |
| URL | `https://mail.msfts.org` (Workers custom domain; the workers.dev address is turned off) |
| D1 database | `cloud-mail-db` |
| R2 bucket | `cloud-mail-storage` |
| Initial admin | `admin@msfts.org` (password set in `.dev.vars` / a secret) |
| Sending provider | Resend (`RESEND_API_KEY`) |
| Auth | JWT (web sign-in) + API keys (external calls); public sign-up off by default |

```mermaid
flowchart LR
    S[External sender] -->|SMTP| ER[Cloudflare Email Routing]
    ER -->|email event| W[Worker: inboxhq]
    U[Browser] -->|HTTPS| W
    W -->|/api/*| H[Hono API]
    W -->|all other paths| A[Workers Assets<br/>React SPA]
    H --> D1[(D1: cloud-mail-db)]
    H --> R2[(R2: cloud-mail-storage)]
    H -->|sending| RS[Resend API]
    H -->|summary/reply/polish| AI[OpenAI / Claude / Gemini / DeepSeek / compatible APIs]
```

## 1. Quick start (local development)

You need Node.js 20 or later.

```bash
cd InboxHQ
```

```bash
npm install
```

Copy the example environment file, fill in the admin account, and generate random values for `JWT_SECRET` and `ENCRYPTION_KEY` (`.dev.vars` is never committed):

```bash
cp .env.example .dev.vars
```

Initialize the local D1:

```bash
npm run db:migrate:local
```

Start the dev environment (it builds the frontend once, then runs `wrangler dev :8787` and `vite :5173` together):

```bash
npm run dev
```

Open `http://localhost:5173` and sign in as `admin@msfts.org` with `ADMIN_PASSWORD` from `.dev.vars`. The admin is created on the first API request. You can also create it by hand:

```bash
npm run admin:init:local
```

Simulate incoming mail locally (a test endpoint provided by `wrangler dev`):

```bash
curl -X POST "http://localhost:8787/cdn-cgi/handler/email?from=alice@example.net&to=admin@msfts.org" --data-binary @test.eml
```

To avoid sending real mail locally, add `--var SEND_PROVIDER:log`; outgoing mail is only printed to the terminal:

```bash
npx wrangler dev --port 8787 --var SEND_PROVIDER:log
```

> If port 8787 is taken, start the Worker on another port and point Vite at it: `API_TARGET=http://localhost:8788 npm run dev:web`.

### Directory layout

```text
inboxhq/
├── wrangler.toml            # Worker, D1, R2 and Assets config
├── .env.example             # environment variables (copy to .dev.vars locally)
├── migrations/0001_init.sql # D1 schema and indexes
├── scripts/
│   ├── setup.mjs            # create D1 / R2 and write back database_id
│   └── init-admin.mjs       # create or reset the admin
├── shared/markdown.ts       # Markdown → mail HTML (shared by preview and sending)
├── worker/src/
│   ├── index.ts             # entry: fetch + email
│   ├── lib/                 # auth, crypto, inbound parsing, threading, MIME, Resend, AI adapters
│   └── routes/              # auth / threads / compose / files / contacts / settings / ai
└── web/                     # React + Vite + Tailwind frontend
```

## 2. Deployment

### 2.1 Sign in to Cloudflare

```bash
npx wrangler login
```

### 2.2 Create D1 and R2

The setup script creates the resources, writes `database_id` back to `wrangler.toml` and runs the remote migrations:

```bash
npm run setup
```

Or do it by hand:

```bash
npx wrangler d1 create cloud-mail-db
```

Put the `database_id` from the output into `[[d1_databases]]` in `wrangler.toml`, then:

```bash
npx wrangler r2 bucket create cloud-mail-storage
```

```bash
npm run db:migrate:remote
```

### 2.3 Set secrets

Keep sensitive values out of `wrangler.toml` and set each one as a secret:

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

Use random strings for `JWT_SECRET` and `ENCRYPTION_KEY`, such as the output of `openssl rand -base64 48`. `ENCRYPTION_KEY` encrypts the AI API keys stored in the database. Do not change it after setting it: saved keys could no longer be decrypted and would have to be entered again.

### 2.4 Deploy

```bash
npm run deploy
```

This type-checks, builds the frontend and runs `wrangler deploy`. When it finishes, open `https://mail.msfts.org`.

On the first API request the Worker creates the admin from `ADMIN_EMAIL` / `ADMIN_PASSWORD` (only once, while the `users` table is empty). To create the account before deploying, or to reset a forgotten password:

```bash
npm run admin:init:remote
```

### 2.5 Custom domain

`wrangler.toml` already sets a custom domain. On deploy, Cloudflare creates the DNS record and certificate for `mail.msfts.org` (`msfts.org` must be on Cloudflare):

```toml
workers_dev = false
routes = [
  { pattern = "mail.msfts.org", custom_domain = true }
]
```

`workers_dev = false` turns off the default `*.workers.dev` address, so the app is only reachable at `https://mail.msfts.org`.

### 2.6 Set up Email Routing (receiving)

1. Cloudflare dashboard → select `msfts.org` → **Email** → **Email Routing** → enable it. Cloudflare offers to add the MX and SPF records; let it add them.
2. **Routing rules** → **Catch-all address** → set Action to **Send to a Worker** → choose `inboxhq` → enable.
3. To receive only some addresses, leave catch-all off and create a **Send to a Worker** rule for each address (such as `admin@msfts.org`).

What happens to incoming mail:

1. The raw message is stored in R2: `emails/{year}/{month}/{message_id}.eml`
2. `postal-mime` parses the body and attachments; attachments are stored in R2: `attachments/{message_id}/{filename}`
3. The message is threaded by `Message-ID` / `In-Reply-To` / `References` (falling back to subject within a 30-day window), written to D1, and unread counts are updated

Recipient matching order: mailbox → alias (delivered to the target mailbox) → the domain's catch-all mailbox → rejection. If no mailbox matches and no catch-all is configured, the Worker calls `setReject()` with a permanent 5xx (`5.1.1 Recipient address rejected: User unknown`) and the sender receives a bounce; mail is never rerouted to the admin.

### 2.7 Automatic deployment (GitHub Actions)

The repository has two workflows:

| Workflow | Trigger | What it does |
| --- | --- | --- |
| `.github/workflows/deploy.yml` | Push to `main` (not when only `gateway/`, `docs/` or `*.md` change), or run by hand from the Actions page | Type-check, build the frontend, run D1 remote migrations, `wrangler deploy` |
| `.github/workflows/gateway-image.yml` | Changes under `gateway/`, or a pushed `gateway-v*` tag | Build the gateway image and push it to `ghcr.io/<owner>/inboxhq-gateway` |

The deploy workflow needs a Cloudflare API token. In the Cloudflare dashboard go to My Profile → API Tokens → Create Token, pick the "Edit Cloudflare Workers" template, and add one more permission:

| Type | Resource | Permission |
| --- | --- | --- |
| Account | D1 | Edit |

Set the account resource to your account and the zone resource to `msfts.org` (the custom domain needs it). Then in the GitHub repository go to Settings → Secrets and variables → Actions → New repository secret and name it `CLOUDFLARE_API_TOKEN`. The account ID is already in `account_id` in `wrangler.toml`, so nothing else is needed.

Without the token, the workflow only type-checks and builds, and skips the deploy. The Worker's secrets (`JWT_SECRET`, `RESEND_API_KEY` and so on) are stored in Cloudflare, and deploys do not overwrite them.

## 3. Configuration

| Variable | Type | Default | Description |
| --- | --- | --- | --- |
| `APP_NAME` | var | `InboxHQ` | Name shown in the sidebar and on the login page |
| `MAIL_DOMAINS` | var | `msfts.org` | Domains written on startup, comma-separated |
| `DEFAULT_FROM_NAME` | var | `InboxHQ` | Sender name when a mailbox has no display name |
| `ADMIN_EMAIL` | var | `admin@msfts.org` | Initial admin address |
| `ADMIN_PASSWORD` | secret | — | Initial admin password |
| `JWT_SECRET` | secret | — | JWT signing key, at least 16 characters, 32 or more recommended |
| `ENCRYPTION_KEY` | secret | falls back to `JWT_SECRET` | AES-GCM key for AI API keys |
| `JWT_EXPIRES_HOURS` | var | `168` | Sign-in lifetime in hours |
| `SEND_PROVIDER` | var | `resend` | `resend` or `log` (record without sending) |
| `RESEND_API_KEY` | secret | — | Resend API key |
| `RESEND_API_URL` | var | `https://api.resend.com` | Optional; override the Resend API endpoint for a proxy or local testing |
| `ARCHIVE_SENT_TO_R2` | var | `true` | Whether to archive sent mail to R2 as standard MIME |
| `AI_PROVIDER` | var | `openai` | `openai` / `anthropic` / `gemini` / `deepseek` / `openai_compatible` |
| `AI_BASE_URL` | var | `https://api.openai.com/v1` | Default AI endpoint |
| `AI_API_KEY` | secret | — | Default AI key; without it, only channels from Settings → AI assistant (设置 → AI 助手) are used |
| `AI_MODEL` | var | empty | Model name; leave empty to pick the newest available model automatically and switch when it is retired |
| `AI_AUTO_CLASSIFY` | var | `false` | Summarize, classify, prioritize and spam-check mail on arrival |

`var` values go in `[vars]` in `wrangler.toml`; `secret` values are set with `wrangler secret put`. For local development, put everything in `.dev.vars`.

### Accounts and sign-up

- Public sign-up is off by default: the login page only asks for email and password, and `/api/auth/register` returns `403`.
- An admin can turn on the switch under Settings → Users → Public sign-up (设置 → 用户 → 公开注册) and choose the domains people may register on. The login page then shows a sign-up link (注册), and visitors create a member account with a mailbox of the same name. System addresses such as admin, postmaster and noreply cannot be registered, nor can addresses already in use. Passwords need at least 8 characters, and each IP can register at most 5 times an hour.
- A newly registered address only receives mail once Email Routing sends it (or the domain's catch-all) to the `inboxhq` Worker; see section 2.6.
- Other ways to get an account: created from `ADMIN_EMAIL` on first start, `scripts/init-admin.mjs`, or created by an admin under Settings → Users (设置 → 用户).
- Changing a password, disabling an account or changing a role revokes that user's existing JWTs at once (`token_version` is incremented).

## 4. Sending mail

### 4.1 Verify the domain in Resend

1. Sign in to [Resend](https://resend.com) → **Domains** → **Add Domain** and enter `msfts.org`.
2. Add the records Resend gives you to Cloudflare DNS (use the values shown in the Resend dashboard):

| Type | Name | Content | Purpose |
| --- | --- | --- | --- |
| MX | `send` | `feedback-smtp.<region>.amazonses.com` (priority 10) | Bounce handling |
| TXT | `send` | `v=spf1 include:amazonses.com ~all` | Sending SPF |
| TXT | `resend._domainkey` | `p=MIGfMA0GCSq...` | DKIM signature |

3. Wait until Resend shows **Verified**.
4. **API Keys** → create a key with Sending access → `npx wrangler secret put RESEND_API_KEY`.

### 4.2 SPF / DKIM / DMARC summary

| Record | Name | Recommended value | Notes |
| --- | --- | --- | --- |
| MX | `@` | `route1/2/3.mx.cloudflare.net` | Added by Email Routing |
| SPF | `@` | `v=spf1 include:_spf.mx.cloudflare.net ~all` | Added by Email Routing; the root can have only one SPF record |
| SPF | `send` | `v=spf1 include:amazonses.com ~all` | Resend sending subdomain |
| DKIM | `resend._domainkey` | Public key from Resend | Sending signature |
| DMARC | `_dmarc` | `v=DMARC1; p=quarantine; rua=mailto:admin@msfts.org; adkim=r; aspf=r` | Start with `p=none` for a week or two before tightening |

Resend uses `send.msfts.org` as the Return-Path, so SPF aligns on the subdomain; the DKIM signing domain is `msfts.org`, so DMARC passes. Admins can click "Check DNS" (检测 DNS) under Settings → Domains (设置 → 域名) to confirm that MX, SPF, DKIM and DMARC are in effect.

### 4.3 Two body modes

The composer, quick reply and `/api/send` all distinguish two modes:

| Mode | What is sent | Good for |
| --- | --- | --- |
| Markdown | The Markdown source rendered to HTML with inline styles as `text/html`, with the Markdown source as the `text/plain` fallback | Mail that needs headings, lists, tables or code blocks |
| Plain (原样发送) | `text/plain` only, containing exactly the characters, spaces and line breaks typed, with nothing parsed, rewritten or appended | Plain text, commands, anything that must stay character for character |

The preview and sending use the same rendering code (`shared/markdown.ts`), so the preview shows what the recipient gets. The server never appends a signature. Click "Insert signature" (插入签名) in the composer when you want one: Markdown mode inserts the signature's HTML, plain mode its plain text.

Every sent message is also stored as a standard MIME message in R2 (`emails/{year}/{month}/{message_id}.eml`), with attachments copied to `attachments/{message_id}/`. The `.eml` can be downloaded from the reader.

## 5. AI and settings

### 5.1 AI channels

There are two ways to configure AI, and both can be used together:

1. Environment variables `AI_PROVIDER`, `AI_BASE_URL`, `AI_API_KEY` and `AI_MODEL`, used as the fallback channel.
2. Settings → AI assistant (设置 → AI 助手): add any number of channels, personal or global (only admins can create global ones; every member can use them). Each channel can be tested, set as default, and given a system prompt and temperature. API keys are encrypted with AES-GCM before being stored in D1, and the UI shows only a masked value.

Selection order: the channel named in the request → your default personal channel → the default global channel → environment variables.

| Provider | `provider` | Default base URL | Default model |
| --- | --- | --- | --- |
| OpenAI | `openai` | `https://api.openai.com/v1` | `gpt-4o-mini` |
| Claude | `anthropic` | `https://api.anthropic.com` | `claude-sonnet-5-5` |
| Gemini | `gemini` | `https://generativelanguage.googleapis.com/v1beta` | `gemini-2.5-flash` |
| DeepSeek | `deepseek` | `https://api.deepseek.com/v1` | `deepseek-chat` |
| Compatible API | `openai_compatible` | Your own (requests go to `{base}/chat/completions`) | Your own |

You can change any model name to one the provider currently offers.

### 5.2 AI features

| Where | What |
| --- | --- |
| "AI summary" in the reader | Thread summary, action items (to-dos), category, priority and spam verdict, saved to the thread |
| ✨ in the mail list | Summarize and classify up to 10 conversations at once; the summary shows in the list |
| "AI draft" in quick reply | Generate a reply in a tone (concise / professional / friendly / formal); text already in the box is used as reply points |
| "AI" menu in the composer | Polish, expand, fix, shorten, more formal, friendlier, Chinese/English translation, all undoable |
| `AI_AUTO_CLASSIFY=true` | Summarize and classify in the background after mail arrives |

### 5.3 Other settings

- **Domains** (admin): add domains, check DNS, set the catch-all mailbox and the domain's default signature.
- **Mailboxes & aliases** (admin): create mailboxes and assign them to users or share them with the team. Mail to an alias goes to its target mailbox, and an alias can also be used as a From address.
- **Users** (admin): create accounts, set roles, disable accounts, reset passwords, and turn public sign-up on or off.
- **Signatures**: personal signatures, optionally tied to a From address.
- **General**: light / dark / follow the system. In dark mode HTML mail is adapted to dark colors by default, with a one-click switch back to the original colors while reading. Also the default body mode.

### 5.4 Spam and security

Configured under Settings → Spam & security (设置 → 垃圾邮件与安全), modeled on Outlook's junk filter:

- **Filter level**: Off (block list only), Standard (default: DMARC failures, SPF failures without a valid DKIM signature, and mail already flagged upstream go to Junk), Strict (also catches mail that fails SPF and DKIM, and mail whose display name imitates another address).
- **Block list / safe senders**: full addresses or whole domains. The block list takes priority; safe senders never go to Junk.
- **Trust contacts I have written to**: once you have written to someone, their mail is not misclassified.
- **One-click actions**: while reading, mark as spam, mark and block the sender, or report phishing. In Junk, "Not spam" moves a message back to the Inbox, optionally trusting the sender. The same actions work in bulk from the list.
- **Safe reading**: links and external images in spam are disabled by default. Every incoming message shows its SPF / DKIM / DMARC results, with a warning when verification fails or the display name imitates another address.
- **Automatic cleanup**: spam older than the set number of days (30 by default) moves to Trash daily. This relies on `[triggers] crons` in `wrangler.toml`.

When upgrading an existing deployment, run `npm run db:migrate:remote` first to apply `0002_junk_security.sql`.

### 5.5 Security notes

- External HTML mail is sanitized with DOMPurify and then shown in a sandboxed iframe that allows no scripts (with a CSP), so scripts in mail never run.
- Attachment and drive downloads carry `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`, so HTML / SVG attachments cannot run scripts on this domain.
- Files are downloaded as Blobs through requests with an auth header, so the token never appears in a URL.
- Passwords use PBKDF2-SHA256 (100,000 iterations); API keys are stored only as SHA-256 hashes.

## 6. API

Every endpoint is under `/api` and returns JSON. Errors look like `{"error": "..."}`.

Authenticate with any one of:

```text
Authorization: Bearer <JWT>          # obtained after web sign-in
Authorization: Bearer cm_xxxxxxxx    # API key
X-API-Key: cm_xxxxxxxx               # API key
```

Create API keys under Settings → API Key. The full key is shown only once.

### 6.1 Auth

| Method | Path | Description |
| --- | --- | --- |
| POST | `/auth/login` | `{email, password}` → `{token, user}` |
| GET | `/auth/config` | No auth: app name, whether sign-up is open, which domains can be registered |
| POST | `/auth/register` | `{name?, email, password}` → `{token, user}`; returns `403` when sign-up is closed |
| GET | `/auth/me` | Current user and available From addresses |
| POST | `/auth/password` | `{oldPassword, newPassword}` |
| PATCH | `/auth/profile` | `{name?, default_from?}` |

### 6.2 Mail and threads

| Method | Path | Description |
| --- | --- | --- |
| GET | `/threads?folder=inbox&mailbox=all&q=&unread=1&page=1&pageSize=50` | `folder`: `inbox` `sent` `starred` `archive` `spam` `trash` `all` |
| GET | `/threads/counts?mailbox=` | Unread, unread spam and draft counts |
| GET | `/threads/:id` | Thread details and all messages (marks as read by default; `?markRead=0` to skip) |
| PATCH | `/threads/:id` | `{is_starred?, is_archived?, is_trashed?, read?, labels?, ai_is_spam?, block_sender?, trust_sender?}` |
| POST | `/threads/batch` | `{ids, action, block_sender?, trust_sender?}`, `action`: `read` `unread` `star` `unstar` `archive` `unarchive` `trash` `restore` `spam` `notspam` `phishing` `delete` |
| POST | `/threads/empty-spam?mailbox=` | Move all spam to Trash |
| DELETE | `/threads/:id` | Delete permanently (only threads in Trash) |
| GET | `/messages/:id/raw` | Download the raw `.eml` |
| GET | `/attachments/:id` | Download an attachment (`?inline=1` for inline) |

### 6.3 Sending and drafts

| Method | Path | Description |
| --- | --- | --- |
| POST | `/send` or `/compose/send` | Send mail |
| POST | `/compose/upload` | Upload an attachment. Recommended: send the file bytes as the request body (add `?raw=1` to force this mode) and pass the file name with `X-File-Name` (`encodeURIComponent`) or `?filename=`. The legacy `multipart/form-data` field `file` is still accepted. Returns the attachment `key` |
| GET | `/compose/drafts` | List drafts |
| GET | `/compose/drafts/:id` | Draft details |
| POST | `/compose/drafts` | Create or update a draft (updates when `draftId` is given) |
| DELETE | `/compose/drafts/:id` | Delete a draft |

Send request body:

```json
{
  "from": "admin@msfts.org",
  "to": "Alice <alice@example.com>, bob@example.com",
  "cc": [],
  "bcc": [],
  "subject": "Weekly report",
  "mode": "markdown",
  "body": "# This week\n- Finished the inbound module",
  "attachments": [{ "key": "uploads/usr_xxx/abc/report.pdf", "filename": "report.pdf" }],
  "replyToMessageId": null
}
```

`to` / `cc` / `bcc` can be a comma-separated string or an array of `[{name, address}]`. With `mode` set to `plain`, `body` is sent as plain text exactly as given. An attachment `key` can be an upload returned by `/compose/upload`, a drive file (`drive/<userId>/...`) or an attachment of a message you can access.

Attachment notes:

- Each file and the total attachment size per message are limited to 25MB (Resend caps the encoded message at 40MB; this leaves room for base64 expansion and the body).
- The browser uploads one file per request with up to 3 concurrent uploads and shows progress. The Worker streams the request body straight to R2 instead of parsing multipart and buffering the whole file.
- Any format can be attached. Extensions that Resend refuses to send (`.exe`, `.js`, etc.) are automatically packed into `<original-name>.zip` at send time so recipients can extract them.
- Clicking Send sends immediately with no default delay or undo window; use the clock button next to Send when you need to schedule a message.
- At send time attachments are read from R2 as streams and encoded on the fly; archiving the `.eml` and copying attachments are streamed too. An archive/copy failure no longer reports an already-sent message as failed.

Example:

```bash
curl -X POST https://mail.msfts.org/api/send -H "X-API-Key: cm_xxx" -H "Content-Type: application/json" -d '{"from":"admin@msfts.org","to":"someone@example.com","subject":"Hello","mode":"plain","body":"Sent as typed\nSecond line"}'
```

### 6.4 R2 drive

| Method | Path | Description |
| --- | --- | --- |
| GET | `/files?path=docs/` | List folders and files |
| GET | `/files/usage` | Space used |
| POST | `/files/upload` | `multipart/form-data`: `path`, `file` (repeatable) |
| POST | `/files/folder` | `{path}` |
| POST | `/files/rename` | `{path, name}` |
| GET | `/files/download?path=docs/a.pdf` | Download (`&inline=1` for inline) |
| DELETE | `/files?path=docs/a.pdf` | Delete a file; a path ending in `/` deletes the whole folder |
| POST | `/files/save-attachment` | `{attachmentId, path?}` saves a mail attachment to the drive |

### 6.5 AI

| Method | Path | Description |
| --- | --- | --- |
| POST | `/ai/summarize` | `{threadId, configId?}` → summary, action items, category, priority, spam verdict |
| POST | `/ai/batch-summarize` | `{threadIds}` (up to 10) |
| POST | `/ai/reply` | `{threadId, tone, instructions?, mode}` → reply draft |
| POST | `/ai/rewrite` | `{text, action, mode}`, `action`: `polish` `expand` `fix` `shorten` `formal` `friendly` `translate_en` `translate_zh` |

### 6.6 Contacts and settings

| Method | Path | Description |
| --- | --- | --- |
| GET / POST / PATCH / DELETE | `/contacts`, `/contacts/:id` | Contacts |
| GET / POST / PATCH / DELETE | `/settings/signatures` | Signatures |
| GET / POST / PATCH / DELETE | `/settings/ai-configs` | AI channels |
| POST | `/settings/ai-configs/test` | `{id}` / `{env: true}` / a temporary config; tests the connection |
| GET / POST / DELETE | `/settings/api-keys` | API keys |
| GET / POST / PATCH / DELETE | `/settings/domains` | Domains (writes need admin) |
| POST | `/settings/domains/:id/check` | DNS check (admin) |
| GET / POST / PATCH / DELETE | `/settings/mailboxes` | Mailboxes and aliases (writes need admin) |
| GET / POST / PATCH / DELETE | `/settings/users` | Users (admin) |
| GET / PATCH | `/settings/registration` | Public sign-up switch and allowed domains `{enabled, domains}` (admin) |
| GET / PATCH | `/settings/junk` | Spam filter settings and block / safe lists |
| POST / DELETE | `/settings/sender-rules` | Add `{kind: 'block'|'safe', pattern}` / remove a list entry |
| GET | `/health` | Health check (no auth) |

### 6.7 IMAP / SMTP gateway endpoints

Used by `gateway/`, and available for your own sync tools. Folder names: `INBOX` `Sent` `Drafts` `Archive` `Junk` `Trash`.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/sync/folders` | Message count, unread count, `uidNext` and `uidValidity` per folder |
| GET | `/sync/folders/:folder/messages` | Every message in a folder: `id` `uid` `seen` `flagged` `draft` `size` `date` |
| GET | `/sync/messages/:id/raw` | Raw message (`message/rfc822`) |
| POST | `/sync/messages/raw` | Batch raw fetch, `{ids}` up to 50; the response is a sequence of `<id> <bytes>\n` + raw message |
| GET | `/sync/state` | Change token that changes when mail is added, moved, deleted, read or starred |
| POST | `/sync/flags` | `{ids, seen?, flagged?}` |
| POST | `/sync/move` | `{ids, folder}`, moves the containing thread |
| POST | `/sync/expunge` | `{ids, folder}`: deletes permanently in Trash, moves to Trash elsewhere, deletes drafts outright |
| POST | `/sync/send` | `{raw(base64), mailFrom?, rcptTo?}`: sends a MIME message submitted by a client |
| POST | `/sync/append` | `{folder, raw(base64), seen?}`: saves a draft or imports a copy, deduplicated by Message-ID |
| GET | `/sync/client-config` | Gateway host name and ports |
| GET | `/sync/mobileconfig` | iPhone / Mac configuration profile |

## 7. IMAP / SMTP gateway (Outlook, phone mail apps)

A Worker can only handle HTTP requests; it cannot listen on IMAP (993) or SMTP (465 / 587) ports. `gateway/` is a separate Node.js service that translates IMAP / SMTP commands into calls to `/api/sync/*`. It stores no mail; the data stays in D1 and R2.

```mermaid
flowchart LR
    Client[Outlook / iPhone Mail / Gmail app] -->|"IMAP 993 · SMTP 465/587"| GW[gateway<br/>Node.js]
    GW -->|"HTTPS /api/sync/*<br/>X-API-Key"| W[InboxHQ Worker]
    W --> D1[(D1)]
    W --> R2[(R2)]
    W --> Resend[Resend]
```

### 7.1 Signing in

In the client, the user name is the email address and the password is a client password. A client password is an API key generated under Settings → Mail clients (设置 → 邮件客户端), one per device. If you lose a device, revoke its key under Settings → API Key. The web sign-in password does not work in clients. After 5 failed sign-ins in a row, an IP is refused for 15 minutes.

### 7.2 Where to run it

| Where | Works? | Notes |
| --- | --- | --- |
| A small VPS (recommended) | Yes | About 4 to 6 USD a month; listens on 993 / 465 / 587 directly |
| Azure Container Apps | Yes | The environment must be in a custom VNet to expose TCP ports; pay per use, about 4 to 6 USD a month when idle |
| Cloudflare Containers | Needs Enterprise | Containers cannot take public TCP directly; traffic must go through Spectrum (a paid Enterprise feature) to a Worker's `connect()` and then to the container |

### 7.3 Deploy with Docker Compose

`gateway/docker-compose.yml` has three containers: the gateway, certbot to obtain and renew the certificate, and an optional watchtower to update the image. With DNS, the firewall and a Cloudflare API token ready, fill in `.env` and run `docker compose up -d`. The steps below use `imap.msfts.org` as the example.

#### Step 1: DNS and firewall

- In Cloudflare, add an A record `imap.msfts.org` pointing to the server IP, with **proxy status set to "DNS only" (grey cloud)**. The orange cloud only proxies HTTP, so IMAP / SMTP cannot connect through it.
- Open inbound TCP `993`, `465` and `587` in both the cloud security group (Azure NSG, AWS security group and so on) and the server's own firewall. The certificate uses DNS validation, so `80` does not need to be open.

On RHEL / Rocky / Alma, with firewalld:

```bash
sudo firewall-cmd --permanent --add-port={993,465,587}/tcp && sudo firewall-cmd --reload
```

#### Step 2: Get the compose files

GitHub Actions builds the gateway image and publishes it as `ghcr.io/jas0n0ss/inboxhq-gateway` (`linux/amd64` and `linux/arm64`), so the server needs neither Node nor a local build. You only need two files from `gateway/`:

```bash
mkdir -p ~/inboxhq-gateway && cd ~/inboxhq-gateway
git clone --depth 1 https://github.com/Jas0n0ss/InboxHQ.git /tmp/inboxhq
cp /tmp/inboxhq/gateway/docker-compose.yml /tmp/inboxhq/gateway/.env.example . && rm -rf /tmp/inboxhq
cp .env.example .env
```

If you already cloned the whole repository, work in `inboxhq/gateway` instead.

> The repository is private, and so is the image by default. Sign in on the server before pulling: `echo <GitHub token> | docker login ghcr.io -u <GitHub user name> --password-stdin`. The token only needs `read:packages`. To let others pull without signing in, go to your GitHub profile → Packages → inboxhq-gateway → Package settings and set the visibility to Public.

#### Step 3: Create a Cloudflare API token

The certbot container in the compose file gets the certificate through Cloudflare DNS validation: it writes a temporary `_acme-challenge` TXT record to prove you own the domain. Port 80 does not need to be open, and renewal works the same way.

In the Cloudflare dashboard go to My Profile → API Tokens → Create Token → Create Custom Token:

| Type | Resource | Permission |
| --- | --- | --- |
| Zone | Zone | Read |
| Zone | DNS | Edit |

Set the zone resource to Include → Specific zone → msfts.org. Both permissions are required: with only Zone Read, certbot finds the zone but writing the TXT record fails with `10000 Authentication error`.

Check the token's permissions (run on any machine with curl; paste the token when asked, it is not echoed):

```bash
read -rsp "Cloudflare API Token: " T && echo
Z=$(curl -s "https://api.cloudflare.com/client/v4/zones?name=msfts.org" -H "Authorization: Bearer $T" | grep -o '"id":"[a-f0-9]*"' | head -1 | cut -d'"' -f4)
echo "zone: ${Z:-lookup failed}"
curl -s "https://api.cloudflare.com/client/v4/zones/$Z/dns_records?per_page=1" -H "Authorization: Bearer $T" | grep -o '"success":[a-z]*'
unset T Z
```

`zone: <an ID>` followed by `"success":true` means the permissions are complete. If the zone lookup fails, Zone Read is missing or the zone scope is wrong; `"success":false` means DNS Edit is missing.

#### Step 4: Fill in .env and start

`.env`:

| Variable | Example | Description |
| --- | --- | --- |
| `MAIL_HOST` | `imap.msfts.org` | Gateway host name, also the certificate's domain |
| `INBOXHQ_URL` | `https://mail.msfts.org` | InboxHQ web URL |
| `CF_API_TOKEN` | | The token from step 3 |
| `ACME_EMAIL` | optional | Let's Encrypt account email, for expiry notices |
| `GATEWAY_IMAGE` | optional | Image or version to use; defaults to `ghcr.io/jas0n0ss/inboxhq-gateway:latest` |

`.env` holds the token, so restrict its permissions:

```bash
chmod 600 .env
docker compose up -d
docker compose logs -f
```

The first start takes about a minute: certbot requests the certificate, and the gateway starts listening once the certificate appears. Success looks like these lines, in this order:

```text
inboxhq-gateway  | [gateway] waiting for certificate /certs/fullchain.pem ...
inboxhq-certbot  | [certbot] certificate published for imap.msfts.org
inboxhq-gateway  | [imap] listening on 0.0.0.0:1993 (TLS)
inboxhq-gateway  | [smtp] listening on 0.0.0.0:1465 (TLS)
inboxhq-gateway  | [smtp] listening on 0.0.0.0:1587 (STARTTLS)
```

The container runs as a non-root user and cannot listen on ports below 1024, so it uses 1993 / 1465 / 1587 inside and compose maps them to 993 / 465 / 587 on the host. Clients still connect to 993, 465 and 587.

Start on boot: compose already sets `restart: unless-stopped`, so the gateway comes back with the system as long as Docker itself starts on boot:

```bash
sudo systemctl enable --now docker containerd
```

Check the port and certificate from another machine:

```bash
openssl s_client -connect imap.msfts.org:993 -servername imap.msfts.org </dev/null 2>/dev/null | grep -E "subject=|issuer="
```

#### Step 5: Certificate renewal and image updates

**Certificate renewal is automatic.** The certbot container runs `certbot renew` every 12 hours, renews within 30 days of expiry and copies the new certificate to the gateway. The gateway checks the certificate file every minute and reloads it when it changes, with no restart and no dropped connections. To rehearse a renewal:

```bash
docker compose exec certbot certbot renew --dry-run
```

**Updating the gateway image.** By hand:

```bash
docker compose pull && docker compose up -d
```

For automatic updates, enable watchtower in the compose file (it checks for a new image every 6 hours and only touches the gateway container):

```bash
docker compose --profile autoupdate up -d
```

With a private image, watchtower needs the sign-in from the host's `~/.docker/config.json`, so either mount that file into the container or make the image public.

**Image tags.** `latest` follows the main branch, and every build also gets `sha-xxxxxxx`. Pushing a git tag like `gateway-v1.2.3` produces `1.2.3` and `1.2`. To pin a version, set `GATEWAY_IMAGE=ghcr.io/jas0n0ss/inboxhq-gateway:1.2` in `.env`.

**Using certificates already on the host.** If certbot already manages certificates on the host, you can skip the certbot container: run `sudo ./sync-cert.sh` to copy the certificate to `./certs`, then create `docker-compose.override.yml`:

```yaml
services:
  gateway:
    volumes: !override
      - ./certs:/certs:ro
  certbot:
    profiles: ["disabled"]
```

and register `sync-cert.sh` as a deploy hook for the host's certbot:

```bash
printf '#!/bin/sh\nexec %s/sync-cert.sh\n' "$(pwd)" \
  | sudo tee /etc/letsencrypt/renewal-hooks/deploy/inboxhq-gateway.sh >/dev/null
sudo chmod +x /etc/letsencrypt/renewal-hooks/deploy/inboxhq-gateway.sh
```

#### Step 6: Worker configuration

1. Set `MAIL_CLIENT_HOST = "imap.msfts.org"` in `wrangler.toml`.
2. Run the remote migrations (they assign IMAP UIDs to messages), then deploy:

   ```bash
   npm run db:migrate:remote
   npm run deploy
   ```

After the deploy, Settings → Mail clients (设置 → 邮件客户端) shows the server address, and Thunderbird / Outlook autoconfiguration and the iPhone profile start working.

#### Step 7: Allow the gateway through the Cloudflare WAF

The gateway calls the Worker's `/api/sync/*` and `/api/auth/me` over HTTPS. If the site has a challenge rule, bot protection or a high security level, these requests are blocked: the gateway log shows `HTTP 403`, and the response carries `cf-mitigated: challenge`. Two kinds of requests need to get through:

| From | What to allow | Why |
| --- | --- | --- |
| The gateway server | Every request from the gateway's IP | Cloud data center IPs (Azure, AWS and so on) have a low reputation score and get challenged by Security Level, which path-based exclusions do not cover |
| Mail clients | The autoconfiguration URLs | Thunderbird and Outlook request them after you enter an address; they only return host names and ports |

**Rule A: allow the gateway server's IP (required).** Security → WAF → Custom rules → Create rule, click "Edit expression" and paste:

```text
(ip.src eq 20.212.49.154)
```

Replace the IP with your gateway server's public IP. Set the action to Skip and tick all remaining custom rules, all rate limiting rules, all managed rules and Super Bot Fight Mode. Expand "More components" and tick everything, especially Security Level and Browser Integrity Check. Save, then drag the rule to the top of the list.

**Rule B: allow autoconfiguration and requests that carry an API key.** Two cases:

- You already have a rule that challenges the whole domain (for example `(http.host wildcard r"*.msfts.org")`): edit it, append `and not (...)` to the existing expression, and keep the action as challenge:

  ```text
  (http.host wildcard r"*.msfts.org") and not (((starts_with(http.request.uri.path, "/api/sync/") or http.request.uri.path eq "/api/auth/me") and len(http.request.headers["x-api-key"]) > 0) or starts_with(http.request.uri.path, "/.well-known/autoconfig/") or http.request.uri.path eq "/mail/config-v1.1.xml" or starts_with(lower(http.request.uri.path), "/autodiscover/"))
  ```

- You have no such rule: create one using the part inside the parentheses, set the action to Skip, and tick the same items as rule A.

Three things to watch:

- The exclusion must use `and not (...)`. Writing `or` makes these URLs get challenged instead.
- After pasting, Cloudflare warns that the expression is not supported by the expression builder. That only means the visual editor cannot show nested conditions; the rule still works. Do not switch back to the builder; save directly.
- The free Bot Fight Mode cannot be skipped by a rule. If it is on, turn it off under Security → Bots.

**Check.** On the gateway server, run:

```bash
curl -s -o /dev/null -D - -H "X-API-Key: cm_test" https://mail.msfts.org/api/auth/me | grep -iE "^HTTP|cf-mitigated|cf-ray"
```

`HTTP/2 401` means the request reached the Worker (`cm_test` is a fake key, so 401 is expected). `403` with `cf-mitigated: challenge` means it is still blocked; search for the `cf-ray` value under Security → Events to see which rule or component blocked it.

#### Step 8: Add the account

Under Settings → Mail clients (设置 → 邮件客户端), click "Generate client password" (生成客户端密码), one per device. Admins can first pick any user from the "Generate for" (为谁生成) dropdown; regular users can only generate their own. The password starts with `cm_` and is shown only once, so copy it before closing the dialog.

Add the account on your phone or in Outlook: the user name is the full email address and the password is the client password, for both incoming (IMAP) and outgoing (SMTP). **The web sign-in password does not work**; the gateway rejects it outright. The settings page has step-by-step instructions for each client.

#### Everyday commands

```bash
docker compose ps                                # status
docker compose logs -f --tail 100                # logs
docker compose logs --tail 50 gateway | grep auth   # sign-in records
docker compose pull && docker compose up -d      # update the gateway image
docker compose restart gateway                   # restart (also clears sign-in lockouts)
docker build -t inboxhq-gateway . && GATEWAY_IMAGE=inboxhq-gateway docker compose up -d   # build from local code
```

### 7.4 Gateway environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `INBOXHQ_URL` | `http://localhost:8787` | Worker URL |
| `TLS_CERT` / `TLS_KEY` | none | Certificate and key paths; without them the ports run in plain text, for local development only |
| `IMAP_PORT` | 993 (1143 without a certificate) | IMAP with implicit TLS |
| `SMTP_PORT` | 465 (1465 without a certificate) | SMTP with implicit TLS |
| `SUBMISSION_PORT` | 587 | SMTP STARTTLS, enabled only with a certificate |
| `HOSTNAME_PUBLIC` | `localhost` | Host name in the SMTP greeting |
| `BIND_HOST` | `0.0.0.0` with a certificate, otherwise `127.0.0.1` | Listen address |
| `IMAP_IDLE_POLL_MS` | 5000 | How often IDLE checks for changes; it makes one light `/sync/state` request and only reloads the list when something changed |
| `IMAP_CACHE_MB` | 128 | Memory cache limit for raw messages |
| `IMAP_FETCH_BATCH` | 25 | Messages downloaded per batch request |
| `IMAP_FETCH_CONCURRENCY` | 4 | Batch requests in flight at once |
| `IMAP_PREFETCH` | 50 | Newest messages prefetched in the background after a folder is selected; 0 turns it off |

The Docker image sets `IMAP_PORT`, `SMTP_PORT` and `SUBMISSION_PORT` to 1993, 1465 and 1587, and compose maps them to 993, 465 and 587 on the host.

### 7.5 Local development

```bash
npx wrangler dev --port 8788 --var SEND_PROVIDER:log
cd gateway && npm install && npm run dev
```

The gateway listens on `127.0.0.1:1143` (IMAP) and `1465` (SMTP). Test with Thunderbird or Python's `imaplib` / `smtplib`.

### 7.6 Behavior

- The folders are fixed: Inbox, Sent, Drafts, Archive, Junk, Trash. You cannot create new ones.
- InboxHQ files whole conversations, so moving or deleting one message in a client moves its whole conversation.
- Deleting in Trash is permanent; deleting anywhere else moves to Trash.
- Mail sent from a client is delivered through Resend and appears in Sent. When the client also saves a copy to Sent, it is deduplicated by Message-ID.
- IDLE is supported, and new mail is pushed within about 5 seconds.

### 7.7 Troubleshooting the deployment

These problems came up in a real deployment, in the order they appeared.

| Symptom | Cause | Fix |
| --- | --- | --- |
| certbot standalone reports `Timeout during connect (likely firewall problem)` | Port 80 is blocked by the cloud security group or firewall | Use the certbot container in the compose file (Cloudflare DNS validation), which does not need port 80 |
| certbot log shows `10000 Authentication error` | The API token lacks Zone → DNS → Edit, so it can read the zone but not write the TXT record | Add the permission to the token, check it with the commands in step 3, then `docker compose restart certbot` |
| The gateway stays at `waiting for certificate` | certbot could not get a certificate | Check `docker compose logs certbot`; usually the token permissions, or `MAIL_HOST` is outside the token's zone |
| `docker compose pull` reports `denied` or `unauthorized` | The image is private | `docker login ghcr.io` first, or make the image public (see step 2) |
| Gateway log `EACCES: permission denied, open '/etc/letsencrypt/live/...'` | `/etc/letsencrypt` is readable by root only, and the container runs as the `node` user | The current compose file has the certbot container copy the certificate with the right permissions; with host certificates, run `sudo ./sync-cert.sh` |
| Gateway log `listen EACCES: permission denied 0.0.0.0:993` | Non-root users cannot listen on ports below 1024 | Listen on 1993 / 1465 / 1587 in the container and map them in compose, which is the default setup |
| 993 / 465 / 587 unreachable from outside | The cloud security group (such as an Azure NSG) or firewalld does not allow them | Allow inbound TCP 993, 465 and 587 in both places |
| Client says the user name or password is invalid; log shows `password is not a client password (cm_...)` | The web sign-in password was used | Generate a client password under Settings → Mail clients and use it for both incoming and outgoing |
| Log `client password rejected by InboxHQ` | The client password was revoked or copied incompletely | Generate a new one |
| Log `[auth] error ... HTTP 403` | Cloudflare challenges the gateway's calls to the Worker | Add the WAF rules from step 7 and confirm the check command returns 401 |
| Log `locked out`, or the client reports too many failures | 5 failures in a row from one IP lock it out for 15 minutes | Fix the cause, then `docker compose restart gateway` to clear the lockout |
| Clients sync and download mail slowly | Each message takes a gateway request to the Worker, and the Worker queries D1 several times; when the gateway, Worker and D1 are in different regions, the latency adds up | Update to the latest image: the gateway downloads in concurrent batches, prefetches the newest mail and caches sign-in results; the Worker caches key checks and counts folders in one query; `[placement] mode = "smart"` in `wrangler.toml` runs the Worker close to D1 |
| The gateway does not come back after a server reboot | Docker is not set to start on boot | `sudo systemctl enable --now docker containerd` |

Sign-in logs:

```bash
docker compose logs --tail 50 | grep auth
```

Every sign-in is logged with its result and reason (never the password), for example:

```text
[auth] ok user="admin@msfts.org" ip=203.0.113.5
[auth] failed user="admin@msfts.org" ip=203.0.113.5: password is not a client password (cm_...), length 14 (1/5)
```

## FAQ

**No mail arrives**: check that Email Routing is enabled and the catch-all or address rules point to the `inboxhq` Worker, and look for `email` events in the Worker's Observability logs. When a recipient address has no mailbox, the message is rejected with a bounce; to accept it, create the mailbox under Settings → Mailboxes & aliases or explicitly configure a domain catch-all.

**Sending fails with `RESEND_API_KEY 未配置` (not configured)**: run `npx wrangler secret put RESEND_API_KEY`. For `domain is not verified`, check the domain's status in Resend.

**Mail with attachments fails or bounces**: each file and the total attachment size per message are capped at 25MB (Resend caps the encoded message at 40MB), and exceeding the limit is reported at upload time. Extensions Resend refuses to send (`.exe`, `.js`, etc.) are automatically packed into a `.zip`. Some recipients (such as Outlook.com) enforce lower limits of their own; use a drive link in that case.

**The page says the database is not initialized**: run `npm run db:migrate:remote` (`:local` for local development).

**Client sign-in fails**: the user name must be the full email address, and the password is a client password generated under Settings → Mail clients. The gateway log shows the exact reason: `docker compose logs --tail 50 | grep auth`; compare it with section 7.7.

**Forgot the admin password**: `npm run admin:init:remote -- --password 'new password'`.

**Changed `ENCRYPTION_KEY`**: saved AI keys can no longer be decrypted; enter them again under Settings → AI assistant.
