# How web-agent works

web-agent is a web UI for a Claude agent (Claude Code, through the Claude Agent SDK). The agent
works in a folder on your computer and, instead of writing a chat log, draws its answers,
questions and results on a **canvas** in your browser. This guide answers "how do I…"
questions about the app itself. One section per feature.

Screen layout of a session page:

- **Header** (top): Sessions toggle, working folder, status pill, model + effort picker, Theme,
  New, Fork, Context, Permissions, Activity toggle.
- **Sessions** sidebar (left), **canvas** (middle), **Activity** panel (right).

## Canvas

- The canvas is the agent's screen: everything meant for you (answers, questions, results,
  errors, "done") is drawn there as a real page (React + a shadcn/ui kit, Tailwind, charts,
  icons), full-window.
- The agent writes the page as a file (`main.tsx` or `main.html`) in
  `<your folder>/.claude/web-agent/canvas/<session>/main/`. Each save reloads the canvas live.
- Changes that should survive a reload are kept in `state.json` next to the page.
- Only one browser tab shows a session live at a time. Another tab shows
  "Open in another page" with a **Move here** button to take it over.

## Replying on the canvas

- Click the canvas's buttons, fill its forms, or type in its reply field: your click or text
  is the agent's next message. There is no separate chat box for the main agent; the canvas is
  the conversation.
- After you click, the button shows a spinner with a short "what happens next" text and the
  page cannot send again (fields read-only) until the agent saves its next screen. Links, tabs
  and other buttons that don't send keep working; a second send shows a short "still working" hint.
- Text you send floats briefly as a bubble above the box it came from, and leaves the field.
  If the agent ends without a new screen, the text comes back into the field.
- In canvas text fields, **Enter** sends and **Shift+Enter** adds a new line.
- You can also message any agent from the Activity panel's message box (see Activity panel).

## Attachments

- Reply fields on the canvas usually have a paperclip (**Attach files**) button. Click it, or
  drop / paste files onto the form, to send files with your reply. Remove a file with its chip's
  ✕ before sending.
- The Activity panel's message box has the same paperclip.
- Files are saved by the app; the agent receives their absolute paths (an "Attached:" list)
  and opens them itself.

## Activity panel

- The right-hand panel shows what the agents do: your messages, the agent's thinking, tool
  calls and results, and its replies. Consecutive thinking and tool calls are grouped into one
  expandable row; failed steps are marked red.
- **Tabs**: one per agent (Main, each sub-agent box) plus an all-agents tab.
- **Message box** at the bottom of an agent's tab: send that agent a message (with
  attachments) even while it works. **■** next to Send stops that agent only.
- **Stop all** (top of the panel): stops the main agent, every sub-agent and every background
  task. The session stays resumable: send a new message to continue.
- **Background** strip: running background tasks (sub-agents, shell commands, monitors) with
  their elapsed time and a ■ to stop each one.
- **Auto open** button: when on, sending a message to the main agent opens the panel, and it
  closes when the agent finishes. It applies to all sessions. Toggling the panel by hand wins.
- Show / hide: the panel toggle at the header's far right, or **Ctrl+Alt+B**. The open / closed
  choice is remembered per session and used for new sessions.
- **Resize**: drag the panel's inner edge; double-click the edge to reset the width. The width
  is remembered.
- When the panel is hidden, a floating pill opens it again.

## Sub-agent boxes

- The main agent can split work over sub-agents. Each one can draw its own live canvas inside a
  **box** on the main canvas, so you watch several agents work at once.
- Clicking or typing inside a box talks to that sub-agent, not the main agent.
- Each box agent has its own tab in the Activity panel, with its own message box and ■ Stop.
- A box agent stays alive between turns until it is stopped (■, Stop all) or replaced.

## Terminal boxes

- Long commands the agent runs in the background (builds, tests, dev servers, installs) can be
  shown live on the canvas in a **terminal box**: real terminal output with colours and progress
  bars.
- The agent designs the frame around it (title, status, a Stop button). The full output stays
  after the command ends. Background commands also appear in the Activity panel's Background
  strip, each with its own ■.

## Live task list

- For longer jobs the agent keeps a checklist (its task list) and shows it on the canvas. Steps
  tick off live as the agent works: done = check, current = spinner, next = circle, sometimes
  with a short result line under a finished step.
- You don't need to do anything; it updates without reloading the page.

## Sessions

