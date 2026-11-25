/**
 * Agent Layer: Session Store (ex-adapter session-controls) + sidecar persistence
 *
 * Session modes:
 * - Supports new, continue, resume, fork, and interrupt session modes.
 * - Claude Code remains authoritative; session state tracks native binding.
 *
 * Stable identity: a session's id is a UUID minted at creation and handed
 * to the SDK (`options.sessionId`) on its first turn, so URL = sidecar =
 * SDK transcript = canvas dir, and the id never changes. `started` records
 * whether the SDK transcript exists yet (first turn → sessionId, later →
 * resume).
 *
 * Sidecar persistence (part ③): one JSON file per session in the app
 * state dir (one place per user, whatever the project):
 *   ~/.claude/web-agent/sessions/<sessionId>.json
 * persisting workspacePath, model, effort, permissionMode,
 * createdAt/updatedAt, and status. Lazy-loaded on the first get/ensure
 * (a server restart never loses sessions the user reopens). Atomic write
 * via tmp+rename (same pattern as permission-store). Persisted status
 * settles to ready/interrupted on load — transient running/waiting states
 * are never restored. Permission overrides stay EPHEMERAL (locked): they
 * live in the PermissionStore's memory only and die with the process.
 */

import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { NotFoundError } from "@/shared/errors";
import type { NativeSessionStatus } from "@/protocol";
import { isEffortLevel, type EffortLevel } from "./claude-settings";
import { appStateDir, launchDir } from "./app-paths";
import { parseThemeSnapshot, type SessionThemeSnapshot } from "./themes";

export interface SessionInfo {
  sessionId: string;
  nativeSessionId: string;
  workspacePath: string;
  createdAt: string;
  updatedAt: string;
  status: NativeSessionStatus;
  /** A `supportedModels()` value; undefined = Claude Code's default model. */
  model?: string;
  permissionMode: string;
  /** SDK effort level; undefined = the model's default effort. */
  effort?: EffortLevel;
  isForkedFrom?: string;
  /**
   * The canvas theme, snapshot when picked (fixed once the session started).
   * Undefined = created before themes existed → Classic.
   */
  theme?: SessionThemeSnapshot;
  /**
   * Whether the SDK transcript exists: false for sessions minted here
   * (first turn starts it with `sessionId`), true once the SDK confirmed it
   * (system/init). Undefined = unknown (records for ids we did not mint,
   * e.g. SDK forks) → the runner tries `resume` first.
   */
  started?: boolean;
}

/** A fresh session id: a UUID, so the SDK can use it verbatim (`options.sessionId`). */
export function newSessionId(): string {
  return randomUUID();
}

/**
 * Sidecar migration for model ids from the retired hardcoded catalog:
 * `claude-opus-5-5-high` → `claude-opus-5-5` (effort was a fake suffix);
 * non-Claude ids (`z-ai/glm-5.3`, `gemini-…`, `gpt-oss-…`) → undefined
 * (Claude Code's default). Anything else is kept as is.
 */
export function migrateLegacyModel(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const id = raw.trim();
  if (id.includes("/") || /^(gemini|gpt-oss)/i.test(id)) return undefined;
  return /^claude-/.test(id) ? id.replace(/-(high|medium|low)$/, "") : id;
}

// ----------------------------------------------------------------- sidecar io

/** Directory holding every session sidecar: `~/.claude/web-agent/sessions/`. */
export function sessionsDir(): string {
  return path.join(appStateDir(), "sessions");
}

/** Sidecar file for a session inside a sidecar dir. */
export function sessionSidecarPath(sessionId: string, dir: string = sessionsDir()): string {
  return path.join(dir, `${sessionId}.json`);
}

