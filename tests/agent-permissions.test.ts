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
} from "@/agent/permission-store";
import { PermissionBroker, type PermissionRequestPayload } from "@/agent/permission-broker";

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
    expect(global.mode).toBe("default");
    expect(global.rules.Read).toBe("allow");
    expect(global.rules.Bash).toBe("ask");
  });

  it("persists global rules to disk and reloads them", () => {
    store.setGlobalRule("Bash", "deny");
    const reloaded = new PermissionStore(file);
    expect(reloaded.getGlobal().rules.Bash).toBe("deny");
    expect(reloaded.getGlobal().mode).toBe("default");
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
    expect(effective.mode).toBe("default");
    // allow/deny/ask buckets reflect the merge
    expect(effective.allow).toContain("Bash");
    expect(effective.deny).toContain("Read");
  });

  it("session override mode wins over global mode", () => {
    store.setSessionOverride("s2", { mode: "plan" });
    expect(store.resolveEffective("s2").mode).toBe("plan");
    expect(store.resolveEffective("s3").mode).toBe("default");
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
