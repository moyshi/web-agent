/**
 * Where web-agent keeps its files.
 *
 * - App state (session sidecars, global permissions) lives in ONE place per
 *   user: `~/.claude/web-agent/` (`$CLAUDE_CONFIG_DIR/web-agent/` when set,
 *   like Claude Code's own files). `WEB_AGENT_STATE_DIR` overrides it (tests).
 * - Canvas dirs stay per project: `<project>/.claude/web-agent/canvas/`
 *   (see canvas-files.ts).
 * - The launch folder is the folder the `web-agent` command was run in. The
 *   CLI passes it as `WEB_AGENT_CWD` because the standalone Next server
 *   chdirs into its own package dir; `npm run dev` leaves it unset, so it is
 *   the repo root (process.cwd()), as before.
 */

import os from "os";
import path from "path";

/** An environment to read (process.env by default; plain objects in tests). */
export type Env = Record<string, string | undefined>;

export function claudeConfigDir(env: Env = process.env): string {
  return env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

/** `~/.claude/web-agent/` — the app's own state. */
export function appStateDir(env: Env = process.env): string {
  return env.WEB_AGENT_STATE_DIR || path.join(claudeConfigDir(env), "web-agent");
}

/** The folder the app was started from. */
export function launchDir(env: Env = process.env): string {
  return env.WEB_AGENT_CWD || process.cwd();
}
