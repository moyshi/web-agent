/**
 * Default per-tool rules (pure data — safe to import from client components).
 *
 * Only names that exist in @anthropic-ai/claude-agent-sdk 0.3.317
 * (BUILTIN_TOOL_NAMES + the legacy "Task" name the CLI still reports in
 * system/init). Allow = exactly the tools plain Claude Code runs without
 * asking (user decision "only what plain Claude Code allows by default").
 * Live-tested on 0.3.317 with no rules: Read, Glob, Grep, TodoWrite,
 * Task*, Agent/Task, ToolSearch and Skill never reach canUseTool;
 * WebFetch, WebSearch, PowerShell and AskUserQuestion do. LSP is allowed
 * as Claude Code documents it (read-only, no permission); it was not in
 * the live CLI's tool list, so that one is not live-verified.
 *
 * AskUserQuestion is left out on purpose: in this app the user reads only
 * the canvas, and an allowed call with no host-provided answers returns
 * "The user did not answer the questions." (live-tested).
 */

export type DefaultToolRule = "allow" | "ask";

export const DEFAULT_TOOL_RULES: Readonly<Record<string, DefaultToolRule>> = {
  // Read-only file tools
  Read: "allow",
  Glob: "allow",
  Grep: "allow",
  LSP: "allow",
  // Task list / todos
  TodoWrite: "allow",
  TaskCreate: "allow",
  TaskUpdate: "allow",
  TaskList: "allow",
  TaskGet: "allow",
  TaskStop: "allow",
  // Sub-agents ("Task" is the legacy name of Agent), tool + skill loading
  Agent: "allow",
  Task: "allow",
  ToolSearch: "allow",
  Skill: "allow",
  // Web: Claude Code asks for these
  WebFetch: "ask",
  WebSearch: "ask",
  // Change files / run commands
  Edit: "ask",
  Write: "ask",
  NotebookEdit: "ask",
  Bash: "ask",
  PowerShell: "ask",
};

/** Tools the Permissions drawer lists (every default tool can be switched). */
export const MANAGED_TOOL_NAMES: readonly string[] = Object.keys(DEFAULT_TOOL_RULES);
