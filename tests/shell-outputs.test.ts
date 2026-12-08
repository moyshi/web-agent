import { afterEach, describe, expect, it, vi } from "vitest";
import { Engine } from "@/agent/engine";
import { SessionStore } from "@/agent/session-store";
import { createTestPermissionStore } from "@/agent/permission-store";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ShellOutputs, isValidShellTaskId } from "@/agent/shell-outputs";
import { SHELL_CHUNK_BYTES, findShellOutputFile, readShellChunk } from "@/agent/shell-output-file";
import { CANVAS_SYSTEM_PROMPT } from "@/agent/system-prompt";
import { buildIframeDocument } from "@/renderer/iframe-document";
import vm from "node:vm";

const started = (id: string, description = "npm run build") => ({
  type: "system",
  subtype: "task_started",
  task_id: id,
  task_type: "local_bash",
  is_backgrounded: true,
  description,
});

const toolResult = (text: string, asArray = true) => ({
  type: "user",
  message: {
    content: [
      {
        type: "tool_result",
        tool_use_id: "toolu_1",
        content: asArray ? [{ type: "text", text }] : text,
      },
    ],
  },
});

const bgText = (id: string, file: string) =>
  `Command running in background with ID: ${id}. Output is being written to: ${file}. You will be notified when it completes.`;

describe("ShellOutputs", () => {
  it("learns description from task_started and the output file from the tool result", () => {
    const s = new ShellOutputs();
    expect(s.observe(started("b1"))).toBe(true);
    expect(s.observe(toolResult(bgText("b1", "C:\\tmp\\claude\\x\\s\\tasks\\b1.output")))).toBe(true);
    expect(s.get("b1")).toEqual({
      taskId: "b1",
      description: "npm run build",
      status: "running",
      outputFile: "C:\\tmp\\claude\\x\\s\\tasks\\b1.output",
    });
  });

  it("reads a tool result whose content is a plain string", () => {
    const s = new ShellOutputs();
    s.observe(toolResult(bgText("b2", "/tmp/claude/x/s/tasks/b2.output"), false));
    expect(s.get("b2")?.outputFile).toBe("/tmp/claude/x/s/tasks/b2.output");
  });

  it("ignores the text in plain user messages (prompts, slide actions, box reports)", () => {
    const s = new ShellOutputs();
    const quote = bgText("abc", "C:/x.output");
    expect(s.observe({ type: "user", message: { content: quote } })).toBe(false);
    expect(s.observe({ type: "user", message: { content: [{ type: "text", text: quote }] } })).toBe(false);
    expect(s.get("abc")).toBeUndefined();
  });

  it("a deleted session's shells are forgotten by the runner", async () => {
    const store = new SessionStore();
    const engine = new Engine(store, createTestPermissionStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-sh-p-")), "p.json")));
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "wa-sh-ws-"));
    const sid = store.createSession({ workspacePath: ws }).sessionId;
    const tracked = new ShellOutputs();
    tracked.observe(started("b9"));
    (engine.runner as any).shells.set(sid, tracked);
    expect(engine.runner.shellInfo(sid, "b9")).toBeDefined();
    vi.spyOn(engine.runner, "deleteSessionById").mockResolvedValue();
    await engine.deleteSession(sid);
    expect(engine.runner.shellInfo(sid, "b9")).toBeUndefined();
  });

  it("ignores non-shell tasks", () => {
    const s = new ShellOutputs();
    expect(s.observe({ ...started("a1"), task_type: "local_agent" })).toBe(false);
    expect(s.get("a1")).toBeUndefined();
  });

  it("task_notification sets the end status and the exit code (non-zero exit → failed)", () => {
    const s = new ShellOutputs();
    s.observe(started("ok"));
    s.observe(started("bad"));
    s.observe({ type: "system", subtype: "task_notification", task_id: "ok", status: "completed", output_file: "/o", summary: 'Background command "x" completed (exit code 0)' });
    s.observe({ type: "system", subtype: "task_notification", task_id: "bad", status: "completed", output_file: "/b", summary: 'Background command "x" completed (exit code 2)' });
    expect(s.get("ok")).toMatchObject({ status: "completed", exitCode: 0, outputFile: "/o" });
    expect(s.get("bad")).toMatchObject({ status: "failed", exitCode: 2 });
  });

  it("task_updated killed → stopped", () => {
    const s = new ShellOutputs();
    s.observe(started("k"));
    expect(s.observe({ type: "system", subtype: "task_updated", task_id: "k", patch: { status: "killed" } })).toBe(true);
    expect(s.get("k")?.status).toBe("stopped");
  });

  it("validates task ids", () => {
    expect(isValidShellTaskId("b21bbj2gl")).toBe(true);
    expect(isValidShellTaskId("../etc")).toBe(false);
    expect(isValidShellTaskId("")).toBe(false);
  });
});