/** Parses + settles a sidecar record; null when unreadable/corrupt. */
export function parseSessionSidecar(raw: string): SessionInfo | null {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (typeof obj.sessionId !== "string" || typeof obj.workspacePath !== "string") return null;
    const model = migrateLegacyModel(obj.model);
    const info: SessionInfo = {
      sessionId: obj.sessionId,
      nativeSessionId:
        typeof obj.nativeSessionId === "string" ? obj.nativeSessionId : `native-${obj.sessionId}`,
      workspacePath: obj.workspacePath,
      createdAt: typeof obj.createdAt === "string" ? obj.createdAt : new Date().toISOString(),
      updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : new Date().toISOString(),
      // Persisted status settles to ready/interrupted on load.
      status: obj.status === "interrupted" ? "interrupted" : "ready",
      ...(model ? { model } : {}),
      permissionMode: typeof obj.permissionMode === "string" ? obj.permissionMode : "prompt",
      // Pre-SDK-effort sidecars carried `thinkingEffort`, which never reached
      // the SDK — it is not migrated.
      ...(isEffortLevel(obj.effort) ? { effort: obj.effort } : {}),
      ...(typeof obj.isForkedFrom === "string" ? { isForkedFrom: obj.isForkedFrom } : {}),
      ...(typeof obj.started === "boolean" ? { started: obj.started } : {}),
    };
    const theme = parseThemeSnapshot(obj.theme);
    if (theme) info.theme = theme;
    return info;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------- store

export class SessionStore {
  private sessions = new Map<string, SessionInfo>();

  /** `dir` = where sidecars live (default `~/.claude/web-agent/sessions/`). */
  constructor(private readonly dir: string = sessionsDir()) {
    // Starts with no sessions until created or discovered from sidecars/disk
  }

  /** Where this store's sidecars live. */
  public get sidecarDir(): string {
    return this.dir;
  }

  /** Atomic sidecar write (tmp+rename, permission-store pattern). */
  public persistSession(info: SessionInfo): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const file = sessionSidecarPath(info.sessionId, this.dir);
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      const body = JSON.stringify(
        {
          sessionId: info.sessionId,
          nativeSessionId: info.nativeSessionId,
          workspacePath: info.workspacePath,
          createdAt: info.createdAt,
          updatedAt: info.updatedAt,
          status: info.status,
          ...(info.model ? { model: info.model } : {}),
          permissionMode: info.permissionMode,
          ...(info.effort ? { effort: info.effort } : {}),
          ...(info.isForkedFrom ? { isForkedFrom: info.isForkedFrom } : {}),
          ...(typeof info.started === "boolean" ? { started: info.started } : {}),
          ...(info.theme ? { theme: info.theme } : {}),
        },
        null,
        2
      );
      fs.writeFileSync(tmp, body, "utf8");
      fs.renameSync(tmp, file);
    } catch (err) {
      console.warn("[session-store] failed to persist session sidecar", err);
    }
  }

  /** The SDK confirmed the transcript exists (system/init) → later turns resume. */
  public markStarted(sessionId: string): void {
    const session = this.findSession(sessionId);
    if (!session || session.started === true) return;
    session.started = true;
    this.persistSession(session);
  }

  /** Drops a session's sidecar AND its in-memory record (DELETE /api/sessions/:id) — it becomes unknown. */
  public dropSidecar(sessionId: string): void {
    const session = this.findSession(sessionId);
    if (!session) return;
    this.sessions.delete(session.sessionId);
    try {
      fs.rmSync(sessionSidecarPath(session.sessionId, this.dir), { force: true });
    } catch (err) {
      console.warn("[session-store] failed to drop session sidecar", err);
    }
  }

  /**
   * Looks a session up WITHOUT ever fabricating one: memory first, then a
   * lazy sidecar load from the sidecar dir.
   */
  public findSession(sessionId: string): SessionInfo | undefined {
    const memory = this.sessions.get(sessionId);
    if (memory) return memory;

    let raw: string;
    try {
      raw = fs.readFileSync(sessionSidecarPath(sessionId, this.dir), "utf8");
    } catch {
      return undefined;
    }
    const info = parseSessionSidecar(raw);
    if (!info) return undefined;
    this.sessions.set(sessionId, info);
    return info;
  }

  /**
   * The web-agent record for a session (the sidebar's "started in
   * web-agent" check): memory first, then its sidecar in the sidecar dir.
   * Read-only — nothing is cached or made up.
   */
  public findRecord(sessionId: string): SessionInfo | undefined {
    const memory = this.sessions.get(sessionId);
    if (memory) return memory;
    let raw: string;
    try {
      raw = fs.readFileSync(sessionSidecarPath(sessionId, this.dir), "utf8");
    } catch {
      return undefined;
    }
    return parseSessionSidecar(raw) ?? undefined;
  }

  public createSession(params: {
    workspacePath: string;
    model?: string;
    permissionMode?: string;
    effort?: EffortLevel;
    theme?: SessionThemeSnapshot;
  }): SessionInfo {
    const sessionId = newSessionId();
    const nativeSessionId = `native-${sessionId}`;
    const now = new Date().toISOString();

    const info: SessionInfo = {
      sessionId,
      nativeSessionId,
      workspacePath: params.workspacePath || launchDir(),
      createdAt: now,
      updatedAt: now,
      status: "ready",
      ...(params.model ? { model: params.model } : {}),
      permissionMode: params.permissionMode || "prompt",
      ...(params.effort ? { effort: params.effort } : {}),
      ...(params.theme ? { theme: params.theme } : {}),
      started: false,
    };
    this.sessions.set(sessionId, info);
    this.persistSession(info);
    return info;
  }

  public resumeSession(sessionId: string): SessionInfo {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new NotFoundError(`Session ${sessionId} not found`);
    }
    session.updatedAt = new Date().toISOString();
    return session;
  }

  public forkSession(sourceSessionId: string): SessionInfo {
    const source = this.sessions.get(sourceSessionId);
    if (!source) {
      throw new NotFoundError(`Source session ${sourceSessionId} not found`);
    }

    const newId = newSessionId();
    const now = new Date().toISOString();

    const forked: SessionInfo = {
      sessionId: newId,
      nativeSessionId: `native-${newId}`,
      workspacePath: source.workspacePath,
      createdAt: now,
      updatedAt: now,
      status: "ready",
      ...(source.model ? { model: source.model } : {}),
      permissionMode: source.permissionMode,
      ...(source.effort ? { effort: source.effort } : {}),
      ...(source.theme ? { theme: source.theme } : {}),
      isForkedFrom: source.sessionId,
      started: false,
    };
    this.sessions.set(newId, forked);
    this.persistSession(forked);
    return forked;
  }

  /** Sets the session's model + effort (undefined = the default for each). */
  public setSessionModel(
    sessionId: string,
    pick: { model?: string; effort?: EffortLevel }
  ): SessionInfo {
    const session = this.requireSession(sessionId);
    if (pick.model) session.model = pick.model;
    else delete session.model;
    if (pick.effort) session.effort = pick.effort;
    else delete session.effort;
    session.updatedAt = new Date().toISOString();
    this.persistSession(session);
    return session;
  }

  /**
   * Sets the session's theme snapshot. Only before the first message: the
   * theme is part of the agents' system prompt, which is fixed for the session.
   */
  public setSessionTheme(sessionId: string, theme: SessionThemeSnapshot): SessionInfo {
    const session = this.requireSession(sessionId);
    if (session.started !== false) {
      throw new Error("The theme is fixed once the session has started. Start a new session to use another theme.");
    }
    session.theme = theme;
    session.updatedAt = new Date().toISOString();
    this.persistSession(session);
    return session;
  }

  /**
   * Raw storage of the main status. Only Engine.setStatus calls this (it
   * validates the transition first). The sidecar keeps just "interrupted
   * or not" (everything else settles to ready on load), so it is written
   * only when that changes.
   */
  public updateSessionStatus(sessionId: string, status: NativeSessionStatus): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new NotFoundError(`Session ${sessionId} not found`);
    const persistedChanged = (session.status === "interrupted") !== (status === "interrupted");
    session.status = status;
    session.updatedAt = new Date().toISOString();
    if (persistedChanged) this.persistSession(session);
  }

  /**
   * Re-registers a session loaded from persistent storage (server restart).
   * Existing in-memory sessions win; in-flight statuses are settled.
   */
  public restoreSession(info: SessionInfo): SessionInfo {
    const existing = this.sessions.get(info.sessionId);
    if (existing) return existing;
    const restored: SessionInfo = {
      ...info,
      status: info.status === "interrupted" ? "interrupted" : "ready",
    };
    this.sessions.set(restored.sessionId, restored);
    return restored;
  }

  public getSession(sessionId: string): SessionInfo | undefined {
    return this.sessions.get(sessionId);
  }

  public getByNativeSessionId(nativeSessionId: string): SessionInfo | undefined {
    for (const session of this.sessions.values()) {
      if (session.nativeSessionId === nativeSessionId) {
        return session;
      }
    }
    return undefined;
  }

  public listSessions(): SessionInfo[] {
    return Array.from(this.sessions.values()).sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    );
  }

  public getLatestOrCreateSession(workspacePath?: string): SessionInfo {
    const list = this.listSessions();
    if (list.length > 0) {
      return list[0];
    }
    return this.createSession({ workspacePath: workspacePath || launchDir() });
  }

  /**
   * The session record for an id, or NotFoundError("Unknown session …").
   * Every client-supplied id goes through this: records are NEVER made up
   * for ids nobody created (no `sess-default`, no on-the-fly URL ids).
   */
  public requireSession(sessionId: string): SessionInfo {
    const found = this.findSession(sessionId);
    if (!found) throw new NotFoundError(`Unknown session ${sessionId}`);
    return found;
  }

  /**
   * Registers a record under a KNOWN-REAL id: a session whose SDK
   * transcript exists (opened from the sessions list, or an SDK fork), or a
   * test fixture. Returns the existing record if there is one. Never call
   * it with an unchecked client-supplied id — use requireSession.
   */
  public registerSession(
    sessionId: string,
    params?: {
      workspacePath?: string;
      model?: string;
      permissionMode?: string;
      effort?: EffortLevel;
      started?: boolean;
      isForkedFrom?: string;
      theme?: SessionThemeSnapshot;
    }
  ): SessionInfo {
    // Lazy sidecar load first: a restarted server must find its sessions.
    // All sidecars live in the one central dir, so an existing record is
    // found here and never overwritten with a fresh one.
    const found = this.findSession(sessionId);
    if (found) return found;

    const nativeSessionId = sessionId.startsWith("native-") ? sessionId : `native-${sessionId}`;
    const now = new Date().toISOString();
    const session: SessionInfo = {
      sessionId,
      nativeSessionId,
      workspacePath: params?.workspacePath || launchDir(),
      createdAt: now,
      updatedAt: now,
      status: "ready",
      ...(params?.model ? { model: params.model } : {}),
      permissionMode: params?.permissionMode || "prompt",
      ...(params?.effort ? { effort: params.effort } : {}),
      ...(typeof params?.started === "boolean" ? { started: params.started } : {}),
      ...(params?.isForkedFrom ? { isForkedFrom: params.isForkedFrom } : {}),
      ...(params?.theme ? { theme: params.theme } : {}),
    };
    this.sessions.set(sessionId, session);
    this.persistSession(session);
    return session;
  }
}

const globalForSessionManager = globalThis as unknown as {
  defaultSessionManager?: SessionStore;
};
export const defaultSessionManager =
  globalForSessionManager.defaultSessionManager ?? new SessionStore();
Object.setPrototypeOf(defaultSessionManager, SessionStore.prototype);
if (process.env.NODE_ENV !== "production") {
  globalForSessionManager.defaultSessionManager = defaultSessionManager;
}
