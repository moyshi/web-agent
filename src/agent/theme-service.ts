/**
 * Theme use cases behind the routes: which theme a new session gets, the
 * picker list, and picking a session theme (before the first message only).
 * One theme per session colours both the slides and the app chrome (header,
 * sessions bar, activity panel) while that session is open.
 */

import {
  DEFAULT_THEME_ID,
  defaultThemeRoots,
  listThemes,
  resolveTheme,
  sessionThemeOrClassic,
  snapshotTheme,
  type SessionThemeSnapshot,
  type ThemeAppMode,
  type ThemeRoots,
  type ThemeSource,
} from "./themes";
import { getSessionThemePref, setSessionThemePref } from "./app-prefs";
import type { SessionInfo, SessionStore } from "./session-store";

export interface ThemeSummary {
  id: string;
  name: string;
  description: string;
  source: ThemeSource;
  app: ThemeAppMode;
  dir: string;
  /** Set when the folder is broken: listed with its error, not pickable. */
  error?: string;
}

export function summarizeThemes(roots: ThemeRoots): ThemeSummary[] {
  return listThemes(roots).map((e) =>
    e.ok
      ? { id: e.id, name: e.name, description: e.description, source: e.source, app: e.app, dir: e.dir }
      : { id: e.id, name: e.id, description: "", source: e.source, app: "none", dir: e.dir, error: e.error }
  );
}

/**
 * The theme a new session starts with: the last picked one; when that one is
 * gone or broken, the default (Studio) — the header shows which one it got.
 */
export function themeForNewSession(workspacePath: string, roots = defaultThemeRoots(workspacePath)): SessionThemeSnapshot {
  const remembered = getSessionThemePref();
  if (remembered) {
    try {
      return snapshotTheme(resolveTheme(remembered, roots));
    } catch {
      // Remembered theme deleted/broken: start with the default instead.
    }
  }
  return snapshotTheme(resolveTheme(DEFAULT_THEME_ID, roots));
}

/** Picks a session's theme (throws once the session has started) and remembers it for new sessions. */
export function pickSessionTheme(sessions: SessionStore, sessionId: string, themeId: string): SessionInfo {
  const session = sessions.requireSession(sessionId);
  const theme = resolveTheme(themeId, defaultThemeRoots(session.workspacePath));
  const updated = sessions.setSessionTheme(sessionId, snapshotTheme(theme));
  setSessionThemePref(themeId);
  return updated;
}

/** What the header shows about a session's theme. */
export function sessionThemeState(session: SessionInfo): { id: string; name: string; locked: boolean } {
  const theme = sessionThemeOrClassic(session.theme);
  return { id: theme.id, name: theme.name, locked: session.started !== false };
}
