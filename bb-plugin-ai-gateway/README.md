# Vercel AI Gateway

This plugin registers Vercel AI Gateway as a BB AI service for thread titles
(branch names follow the title), commit messages, and voice input.

## Install

```sh
cd bb-plugin-ai-gateway
npm ci
npm run build
bb plugin install "$PWD" --yes
```

After installation, open **Settings → AI services** (or run
`bb settings ai-services show`) to pick **Vercel AI Gateway** for thread titles,
commit messages, and voice input. Under **Automatic**, BB ranks `bb cloud`
first, then other ready services alphabetically by plugin ID (`ai-gateway` sorts
ahead of `provider-codex`).

## Credentials

The plugin checks credential sources in order:

1. **API key override** in **Settings → Installed plugins → Vercel AI Gateway**
   (stored as a server-side secret with mode `0600`).
2. BB's global `AI_GATEWAY_API_KEY` accessor when the running BB build provides
   `bb.experimental_resolveAiGatewayApiKey`.
3. `AI_GATEWAY_API_KEY` in the BB server process environment.
4. On BB's primary machine (through the plugin's `host.ts` worker): Pi's
   `vercel-ai-gateway` entry in `$PI_CODING_AGENT_DIR/auth.json` (default
   `~/.pi/agent/auth.json`), then `AI_GATEWAY_API_KEY` in the host environment.

For host credentials, `host.ts` calls Vercel AI Gateway directly from the
primary machine (`https://ai-gateway.vercel.sh/v1/chat/completions` for text,
`https://ai-gateway.vercel.sh/v4/ai/transcription-model` for voice, and
`https://ai-gateway.vercel.sh/v1/models` for the model picker) and returns the
results to `server.ts`.

## Settings

Configure the plugin in **Settings → Installed plugins → Vercel AI Gateway**:

- **API key override**: optional server-side Vercel AI Gateway API key.
- **Text completions**: curated picker for thread titles and commit messages
  (default `anthropic/claude-haiku-5.5`), plus **Other…** to search and choose
  any compatible Vercel AI Gateway language model.
- **Reasoning effort**: optional `reasoning_effort` for text completions
  (default `None`; options are `Provider default`, `None`, `Minimal`, or `Low`).
  With `Provider default`, `gateway.ts` omits `reasoning_effort` from the
  request body.
- **Voice input**: curated picker for audio transcription (default
  `openai/gpt-transcribe`), plus **Other…** to search and choose any compatible
  Vercel AI Gateway transcription model.

Voice transcription accepts recordings up to 20 MiB and passes BB's vocabulary
hint as `providerOptions.openai.prompt` when the transcription model starts with
`openai/`.

## Verification

Run BB's built-in AI service checks after installing:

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
```
