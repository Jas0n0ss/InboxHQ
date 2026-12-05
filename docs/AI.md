# InboxHQ AI 设计

**简体中文** · [English](AI.en.md)

AI 相关代码集中在三个文件：

| 文件 | 内容 |
| --- | --- |
| [`worker/src/lib/ai.ts`](../worker/src/lib/ai.ts) | 渠道配置、各服务商的请求适配、模型发现与回退、全部业务提示词 |
| [`worker/src/lib/ai-tasks.ts`](../worker/src/lib/ai-tasks.ts) | 读取线程、摘要入库、收信时自动分类 |
| [`worker/src/routes/ai.ts`](../worker/src/routes/ai.ts) | `/api/ai/summarize`、`/batch-summarize`、`/reply`、`/rewrite` |

## 支持的服务商

| provider | 默认 Base URL | 请求格式 |
| --- | --- | --- |
| `openai` | `https://api.openai.com/v1` | Chat Completions |
| `anthropic` | `https://api.anthropic.com` | Messages API |
| `gemini` | `https://generativelanguage.googleapis.com/v1beta` | `generateContent` |
| `deepseek` | `https://api.deepseek.com/v1` | Chat Completions |
| `openai_compatible` | 自填 | Chat Completions（OpenRouter、硅基流动、Ollama 等） |

需要 JSON 输出时，OpenAI 和 DeepSeek 会带上 `response_format: json_object`；其他服务商靠提示词约束，再用 `extractJSON()` 从回复里取出 JSON。

## 选用哪个渠道

`resolveAIConfig()` 的顺序：

1. 请求里指定了渠道 id，且该渠道启用、属于自己或是全局渠道，就用它。
2. 否则取最合适的启用渠道：个人渠道优先于全局渠道，其次看「默认」标记，再看最近更新时间。
3. 数据库里没有渠道时，读环境变量 `AI_PROVIDER`、`AI_API_KEY`、`AI_BASE_URL`、`AI_MODEL`。
4. 都没有就提示用户去 设置 → AI 助手 添加渠道。

渠道的 API Key 用 AES-GCM 加密后入库，界面只显示脱敏片段。

## 模型自动发现与回退

服务商会不断下线旧模型，写死模型名迟早报 404。所以渠道的「模型」字段默认留空，表示自动选择。

### 拉取模型列表

`listModels()` 调各服务商的模型接口：

| 服务商 | 接口 |
| --- | --- |
| OpenAI / DeepSeek / 兼容接口 | `GET {baseUrl}/models` |
| Anthropic | `GET /v1/models` |
| Gemini | `GET /models?pageSize=1000`，只保留支持 `generateContent` 的模型 |

拉到列表后：

1. 用正则 `NON_CHAT` 去掉向量、语音、图像、审核、搜索等非对话模型。
2. 有发布时间就按时间从新到旧排，没有就按版本号排；正式版排在 preview、exp、beta 之前。
3. 按「系列」去重（`claude-sonnet-4-5` 和 `claude-sonnet-4-6` 属于同一系列），每个系列取最新一个，凑满 3 个作为推荐模型。

### 调用时的回退顺序

```mermaid
flowchart TD
    Start[发起对话] --> Q["候选队列：<br/>① 缓存的上次成功模型<br/>② 渠道里填写的模型"]
    Q --> Try{逐个尝试}
    Try -->|成功| Cache[写入缓存 ai_model:*] --> Done[返回结果]
    Try -->|其他错误<br/>如 401、限流| Fail[直接报错]
    Try -->|模型不存在或已下线| Hint{报错里推荐了替代模型？}
    Hint -->|是| Front[插到队首] --> Try
    Hint -->|否| Empty{队列空了？}
    Empty -->|否| Try
    Empty -->|是，且还没拉过列表| List[listModels：推荐模型 + 全部模型入队] --> Try
    Empty -->|是，已拉过| Err[报错，列出已尝试的模型]
```

几个细节：

- 只有「模型不存在、已下线、不对当前账号开放」这类错误才会换模型。`isModelMissing()` 靠匹配 404、`model_not_found`、`no longer available`、`deprecated` 等关键词判断。Key 错误或限流直接报错，不会白白重试。
- Gemini 下线模型时会在报错里写「请改用 models/xxx」，`suggestedModel()` 会把这个模型插到队首优先尝试。
- 每次调用最多尝试 6 个模型（`MAX_MODEL_ATTEMPTS`）。
- 成功的模型写入 `settings` 表，键为 `ai_model:{provider}:{baseUrl}:{model|auto}`，下次直接用。
- 设置页的「测试」按钮走同一套逻辑，结果里会说明是否发生了回退、最终用的是哪个模型。

## 提示词

每次请求的 system 消息由两段拼成：渠道里填的自定义 system prompt（可为空），加上下面的业务提示词。

### 公共规则

```text
输出语言与邮件主要语言保持一致（中文邮件用简体中文回答）。
```

摘要和起草回复都会附上这一句，避免英文邮件得到中文摘要，或者反过来。

### 线程输入格式

`threadToText()` 把线程整理成下面的样子交给模型：

```text
主题：{主题}

### 邮件 1
发件人：{发件人}
时间：{时间}

{正文}

### 邮件 2
...
```

