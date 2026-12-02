/**
 * Agent Layer: Permission Store
 *
 * Global defaults persisted to `~/.claude/web-agent/permissions.json` (one
 * per user, see app-paths.ts). Per-session overrides live in memory only and
 * die with the server process (user decision C3).
 */

import fs from "fs";
import path from "path";
import writeFileAtomic from "write-file-atomic";
import { appStateDir } from "./app-paths";
import { DEFAULT_TOOL_RULES } from "./permission-defaults";

export type ToolRule = "allow" | "ask" | "deny";
/**
 * The SDK modes the app offers ('dontAsk' is not offered). 'auto' = Claude
 * Code's auto mode: a classifier approves or denies each call that no rule
 * decides, and asks through canUseTool when it cannot decide.
 */
export type PermissionMode = "default" | "acceptEdits" | "plan" | "auto" | "bypassPermissions";

const PERMISSION_MODES: ReadonlySet<string> = new Set<PermissionMode>([
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "bypassPermissions",
]);

/**
 * permissions.json format version. v1 files (no `version`) always stored a
 * mode, "default" included, because "default" used to be the app's
 * default: a v1 "default" is read as NOT chosen (it behaves the same
 * unless the user's Claude Code settings set `permissions.defaultMode`,
 * and then honouring those settings is what plain Claude Code does). Any
 * other v1 mode was picked on purpose and stays chosen. v2 files store
 * `mode` only when the user chose one, so a v2 "default" is explicit.
 */
export const PERMISSIONS_FILE_VERSION = 2;

export interface GlobalPermissions {
  /** The mode the user chose; undefined = not chosen (Claude Code picks). */
  mode?: PermissionMode;
  rules: Record<string, ToolRule>;
}

export interface SessionOverride {
  mode?: PermissionMode;
  rules?: Record<string, ToolRule>;
}

export interface EffectivePermissions {
  /**
   * The CHOSEN mode (session override, else global). undefined = not
   * chosen: the query omits `permissionMode`, so Claude Code applies the
   * loaded settings' `permissions.defaultMode`, else "default"
   * (live-tested on SDK 0.3.317). The mode actually in effect is what
   * system/init reports.
   */
  mode?: PermissionMode;
  rules: Record<string, ToolRule>;
  allow: string[];
  deny: string[];
  ask: string[];
}

/** Canvas MCP tools are always allowed — replay never blocks. */
export const CANVAS_TOOL_PREFIX = "mcp__canvas__";

/**
 * The live canvas exposes exactly ONE MCP tool, run_js (the 6 render
 * tools, notify_thought and wait are gone). Only it is auto-allowed
 * (every mode, plan mode included) — a stale `mcp__canvas__render_slide` /
 * `mcp__canvas__wait` from an old transcript is no longer a
 * canvas tool and goes through normal rules.
 */
export const CANVAS_MCP_TOOL_NAMES = [`${CANVAS_TOOL_PREFIX}run_js`] as const;

const CANVAS_TOOL_SET: ReadonlySet<string> = new Set(CANVAS_MCP_TOOL_NAMES);

/** No mode chosen: Claude Code picks, exactly as plain Claude Code would. */
export const DEFAULT_GLOBAL_PERMISSIONS: GlobalPermissions = {
  rules: { ...DEFAULT_TOOL_RULES },
};

function withMode<T extends object>(base: T, mode: PermissionMode | undefined): T & { mode?: PermissionMode } {
  return mode ? { ...base, mode } : base;
}

/**
 * Defaults merged UNDER the saved rules: the user's saved rule always wins,
 * and a file written before a default was added still picks it up for
 * tools it doesn't mention.
 */
export function withDefaultRules(saved: GlobalPermissions): GlobalPermissions {
  return withMode({ rules: { ...DEFAULT_TOOL_RULES, ...saved.rules } }, saved.mode);
}

export function isCanvasTool(toolName: string): boolean {
  return typeof toolName === "string" && CANVAS_TOOL_SET.has(toolName);
}

export function defaultPermissionsFilePath(): string {
  if (process.env.WEB_AGENT_PERMISSIONS_FILE) {
    return process.env.WEB_AGENT_PERMISSIONS_FILE;
  }
  return path.join(appStateDir(), "permissions.json");
}

/** A valid mode, or undefined (not chosen) for anything else. */
export function sanitizeMode(raw: unknown): PermissionMode | undefined {
  return typeof raw === "string" && PERMISSION_MODES.has(raw) ? (raw as PermissionMode) : undefined;
}

function sanitizeRule(raw: unknown): ToolRule | undefined {
  return raw === "allow" || raw === "ask" || raw === "deny" ? raw : undefined;
}

