<div align="center">

<img src="web/public/favicon.svg" width="88" height="88" alt="InboxHQ" />

# InboxHQ

**English** · [简体中文](README.zh.md)

**A multi-domain mail and file workspace that runs on Cloudflare**

No server of your own: one Worker plus D1, R2, Email Routing and Resend handles sending and receiving mail, file storage and AI help with your mail.<br/>
Add the optional IMAP / SMTP gateway when you want to use Outlook or your phone's mail app.

<p>
  <img alt="Cloudflare Workers" src="https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white" />
  <img alt="React" src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white" />
</p>

<img src="docs/images/mail-light.jpg" alt="InboxHQ inbox (light theme, mountain wallpaper)" width="100%" />

</div>

The web interface is in Chinese. The English docs give each menu path in English with the Chinese label in parentheses, so you can find it on screen.

## Features

| Area | What it does |
| --- | --- |
| Mail | Multiple domains, aliases, shared mailboxes, catch-all; thread view and an Outlook-style toolbar |
| Compose | Markdown rendered to HTML, or plain text sent exactly as typed; formatting toolbar and shortcuts, quick AI actions, draggable window; streamed uploads with progress from your computer, the R2 drive or the original message; any attachment format (types the mail provider blocks are zipped automatically); drafts save automatically |
| AI | Thread summaries and to-dos, auto-classification, reply drafts in a chosen tone, polishing and Chinese/English translation; models are discovered automatically; multi-channel failover with email alerts |
| Spam and security | Verdicts based on SPF / DKIM / DMARC; block list and safe senders; links and images disabled in suspicious mail |
| Mail clients | Optional IMAP / SMTP gateway for Outlook, iPhone Mail and the Gmail app |
| R2 drive | Upload, manage and preview images, PDF, Markdown and code; send files as attachments |
| Service status | Status, latency and last check for D1, R2, MX, the IMAP gateway, the sending provider and AI; automatic templated alerts from `alert@` to the admin, plus a test alert |
| Appearance | Light, dark or follow the system; 10 built-in wallpapers, or upload your own |
| PWA | Install to the desktop or home screen and run in its own window; Settings → General has the install entry, and iOS uses Safari's Share menu |
| Accounts | Public sign-up is off by default and can be turned on in Settings for chosen domains; PBKDF2 password hashes, JWT sessions, revocable API keys; TOTP two-step verification with one-time recovery codes |
| Identity providers | OIDC sign-in for Azure AD / Entra ID, Google Workspace, Keycloak and Okta, plus LDAP corporate accounts; accounts can be provisioned on first sign-in |

See [docs/FEATURES.en.md](docs/FEATURES.en.md) for the full list.

## Recent updates (2026-12-05)

- **Sign-in and identity**: TOTP two-step verification with recovery codes; enterprise sign-in through Azure AD / Entra ID, Google Workspace, Keycloak, Okta and other OIDC providers, plus LDAP; accounts can be provisioned on first sign-in.
- **Composing**: Markdown formatting toolbar, quick AI actions (polish / expand / formal / Chinese–English translation) and a draggable window; split preview stacks vertically on narrow screens.
- **Service monitoring**: status and latency for D1, R2, MX, IMAP, Resend and AI; failures trigger templated alerts from `alert@`, and the status page can send a test alert.
- **AI high availability**: when Gemini or another channel is unavailable, requests fail over to the next configured channel and the admin gets an email; the same failure set is notified at most once every 30 minutes.
- **Settings navigation**: settings use a grouped left rail that separates account settings from admin tools.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/images/compose-ai.jpg" alt="Composer: formatting toolbar and quick AI actions" /></td>
    <td width="50%"><img src="docs/images/status.jpg" alt="Service status and alerts" /></td>
  </tr>
  <tr>
    <td align="center"><sub>Composer: formatting toolbar and quick AI actions</sub></td>
    <td align="center"><sub>Service status and alerts</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/identity.jpg" alt="Enterprise identity providers" /></td>
    <td width="50%"><img src="docs/images/mfa.jpg" alt="Two-step verification" /></td>
  </tr>
  <tr>
    <td align="center"><sub>Enterprise identity providers (OIDC / LDAP)</sub></td>
    <td align="center"><sub>Two-step verification</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/login-sso.jpg" alt="Enterprise sign-in" /></td>
    <td width="50%"><img src="docs/images/mail-dark.jpg" alt="Dark theme" /></td>
  </tr>
  <tr>
    <td align="center"><sub>Enterprise sign-in entry</sub></td>
    <td align="center"><sub>Dark theme</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/pwa.jpg" alt="Install as an app (PWA)" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>Install as an app: Settings → General → Install to desktop</sub></td>
  </tr>
