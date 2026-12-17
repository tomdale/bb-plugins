Route BB's background helper tasks through [Vercel AI Gateway](https://vercel.com/ai-gateway) so thread titles, branch names, commit messages, and composer voice transcripts use the models and billing account you already manage there.

## What you get

- One `ai-gateway` (**Vercel AI Gateway**) service in **Settings → AI services** covering **Thread titles**, **Commit messages**, and **Voice input**.
- Curated model pickers in **Settings → Installed plugins → Vercel AI Gateway** defaulting to `anthropic/claude-haiku-5.5` (with `reasoning_effort` set to `None`) for text completions and `openai/gpt-transcribe` for voice input.
- An **Other…** search dialog that loads every compatible language or HTTP transcription model from `https://ai-gateway.vercel.sh/v1/models`, including models enabled on your Gateway team.
- Automatic reuse of Pi's `vercel-ai-gateway` key on your primary machine, `AI_GATEWAY_API_KEY`, or an optional server-side **API key override** stored with mode `0600`, with an expandable **API key source** row in plugin settings showing which key is active and every checked source in order.
- A `bb ai-gateway` CLI (`status`, `models`, and `test`) for inspecting credential resolution, searching compatible models, and running a live connectivity check from the terminal.
- A discoverable `ai-gateway.v1` BB plugin service (`status`, `listModels`, `complete`, `transcribe`, `speech`, and `embed`) so other BB plugins can call Vercel AI Gateway through the same credentials and host fallback without duplicating auth logic.

## How it works

The plugin checks its server-side **API key override**, BB's optional global `AI_GATEWAY_API_KEY` accessor, and the BB server environment first. When none is set, `server.ts` delegates to `host.ts` on BB's primary machine, where `host.ts` reads `$PI_CODING_AGENT_DIR/auth.json` (default `~/.pi/agent/auth.json`) or host `AI_GATEWAY_API_KEY` and calls Vercel AI Gateway directly without sending the host key over RPC.

The plugin posts text completions to `https://ai-gateway.vercel.sh/v1/chat/completions` and posts voice recordings up to 20 MiB to `https://ai-gateway.vercel.sh/v4/ai/transcription-model`, stripping MIME codec parameters and forwarding BB's vocabulary hint to `openai/*` models.

Inspect or test the plugin from the CLI with `bb ai-gateway status`, `bb ai-gateway models`, and `bb ai-gateway test`, or test BB's AI service routing with `bb settings ai-services show`, `bb settings ai-services set <task> ai-gateway`, `bb settings ai-services test thread-title`, `bb settings ai-services test commit-message`, and `bb voice transcribe <file>`.

## Requirements

A Vercel AI Gateway API key with usage billing enabled (from Pi's `vercel-ai-gateway` login, `AI_GATEWAY_API_KEY`, or the plugin's **API key override**). When this service handles a task, the plugin sends opening thread prompts, diff excerpts, and voice recordings to `https://ai-gateway.vercel.sh`, and Vercel bills that usage to your AI Gateway account.
