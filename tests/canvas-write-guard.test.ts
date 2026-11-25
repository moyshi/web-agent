/**
 * Tests: every agent can always write its OWN canvas dir — every permission
 * mode (plan included), over a deny rule — and nothing else.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect } from "vitest";
import {
  CANVAS_WRITE_TOOL_MATCHER,
  agentCanvasDir,
  isCanvasWriteTool,
  isOwnCanvasWrite,
} from "@/agent/canvas-write-guard";
import { AgentSdkRunner } from "@/agent/sdk-runner";
import { createTestPermissionStore, type PermissionMode } from "@/agent/permission-store";
import { PermissionBroker } from "@/agent/permission-broker";
import { buildCanvasSystemPrompt, buildBoxAgentPrompt } from "@/agent/system-prompt";
import { sessionThemeOrClassic } from "@/agent/themes";
const CLASSIC = sessionThemeOrClassic(undefined);

const WS = path.resolve(os.tmpdir(), "wa-guard-ws");
const SID = "11111111-2222-3333-4444-555555555555";
const MAIN_DIR = agentCanvasDir(WS, SID, "main");
const scope = { cwd: WS, canvasDir: MAIN_DIR };

describe("isOwnCanvasWrite", () => {
  it("allows file tools inside the agent's own canvas dir (absolute and relative)", () => {
    expect(isOwnCanvasWrite("Write", { file_path: path.join(MAIN_DIR, "main.html") }, scope)).toBe(true);
    expect(isOwnCanvasWrite("Edit", { file_path: path.join(MAIN_DIR, "assets", "a.css") }, scope)).toBe(true);
    expect(isOwnCanvasWrite("MultiEdit", { file_path: path.join(MAIN_DIR, "app.js") }, scope)).toBe(true);
    expect(
      isOwnCanvasWrite("Write", { file_path: `.claude/web-agent/canvas/${SID}/main/main.html` }, scope)
    ).toBe(true);
    expect(isOwnCanvasWrite("NotebookEdit", { notebook_path: path.join(MAIN_DIR, "n.ipynb") }, scope)).toBe(true);
    // a file name that merely starts with ".." is still inside
    expect(isOwnCanvasWrite("Write", { file_path: path.join(MAIN_DIR, "..notes.txt") }, scope)).toBe(true);
  });

  it("is case-insensitive on Windows only", () => {
    const upper = path.join(MAIN_DIR.toUpperCase(), "main.html");
    expect(isOwnCanvasWrite("Write", { file_path: upper }, scope)).toBe(process.platform === "win32");
  });

  it("rejects everything outside the own dir", () => {
    const outside = [
      MAIN_DIR, // the dir itself is not a file inside it
      path.join(MAIN_DIR, "..", "charts", "main.html"), // sibling box via ..
      path.join(agentCanvasDir(WS, SID, "charts"), "main.html"), // sibling box
      path.join(agentCanvasDir(WS, "other-session", "main"), "main.html"), // other session
      `${MAIN_DIR}-evil${path.sep}main.html`, // look-alike prefix
      path.join(WS, "src", "index.ts"), // workspace file
      "src/index.ts",
      path.join(MAIN_DIR, "..", "..", "..", "..", "..", "etc"),
    ];
    for (const file_path of outside) {
      expect(isOwnCanvasWrite("Write", { file_path }, scope), file_path).toBe(false);
    }
  });

  it("ignores non-file tools, missing paths and a missing scope", () => {
    expect(isOwnCanvasWrite("Bash", { command: `echo > ${MAIN_DIR}/main.html` }, scope)).toBe(false);
    expect(isOwnCanvasWrite("PowerShell", { file_path: path.join(MAIN_DIR, "x") }, scope)).toBe(false);
    expect(isOwnCanvasWrite("Write", {}, scope)).toBe(false);
    expect(isOwnCanvasWrite("Write", undefined, scope)).toBe(false);
    expect(isOwnCanvasWrite("Write", { file_path: path.join(MAIN_DIR, "m.html") }, undefined)).toBe(false);
  });

  it("covers exactly the file tools (no Bash)", () => {
    expect(CANVAS_WRITE_TOOL_MATCHER).toBe("Write|Edit|MultiEdit|NotebookEdit");
    expect(isCanvasWriteTool("Bash")).toBe(false);
  });
});

// ------------------------------------------------------------ runner wiring

function createRunner(mode: PermissionMode, rules: Record<string, "allow" | "ask" | "deny"> = {}) {
  const store = createTestPermissionStore(
    path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-guard-")), "permissions.json")
  );
  store.setGlobalMode(mode);
  for (const [tool, rule] of Object.entries(rules)) store.setGlobalRule(tool, rule);
  const requests: string[] = [];
  const broker = new PermissionBroker({
    store,
    emitRequest: (_sid, p) => requests.push(p.toolName),
    emitResolved: () => {},
  });
  const runner = new AgentSdkRunner({
    store,
    broker,
    events: { emitActivity: () => {}, setStatus: () => {} },
    canvasTools: { execute: async () => "{}" },
    sessions: { getSession: () => ({ workspacePath: WS, started: true }) },
  });
  const r = runner as unknown as {
    buildOptions: (sid: string, mode: "start" | "resume", ac: AbortController) => any;
    buildBoxOptions: (sid: string, box: string, ac: AbortController) => any;
  };
  return {
    main: r.buildOptions(SID, "resume", new AbortController()),
    box: r.buildBoxOptions(SID, "charts", new AbortController()),
    requests,
  };
}

function canvasHook(options: any) {
  const entry = options.hooks.PreToolUse.find((e: any) => e.matcher === CANVAS_WRITE_TOOL_MATCHER);
  expect(entry, "canvas write hook").toBeDefined();
  return (tool_name: string, file_path: string) => entry.hooks[0]({ tool_name, tool_input: { file_path } });
}

const mainHtml = path.join(MAIN_DIR, "main.html");
const boxHtml = path.join(agentCanvasDir(WS, SID, "charts"), "main.html");
const codeFile = path.join(WS, "src", "x.ts");

describe("canvas always writable — runner wiring", () => {
  it("plan mode: canUseTool allows the own canvas (main + box) without an approval card", async () => {
    const { main, box, requests } = createRunner("plan");
    expect(main.permissionMode).toBe("plan");
    expect(await main.canUseTool("Write", { file_path: mainHtml }, {})).toEqual({ behavior: "allow" });
    expect(await box.canUseTool("Edit", { file_path: boxHtml }, {})).toEqual({ behavior: "allow" });
    expect(requests).toEqual([]);
  });

  it("each agent only gets its OWN dir: main → box dir and box → main dir still ask", async () => {
    const { main, box, requests } = createRunner("default");
    const ac = new AbortController();
    const pending = [
      main.canUseTool("Write", { file_path: boxHtml }, { signal: ac.signal }),
      box.canUseTool("Write", { file_path: mainHtml }, { signal: ac.signal }),
      main.canUseTool("Write", { file_path: codeFile }, { signal: ac.signal }),
    ];
    await new Promise((r) => setTimeout(r, 0));
    expect(requests).toEqual(["Write", "Write", "Write"]); // normal ask flow
    ac.abort();
    for (const p of await Promise.all(pending)) expect(p.behavior).toBe("deny");
  });

  it("a deny rule keeps file tools available but only for the own canvas", async () => {
    const { main, box } = createRunner("default", { Write: "deny", Edit: "deny", Bash: "deny" });
    // file tools are NOT removed (that would hide the canvas too); Bash still is
    expect(main.disallowedTools).not.toContain("Write");
    expect(main.disallowedTools).not.toContain("Edit");
    expect(main.disallowedTools).toContain("Bash");
    expect(box.disallowedTools).not.toContain("Write");

    expect(await canvasHook(main)("Write", mainHtml)).toEqual({});
    expect(await main.canUseTool("Write", { file_path: mainHtml }, {})).toEqual({ behavior: "allow" });
    const denied = await canvasHook(main)("Write", codeFile);
    expect(denied.hookSpecificOutput.permissionDecision).toBe("deny");
    expect((await canvasHook(box)("Edit", mainHtml)).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(await canvasHook(box)("Edit", boxHtml)).toEqual({});
    // canUseTool also denies a non-canvas write on the rule (non-bypass modes)
    expect((await main.canUseTool("Write", { file_path: codeFile }, {})).behavior).toBe("deny");
  });

  it("bypass mode + deny rule: the hook still blocks non-canvas writes", async () => {
    const { main } = createRunner("bypassPermissions", { Write: "deny" });
    expect((await canvasHook(main)("Write", codeFile)).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(await canvasHook(main)("Write", mainHtml)).toEqual({});
  });

  it("no deny rule: the hook stays out of the way", async () => {
    const { main } = createRunner("default");
    expect(await canvasHook(main)("Write", codeFile)).toEqual({});
  });

  it("the box-spawn hook is still the first PreToolUse entry on the main query", () => {
    const { main } = createRunner("default");
    expect(main.hooks.PreToolUse[0].matcher).toBe("Agent|Task");
  });
});

describe("canvas always writable — prompts", () => {
  it("main and box prompts state the canvas is writable in plan mode", () => {
    expect(buildCanvasSystemPrompt(SID, CLASSIC)).toMatch(/always writable[^]*plan\s+mode included/);
    expect(buildBoxAgentPrompt("charts", SID, CLASSIC)).toMatch(/always writable[^]*plan\s+mode included/);
  });

  it("main and box prompts require clickable links", () => {
    for (const p of [buildCanvasSystemPrompt(SID, CLASSIC), buildBoxAgentPrompt("charts", SID, CLASSIC)]) {
      expect(p).toContain("LINKS ARE CLICKABLE");
      expect(p).toContain('target="_blank"');
    }
  });
});
