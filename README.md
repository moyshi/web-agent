# web-agent

A live canvas web UI for agents built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview): the agent works in your folder and draws its answers, questions and results on a canvas in your browser.

web-agent is an independent project, not affiliated with or endorsed by Anthropic.

## Getting started

web-agent works with an **Anthropic API key** (or a gateway such as OpenRouter, see below, or Amazon Bedrock / Google Vertex AI / Microsoft Foundry). It does not use a Claude subscription: Anthropic does not allow third-party apps built on the Agent SDK to offer claude.ai login ([Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)). If you are logged in to Claude Code and have no key, web-agent refuses to start rather than run on your subscription.

1. Get an API key at [console.anthropic.com](https://console.anthropic.com) (API usage is billed to that account).
2. Set it in your terminal:

   ```sh
   # macOS / Linux
   export ANTHROPIC_API_KEY=sk-ant-...
   ```
   ```powershell
   # Windows PowerShell
   $env:ANTHROPIC_API_KEY = "sk-ant-..."
   ```
   ```bat
   :: Windows cmd
   set ANTHROPIC_API_KEY=sk-ant-...
   ```
3. In the folder you want to work in:

   ```sh
   npx @moyshi/web-agent
   ```

   Or install it once with `npm i -g @moyshi/web-agent`, then run `web-agent` in any folder.

- Opens `http://127.0.0.1:3000` (or the next free port). `--port <n>` forces a port; `--no-open` skips opening the browser.
- Cloud providers instead of a key: set Claude Code's usual env vars (e.g. `CLAUDE_CODE_USE_BEDROCK=1` + AWS credentials).
- Node 20 or newer. Windows, macOS, Linux.

## Using a proxy or gateway (OpenRouter, company gateway)

web-agent runs Claude Code, so it uses Claude Code's own env vars for gateways: `ANTHROPIC_BASE_URL` plus a key (`ANTHROPIC_API_KEY`, sent as `x-api-key`) or a bearer token (`ANTHROPIC_AUTH_TOKEN`). Requests then go to that gateway only, and **the gateway account that owns the key is billed**. A Claude subscription token (`sk-ant-oat…`) in `ANTHROPIC_AUTH_TOKEN` is refused like a subscription login.

```sh
# macOS / Linux
export ANTHROPIC_BASE_URL=https://openrouter.ai/api
export ANTHROPIC_AUTH_TOKEN=sk-or-...          # or ANTHROPIC_API_KEY=sk-or-...
export ANTHROPIC_MODEL=anthropic/claude-sonnet-4.5   # optional: the model new sessions start with
npx @moyshi/web-agent
```
```powershell
# Windows PowerShell
$env:ANTHROPIC_BASE_URL = "https://openrouter.ai/api"
$env:ANTHROPIC_AUTH_TOKEN = "sk-or-..."
$env:ANTHROPIC_MODEL = "anthropic/claude-sonnet-4.5"
npx @moyshi/web-agent
```
```bat
:: Windows cmd
set ANTHROPIC_BASE_URL=https://openrouter.ai/api
set ANTHROPIC_AUTH_TOKEN=sk-or-...
set ANTHROPIC_MODEL=anthropic/claude-sonnet-4.5
npx @moyshi/web-agent
```

## Models

The picker shows the same list as Claude Code's `/model`.

- `ANTHROPIC_MODEL` adds the gateway's model id as its own row, and new sessions start on it (it wins over the model you last picked, as in Claude Code). On OpenRouter use its ids, e.g. `anthropic/claude-sonnet-4.5`.
- `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL` point the picker's Opus / Sonnet / Haiku rows at gateway ids.
- Non-Claude models run (tools included), but smaller ones follow web-agent's canvas instructions less reliably (e.g. writing the canvas file to the wrong folder, which then asks for permission).
- OpenRouter also accepts the picker's built-in Claude rows unchanged (e.g. Haiku → `anthropic/claude-haiku-5.5`).
- A key with a small credit limit: OpenRouter refuses a request whose maximum output would exceed the credit left (`402`). `CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096` lowers that maximum.

## Where web-agent keeps its state

- App state (sessions list, permissions) lives in `~/.claude/web-agent/`. Canvas files live in each project's `.claude/web-agent/canvas/`.
- Sessions from older versions (stored in each project's `.claude/web-agent/sessions/`) are copied into `~/.claude/web-agent/sessions/` automatically the first time their folder is seen; the old files are left in place.

## Third-party software

web-agent runs Anthropic's [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) and Claude Code; their use is governed by Anthropic's terms ([Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)).

The open-source code and fonts bundled into web-agent's own files (React, Radix UI, lucide, Recharts, shadcn/ui components, Inter and JetBrains Mono, and more) are listed with their licenses in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

[FSL-1.1-MIT](LICENSE) (Functional Source License) © 2026 moyshi

Free to use, change and share for any purpose except a competing commercial product or service built from it (a paid version, a hosted service offering the same thing). Each version becomes MIT two years after it is released. See [fsl.software](https://fsl.software).
