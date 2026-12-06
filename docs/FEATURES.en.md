# InboxHQ features

**English** · [简体中文](FEATURES.md)

Grouped by task, with the place in the interface where each feature lives. The interface is in Chinese, so menu paths show the Chinese label in parentheses. Deployment and configuration are in [DEPLOY.en.md](../DEPLOY.en.md); how things work is in [ARCHITECTURE.en.md](ARCHITECTURE.en.md).

## Accounts and mailboxes

- **Public sign-up switch**: off by default, so only admins can create accounts, under Settings → Users (设置 → 用户). On the same page an admin can turn on "Allow public sign-up" (允许公开注册) and choose which domains are open. The login page then shows a sign-up link. System addresses such as admin and postmaster cannot be registered, and each IP can register at most 5 times an hour. A new address only receives mail once Email Routing sends it (or the domain's catch-all) to the Worker.
- **Multiple domains**: add domains under Settings → Domains (域名) and check the MX, SPF, DKIM and DMARC records with one click.
- **Mailboxes and aliases**: Settings → Mailboxes & aliases (邮箱与别名). Mail to an alias is delivered to its target mailbox. A mailbox can be shared with the whole team.
- **Catch-all**: each domain can name one mailbox to receive mail sent to unknown addresses; without a catch-all, unknown addresses are rejected with a 5.1.1 bounce instead of being rerouted to the admin.
- **Your own mailbox only**: the sidebar shows the signed-in address under the `InboxHQ` title, and the mail list shows only that mailbox.
- **Two-step verification**: Settings → Two-step verification. Bind any TOTP authenticator (Google Authenticator, 1Password, Microsoft Authenticator and similar) by scanning the QR code. After the password, sign-in asks for a 6-digit code; disabling it or moving to a new device requires a code or a recovery code. Enabling it issues 10 one-time recovery codes, and it works in the installed PWA too.
- **API keys**: Settings → API Key, for scripts and other programs that call `/api`.

![Two-step verification](images/mfa.jpg)

## Reading mail

- **Folders**: Inbox, Starred, Sent, Drafts, Archive, Junk, Trash.
- **Thread view**: messages in one conversation are grouped and sorted by time, with quoted text collapsed.
- **HTML mail**: sanitized and shown in a sandbox. You can switch between dark-mode adaptation and the original colors.
- **Top toolbar** (Outlook-style; narrow screens show icons only):

| Button | Action |
| --- | --- |
| Delete / Archive | Move to Trash or Archive |
| Report ▾ | Report spam or phishing (phishing also blocks the sender) |
| Move ▾ | Move to Inbox, Archive, Junk or Trash |
| Flag | Star or unstar |
| Sync | Refresh the thread |
| Block ▾ | Block the sender, block the whole domain, or trust the sender |
| AI summary | Generate a summary, to-dos and a category |
| Translate | Translate the latest incoming message between Chinese and English |
| Immersive reader | Full-screen reading with adjustable font size and read-aloud |
| … | Dark-mode adaptation toggle, download `.eml`, forward as attachment, edit labels |

- **Bottom of each message**: Reply, Reply all, Forward.
- **The … menu on each message**: forward as attachment, edit and resend, delete, report, block, translate, view details, download.
- **Sender verification badge**: the header shows SPF / DKIM / DMARC results and warns when the display name imitates another address.

## Composing

- **Multiple From addresses**: switch between the addresses you are allowed to use.
- **Recipients**: To, Cc and Bcc are tag inputs with suggestions from your contacts.
- **Two body modes**:

| Mode | What is sent |
| --- | --- |
| Markdown | Live preview; rendered to HTML on send, with a plain-text version attached |
| Plain (原样发送) | Plain text only, exactly as typed, with no formatting and no signature added |

- **Movable window**: on desktop, drag the title bar to place the composer anywhere; the position is remembered and double-click toggles maximize.
- **Formatting toolbar**: bold, italic, underline, strikethrough, ordered and unordered lists, quote, link, inline code and clear formatting, with `Ctrl/⌘+B`, `I`, `U`, `K`, `Shift+8` shortcuts; available in Markdown mode only.
- **Attachments**: upload from your computer or pick from the R2 drive; the original message can be forwarded as an `.eml` attachment.

![Composer: formatting toolbar and quick AI actions](images/compose-ai.jpg)
- **Signatures**: Settings → Signatures (签名). Set a default per From address and insert it by hand while writing.
- **Drafts**: saved automatically.
- **Quick reply**: reply at the bottom of a thread, without quoting the original.

## AI assistant

Entry points: the reader toolbar, the AI button in the composer, and Settings → AI assistant (AI 助手). Design details are in [AI.en.md](AI.en.md).

- **Thread summary**: 3 to 5 sentences, plus to-dos, a category, a priority and labels.
- **Draft a reply**: pick a tone (concise, professional, friendly, formal, casual) and optionally add points to cover.
- **Rewrite**: editor-toolbar quick actions for polish, expand, formal, → Chinese and → English (translation detects the source language); fix errors, shorten and friendlier live in the AI menu.
- **Auto-classification**: with `AI_AUTO_CLASSIFY` on, new mail is summarized and classified in the background as it arrives.
- **Automatic model choice**: leave the model field empty. The system fetches the provider's model list and switches to a newer model when one is retired.
- **Global and personal channels**: global channels set up by an admin are available to everyone; personal channels only to their owner.
- **Channel HA and alerts**: when a channel is unavailable (region limits, key/quota, rate limit, timeout, network or model retirement) the system switches to the next enabled channel. On a switch, or when all channels fail, `alert@` emails `ADMIN_EMAIL` using the `ai-failover-v1` template; the same failure set is notified at most once every 30 minutes.

## Spam and security

Entry point: Settings → Spam & security (垃圾邮件与安全).

- **Filter level**:

| Level | Behavior |
| --- | --- |
| Off | Only the block list applies |
| Standard (default) | DMARC failures, and SPF failures without a valid DKIM signature, go to Junk |
| Strict | Also catches mail that fails both SPF and DKIM, and mail whose display name imitates another address |

- **Trusted contacts**: once you have written to someone, their mail is never marked as spam.
- **Block list and safe senders**: full addresses or whole domains. When blocking, you can also move that sender's existing mail to Junk.
- **One-click actions**: mark as spam, not spam, not spam and trust the sender, empty Junk.
- **Block external images**: on by default. Except for safe senders and contacts you have written to, remote images in mail are not downloaded automatically, so senders cannot track when you read. While reading, click "Show images" (显示图片), or "Always show images from this sender" (始终显示来自此发件人的图片) to add the sender to safe senders.
- **Spoofing protection**: mail that fails DMARC goes to Junk even when it imitates a safe sender or contact.
- **Safe mode for spam**: links in Junk are not clickable and remote images do not load until you click "Show links and images" (显示链接和图片).
- **Automatic cleanup**: spam older than the set number of days (30 by default) moves to Trash every day at 03:00 UTC.

## R2 drive

Entry point: "R2 drive" (R2 云盘) in the sidebar.

- Upload (drag and drop works), create folders, rename, delete, download, check usage.
- Preview images, PDF, Markdown, code (with syntax highlighting) and plain text.
- Send files directly as attachments; save mail attachments to the drive with one click.

## Contacts

- Contacts and the number of interactions are recorded automatically as you send and receive mail.
- Edit name, company, notes and labels. Suggestions while composing are ranked by how often you interact.

## Mail clients (IMAP / SMTP)

Entry point: Settings → Mail clients (邮件客户端). Deploy the `gateway/` service first; see section 7 of [DEPLOY.en.md](../DEPLOY.en.md).

- Add the account in Outlook, iPhone Mail, the Gmail app or Thunderbird and keep it in sync with the web app.
- The user name is the email address. The password is a client password generated on the settings page, one per device, each revocable on its own.
- Admins can search a dropdown and pick any user to generate a client password for; regular users can only generate their own.
- iPhone, iPad and Mac can download a configuration profile to add the account in one step. Thunderbird and Outlook find the servers after you enter the address.
- The settings page has manual steps for iPhone, Mac Mail, Outlook desktop and mobile, the Gmail app and Thunderbird, with the server and user name already filled in.
- New mail is pushed within about 5 seconds. Read, starred, move and delete sync both ways. Mail sent from a client appears in Sent.

## Service status and alerts

Settings → Service status.

- **Overview**: status, latency and last check for D1, R2, the primary domain's MX records, the IMAP gateway, the Resend sending provider and the AI service. The AI probe checks each enabled channel's model-list endpoint and is healthy when at least one channel works. Checks run every 5 minutes and the page refreshes every 30 seconds.
- **Check now**: admins can run a check immediately; it shares the same state as the scheduled job.
- **Test alert**: admins can send a test `ai-failover-v1` email marked as a test to verify the `alert@` → `ADMIN_EMAIL` delivery path.
- **Alerts**: after 3 consecutive failures, `alert@<primary domain>` emails `ADMIN_EMAIL` (default `admin@<domain>`); a recovery email follows when the service is back, and the same incident is not re-sent within 6 hours.
- **Sender account**: the `alert@` user and mailbox are created automatically on the first alert; the account cannot sign in and only sends monitoring mail.
- **Built-in template**: `service-alert-v1` is applied automatically with every service's state, latency, last check, failure count and error.

![Service status and alerts](images/status.jpg)

## Enterprise identity providers

Settings → Users → Enterprise identity providers (admins).

- **OIDC**: standard providers such as Azure AD / Entra ID, Google Workspace, Keycloak, Okta and Authentik. Enter the discovery URL, client ID and client secret, then copy the callback URL into the IdP app registration. A corporate sign-in button appears on the login page.
- **LDAP**: set an `ldaps://` URL, a Bind DN template (with `{username}`) and an email suffix. Sign-in binds directly with the template, which fits AD UPN binding and OpenLDAP uid binding; no directory search is performed.
- **Verified email only**: OIDC uses the `email` claim and requires `email_verified=true`. For providers such as Entra ID that omit it, set the email claim to `upn`.
- **Provision on first sign-in**: the email domain returned by the provider must be an enabled mail domain. On success a member account and mailbox are created.
- **No automatic linking**: if a local account already uses that email, its owner must sign in with the password and link the provider in Settings → Two-step verification → Enterprise identity provider. Admin accounts cannot use corporate sign-in.
- **Source label**: user management marks accounts with "from XX"; deleting a provider keeps created accounts but disables corporate sign-in.
- **MFA**: corporate sign-in skips the local password, but accounts with local two-step verification still have to enter a code. Local password sign-in remains available.

![Enterprise identity providers](images/identity.jpg)

![Enterprise sign-in](images/login-sso.jpg)

## Appearance

Entry point: Settings → General (通用).

- **Theme**: light, dark or follow the system, in an Apple-style frosted glass look.
- **Wallpapers**: 10 built-in wallpapers (aurora, dunes, starry sky, deep sea, forest, sunset, graphite, mountains, dawn, mint), all drawn with CSS and SVG with no external images.
- **Upload your own wallpaper**: PNG, JPEG, WebP, GIF or AVIF up to 8 MB. It is stored in R2 and follows you to other devices.
- **Background dimming**: 0 to 80%. Turn it up when a busy wallpaper makes text hard to read.
- **Default body mode**: whether new messages start in Markdown or plain mode.

## Install as an app (PWA)

Entry point: Settings → General (通用) → Install to desktop (安装到桌面).

- **Chrome / Edge**: click Install to use the browser's install prompt, then open InboxHQ in its own window from the desktop or launcher. The install icon in the address bar works too.
- **iPhone / iPad**: Safari Share → Add to Home Screen → Add.
- **Notifications**: once installed, new mail can raise a system notification while the page is in the background; allow notification permission.
- **No mail caching**: the service worker only handles installation and notifications. It does not cache pages or API data, so every launch reads fresh data from the server.

![Install as an app](images/pwa.jpg)
