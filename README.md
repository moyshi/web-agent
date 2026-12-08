<p align="center">
  <img src="docs/images/banner.svg" alt="web-agent: a live canvas for Claude agents. It works in your folder and draws its answers." width="100%">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@moyshi/web-agent"><img alt="npm version" src="https://img.shields.io/npm/v/@moyshi/web-agent?style=flat-square&color=2f5bff&label=npm"></a>
  <a href="#-license"><img alt="License: FSL-1.1-MIT" src="https://img.shields.io/badge/license-FSL--1.1--MIT-1fbf86?style=flat-square"></a>
  <img alt="Node 20 or newer" src="https://img.shields.io/badge/node-%E2%89%A520-2f5bff?style=flat-square&logo=node.js&logoColor=white">
  <img alt="Windows, macOS, Linux" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-3a4260?style=flat-square">
  <a href="https://code.claude.com/docs/en/agent-sdk/overview"><img alt="Built on the Claude Agent SDK" src="https://img.shields.io/badge/built%20on-Claude%20Agent%20SDK-d97757?style=flat-square"></a>
</p>

<p align="center">
  <b>A live canvas web UI for agents built on the <a href="https://code.claude.com/docs/en/agent-sdk/overview">Claude Agent SDK</a>.</b><br>
  The agent works in your folder and draws its answers, questions and results on a canvas in your browser.
</p>

<p align="center">
  <a href="#-quick-start">Quick start</a> ·
  <a href="#-more-demos">Demos</a> ·
  <a href="#-features">Features</a> ·
  <a href="#-using-a-proxy-or-gateway">Gateways</a> ·
  <a href="#-models">Models</a> ·
  <a href="#-license">License</a>
</p>

<br>

<p align="center">
  <img src="docs/videos/demo-1-sales-report.gif" alt="Demo: web-agent turns two sales CSV files into a live report. A terminal box streams a validation script, a sub-agent box writes the key takeaways, and the report with charts builds around them." width="100%">
  <br>
  <sub><i>"Compare sales-2025.csv and sales-2026.csv and draw me a sales report": one prompt, a real run (sped up where the agent works).</i></sub>
</p>

## ✨ How it works

<p align="center">
  <img src="docs/images/how-it-works.svg" alt="Your folder → Claude agent → live canvas in your browser; you click or reply, and the agent continues" width="100%">
</p>

Instead of a chat log, the agent **renders a page**: answers, charts, plans, forms with buttons. When you click a button or type a reply, the agent gets it as its next message and draws the next screen.

## 🎬 More demos

**Design a feature together, then build it.** The agent puts design options on the canvas with its recommendation. You answer on the page, and it builds the feature with tests.

<p align="center">
  <img src="docs/videos/demo-2-design-then-build.gif" alt="Demo: asked for discount codes, the agent shows three design options as cards with one recommended. The reply 'go with your recommendation and build it' is typed on the canvas, and the agent builds it: 19 of 19 tests pass." width="100%">
</p>

**Find and fix a bug.** The tests run live in a terminal box on the canvas. The agent finds the cause and shows the fix.

<p align="center">
  <img src="docs/videos/demo-3-fix-a-bug.gif" alt="Demo: the checkout tests run live and one fails. The agent finds that free shipping was checked after tax, fixes it, and shows the before and after code and 6 of 6 tests passing." width="100%">
</p>

## 🚀 Quick start