describe("shell output file", () => {
  const dirs: string[] = [];
  const prevTmp = process.env.CLAUDE_CODE_TMPDIR;
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    if (prevTmp === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
    else process.env.CLAUDE_CODE_TMPDIR = prevTmp;
  });

  function tmp(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "shell-out-"));
    dirs.push(d);
    return d;
  }

  it("finds <tmp>/claude/<project>/<session>/tasks/<id>.output", () => {
    const root = tmp();
    process.env.CLAUDE_CODE_TMPDIR = root;
    const file = path.join(root, "claude", "abc123", "sess-1", "tasks", "b9.output");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "hi");
    expect(findShellOutputFile("sess-1", "b9")).toBe(file);
    expect(findShellOutputFile("sess-1", "nope")).toBeUndefined();
    expect(findShellOutputFile("../x", "b9")).toBeUndefined();
  });

  it("reads from an offset, in chunks, and restarts when the file shrank", async () => {
    const file = path.join(tmp(), "t.output");
    fs.writeFileSync(file, "hello world");
    const a = await readShellChunk(file, 6);
    expect(Buffer.from(a.data, "base64").toString()).toBe("world");
    expect(a).toMatchObject({ next: 11, size: 11 });
    expect((await readShellChunk(file, 11)).data).toBe("");
    const b = await readShellChunk(file, 50);
    expect(Buffer.from(b.data, "base64").toString()).toBe("hello world");

    fs.writeFileSync(file, Buffer.alloc(SHELL_CHUNK_BYTES + 10, 0x61));
    const c = await readShellChunk(file, 0);
    expect(c.next).toBe(SHELL_CHUNK_BYTES);
    expect(c.size).toBe(SHELL_CHUNK_BYTES + 10);
  });
});

describe("system prompt", () => {
  it("tells the main agent about terminal boxes, and that the frame is its own", () => {
    expect(CANVAS_SYSTEM_PROMPT).toContain('data-canvas-shell="TASK_ID"');
    expect(CANVAS_SYSTEM_PROMPT).toContain("run_in_background: true");
    expect(CANVAS_SYSTEM_PROMPT).toContain("useShell(TASK_ID)");
    expect(CANVAS_SYSTEM_PROMPT).toContain("canvas.stopShell(TASK_ID)");
  });
});

describe("runtime.js: shell API for the agent's own controls", () => {
  function loadRuntime() {
    const posted: any[] = [];
    const parent = { postMessage: (m: unknown) => posted.push(m) };
    const sandbox: any = {
      __sessionId: "s",
      parent,
      addEventListener: () => {},
      location: { origin: "http://x" },
      document: {
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        body: {},
        documentElement: {},
        readyState: "complete",
      },
      console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
      setTimeout,
      clearTimeout,
      Promise,
      MutationObserver: class {
        observe() {}
      },
      ResizeObserver: class {
        observe() {}
      },
      requestAnimationFrame: (f: Function) => setTimeout(f, 0),
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;
    const src = fs.readFileSync(path.join(process.cwd(), "public", "canvas", "runtime.js"), "utf8");
    vm.runInContext(src, vm.createContext(sandbox));
    return { win: sandbox, posted };
  }

  it("canvas.shell / useShell / canvas.stopShell exist; stopShell posts canvas.shell_stop", () => {
    const { win, posted } = loadRuntime();
    expect(win.canvas.shell("b1")).toEqual({ status: "loading", description: "" });
    expect(typeof win.useShell).toBe("function");
    expect(typeof win.canvas.onShell).toBe("function");
    win.canvas.stopShell("b1");
    expect(posted).toContainEqual({ type: "canvas.shell_stop", taskId: "b1" });
  });

  it("tsx modules get useShell as a global", () => {
    const doc = buildIframeDocument({ mode: "tsx", compiled: "", sessionId: "s", serverOrigin: "http://x" });
    expect(doc).toContain("var useShell = window.useShell;");
  });
});
