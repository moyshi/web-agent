import { describe, it, expect, beforeEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { Engine } from "@/agent/engine";
import { SessionStore } from "@/agent/session-store";
import { createTestPermissionStore } from "@/agent/permission-store";
import { CANVAS_SYSTEM_PROMPT, buildCanvasSystemPrompt } from "@/agent/system-prompt";
import { sessionThemeOrClassic } from "@/agent/themes";
const CLASSIC = sessionThemeOrClassic(undefined);

/**
 * Viewport awareness in the live-canvas world: the render tools (and
 * their "rendered" results) are gone â€” the live viewport now rides on
 * each slide action's message, and the system prompt keeps the scroll-safe rules.
 */
describe("Viewport-aware scrollable canvas", () => {
  let engine: Engine;
  let store: SessionStore;
  const sessionId = "sess-vp";

  beforeEach(() => {
    store = new SessionStore();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wa-viewport-"));
    engine = new Engine(store, createTestPermissionStore(path.join(tmp, "permissions.json")));
    store.registerSession(sessionId, { workspacePath: tmp });
  });

  it("system prompt teaches full-bleed layout invariants, viewport awareness, and the file contract", () => {
    // full-bleed: no mandatory card skeleton, only scroll + message invariants
    expect(CANVAS_SYSTEM_PROMPT).toContain("6. THE WHOLE WINDOW IS YOURS");
    expect(CANVAS_SYSTEM_PROMPT).toMatch(/fills the canvas window edge to edge/);
    // no card suggested anywhere
    expect(CANVAS_SYSTEM_PROMPT).not.toMatch(/glass|rounded-3xl|skeleton|#content-dock|Mandatory/);
    // borderless frame: edge-to-edge screens, not floating cards
    expect(CANVAS_SYSTEM_PROMPT).toMatch(/borderless frame/);
    expect(CANVAS_SYSTEM_PROMPT).not.toMatch(/centering, card or max-width/);
    expect(CANVAS_SYSTEM_PROMPT).toContain("overflow-y-auto");
    expect(CANVAS_SYSTEM_PROMPT).not.toContain("without scrolling");
    // the live-canvas contract
    expect(CANVAS_SYSTEM_PROMPT).toContain(".claude/web-agent/canvas/SESSION_DIR/main/");
    // per session: the real namespace is substituted, no token left behind
    const forSession = buildCanvasSystemPrompt("sess-vp", CLASSIC);
    expect(forSession).toContain(".claude/web-agent/canvas/sess-vp/main/");
    expect(forSession).toContain(".claude/web-agent/canvas/sess-vp/NAME/");
    expect(forSession).not.toContain("SESSION_DIR");
    expect(buildCanvasSystemPrompt("a/b:..", CLASSIC)).toContain("canvas/a_b___/main/");
    expect(CANVAS_SYSTEM_PROMPT).toContain("main.html");
    expect(CANVAS_SYSTEM_PROMPT).toContain("main.tsx");
    // no blocking tool: the reply is the next user message
    expect(CANVAS_SYSTEM_PROMPT).not.toContain("wait(");
    expect(CANVAS_SYSTEM_PROMPT).toContain("3. THE USER'S REPLY IS YOUR NEXT MESSAGE");
    expect(CANVAS_SYSTEM_PROMPT).not.toContain("notify_thought");
    // canvas-only channel: rule 0, phrased as a fact (no "override" wording)
    expect(CANVAS_SYSTEM_PROMPT).toContain("0. THE CANVAS IS YOUR SCREEN");
    expect(CANVAS_SYSTEM_PROMPT).toMatch(/the user reads only the canvas/);
    expect(CANVAS_SYSTEM_PROMPT).not.toMatch(/override/i);
    // long work: the live task list, not per-step rewrites or run_js patches
    expect(CANVAS_SYSTEM_PROMPT).toContain("7. LONG WORK");
    expect(CANVAS_SYSTEM_PROMPT).toMatch(/task list \(TaskCreate\/TaskUpdate, or\s+TodoWrite\)/);
    expect(CANVAS_SYSTEM_PROMPT).toMatch(/no run_js and no re-save/);
    // each fact once: no separate "Visual language" section
    expect(CANVAS_SYSTEM_PROMPT).not.toContain("Visual language");
    // the dead render tools are not taught anymore
    expect(CANVAS_SYSTEM_PROMPT).not.toMatch(/render_slide|patch_slide|notify_slide|render_tsx|render_html/);
  });

  it("setCanvasViewport stores the live size and getCanvasViewport returns it", () => {
    expect(engine.getCanvasViewport(sessionId)).toBeUndefined();
    engine.setCanvasViewport(sessionId, { width: 1280, height: 720 });
    expect(engine.getCanvasViewport(sessionId)).toEqual({ width: 1280, height: 720 });
  });

  it("a slide action carries the live viewport in the agent's next message", () => {
    engine.setCanvasViewport(sessionId, { width: 800, height: 600 });
    const send = vi.spyOn(engine.runner, "send").mockReturnValue({ steered: false, turn: Promise.resolve() });
    engine.submitSlideAction(sessionId, "main", { action: "go", form_data: { message: "hello" } });
    expect(send).toHaveBeenCalledWith(sessionId, '[Slide Action: go] (canvas 800x600) {"message":"hello"}');
  });

  it("no size note when no viewport was reported", () => {
    const send = vi.spyOn(engine.runner, "send").mockReturnValue({ steered: false, turn: Promise.resolve() });
    engine.submitSlideAction(sessionId, "main", { action: "publish_now" });
    expect(send).toHaveBeenCalledWith(sessionId, "[Slide Action: publish_now]");
  });
});