> [!NOTE]
> web-agent works with an **Anthropic API key** (or a gateway such as [OpenRouter](#-using-a-proxy-or-gateway), or Amazon Bedrock / Google Vertex AI / Microsoft Foundry). It does not use a Claude subscription: Anthropic does not allow third-party apps built on the Agent SDK to offer claude.ai login ([Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)). If you are logged in to Claude Code and have no key, web-agent refuses to start rather than run on your subscription.

**1. Get an API key** at [console.anthropic.com](https://console.anthropic.com) (API usage is billed to that account).

**2. Set it in your terminal:**

<table>
<tr><th>macOS / Linux</th><th>Windows PowerShell</th><th>Windows cmd</th></tr>
<tr>
<td>

```sh
export ANTHROPIC_API_KEY=sk-ant-...
```

</td>
<td>

```powershell
$env:ANTHROPIC_API_KEY = "sk-ant-..."
```

</td>
<td>

```bat
set ANTHROPIC_API_KEY=sk-ant-...
```

</td>
</tr>
</table>

**3. Run it in the folder you want to work in:**

```sh
npx @moyshi/web-agent
```

Or install it once with `npm i -g @moyshi/web-agent`, then run `web-agent` in any folder.

On first start a short tour shows the canvas and the two side panels. Any time after that, ask the agent how web-agent works: it answers on the canvas. Found a bug or missing a feature? **Help → Report a problem or idea** and the agent helps you write a GitHub issue.

| | |
|---|---|
| 🌐 **Opens** | `http://web-agent.localhost` [through portless](#-nicer-address-with-portless) (Node 24+), else `http://127.0.0.1:3000` (or the next free port) |
| 🔧 **Flags** | `--port <n>` forces a port · `--no-open` skips opening the browser · `--portless` / `--no-portless` always / never use portless |
| ☝️ **One at a time** | a second `web-agent` (from any folder) stops and tells you where the running one is: `already running at http://127.0.0.1:3000 (folder …)` |
| ☁️ **Cloud providers** | instead of a key, set Claude Code's usual env vars (e.g. `CLAUDE_CODE_USE_BEDROCK=1` + AWS credentials) |
| 💻 **Requires** | Node 20 or newer · Windows, macOS, Linux |

### 🔗 Nicer address with portless

Included. web-agent ships [portless](https://github.com/vercel-labs/portless) (by Vercel, Apache-2.0) as a dependency and opens `http://web-agent.localhost` instead of a port number. Nothing to install globally; a global portless is only used if the bundled copy is missing.

portless needs Node 24 or newer. On older Node, or if portless fails to start, web-agent says why in one line and uses `http://127.0.0.1:3000` instead. `--no-portless` skips it; `--portless` insists on it (an error if it cannot run).

It never asks for `sudo`. Plain HTTP wants port 80:

| | |
|---|---|
| Windows | port 80 → `http://web-agent.localhost` |
| macOS | portless's unprivileged mode (port 80 without root, loopback only) → `http://web-agent.localhost` |
| Linux | unprivileged mode when `net.ipv4.ip_unprivileged_port_start` allows port 80, else port 1355 → `http://web-agent.localhost:1355` |

Your own `PORTLESS_PORT` / `PORTLESS_UNPRIVILEGED` win. The portless proxy keeps running in the background after web-agent stops; `npx portless proxy stop` (in the install folder) or a global `portless proxy stop` stops it.

## 🎨 Features

<table>
<tr>
<td width="50%" valign="top">

### 🖼️ A canvas, not a chat
The agent answers with a real page (React + a shadcn/ui kit, Tailwind, charts, icons), full-window in your browser. Click its buttons, fill its forms, or reply in your own words.

</td>
<td width="50%" valign="top">

### 🧭 Activity panel
Every turn's thinking, tool calls and results, one tab per agent, with a message box per agent and <b>Stop all</b>.

</td>
</tr>
<tr>
<td valign="top">

### ✅ Live task list
Long jobs show their checklist on the canvas and tick off steps as the agent works.

</td>
<td valign="top">

### 🧩 Sub-agents in boxes
The agent can split work over sub-agents, each drawing its own live canvas inside a box on the page.

</td>
</tr>
<tr>
<td valign="top">

### 🌙 Themes
Pick a canvas theme per session (built-in Midnight and more), or drop your own into a folder.

</td>
<td valign="top">

### 🔐 Claude Code under the hood
Same tools, permissions, models (`/model` list), `CLAUDE.md` and settings as Claude Code. Your sessions are Claude Code transcripts.

</td>
</tr>
<tr>
<td valign="top">

### 🖥️ Live terminal output
Builds, tests and dev servers stream their output into a terminal box on the canvas while they run, and you can stop them from there.

</td>
<td valign="top">

### 📎 File attachments
Attach files to any reply: click the paperclip, or paste or drop them. They are saved in your project folder and the agent reads them from there.

</td>
</tr>
</table>

<table>
<tr>
<td width="50%" align="center">
  <img src="docs/images/screenshot-activity.png" alt="The Activity panel next to the canvas: the prompt, the agent's thoughts and tool calls, and its summary" width="100%">
  <br><sub><b>Activity panel</b>: what the agent thought and did, next to what it drew.</sub>
</td>
<td width="50%" align="center">
  <img src="docs/images/screenshot-fullscreen.png" alt="The same sales report with both side panels closed: the canvas fills the whole window" width="100%">
  <br><sub><b>Full screen</b>: close both side panels and the canvas fills the window.</sub>
</td>
</tr>
</table>

<table>
<tr>
<td width="50%" align="center">
  <img src="docs/images/screenshot-start.png" alt="The start screen: describe a task or pick a starter, with the session list, model picker and theme in the header" width="100%">
  <br><sub><b>Start</b>: describe a task, pick a model and a theme.</sub>
</td>
<td width="50%" align="center">
  <img src="docs/images/screenshot-approval.png" alt="A permission request on the page: the agent asks to run a PowerShell command, with Deny, Allow once and Always allow" width="100%">
  <br><sub><b>Approvals</b>: tool calls ask on the page, like in Claude Code.</sub>
</td>
</tr>
</table>

## 🔌 Using a proxy or gateway

<sub>OpenRouter, a company gateway, …</sub>

web-agent runs Claude Code, so it uses Claude Code's own env vars for gateways: `ANTHROPIC_BASE_URL` plus a key (`ANTHROPIC_API_KEY`, sent as `x-api-key`) or a bearer token (`ANTHROPIC_AUTH_TOKEN`). Requests then go to that gateway only, and **the gateway account that owns the key is billed**. A Claude subscription token (`sk-ant-oat…`) in `ANTHROPIC_AUTH_TOKEN` is refused like a subscription login.

<details>
<summary><b>macOS / Linux</b></summary>

```sh
export ANTHROPIC_BASE_URL=https://openrouter.ai/api
export ANTHROPIC_AUTH_TOKEN=sk-or-...          # or ANTHROPIC_API_KEY=sk-or-...
export ANTHROPIC_MODEL=anthropic/claude-sonnet-4.5   # optional: the model new sessions start with
npx @moyshi/web-agent
```

</details>

<details>
<summary><b>Windows PowerShell</b></summary>

```powershell
$env:ANTHROPIC_BASE_URL = "https://openrouter.ai/api"
$env:ANTHROPIC_AUTH_TOKEN = "sk-or-..."
$env:ANTHROPIC_MODEL = "anthropic/claude-sonnet-4.5"
npx @moyshi/web-agent
```

</details>

<details>
<summary><b>Windows cmd</b></summary>

```bat
set ANTHROPIC_BASE_URL=https://openrouter.ai/api
set ANTHROPIC_AUTH_TOKEN=sk-or-...
set ANTHROPIC_MODEL=anthropic/claude-sonnet-4.5
npx @moyshi/web-agent
```

</details>

## 🤖 Models

The picker shows the same list as Claude Code's `/model`.

| Env var | What it does |
|---|---|
| `ANTHROPIC_MODEL` | Adds the gateway's model id as its own row, and new sessions start on it (it wins over the model you last picked, as in Claude Code). On OpenRouter use its ids, e.g. `anthropic/claude-sonnet-4.5`. |
| `ANTHROPIC_DEFAULT_OPUS_MODEL`<br>`ANTHROPIC_DEFAULT_SONNET_MODEL`<br>`ANTHROPIC_DEFAULT_HAIKU_MODEL` | Point the picker's Opus / Sonnet / Haiku rows at gateway ids. |
| `CLAUDE_CODE_MAX_OUTPUT_TOKENS` | Lowers the maximum output per request, e.g. `4096`. |

> [!TIP]
> - Non-Claude models run (tools included), but smaller ones follow web-agent's canvas instructions less reliably (e.g. writing the canvas file to the wrong folder, which then asks for permission).
> - OpenRouter also accepts the picker's built-in Claude rows unchanged (e.g. Haiku → `anthropic/claude-haiku-5.5`).
> - A key with a small credit limit: OpenRouter refuses a request whose maximum output would exceed the credit left (`402`). `CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096` lowers that maximum.

## 📁 Where web-agent keeps its state

| What | Where |
|---|---|
| App state (sessions list, permissions, the running instance in `instances/`) | `~/.claude/web-agent/` |
| Canvas files | each project's `.claude/web-agent/canvas/` |
| Attached files | each project's `.claude/web-agent/uploads/` |

Sessions from older versions (stored in each project's `.claude/web-agent/sessions/`) are copied into `~/.claude/web-agent/sessions/` automatically the first time their folder is seen; the old files are left in place.

## 📦 Third-party software

web-agent runs Anthropic's [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) and Claude Code; their use is governed by Anthropic's terms ([Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)).

The open-source code and fonts bundled into web-agent's own files (React, Radix UI, lucide, Recharts, shadcn/ui components, Inter and JetBrains Mono, and more) are listed with their licenses in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## 📜 License

[FSL-1.1-MIT](LICENSE) (Functional Source License) © 2026 moyshi

Free to use, change and share for any purpose except a competing commercial product or service built from it (a paid version, a hosted service offering the same thing). Each version becomes MIT two years after it is released. See [fsl.software](https://fsl.software).

Why not MIT right away? So no one can take it and sell it as their own hosted service while it is new. The code is public, and every version still ends up fully open source.

---

<p align="center">
  <sub>web-agent is an independent project, not affiliated with or endorsed by Anthropic.</sub>
</p>
