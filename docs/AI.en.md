# InboxHQ AI design

[简体中文](AI.md) · **English**

The AI code lives in three files:

| File | Contents |
| --- | --- |
| [`worker/src/lib/ai.ts`](../worker/src/lib/ai.ts) | Channel config, request adapters for each provider, model discovery and fallback, all prompts |
| [`worker/src/lib/ai-tasks.ts`](../worker/src/lib/ai-tasks.ts) | Reading threads, storing summaries, auto-classification on arrival |
| [`worker/src/routes/ai.ts`](../worker/src/routes/ai.ts) | `/api/ai/summarize`, `/batch-summarize`, `/reply`, `/rewrite` |

## Supported providers

| provider | Default base URL | Request format |
| --- | --- | --- |
| `openai` | `https://api.openai.com/v1` | Chat Completions |
| `anthropic` | `https://api.anthropic.com` | Messages API |
| `gemini` | `https://generativelanguage.googleapis.com/v1beta` | `generateContent` |
| `deepseek` | `https://api.deepseek.com/v1` | Chat Completions |
| `openai_compatible` | Your own | Chat Completions (OpenRouter, SiliconFlow, Ollama and others) |

When JSON output is needed, OpenAI and DeepSeek requests include `response_format: json_object`. Other providers are held to JSON by the prompt, and `extractJSON()` pulls the JSON out of the reply.

## Choosing a channel

`resolveAIConfig()` works in this order:

1. If the request names a channel id, and that channel is enabled and is yours or global, use it.
2. Otherwise pick the best enabled channel: personal before global, then the "default" flag, then the most recently updated.
3. If the database has no channels, read the `AI_PROVIDER`, `AI_API_KEY`, `AI_BASE_URL` and `AI_MODEL` environment variables.
4. If none of these exist, ask the user to add a channel under Settings → AI assistant (设置 → AI 助手).

Channel API keys are encrypted with AES-GCM before they are stored; the UI shows only a masked fragment.

## Model discovery and fallback

Providers keep retiring old models, so a hard-coded model name will eventually return 404. The channel's model field is empty by default, which means "choose automatically".

### Fetching the model list

`listModels()` calls each provider's model endpoint:

| Provider | Endpoint |
| --- | --- |
| OpenAI / DeepSeek / compatible | `GET {baseUrl}/models` |
| Anthropic | `GET /v1/models` |
| Gemini | `GET /models?pageSize=1000`, keeping only models that support `generateContent` |

With the list in hand:

1. The `NON_CHAT` regex removes embedding, speech, image, moderation, search and other non-chat models.
2. Models are sorted newest first by release date when there is one, otherwise by version number. Stable releases rank above preview, exp and beta.
3. Models are grouped by family (`claude-sonnet-4-5` and `claude-sonnet-4-6` are one family), and the newest of each family is taken until there are 3 recommended models.

### Fallback order during a call

```mermaid
flowchart TD
    Start[Start chat] --> Q["Candidate queue:<br/>① cached last working model<br/>② model set on the channel"]
    Q --> Try{Try each in turn}
    Try -->|success| Cache[Write cache ai_model:*] --> Done[Return result]
    Try -->|other error<br/>such as 401 or rate limit| Fail[Fail immediately]
    Try -->|model missing or retired| Hint{Error suggests a replacement?}
    Hint -->|yes| Front[Put it at the front] --> Try
    Hint -->|no| Empty{Queue empty?}
    Empty -->|no| Try
    Empty -->|yes, list not fetched yet| List[listModels: queue recommended + all models] --> Try
    Empty -->|yes, already fetched| Err[Fail, listing the models tried]
```

Details:

- Only errors meaning "model missing, retired or not available to this account" trigger a switch. `isModelMissing()` matches keywords such as 404, `model_not_found`, `no longer available` and `deprecated`. A bad key or a rate limit fails right away instead of retrying for nothing.
- When Gemini retires a model, its error says to use models/xxx instead. `suggestedModel()` puts that model at the front of the queue.
- Each call tries at most 6 models (`MAX_MODEL_ATTEMPTS`).
- The working model is saved to the `settings` table under `ai_model:{provider}:{baseUrl}:{model|auto}` and used first next time.
- The "Test" button on the settings page uses the same logic, and its result says whether a fallback happened and which model was used in the end.

## Prompts

The system message of each request has two parts: the channel's custom system prompt (may be empty), followed by the task prompt below.

The prompts are written in Chinese. Each one is shown as it appears in the code, followed by an English translation for reference. Only the Chinese text is sent to the model.

### Shared rule

```text
输出语言与邮件主要语言保持一致（中文邮件用简体中文回答）。
```

Translation: "Answer in the main language of the mail (Simplified Chinese for Chinese mail)."

Summaries and reply drafts both end with this sentence, so an English thread does not get a Chinese summary, or the other way round.

### Thread input format

`threadToText()` formats a thread for the model like this:

```text
主题：{主题}

### 邮件 1
发件人：{发件人}
时间：{时间}

{正文}

### 邮件 2
...
```

