/**
 * Tests: Agent permission store + broker
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, beforeEach } from "vitest";
import {
  PermissionStore,
  DEFAULT_GLOBAL_PERMISSIONS,
  isCanvasTool,
  createTestPermissionStore,
  sanitizeMode,
} from "@/agent/permission-store";
import { PermissionBroker, type PermissionRequestPayload } from "@/agent/permission-broker";
import { DEFAULT_TOOL_RULES, MANAGED_TOOL_NAMES } from "@/agent/permission-defaults";

function tempStoreFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-perm-"));
  return path.join(dir, "permissions.json");
}

describe("PermissionStore", () => {
  let file: string;
  let store: PermissionStore;

  beforeEach(() => {
    file = tempStoreFile();
    store = createTestPermissionStore(file);
  });

  it("starts with defaults when no file exists", () => {
    const global = store.getGlobal();
    expect(global.mode).toBeUndefined(); // not chosen: Claude Code picks
    expect(global.rules.Read).toBe("allow");
    expect(global.rules.Bash).toBe("ask");
  });

  it("persists global rules to disk and reloads them", () => {
    store.setGlobalRule("Bash", "deny");
    const reloaded = new PermissionStore(file);
    expect(reloaded.getGlobal().rules.Bash).toBe("deny");
    expect(reloaded.getGlobal().mode).toBeUndefined();
  });

  it("persists global mode", () => {
    store.setGlobalMode("acceptEdits");
    const reloaded = new PermissionStore(file);
    expect(reloaded.getGlobal().mode).toBe("acceptEdits");
  });

  it("merges session overrides over global (session wins per key)", () => {
    store.setSessionOverride("s1", { rules: { Bash: "allow", Read: "deny" } });
    const effective = store.resolveEffective("s1");
    expect(effective.rules.Bash).toBe("allow");
    expect(effective.rules.Read).toBe("deny");
    expect(effective.mode).toBeUndefined();
    // allow/deny/ask buckets reflect the merge
    expect(effective.allow).toContain("Bash");
    expect(effective.deny).toContain("Read");
  });

  it("session override mode wins over global mode", () => {
    store.setSessionOverride("s2", { mode: "plan" });
    expect(store.resolveEffective("s2").mode).toBe("plan");
    expect(store.resolveEffective("s3").mode).toBeUndefined();
  });

  it("unlisted tools resolve to ask", () => {
    expect(store.ruleForTool("s1", "SomeNewTool")).toBe("ask");
  });

  it("the live canvas tool (run_js) is always allowed regardless of rules", () => {
    store.setSessionOverride("s1", { rules: { "mcp__canvas__run_js": "deny" } });
    expect(store.ruleForTool("s1", "mcp__canvas__run_js")).toBe("allow");
    expect(isCanvasTool("mcp__canvas__run_js")).toBe(true);
    expect(isCanvasTool("mcp__canvas__wait")).toBe(false);
    expect(isCanvasTool("mcp__canvas__notify_thought")).toBe(false);
    expect(isCanvasTool("Bash")).toBe(false);
    // the dead render tools are no longer canvas tools
    expect(isCanvasTool("mcp__canvas__render_slide")).toBe(false);
    expect(isCanvasTool("mcp__canvas__render_tsx")).toBe(false);
  });

  it("clearSessionOverride falls back to global", () => {
    store.setSessionOverride("s1", { rules: { Bash: "allow" } });
    store.clearSessionOverride("s1");
    expect(store.resolveEffective("s1").rules.Bash).toBe("ask");
  });

  it("sanitizes corrupt file content back to defaults", () => {
    fs.writeFileSync(file, "{ not json", "utf8");
    const store2 = new PermissionStore(file);
    expect(store2.getGlobal()).toEqual(DEFAULT_GLOBAL_PERMISSIONS);
  });
});

describe("default tool rules", () => {
  const ALLOWED = [
    "Read", "Glob", "Grep", "LSP",
    "TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "TaskStop",
    "Agent", "Task", "ToolSearch", "Skill",
  ];
  // Plain Claude Code asks for these (WebFetch/WebSearch/PowerShell live-tested).
  const ASKED = ["Bash", "PowerShell", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"];

  it("a fresh store allows the no-permission tools and asks for the rest", () => {
    const store = createTestPermissionStore(tempStoreFile());
    for (const tool of ALLOWED) expect(store.ruleForTool("s1", tool), tool).toBe("allow");
    for (const tool of ASKED) expect(store.ruleForTool("s1", tool), tool).toBe("ask");
    expect(store.ruleForTool("s1", "AskUserQuestion")).toBe("ask");
    expect(store.resolveEffective("s1").allow).toEqual(expect.arrayContaining(ALLOWED));
  });

  it("only lists tool names that exist in the SDK", async () => {
    const { BUILTIN_TOOL_NAMES } = await import("@anthropic-ai/claude-agent-sdk");
    const known = new Set<string>([...BUILTIN_TOOL_NAMES, "Task"]);
    for (const tool of Object.keys(DEFAULT_TOOL_RULES)) expect(known.has(tool), tool).toBe(true);
  });

  it("the drawer manages every default tool", () => {
    expect([...MANAGED_TOOL_NAMES].sort()).toEqual(Object.keys(DEFAULT_TOOL_RULES).sort());
  });

  it("an old permissions.json picks up new defaults; its saved rules win", () => {
    const file = tempStoreFile();
    fs.writeFileSync(
      file,
      JSON.stringify({ mode: "acceptEdits", rules: { Read: "allow", WebFetch: "allow", TodoWrite: "deny", Bash: "allow" } }),
      "utf8"
    );
    const store = new PermissionStore(file);
    const g = store.getGlobal();
    expect(g.mode).toBe("acceptEdits");
    expect(g.rules.WebFetch).toBe("allow"); // saved wins over the ask default
    expect(g.rules.TodoWrite).toBe("deny"); // explicit deny kept
    expect(g.rules.Bash).toBe("allow");
    expect(g.rules.TaskCreate).toBe("allow"); // not mentioned → new default
    expect(g.rules.WebSearch).toBe("ask");
    expect(store.resolveEffective("s1").deny).toEqual(["TodoWrite"]);
  });

  it("saving does not drop the user's own rules for unknown tools", () => {
    const file = tempStoreFile();
    fs.writeFileSync(file, JSON.stringify({ mode: "default", rules: { mcp__x__y: "allow" } }), "utf8");
    const store = new PermissionStore(file);
    store.setGlobalRule("Bash", "deny");
    const reloaded = new PermissionStore(file);
    expect(reloaded.getGlobal().rules.mcp__x__y).toBe("allow");
    expect(reloaded.getGlobal().rules.Bash).toBe("deny");
    expect(reloaded.getGlobal().rules.Agent).toBe("allow");
  });

  it("explicit deny still blocks a default-allowed tool, also under bypassPermissions", async () => {
    const store = createTestPermissionStore(tempStoreFile());
    store.setGlobalRule("WebSearch", "deny");
    store.setGlobalMode("bypassPermissions");
    const broker = new PermissionBroker({ store, emitRequest: () => {}, emitResolved: () => {} });
    const canUse = broker.createCanUseTool("s1", store.resolveEffective("s1"));
    expect((await canUse("WebSearch", { query: "x" }, {})).behavior).toBe("deny");
    expect((await canUse("TaskCreate", {}, {})).behavior).toBe("allow");
  });

  it("default-allowed tools never emit an approval card", async () => {
    const store = createTestPermissionStore(tempStoreFile());
    const requests: PermissionRequestPayload[] = [];
    const broker = new PermissionBroker({ store, emitRequest: (_s, p) => requests.push(p), emitResolved: () => {} });
    const canUse = broker.createCanUseTool("s1", store.resolveEffective("s1"));
    for (const tool of ALLOWED) expect((await canUse(tool, {}, {})).behavior, tool).toBe("allow");
    expect(requests).toHaveLength(0);
  });

  it("plan mode resolves with the same rules (mode is passed through unchanged)", () => {
    const store = createTestPermissionStore(tempStoreFile());
    store.setSessionOverride("s1", { mode: "plan" });
    const eff = store.resolveEffective("s1");
    expect(eff.mode).toBe("plan");
    expect(eff.rules.Bash).toBe("ask");
    expect(eff.rules.Edit).toBe("ask");
  });
});

describe("auto mode", () => {
  it("sanitizeMode keeps every offered mode and maps the rest to not chosen", () => {
    for (const m of ["default", "acceptEdits", "plan", "auto", "bypassPermissions"]) expect(sanitizeMode(m)).toBe(m);
    for (const m of ["dontAsk", "AUTO", "", null, undefined, 1, {}]) expect(sanitizeMode(m)).toBeUndefined();
  });

  it("the global auto mode persists to disk and reloads", () => {
    const file = tempStoreFile();
    const store = createTestPermissionStore(file);
    store.setGlobalMode("auto");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).mode).toBe("auto");
    expect(new PermissionStore(file).getGlobal().mode).toBe("auto");
  });

  it("a session override can pick auto (and a global auto can be overridden back)", () => {
    const store = createTestPermissionStore(tempStoreFile());
    store.setSessionOverride("s1", { mode: "auto" });
    expect(store.resolveEffective("s1").mode).toBe("auto");
    expect(store.resolveEffective("s2").mode).toBeUndefined();
    store.setGlobalMode("auto");
    store.setSessionOverride("s3", { mode: "default" });
    expect(store.resolveEffective("s3").mode).toBe("default");
    expect(store.resolveEffective("s2").mode).toBe("auto");
  });

  it("the app chooses no mode by default (Claude Code picks)", () => {
    expect(DEFAULT_GLOBAL_PERMISSIONS.mode).toBeUndefined();
    expect(createTestPermissionStore(tempStoreFile()).getGlobal().mode).toBeUndefined();
  });
});

describe("mode: not chosen vs explicit", () => {
  it("a v1 file's 'default' (the old app default) is read as not chosen; other v1 modes stay chosen", () => {
    const file = tempStoreFile();
    fs.writeFileSync(file, JSON.stringify({ mode: "default", rules: {} }), "utf8");
    expect(new PermissionStore(file).getGlobal().mode).toBeUndefined();
    fs.writeFileSync(file, JSON.stringify({ mode: "bypassPermissions", rules: {} }), "utf8");
    expect(new PermissionStore(file).getGlobal().mode).toBe("bypassPermissions");
  });

  it("an explicit 'default' is saved as v2 and survives a reload", () => {
    const file = tempStoreFile();
    const store = createTestPermissionStore(file);
    store.setGlobalMode("default");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(raw).toMatchObject({ version: 2, mode: "default" });
    expect(new PermissionStore(file).getGlobal().mode).toBe("default");
  });

  it("setGlobalMode(null) goes back to not chosen (no mode in the file)", () => {
    const file = tempStoreFile();
    const store = createTestPermissionStore(file);
    store.setGlobalMode("plan");
    store.setGlobalMode(null);
    expect("mode" in JSON.parse(fs.readFileSync(file, "utf8"))).toBe(false);
    expect(new PermissionStore(file).getGlobal().mode).toBeUndefined();
  });

  it("a session mode null drops the session's choice; undefined keeps it", () => {
    const store = createTestPermissionStore(tempStoreFile());
    store.setGlobalMode("acceptEdits");
    store.setSessionOverride("s1", { mode: "plan" });
    store.setSessionOverride("s1", { rules: { Bash: "allow" } });
    expect(store.resolveEffective("s1").mode).toBe("plan");
    store.setSessionOverride("s1", { mode: null });
    expect(store.resolveEffective("s1").mode).toBe("acceptEdits");
    expect(store.resolveEffective("s1").rules.Bash).toBe("allow");
  });

  it("broker under auto: deny blocks, allow allows, ask (classifier unsure) shows the approval card", async () => {
    const store = createTestPermissionStore(tempStoreFile());
    store.setGlobalMode("auto");
    store.setGlobalRule("WebFetch", "deny");
    store.setGlobalRule("Bash", "allow");
    const requests: PermissionRequestPayload[] = [];
    const broker = new PermissionBroker({ store, emitRequest: (_s, p) => requests.push(p), emitResolved: () => {} });
    const canUse = broker.createCanUseTool("s1", store.resolveEffective("s1"));

    expect((await canUse("WebFetch", { url: "http://x" }, {})).behavior).toBe("deny");
    expect((await canUse("Bash", { command: "ls" }, {})).behavior).toBe("allow");
    expect(requests).toHaveLength(0);

    // Unlike bypassPermissions, an "ask" tool is NOT auto-allowed by the app.
    const pending = canUse("PowerShell", { command: "Remove-Item x" }, {});
    await new Promise((r) => setTimeout(r, 5));
    expect(requests.map((r) => r.toolName)).toEqual(["PowerShell"]);
    broker.resolveDecision({ requestId: requests[0].requestId, decision: "deny", reason: "no" });
    expect((await pending).behavior).toBe("deny");
  });
});

describe("PermissionBroker", () => {
  let store: PermissionStore;
  let requests: PermissionRequestPayload[];
  let broker: PermissionBroker;

  beforeEach(() => {
    store = createTestPermissionStore(tempStoreFile());
    requests = [];
    broker = new PermissionBroker({
      store,
      emitRequest: (_sid, payload) => requests.push(payload),
      emitResolved: () => {},
    });
  });

  it("allows tools with rule allow without emitting a request", async () => {
    const canUse = broker.createCanUseTool("s1", store.resolveEffective("s1"));
    const result = await canUse("Read", { file_path: "a.txt" }, {});
    expect(result).toEqual({ behavior: "allow" });
    expect(requests).toHaveLength(0);
  });

  it("denies tools with rule deny", async () => {
    store.setGlobalRule("WebFetch", "deny");
    const canUse = broker.createCanUseTool("s1", store.resolveEffective("s1"));
    const result = await canUse("WebFetch", { url: "http://x" }, {});
    expect(result.behavior).toBe("deny");
    expect(requests).toHaveLength(0);
  });

  it("canvas tools bypass permissions entirely", async () => {
    const canUse = broker.createCanUseTool("s1", store.resolveEffective("s1"));
    const result = await canUse("mcp__canvas__run_js", {}, {});
    expect(result).toEqual({ behavior: "allow" });
  });

  it("ask tools emit a request and wait for allow_once", async () => {
    const canUse = broker.createCanUseTool("s1", store.resolveEffective("s1"));
    const pending = canUse("Bash", { command: "npm test" }, {});
    await new Promise((r) => setTimeout(r, 5));
    expect(requests).toHaveLength(1);
    expect(requests[0].toolName).toBe("Bash");
    expect(requests[0].input).toEqual({ command: "npm test" });

    const ok = broker.resolveDecision({ requestId: requests[0].requestId, decision: "allow_once" });
    expect(ok).toBe(true);
    expect(await pending).toEqual({ behavior: "allow" });
  });

  it("allow_always persists the rule to the global file", async () => {
    const canUse = broker.createCanUseTool("s1", store.resolveEffective("s1"));
    const pending = canUse("Bash", { command: "ls" }, {});
    await new Promise((r) => setTimeout(r, 5));
    broker.resolveDecision({ requestId: requests[0].requestId, decision: "allow_always" });
    expect(await pending).toEqual({ behavior: "allow" });
    expect(store.getGlobal().rules.Bash).toBe("allow");
  });

  it("deny resolves the pending promise with a deny result", async () => {
    const canUse = broker.createCanUseTool("s1", store.resolveEffective("s1"));
    const pending = canUse("Edit", { file_path: "a" }, {});
    await new Promise((r) => setTimeout(r, 5));
    broker.resolveDecision({ requestId: requests[0].requestId, decision: "deny", reason: "not safe" });
    const result = await pending;
    if (result.behavior !== "deny") throw new Error("expected deny");
    expect(result.message).toBe("not safe");
  });

  it("bypassPermissions allows everything except explicit deny", async () => {
    store.setGlobalMode("bypassPermissions");
    store.setGlobalRule("WebFetch", "deny");
    const effective = store.resolveEffective("s1");
    const canUse = broker.createCanUseTool("s1", effective);
    expect((await canUse("Bash", { command: "rm -rf /" }, {})).behavior).toBe("allow");
    expect((await canUse("WebFetch", {}, {})).behavior).toBe("deny");
  });

  it("abort signal denies pending approvals with interrupt", async () => {
    const controller = new AbortController();
    const canUse = broker.createCanUseTool("s1", store.resolveEffective("s1"));
    const pending = canUse("Bash", { command: "x" }, { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    const result = await pending;
    if (result.behavior !== "deny") throw new Error("expected deny");
    expect(result.interrupt).toBe(true);
    expect(broker.hasPending("s1")).toBe(false);
  });

  it("rejectAllForSession denies every pending approval for the session", async () => {
    const canUse = broker.createCanUseTool("s1", store.resolveEffective("s1"));
    const p1 = canUse("Bash", {}, {});
    const p2 = canUse("Write", {}, {});
    await new Promise((r) => setTimeout(r, 5));
    expect(broker.hasPending("s1")).toBe(true);
    const count = broker.rejectAllForSession("s1");
    expect(count).toBe(2);
    expect((await p1).behavior).toBe("deny");
    expect((await p2).behavior).toBe("deny");
  });

  it("resolveDecision returns false for stale/unknown request ids", () => {
    expect(
      broker.resolveDecision({ requestId: "nope", decision: "allow_once" })
    ).toBe(false);
  });
});
