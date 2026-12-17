# Vercel AI Gateway

Registers [Vercel AI Gateway](https://vercel.com/ai-gateway) as a BB AI service
(`ai-gateway`) for **Thread titles** (branch names follow the title), **Commit
messages**, and **Voice input**. Calls go straight over HTTP to Vercel AI
Gateway without spawning an agent CLI subprocess, and the plugin picks up Pi's
existing `vercel-ai-gateway` login on your primary machine with no extra setup.

## Install

### From GitHub

```sh
bb plugin install git:https://github.com/tomdale/bb-plugins.git@main --plugin ai-gateway
```

### From a local checkout

```sh
cd bb-plugin-ai-gateway
npm ci
npm run build
bb plugin install "$PWD" --yes
```

After installation, open **Settings → AI services** (or run
`bb settings ai-services show`) to confirm **Vercel AI Gateway** is ready for
thread titles, commit messages, and voice input. Under **Automatic**, BB tries
`bb cloud` first (when enabled and signed in), then other ready services
alphabetically by plugin ID, so `ai-gateway` ranks ahead of `provider-codex`.
To pin it explicitly regardless of other plugins:

```sh
bb settings ai-services set thread-title ai-gateway
bb settings ai-services set commit-message ai-gateway
bb settings ai-services set voice ai-gateway
```

## Models and settings

Open **Settings → Installed plugins → Vercel AI Gateway** to configure models
and credentials:

| Setting              | Default                        | Purpose                                                                                             |
| -------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------- |
| **API key override** | unset                          | Optional server-side Vercel AI Gateway API key (BB saves it with mode `0600`).                      |
| **Text completions** | `anthropic/claude-haiku-5.5`   | Model for thread titles and commit messages. Includes curated fast models plus **Other…** search.   |
| **Reasoning effort** | `None`                         | Optional `reasoning_effort` for text completions (`Provider default`, `None`, `Minimal`, or `Low`). |
| **Voice input**      | `openai/gpt-transcribe`        | Model for composer voice transcription. Includes curated STT models plus **Other…** search.         |

### Curated defaults and Other…

- **Text completions** offers `Claude Haiku 5.5`, `GPT-6 Luna`,
  `Gemini 3.1 Flash Lite`, and `Gemini 3.5 Flash Lite`. Choosing **Other…**
  opens a searchable dialog populated from
  `https://ai-gateway.vercel.sh/v1/models` with all compatible text
  `language` models (excluding async `-batch` endpoints).
- **Reasoning effort** defaults to `None` so small reasoning-capable models
  such as Claude Haiku 5.5 and GPT-6 Luna answer within a second without
  spending extra thinking tokens. With `Provider default`, `gateway.ts` omits
  `reasoning_effort` from the request body.
- **Voice input** offers `GPT Transcribe`, `Gemini Transcribe 1`,
  `MAI-Transcribe-2.5`, `Scribe v2`, and `STT-3.7`. Choosing **Other…** lists
  all HTTP-compatible `transcription` models from Vercel AI Gateway (excluding
  streaming-only WebSocket models that reject `/v4/ai/transcription-model`).

Model choices and reasoning effort save immediately to BB plugin storage
(`bb.storage.kv`) with no reload required.

## Credentials and data flow

`server.ts` resolves credentials in order, and the expandable **API key source**
row in **Settings → Installed plugins → Vercel AI Gateway** shows the active
source (expanding automatically when no key is found or a higher-priority source
fails) with each checked source's status and a **Re-check sources** action:

1. **API key override** in **Settings → Installed plugins → Vercel AI Gateway**
   (server-side secret, mode `0600`).
2. BB's global `AI_GATEWAY_API_KEY` accessor when the running BB build exposes
   `bb.experimental_resolveAiGatewayApiKey`.
3. `AI_GATEWAY_API_KEY` in the BB server process environment.
4. On BB's primary machine via `host.ts`: Pi's `vercel-ai-gateway` entry in
   `$PI_CODING_AGENT_DIR/auth.json` (default `~/.pi/agent/auth.json`), then
   `AI_GATEWAY_API_KEY` in the host environment.

For host credentials, `host.ts` sends requests straight from the primary
machine and returns only the text result or model list to `server.ts`, never
passing the host key over RPC.

Endpoints and limits:

- **Text completions:** `POST https://ai-gateway.vercel.sh/v1/chat/completions`
  (up to 512 output tokens, 8s host deadline).
- **Voice transcription:**
  `POST https://ai-gateway.vercel.sh/v4/ai/transcription-model` (recordings up
  to 20 MiB, 65s host deadline). `gateway.ts` strips MIME parameters such as
  `;codecs=opus` before sending and passes BB's composer vocabulary hint in
  `providerOptions.openai.prompt` when the selected model starts with `openai/`.
- **Model catalog:** `server.ts` (or `host.ts` for host credentials) fetches
  `GET https://ai-gateway.vercel.sh/v1/models` with your configured key when
  present so team-enabled models appear, and `server.ts` caches the catalog for
  5 minutes.

When this service handles a BB task, the plugin sends opening thread prompts
(titles), changed-file lists with diff excerpts (commit messages), and voice
recordings with vocabulary hints (voice input) to
`https://ai-gateway.vercel.sh`, and Vercel bills that usage to your AI Gateway
account.

## CLI (`bb ai-gateway`)

The plugin registers three `bb ai-gateway` commands (each supports `--json` and
`--help`):

```sh
bb ai-gateway status
bb ai-gateway models --task text --query flash
bb ai-gateway models --recommended --task transcription
bb ai-gateway test
bb ai-gateway test --model openai/gpt-6-luna
```

- `bb ai-gateway status` prints readiness, the active key source, configured
  default models, and every credential check in precedence order without
  printing secret values.
- `bb ai-gateway models` lists compatible `text` or `transcription` models from
  the live catalog (cached 5 minutes; pass `--refresh` to refetch or
  `--recommended` for the built-in curated list without a network call).
- `bb ai-gateway test` runs a minimal live completion through the same server or
  primary-host key path BB uses and reports latency, token usage, cost, and
  credit balance when `/v1/credits` is available.

## Shared plugin service (`ai-gateway.v1`)

Other BB plugins can call Vercel AI Gateway through this plugin's discoverable
`ai-gateway.v1` RPC service instead of duplicating key discovery and HTTP
plumbing. Host-discovered keys stay on the primary machine and never cross RPC.

Registered methods (`bb plugin rpc list --method ai-gateway.v1.status`):

| Method                      | Purpose                                                                                             |
| --------------------------- | --------------------------------------------------------------------------------------------------- |
| `ai-gateway.v1.status`      | Readiness, active key source, default model config, and ordered credential checks (no secret data). |
| `ai-gateway.v1.listModels`  | Compatible `text` or `transcription` models from the catalog.                                       |
| `ai-gateway.v1.complete`    | Text, multi-turn chat, or JSON-Schema structured completion with token usage and cost.              |
| `ai-gateway.v1.transcribe`  | Base64 audio transcription through `/v4/ai/transcription-model`.                                    |
| `ai-gateway.v1.speech`      | Text-to-speech synthesis through `/v4/ai/speech-model` returning base64 audio and media type.       |
| `ai-gateway.v1.embed`       | Vector embeddings through `/v1/embeddings` with dimension and index validation.                     |

Next-SDK plugins can discover it using `aiGatewayV1Service` from
`bb-plugin-ai-gateway/service-contract` (`ctx.discover(aiGatewayV1Service, { by: "status" })`),
and classic plugins can call it with `bb.sdk.plugins.callRpc` against plugin ID
`ai-gateway`.

## Verification and development

Verify the live service through BB's built-in CLI commands:

```sh
bb settings ai-services show
bb settings ai-services test thread-title
bb settings ai-services test commit-message
bb voice transcribe /path/to/recording.wav
```

Run package checks from `bb-plugin-ai-gateway/`:

```sh
npm run typecheck
npm test
npm run build
../scripts/bb-plugin-smoke "$PWD"
bb plugin publish --check
```
