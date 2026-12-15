# AI Gateway

AI Gateway registers Vercel AI Gateway as a BB AI service for thread titles
(branch names follow the title) and commit messages. It does not register a
voice transcription service, so voice input continues using whatever voice
service you have enabled.

## Install

```sh
cd bb-plugin-ai-gateway
npm ci
npm run build
bb plugin install "$PWD" --yes
```

After installation, open **Settings → AI services** (or run
`bb settings ai-services show`) to pick **Vercel AI Gateway** for thread titles
and commit messages. Under **Automatic**, BB ranks `bb cloud` first, then other
ready services alphabetically by plugin ID (`ai-gateway` sorts ahead of
`provider-codex`).

## Credentials

The plugin checks credential sources in order:

1. **API key override** in **Settings → Installed plugins → AI Gateway**
   (stored as a server-side secret with mode `0600`).
2. BB's global `AI_GATEWAY_API_KEY` accessor when the running BB build provides
   `bb.experimental_resolveAiGatewayApiKey`.
3. `AI_GATEWAY_API_KEY` in the BB server process environment.
4. On BB's primary machine (through the plugin's `host.ts` worker): Pi's
   `vercel-ai-gateway` entry in `$PI_CODING_AGENT_DIR/auth.json` (default
   `~/.pi/agent/auth.json`), then `AI_GATEWAY_API_KEY` in the host environment.

For host credentials, `host.ts` calls
`https://ai-gateway.vercel.sh/v1/chat/completions` directly from the primary
machine and returns the completion text to `server.ts`.

## Settings

Configure settings in **Settings → Installed plugins → AI Gateway** or with
`bb plugin config ai-gateway`:

| Setting           | Default                         | Description                                                                        |
| ----------------- | ------------------------------- | ---------------------------------------------------------------------------------- |
| `apiKey`          | unset                           | Optional server-side Vercel AI Gateway API key override                            |
| `model`           | `google/gemini-2.5-flash-lite`  | Gateway model ID (`provider/model`) for thread titles and commit messages          |
| `reasoningEffort` | `default`                       | Optional `reasoning_effort` value (`default`, `none`, `minimal`, or `low`)         |

Choosing `default` for `reasoningEffort` omits `reasoning_effort` from the
request body so each model uses its provider default.

## Verification

Run BB's built-in AI service checks after installing:

```sh
bb settings ai-services show
bb settings ai-services test thread-title
bb settings ai-services test commit-message
```

Run package checks from `bb-plugin-ai-gateway/`:

```sh
npm run typecheck
npm test
npm run build
../scripts/bb-plugin-smoke "$PWD"
```