- **Sessions** sidebar (left; toggle in the header's far left or **Ctrl+B**): past sessions
  grouped by folder, newest first, with a status dot for sessions that are working or waiting for
  you. Type in **Filter sessions…** to search titles.
- Click a session to open it; its canvas and Activity history come back. If the current
  session is still working, you are asked to confirm leaving (it keeps working in the
  background).
- **New session**: the **New** button in the header (same folder), or the **+** next to a
  folder in the sidebar. **New folder…** at the bottom of the sidebar starts one in another
  folder.
- Session **⋯** menu: **Rename**, **Fork**. The header's **Fork** button copies the current
  session into a new one that continues from here.
- Sessions are regular Claude Code transcripts. The app's own state lives in
  `~/.claude/web-agent/`.
- Opening the app starts a session in the folder it was launched from, with your remembered
  model.

## Working folder

- The agent works in one folder per session (shown in the header; click it to open that folder
  in your file explorer).
- web-agent starts in the folder where you ran `web-agent` / `npx @moyshi/web-agent`.
- To work in another folder: **New folder…** at the bottom of the Sessions sidebar opens your
  system's folder picker and starts a new session there. The last folder is remembered.

## Model and effort

- The model picker (start screen and header) shows the same list as Claude Code's `/model`.
  Each model lists its effort levels as chips: click a chip to pick model + effort, or the model
  name for automatic effort.
- The choice is remembered for new sessions (in `~/.claude/settings.json`, like Claude Code).
  A model set in the project's settings files (Settings, Project or Local level) wins over it,
  and the env var `ANTHROPIC_MODEL` over all of them.
- You can change the model in the middle of a session; the next message uses it.
- **+ Add model** at the bottom of the picker adds a model id the list lacks (e.g. a gateway's
  `z-ai/glm-5.3`) and selects it. Added ids are listed (and removed) in Settings.

## Settings

- The **Settings** button (gear) in the header opens the Settings page (also linked from the
  start screen and the "No API key found" screen). Changes apply to new turns and new sessions
  without a restart.
- Settings come in three **levels**, Claude Code's own scopes, each one a settings.json file. A
  switcher at the top picks one:
  - **User**: `~/.claude/settings.json`, for you in every project. It also holds web-agent's
    own app-wide settings (custom models, theme, Activity Auto open).
  - **Project**: `<project>/.claude/settings.json`, shared with everyone on the project. It
    is usually committed to git, so the page warns you to keep API keys out of it (use Local).
  - **Local**: `<project>/.claude/settings.local.json`, only you in that project (keep it out
    of git). Local beats Project, Project beats User.
- **Which project**: the current one, shown by name and full path (it cannot be changed on
  this page). Opened from a session, it is that session's folder; from the start screen, the
  start screen's folder.
- A session reads the Project and Local files of **its own folder**, as Claude Code does: two
  sessions in two folders can use two different keys. The API key check and the model list
  are per folder too.
- Each level has:
  - **Connection**: API key (`ANTHROPIC_API_KEY`), gateway token (`ANTHROPIC_AUTH_TOKEN`, e.g.
    OpenRouter) and base URL (`ANTHROPIC_BASE_URL`), saved in that level's settings.json `env`
    block (Claude Code's own format; the rest of the file is kept). Keys are shown masked,
    never in full. A field can be replaced or cleared. **Test connection** re-runs the API key
    check for the current project.
  - **Model and permissions**: the model + effort and the default permission mode in that
    level's file. New sessions start with the highest level's model (Local, then Project, then
    User); the env var `ANTHROPIC_MODEL` beats them all.
  - **settings.json editor**: edits that level's file. It saves only a valid JSON object,
    refuses when the file changed on disk since it was loaded (Reload first), and never
    replaces a broken file unless you fix it here (the fields above stay read-only until then).
    A missing file (and its `.claude` folder) is created on the first Save only.
- Which connection value wins, highest first (Claude Code's own order): an `env` entry in
  Local, then Project, then User settings.json, then a real environment variable. Each field
  has a badge with the level in use (e.g. "in use: Project · web-agent"; hover for the file)
  and lists the values the other levels hold.
- On the User level only: **Custom models** (model ids added to the picker) and **App** (the
  theme new sessions start with and the Activity panel's Auto open). These are kept by
  web-agent (`~/.claude/web-agent/prefs.json`), not in settings.json.
- When no API key is found, the session page shows the API key, base URL and gateway token
  fields right there: **Save & check** saves them to the User level and checks again.

## Context

- The **Context** button in the header opens a drawer with the main agent's context window
  usage (like Claude Code's `/context`): total, by category, memory files (CLAUDE.md…) and MCP
  tools.
- It opens with a quick estimate (about a second). **Exact** asks for exact per-category token
  counts, which can take up to a minute. The refresh button re-estimates.

## Permissions and approvals

- web-agent uses Claude Code's permissions: the same rules and settings files.
- When a tool call needs permission, an approval card appears on the page: **Deny** (with an
  optional reason sent to the agent), **Allow once** or **Always allow**.
- The **Permissions** button in the header opens a drawer: the **Permission mode** (Claude
  Code's default = your settings' `defaultMode`; default = ask before tools that need
  permission; acceptEdits; plan; auto = a classifier approves safe actions; bypassPermissions =
  everything except explicit Deny runs without asking) and per-tool rules (Allow / Ask / Deny), saved
  either as the **Global default** or for **This session only** (resets on server restart).
- The Permissions button shows the mode in effect as its label (Ask = default, Edits, Plan,
  Auto, Bypass); in a narrow window only its shield icon, with the mode in its tooltip.

## Themes

- The **Theme** menu in the header picks the session's canvas theme (built-in: Classic,
  Studio, Midnight). It colours the slides and the app chrome.
- A theme can be changed until your first message; after that it is fixed for that session
  (start a new session to use another).
- Your own themes: a folder with a `THEME.md` in `~/.claude/web-agent/themes/<name>/` (all
  projects) or `<project>/.claude/web-agent/themes/<name>/` (one project). They appear in the
  menu without a restart.
- If a theme hides the controls, open the app with `?theme=classic` in the URL.

## Starting web-agent

- Run `npx @moyshi/web-agent` (or `web-agent` after `npm i -g @moyshi/web-agent`) in the folder
  to work in. It needs an Anthropic API key (`ANTHROPIC_API_KEY`), a gateway
  (`ANTHROPIC_BASE_URL` + key), or a cloud provider's Claude Code env vars. The key and gateway
  can also be entered in the app (see Settings).
- Address: `http://web-agent.localhost` through portless (included, needs Node 24+). When
  portless cannot run it says why and uses `http://127.0.0.1:3000` (or the next free port).
- Flags: `--port <n>` (the port; under portless the internal one), `--no-open` (don't open the
  browser), `--portless` (insist on portless), `--no-portless` (never), `-v` / `--version`,
  `-h` / `--help`.
- Only one web-agent runs at a time: a second one tells you where the running one is.
- From a source checkout: `npm run app` with the same flags (in PowerShell quote the `--`:
  `npm run app '--' --port 3100 --no-open`).

## First-run tour

- The first time a session opens after the login check (once per install), a short tour
  points out the canvas, then the left panel (Sessions) and the right panel (Activity), each
  with an **Open it** button that opens the panel. **Skip** (or Esc) ends it; it
  does not come back by itself after it was finished or skipped.
- Replay it any time with **Replay tour** in the header's **Help** menu (the ? button).
- **Ask how it works** (the tour's last step, and the Help menu) sends your question to the
  agent as a normal message; the agent answers on the canvas using this guide.
- On the welcome screen, **Show me what you can do** asks the agent for a short live demo of
  web-agent on the canvas.

## Bugs and feature requests

web-agent's public repo: https://github.com/moyshi/web-agent (issues:
https://github.com/moyshi/web-agent/issues). The header's **Help** menu has
**web-agent on GitHub** (opens the repo) and **Report a problem or idea** (asks the agent to
help you write an issue).

For the agent, when a question is about web-agent itself:

- **A feature this guide does not describe**: say plainly that web-agent does not have it (yet).
  Do not invent a button, setting or workaround that is not in this guide. If there is a real
  workaround with existing features, give it.
- **Something that behaves differently from this guide, an error, or a crash**: say it looks like
  a bug.
- In both cases, suggest opening an issue on GitHub, and offer to help write it clearly first.
  If the user wants that, work it out together on the canvas:
  - a short title;
  - for a bug: what happened, the steps to make it happen again, what was expected, what
    happened instead, any error text; for an idea: the problem it solves and how it should work;
  - the web-agent version (`version` in the nearest `package.json` above this guide's `docs/`
    folder), the OS and the browser.
  Show the draft in editable fields so the user can change it.
- Then give a link to a new issue with the title and text filled in:
  `https://github.com/moyshi/web-agent/issues/new?title=<URL-encoded title>&body=<URL-encoded body>`
  (keep the whole link under about 7000 characters; shorten logs). The user opens it, checks it
  and presses Submit on GitHub. Never post or submit the issue yourself.
- Leave out API keys, tokens, local file paths and private code; ask before including
  anything from the user's project.
