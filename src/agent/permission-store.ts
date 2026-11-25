/**
 * Agent Layer: Permission Store
 *
 * Global defaults persisted to `~/.claude/web-agent/permissions.json` (one
 * per user, see app-paths.ts). Per-session overrides live in memory only and
 * die with the server process (user decision C3).
 */

import fs from "fs";
import path from "path";
import { appStateDir } from "./app-paths";

export type ToolRule = "allow" | "ask" | "deny";
export type PermissionMode = "default" | "acceptEdits" | "plan" | "bypassPermissions";

export interface GlobalPermissions {
  mode: PermissionMode;
  rules: Record<string, ToolRule>;
}

export interface SessionOverride {
  mode?: PermissionMode;
  rules?: Record<string, ToolRule>;
}

export interface EffectivePermissions {
  mode: PermissionMode;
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

export const DEFAULT_GLOBAL_PERMISSIONS: GlobalPermissions = {
  mode: "default",
  rules: {
    Read: "allow",
    Glob: "allow",
    Grep: "allow",
    Edit: "ask",
    Write: "ask",
    Bash: "ask",
    WebFetch: "ask",
  },
};

export function isCanvasTool(toolName: string): boolean {
  return typeof toolName === "string" && CANVAS_TOOL_SET.has(toolName);
}

export function defaultPermissionsFilePath(): string {
  if (process.env.WEB_AGENT_PERMISSIONS_FILE) {
    return process.env.WEB_AGENT_PERMISSIONS_FILE;
  }
  return path.join(appStateDir(), "permissions.json");
}

function sanitizeMode(raw: unknown): PermissionMode {
  return raw === "acceptEdits" || raw === "plan" || raw === "bypassPermissions" ? raw : "default";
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
  return { mode: sanitizeMode(obj.mode), rules };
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
      return sanitizeGlobal(raw);
    } catch {
      return { ...DEFAULT_GLOBAL_PERMISSIONS, rules: { ...DEFAULT_GLOBAL_PERMISSIONS.rules } };
    }
  }

  getGlobal(): GlobalPermissions {
    return { mode: this.global.mode, rules: { ...this.global.rules } };
  }

  saveGlobal(next: GlobalPermissions): void {
    this.global = sanitizeGlobal(next);
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.global, null, 2), "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      console.warn("[permission-store] failed to persist global permissions", err);
    }
  }

  setGlobalRule(toolName: string, rule: ToolRule): void {
    const next = this.getGlobal();
    next.rules[toolName] = rule;
    this.saveGlobal(next);
  }

  setGlobalMode(mode: PermissionMode): void {
    const next = this.getGlobal();
    next.mode = mode;
    this.saveGlobal(next);
  }

  setSessionOverride(sessionId: string, patch: SessionOverride): void {
    const prev = this.sessionOverrides.get(sessionId) ?? {};
    this.sessionOverrides.set(sessionId, {
      mode: patch.mode !== undefined ? sanitizeMode(patch.mode) : prev.mode,
      rules: { ...prev.rules, ...(patch.rules ?? {}) },
    });
  }

  clearSessionOverride(sessionId: string): void {
    this.sessionOverrides.delete(sessionId);
  }

  getSessionOverride(sessionId: string): SessionOverride | undefined {
    const ov = this.sessionOverrides.get(sessionId);
    if (!ov) return undefined;
    return { mode: ov.mode, rules: { ...ov.rules } };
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
    return { mode, rules, allow, deny, ask };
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
