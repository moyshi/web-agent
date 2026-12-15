/** Client-safe names for the connection settings (see src/agent/connection.ts). */

import type { ConnectionKey, ConnectionSource } from "@/agent/connection";

export const CONNECTION_FIELD_INFO: Record<ConnectionKey, { label: string; hint: string; placeholder: string }> = {
  ANTHROPIC_API_KEY: {
    label: "API key",
    hint: "An Anthropic API key (console.anthropic.com).",
    placeholder: "sk-ant-api03-…",
  },
  ANTHROPIC_AUTH_TOKEN: {
    label: "Gateway token",
    hint: "A bearer token for an API gateway, e.g. OpenRouter (use with a base URL).",
    placeholder: "sk-or-v1-…",
  },
  ANTHROPIC_BASE_URL: {
    label: "Base URL",
    hint: "The API endpoint, for a gateway or proxy. Empty = Anthropic's API.",
    placeholder: "https://openrouter.ai/api",
  },
};

/** Shown on the Project level (GET /api/settings `levels.project.warning`). */
export const PROJECT_SHARED_WARNING =
  ".claude/settings.json is usually committed to git: anything saved here is shared with everyone on the project. " +
  "Put API keys and tokens in Local (settings.local.json) instead.";

/**
 * The Settings page URL, with the page to go back to (`from`, a session
 * page only: anything else goes back to the start screen). Opened from a
 * session, Settings shows that session's project; otherwise the start
 * screen's folder.
 */
export function settingsHref(from = typeof window === "undefined" ? "" : window.location.pathname): string {
  return isBackPath(from) ? `/settings?${new URLSearchParams({ from }).toString()}` : "/settings";
}

/** The session id of a session page path (`/session/<id>`). */
export function sessionIdOfPath(path: string | null | undefined): string | undefined {
  return isBackPath(path) ? path.slice("/session/".length) : undefined;
}

/** "web-agent" from "C:\\code\\web-agent" (last path part; the path itself when it has none). */
export function folderName(folder: string): string {
  return folder.split(/[\\/]/).filter(Boolean).at(-1) ?? folder;
}

/** Short level names, as Claude Code's scopes. */
export const LEVEL_LABELS = { user: "User", project: "Project", local: "Local" } as const;

/** Where Settings' Back may go: a session page (never an outside URL). */
export function isBackPath(path: string | null | undefined): path is string {
  return typeof path === "string" && /^\/session\/[\w-]+$/.test(path);
}

export const SOURCE_LABELS: Record<ConnectionSource, string> = {
  "settings:local": "Local",
  "settings:project": "Project",
  "settings:user": "User",
  env: "env var",
};

/**
 * A source's badge text: the level, plus the project for project / local
 * ("Project · web-agent"). The full path goes in the hover title.
 */
export function sourceLabel(value: { source: ConnectionSource; folder?: string }): string {
  const base = SOURCE_LABELS[value.source];
  return value.folder && (value.source === "settings:project" || value.source === "settings:local")
    ? `${base} · ${folderName(value.folder)}`
    : base;
}