export function sanitizeGlobal(raw: unknown): GlobalPermissions {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rules: Record<string, ToolRule> = {};
  if (obj.rules && typeof obj.rules === "object") {
    for (const [tool, rule] of Object.entries(obj.rules as Record<string, unknown>)) {
      const clean = sanitizeRule(rule);
      if (clean) rules[tool] = clean;
    }
  }
  let mode = sanitizeMode(obj.mode);
  // v1 "default" = the old app default, not a choice (see PERMISSIONS_FILE_VERSION).
  if (mode === "default" && obj.version !== PERMISSIONS_FILE_VERSION) mode = undefined;
  return withMode({ rules }, mode);
}

export class PermissionStore {
  private global: GlobalPermissions;
  private sessionOverrides = new Map<string, SessionOverride>();

  constructor(public readonly filePath: string = defaultPermissionsFilePath()) {
    this.global = this.loadFromDisk();
  }

  private loadFromDisk(): GlobalPermissions {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      return withDefaultRules(sanitizeGlobal(raw));
    } catch {
      return { rules: { ...DEFAULT_GLOBAL_PERMISSIONS.rules } };
    }
  }

  getGlobal(): GlobalPermissions {
    return withMode({ rules: { ...this.global.rules } }, this.global.mode);
  }

  /** `next.mode` undefined = no mode chosen (the file then has no `mode`). */
  saveGlobal(next: GlobalPermissions): void {
    this.global = sanitizeGlobal({ ...next, version: PERMISSIONS_FILE_VERSION });
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      writeFileAtomic.sync(this.filePath, JSON.stringify({ version: PERMISSIONS_FILE_VERSION, ...this.global }, null, 2));
    } catch (err) {
      console.warn("[permission-store] failed to persist global permissions", err);
    }
  }

  setGlobalRule(toolName: string, rule: ToolRule): void {
    const next = this.getGlobal();
    next.rules[toolName] = rule;
    this.saveGlobal(next);
  }

  /** null = back to "not chosen" (Claude Code picks). */
  setGlobalMode(mode: PermissionMode | null): void {
    const next = this.getGlobal();
    if (mode) next.mode = mode;
    else delete next.mode;
    this.saveGlobal(next);
  }

  /**
   * `patch.mode`: a mode = chosen for this session; null = drop the
   * session's mode (the global choice, or none, applies again);
   * undefined = unchanged.
   */
  setSessionOverride(sessionId: string, patch: { mode?: PermissionMode | null; rules?: Record<string, ToolRule> }): void {
    const prev = this.sessionOverrides.get(sessionId) ?? {};
    const mode = patch.mode === undefined ? prev.mode : patch.mode === null ? undefined : sanitizeMode(patch.mode);
    this.sessionOverrides.set(sessionId, withMode({ rules: { ...prev.rules, ...(patch.rules ?? {}) } }, mode));
  }

  clearSessionOverride(sessionId: string): void {
    this.sessionOverrides.delete(sessionId);
  }

  getSessionOverride(sessionId: string): SessionOverride | undefined {
    const ov = this.sessionOverrides.get(sessionId);
    if (!ov) return undefined;
    return withMode({ rules: { ...ov.rules } }, ov.mode);
  }

  /**
   * Effective = global ⊕ session override (session wins per key).
   * Tools not listed anywhere → "ask". Canvas tools are always "allow".
   */
  resolveEffective(sessionId: string): EffectivePermissions {
    const ov = this.sessionOverrides.get(sessionId) ?? {};
    const rules: Record<string, ToolRule> = { ...this.global.rules, ...(ov.rules ?? {}) };
    const mode = ov.mode ?? this.global.mode;

    const allow: string[] = [];
    const deny: string[] = [];
    const ask: string[] = [];
    for (const [tool, rule] of Object.entries(rules)) {
      if (rule === "allow") allow.push(tool);
      else if (rule === "deny") deny.push(tool);
      else ask.push(tool);
    }
    return withMode({ rules, allow, deny, ask }, mode);
  }

  /** Rule lookup for a single tool (canvas tools always allow). */
  ruleForTool(sessionId: string, toolName: string): ToolRule {
    if (isCanvasTool(toolName)) return "allow";
    const effective = this.resolveEffective(sessionId);
    return effective.rules[toolName] ?? "ask";
  }
}

const globalForPermissionStore = globalThis as unknown as {
  __defaultPermissionStore?: PermissionStore;
};

export function getDefaultPermissionStore(): PermissionStore {
  if (!globalForPermissionStore.__defaultPermissionStore) {
    globalForPermissionStore.__defaultPermissionStore = new PermissionStore();
  }
  return globalForPermissionStore.__defaultPermissionStore;
}

/** Test helper — isolated store with a temp file. */
export function createTestPermissionStore(filePath: string): PermissionStore {
  return new PermissionStore(filePath);
}
