# InboxHQ to-do list

**English** · [简体中文](TODO.md)

## IMAP / SMTP support for Outlook and phone mail apps

**Goal**: add a InboxHQ account in Outlook (desktop and mobile), iOS Mail, the Gmail app and similar clients, send and receive mail there, and stay in sync with the web app.

**The difficulty**: Cloudflare Workers only handle HTTP requests and Email Routing events. They cannot listen on raw TCP ports such as IMAP (993) or SMTP submission (465 / 587), so a long-running component that accepts TCP connections is needed.

**Options**:

| Option | Approach | Pros | Cons |
| --- | --- | --- | --- |
| A. Gateway service | Run an IMAP / SMTP gateway on a small VPS or Cloudflare Containers that translates protocol commands into calls to the existing `/api`; users sign in with an API key or app password | Data stays in D1 / R2 only; the web app needs no changes | One more service to maintain; IMAP UIDs, FLAGS and IDLE push take a lot of work |
| B. Exchange ActiveSync / JMAP | HTTP-based, so it can run on the Worker | No extra server | Outlook mobile supports ActiveSync, but the protocol is complex; mainstream clients barely support JMAP |

**Built with option A** (code in `gateway/`, deployment in section 7 of DEPLOY.en.md). Progress:

- [x] App passwords: generated on the settings page, usable only for IMAP / SMTP sign-in, revocable one at a time
- [x] SMTP submission (587 STARTTLS / 465 TLS): after authentication, mail goes through the existing sending path (Resend) and is saved to Sent
- [x] IMAP read-only: folder mapping (Inbox, Sent, Drafts, Archive, Junk, Trash) and `FETCH` of the raw `.eml` (read straight from R2)
- [x] IMAP flag sync: read, starred, delete and move sync both ways with D1; messages get stable UIDs and a UIDVALIDITY
- [x] IMAP IDLE: push on new mail for real-time alerts on phones
- [ ] TLS certificate and host names, such as `imap.msfts.org` and `smtp.msfts.org`
- [x] Autoconfiguration: publish `autodiscover` / `autoconfig` files so Outlook and Thunderbird fill in the servers after you enter an address
- [x] Docs: gateway deployment and client setup steps in DEPLOY.md