The labels are Subject (主题), Message 1 (邮件 1), From (发件人), Time (时间) and Body (正文).

Past 24,000 characters, the first third and the last two thirds are kept and the middle is replaced with "……（中间内容已省略）……" ("middle omitted"). The newest messages are at the end and matter most for replies and summaries, so more of the end is kept.

### Thread summary and classification

Used by: the "AI summary" toolbar button, batch summaries and auto-classification on arrival. Parameters: JSON mode, `maxTokens` 1200.

```text
你是专业的邮件助理。阅读邮件线程，输出 JSON：{"summary": "3-5 句话的线程摘要", "todos": ["需要收件人采取的关键行动项，没有则为空数组"], "category": "work|personal|finance|notification|promotion|social|spam|other 之一", "priority": "high|normal|low", "is_spam": false, "labels": ["最多 3 个简短标签"]}。只输出 JSON。输出语言与邮件主要语言保持一致（中文邮件用简体中文回答）。
```

Translation: "You are a professional mail assistant. Read the thread and output JSON: summary (a 3 to 5 sentence summary), todos (key actions the recipient must take, or an empty array), category (one of work, personal, finance, notification, promotion, social, spam, other), priority (high, normal or low), is_spam, labels (at most 3 short labels). Output JSON only." Followed by the shared rule.

Why it is written this way:

- The JSON shape is in the prompt itself, so field names and allowed values are obvious, and providers without a JSON mode can still follow it.
- Each field is checked on return: a `priority` outside the three values becomes `normal`, `todos` keeps at most 10 items and `labels` at most 3.
- `is_spam` only takes effect during auto-classification on arrival. Clicking "AI summary" by hand never moves a message to Junk, so one wrong verdict cannot pull away the message you are reading.

### Drafting a reply

Used by: "AI draft" in the composer and quick reply. Parameters: `maxTokens` 1200.

```text
你是邮件写作助手，为用户起草对最后一封邮件的回复。语气：{语气}。{格式要求}只输出回复正文本身，不要包含主题行、不要引用原文、不要解释。{署名为：xxx。}输出语言与邮件主要语言保持一致（中文邮件用简体中文回答）。
```

Translation: "You are a mail writing assistant. Draft the user's reply to the last message. Tone: {tone}. {format rule} Output only the reply body, with no subject line, no quoted original and no explanation. {Sign as: xxx.}" Followed by the shared rule.

| Tone | Description inserted (translated) |
| --- | --- |
| `concise` | Brief and direct, only what is necessary |
| `professional` (default) | Professional, polite, well organized |
| `friendly` | Friendly, warm, natural |
| `formal` | Formal and proper |
| `casual` | Relaxed and casual |

| Body mode | Format rule (translated) |
| --- | --- |
| Markdown | Simple Markdown (paragraphs, lists) is fine; no headings. |
| Plain | Plain text only, no Markdown symbols. |

Reply points from the user are appended after the thread as `回复要点：{要点}` ("Reply points: …").

"No quoted original and no explanation" lets the result go straight into the editor and be sent. Models still sometimes wrap the reply in a code block, and `stripFence()` removes the outer ```` ``` ````.

### Rewriting and translation

Used by: the AI menu in the composer and "Translate" in the reader. Parameters: `maxTokens` 2000.

```text
你是邮件写作助手。任务：{任务}。{格式要求}只输出处理后的正文，不要任何解释。
```

Translation: "You are a mail writing assistant. Task: {task}. {format rule} Output only the processed body, with no explanation."

| action | Task (translated) |
| --- | --- |
| `polish` | Polish this body so it reads more smoothly and appropriately, keeping the meaning and roughly the length |
| `expand` | Expand this body with needed details and transitions so it is more complete |
| `fix` | Fix only typos, grammar and punctuation, without changing the wording style |
| `shorten` | Shorten this body, cutting redundancy and keeping the key information |
| `formal` | Rewrite this body to be more formal and professional |
| `friendly` | Rewrite this body to be friendlier and warmer |
| `translate_en` | Translate this body into natural, idiomatic English |
| `translate_zh` | Translate this body into natural, idiomatic Simplified Chinese |

Format rule: in Markdown mode, "keep the existing Markdown structure"; in plain mode, "output plain text with no Markdown symbols".

"Translate" in the reader reuses this endpoint. The frontend checks whether the incoming message is mostly Chinese: if so it uses `translate_en`, otherwise `translate_zh`, and it sends the first 20,000 characters of the body.

## Changing the prompts

1. Edit `summarizeThread`, `replyDraft` and `rewriteText` in `worker/src/lib/ai.ts`, or the `TONES` and `ACTIONS` tables.
2. To add a rewrite action, add an entry to `ACTIONS`, then add a matching button to the action list in [`web/src/components/Composer.tsx`](../web/src/components/Composer.tsx).
3. To add a standing requirement for one channel (a fixed signature or greeting, say), fill in that channel's system prompt under Settings → AI assistant (设置 → AI 助手). No code change is needed.
4. Run `npm run build` to type-check, then `npm run deploy`.
