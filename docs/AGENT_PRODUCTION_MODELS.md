# Agent production models

The server owns the model catalog and credentials. Configure each enabled entry
using `AGENT_LLM_DEEPSEEK_{BASE_URL,MODEL,API_KEY}` and/or
`AGENT_LLM_GLM_{BASE_URL,MODEL,API_KEY}`. `AGENT_LLM_PROVIDER` selects the default.
The legacy `AGENT_LLM_{BASE_URL,MODEL,API_KEY}` variables remain supported for
that default provider only. Credentials never fall back between providers.

For the production gateway, the verified base URL is
`https://ai.codesonline.dev/v1`. Model IDs are `deepseek-v4.1-flash` and
`glm-5.3-flash`; `ds-v4.1-flash` is not an accepted upstream model ID.

With the production gateway enabled, the optional last-resort provider is
`riic-deepseek-official/deepseek-flash` at `https://api.deepseek.com`. Its
separate `AGENT_LLM_DEEPSEEK_OFFICIAL_{BASE_URL,MODEL,API_KEY}` settings and
versioned RMB rate row are described in `AGENT_GATEWAY_OPERATIONS.md`. It follows
the existing DeepSeek and GLM routes and uses the published billing multiplier.

Store production secrets in the root-readable systemd EnvironmentFile
`/etc/arknights-infra-agent-private.env`, loaded by the web service's
`70-agent-private.conf` drop-in. This survives code releases without editing
sealed release snapshots. Restart the web service after changing configuration.
Never copy this file into the repository, build artifacts or client environment.

The authenticated status endpoint exposes only configured model IDs and labels.
Requests may select an enabled `deepseek`, `glm` or gateway-only `gpt` model.
Clients cannot supply an upstream URL,
credential or arbitrary model ID. The selector appears beside the page actions,
outside the message input. Selection is retained in the active conversation's
runtime; manual retry can use a newly selected model while preserving the
original question, attachments and persona.

The gateway handles failover before output. SDK retries are disabled. Timeout, budget/credit limits, and partial-stream failures are surfaced with localized guidance and retry controls. Single model calls allow up to 20,480 output tokens (up to 12 model steps and 10 minutes total), with budgeted automatic continuation across `length` boundaries while keeping tool executions single-shot. Partially received replies and tool execution are never automatically replayed. Keepalive frames do not postpone the semantic-output timeout. Raw upstream errors and connection URLs are excluded from public errors; production diagnostic logs use the request ID and a stable error category, without conversation dumps.

The server validates the image count across the submitted history before decoding.
Defaults are four images, 8 MiB each and 16 MP per image. The browser resizes
large PNG, JPEG and WebP files. The server verifies their format, rejects
animation, strips EXIF and limits the longest side to 2,048 pixels. The original
and normalized image must fit the configured limit. A separate 16 MiB request
budget excludes image data. Up to four UTF-8 TXT, Markdown, JSON and CSV files
are supported, with 8 MiB per file and a shared text budget. Each transmitted
image reserves 8,192 input tokens by default. Receipts already include images in
total input. See [gateway operations](AGENT_GATEWAY_OPERATIONS.md) for settlement.

Keep `AGENT_ACCESS_MODE=admin` and `BILLING_ACCESS_MODE=admin` during the beta.
Future public rollout remains controlled independently by these existing flags.

Run `npm test`, `npm run test:auth-integration` and `npm run test:agent-gateway`.
For operator acceptance, exercise all enabled models, interrupt/retry a response, and
switch pages during generation. Real billing settlement requires an Afdian
creator webhook notification URL as well as valid server API credentials.