</table>

<sub>Email addresses in the screenshots are pixelated.</sub>

## Architecture

```mermaid
flowchart LR
    Sender[External sender] --> ER[Email Routing] --> W
    Browser[Browser<br/>React app] --> W
    Client[Outlook / phone mail app] -.->|IMAP · SMTP| GW[Gateway<br/>optional, Docker]
    GW -.->|HTTPS| W

    subgraph CF[Cloudflare]
        W[Worker<br/>Hono]
        D1[(D1)]
        R2[(R2)]
    end

    W --> D1
    W --> R2
    W --> Resend[Resend sending]
    W --> AI[AI providers]
```

| Layer | Stack |
| --- | --- |
| Backend | Cloudflare Workers, Hono 4, D1, R2, Email Routing, `postal-mime` |
| Sending | Resend |
| Frontend | React 19, Vite 8, Tailwind CSS 4, lucide-react |
| Rendering | `marked`, DOMPurify, highlight.js |
| AI | OpenAI, Claude, Gemini, DeepSeek, any OpenAI-compatible API |
| Client gateway | Node.js, `smtp-server`, a custom IMAP4rev1 server |
| Crypto | Web Crypto: PBKDF2, HS256 JWT, AES-GCM |

## Quick start

```bash
npm install
cp .env.example .dev.vars   # fill in the admin account, JWT_SECRET, ENCRYPTION_KEY
npm run db:migrate:local
npm run dev
```

Open `http://localhost:5173` and sign in with `ADMIN_EMAIL` and `ADMIN_PASSWORD` from `.dev.vars`. For local development you can set `SEND_PROVIDER=log`: outgoing mail is printed to the console and never sent.

Deploy to Cloudflare:

```bash
npm run setup     # create D1 / R2 and run remote migrations
npm run deploy    # build and deploy
```

Then set up Email Routing and Resend. The full steps are in [DEPLOY.en.md](DEPLOY.en.md).

### Optional: IMAP / SMTP gateway

GitHub Actions builds the gateway image (`ghcr.io/jas0n0ss/inboxhq-gateway`). A certbot container in the compose file gets and renews the certificate through Cloudflare DNS validation. The server only needs Docker:

```bash
cd gateway
cp .env.example .env    # fill in MAIL_HOST, INBOXHQ_URL, CF_API_TOKEN
docker compose up -d
```

DNS, firewall, API token permissions and WAF exceptions are covered in [section 7 of DEPLOY.en.md](DEPLOY.en.md#7-imap--smtp-gateway-outlook-phone-mail-apps).

## Documentation

| Document | Contents |
| --- | --- |
| [DEPLOY.en.md](DEPLOY.en.md) | Local development, deployment, DNS and Resend, the API, deploying the IMAP / SMTP gateway |
| [docs/FEATURES.en.md](docs/FEATURES.en.md) | Every feature and where to find it |
| [docs/ARCHITECTURE.en.md](docs/ARCHITECTURE.en.md) | Architecture diagrams, mail flows, data model, IMAP UID design, security |
| [docs/AI.en.md](docs/AI.en.md) | AI providers, automatic model fallback, every prompt and why it is written that way |
| [docs/TODO.en.md](docs/TODO.en.md) | To-do list |

## Common commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Local development (Worker :8787 + Vite :5173) |
| `npm run build` | Type-check and build the frontend |
| `npm run setup` | Create D1 / R2 and run remote migrations |
| `npm run db:migrate:local` / `:remote` | Apply database migrations |
| `npm run admin:init:local` / `:remote` | Create or reset the admin account |
| `npm run deploy` | Build and deploy to Cloudflare |

## Security

`.dev.vars` and `.env` are in `.gitignore`; never commit them. In production, set the admin password, `JWT_SECRET`, `ENCRYPTION_KEY` and `RESEND_API_KEY` with `wrangler secret put`.