超过 24000 字时，保留开头三分之一和结尾三分之二，中间用「……（中间内容已省略）……」代替。最新的邮件在结尾，对回复和摘要最重要，所以多留结尾。

### 线程摘要与分类

调用方：工具栏「AI 摘要」、批量摘要、收信自动分类。参数：JSON 模式，`maxTokens` 1200。

```text
你是专业的邮件助理。阅读邮件线程，输出 JSON：{"summary": "3-5 句话的线程摘要", "todos": ["需要收件人采取的关键行动项，没有则为空数组"], "category": "work|personal|finance|notification|promotion|social|spam|other 之一", "priority": "high|normal|low", "is_spam": false, "labels": ["最多 3 个简短标签"]}。只输出 JSON。输出语言与邮件主要语言保持一致（中文邮件用简体中文回答）。
```

设计考虑：

- 直接把 JSON 结构写进提示词，字段名和取值范围一目了然，不支持 JSON 模式的服务商也能照着输出。
- 返回后逐个字段校验：`priority` 不在三个值里就当 `normal`，`todos` 最多保留 10 条，`labels` 最多 3 个。
- `is_spam` 只在收信自动分类时生效。用户手动点「AI 摘要」不会把邮件移进垃圾邮件，避免一次误判把正在看的邮件挪走。

### 渠道故障切换与告警

- 所有已启用的 AI 渠道按「指定 > 用户默认 > 全局默认 > 其他 > 环境变量」排序。
- 调用失败时会自动尝试下一个渠道：地区限制、Key/余额、限流、超时、网络错误、模型下线都算故障；正文过长等参数问题同样会尝试下一个渠道。
- 发生切换或所有渠道都失败时，由自动创建的 `alert@<主域名>` 给 `ADMIN_EMAIL` 发 `ai-failover-v1` 模板邮件，包含动作、请求账号、故障渠道、错误与接手渠道。
- 同一组故障渠道 30 分钟内只通知一次，避免每个请求都发信。
- 「设置 → 服务状态」也会探测所有已启用渠道；至少一个可用才算 AI 服务正常，管理员可以在那里发送一封测试告警验证邮件链路。
- 告警邮件发送失败只写 Worker 日志，不影响本次 AI 请求的结果。

### 起草回复

调用方：写信台「AI 起草」、快速回复。参数：`maxTokens` 1200。

```text
你是邮件写作助手，为用户起草对最后一封邮件的回复。语气：{语气}。{格式要求}只输出回复正文本身，不要包含主题行、不要引用原文、不要解释。{署名为：xxx。}输出语言与邮件主要语言保持一致（中文邮件用简体中文回答）。
```

| 语气 | 填入的描述 |
| --- | --- |
| `concise` | 简洁直接，只保留必要信息 |
| `professional`（默认） | 专业、礼貌、条理清晰 |
| `friendly` | 友好、温暖、自然 |
| `formal` | 正式、得体 |
| `casual` | 轻松随意 |

| 正文模式 | 格式要求 |
| --- | --- |
| Markdown | 可以使用简洁的 Markdown（段落、列表），不要使用标题。 |
| 原样发送 | 只输出纯文本，不要使用任何 Markdown 符号。 |

用户填写的回复要点追加在线程内容后面：`回复要点：{要点}`。

「不要引用原文、不要解释」是为了让结果能直接放进编辑器发送。模型偶尔还是会用代码块包住回复，`stripFence()` 会把外层的 ```` ``` ```` 去掉。

### 改写与翻译

调用方：写信台的 AI 菜单、阅读区「翻译」。参数：`maxTokens` 2000。

```text
你是邮件写作助手。任务：{任务}。{格式要求}只输出处理后的正文，不要任何解释。
```

| action | 任务 |
| --- | --- |
| `polish` | 润色这段邮件正文，使表达更流畅、得体，保持原意与长度大致不变 |
| `expand` | 扩写这段邮件正文，补充必要的细节与过渡，使其更完整 |
| `fix` | 只纠正错别字、语法与标点错误，不改变措辞风格 |
| `shorten` | 精简这段邮件正文，去掉冗余，保留关键信息 |
| `formal` | 把这段邮件正文改写得更正式、专业 |
| `friendly` | 把这段邮件正文改写得更友好、亲切 |
| `translate_en` | 自动识别源语言，把这段邮件正文翻译成自然地道的英文 |
| `translate_zh` | 自动识别源语言，把这段邮件正文翻译成自然地道的简体中文 |

格式要求：Markdown 模式为「保留原有的 Markdown 结构。」，原样发送模式为「输出纯文本，不要添加任何 Markdown 符号。」

阅读区的「翻译」复用这个接口：前端判断来信是否以中文为主，中文就用 `translate_en`，否则用 `translate_zh`，正文截取前 20000 字。

## 修改提示词

1. 编辑 `worker/src/lib/ai.ts` 里的 `summarizeThread`、`replyDraft`、`rewriteText`，或者 `TONES`、`ACTIONS` 两张表。
2. 新增改写动作时，在 `ACTIONS` 加一项，再在 [`web/src/components/Composer.tsx`](../web/src/components/Composer.tsx) 的动作列表里加对应按钮。
3. 只想给某个渠道加全局要求（比如固定署名、固定称呼），在 设置 → AI 助手 里填该渠道的 system prompt，不用改代码。
4. 运行 `npm run build` 做类型检查，再 `npm run deploy`。
