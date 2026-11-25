import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  appCssFor,
  appCssForSession,
  parseThemeSnapshot,
  builtinThemesDir,
  listThemes,
  parseThemeMd,
  resolveTheme,
  sessionThemeOrClassic,
  snapshotTheme,
  type ThemeRoots,
} from "@/agent/themes";
import { SessionStore, parseSessionSidecar, sessionSidecarPath } from "@/agent/session-store";
import { buildBoxAgentPrompt, buildCanvasSystemPrompt } from "@/agent/system-prompt";
import { buildIframeDocument } from "@/renderer/iframe-document";
import { Engine } from "@/agent/engine";
import { createTestPermissionStore } from "@/agent/permission-store";

function writeTheme(root: string, id: string, files: Record<string, string>): void {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body, "utf8");
}

const md = (name: string, extra = "", taste = "- be bold") =>
  `---\nname: ${name}\ndescription: test theme\n${extra}---\n\n## Taste\n\n${taste}\n`;

describe("THEME.md parsing", () => {
  it("reads frontmatter (comments stripped) and ## sections, ignoring headings inside code fences", () => {
    const parsed = parseThemeMd(
      "---\r\nname: Ocean # nice\r\napp: same\r\n---\r\n## Taste\r\n- blue\r\n## Example\r\n```md\r\n## not a section\r\n```\r\n"
    );
    expect(parsed.meta).toEqual({ name: "Ocean", app: "same" });
    expect(parsed.sections.taste).toBe("- blue");
    expect(parsed.sections.example).toContain("## not a section");
  });
});

describe("theme folders", () => {
  let tmp: string;
  let roots: ThemeRoots;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wa-themes-"));
    roots = { builtin: path.join(tmp, "builtin"), user: path.join(tmp, "user"), project: path.join(tmp, "project") };
    writeTheme(roots.builtin, "classic", { "THEME.md": md("Classic") });
    writeTheme(roots.builtin, "studio", { "THEME.md": md("Studio"), "canvas.css": ":root{--radius:1rem}" });
  });

  it("later roots win on the same id: project > user > built-in", () => {
    writeTheme(roots.user, "studio", { "THEME.md": md("Studio (mine)") });
    writeTheme(roots.project!, "studio", { "THEME.md": md("Studio (repo)") });
    const studio = resolveTheme("studio", roots);
    expect(studio.name).toBe("Studio (repo)");
    expect(studio.source).toBe("project");
    expect(listThemes(roots).map((t) => t.id)).toEqual(["classic", "studio"]);
  });

  it("broken folders are listed with their error, never silently skipped, and cannot be resolved", () => {
    writeTheme(roots.user, "no-taste", { "THEME.md": "---\nname: X\n---\n" });
    writeTheme(roots.user, "own-no-css", { "THEME.md": md("Own", "app: own\n") });
    writeTheme(roots.user, "Bad Name", { "THEME.md": md("Bad") });
    const byId = Object.fromEntries(listThemes(roots).map((e) => [e.id, e]));
    expect(byId["no-taste"]).toMatchObject({ ok: false, error: expect.stringMatching(/Taste/) });
    expect(byId["own-no-css"]).toMatchObject({ ok: false, error: expect.stringMatching(/app\.css/) });
    expect(byId["Bad Name"]).toMatchObject({ ok: false });
    expect(() => resolveTheme("no-taste", roots)).toThrow(/broken/);
    expect(() => resolveTheme("nope", roots)).toThrow(/Unknown theme/);
  });

  it("any CSS is accepted; the app CSS follows app: none | same | own", () => {
    writeTheme(roots.user, "same", { "THEME.md": md("Same", "app: same\n"), "canvas.css": "button{display:none}" });
    writeTheme(roots.user, "own", { "THEME.md": md("Own", "app: own\n"), "canvas.css": "a{}", "app.css": "b{}" });
    expect(appCssFor(resolveTheme("same", roots))).toBe("button{display:none}");
    expect(appCssFor(resolveTheme("own", roots))).toBe("b{}");
    expect(appCssFor(resolveTheme("studio", roots))).toBe("");
  });
});

describe("session theme", () => {
  let tmp: string;
  let store: SessionStore;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wa-sess-theme-"));
    store = new SessionStore();
  });

  it("is snapshot into the sidecar, survives a reload, and is copied on fork", () => {
    const studio = snapshotTheme(resolveTheme("studio", { builtin: builtinThemesDir(), user: "" }));
    const s = store.createSession({ workspacePath: tmp, theme: studio });
    const reloaded = parseSessionSidecar(fs.readFileSync(sessionSidecarPath(s.sessionId), "utf8"));
    expect(reloaded?.theme).toEqual(studio);
    expect(store.forkSession(s.sessionId).theme).toEqual(studio);
  });

  it("carries the app CSS too: the session theme colours the app chrome (Studio: app same → canvas.css)", () => {
    const studio = snapshotTheme(resolveTheme("studio", { builtin: builtinThemesDir(), user: "" }));
    expect(studio.appCss).toBe(studio.canvasCss);
    expect(studio.appCss).toContain("--background");
    expect(sessionThemeOrClassic(undefined).appCss).toBe("");
    const s = store.createSession({ workspacePath: tmp, theme: studio });
    const reloaded = parseSessionSidecar(fs.readFileSync(sessionSidecarPath(s.sessionId), "utf8"));
    expect(reloaded?.theme?.appCss).toBe(studio.appCss);
  });

  it("a restarted server opening a session from another workspace keeps its sidecar (theme not wiped)", () => {
    const studio = snapshotTheme(resolveTheme("studio", { builtin: builtinThemesDir(), user: "" }));
    const s = store.createSession({ workspacePath: tmp, theme: studio });
    const restarted = new SessionStore(); // knows only process.cwd()
    const opened = restarted.registerSession(s.sessionId, { workspacePath: tmp, started: true });
    expect(opened.theme?.id).toBe("studio");
    const onDisk = parseSessionSidecar(fs.readFileSync(sessionSidecarPath(s.sessionId), "utf8"));
    expect(onDisk?.theme?.id).toBe("studio");
  });

  it("app colours are read live by theme id, so sessions saved without appCss get them too", () => {
    const roots = { builtin: builtinThemesDir(), user: "" };
    const studio = snapshotTheme(resolveTheme("studio", roots));
    const { appCss: _drop, ...old } = studio;
    const oldSnapshot = parseThemeSnapshot(old); // sidecar from before app colours
    expect(oldSnapshot?.appCss).toBe("");
    expect(appCssForSession(oldSnapshot ?? undefined, roots)).toBe(studio.canvasCss);
    expect(appCssForSession(undefined, roots)).toBe(""); // legacy session = Classic
    // Theme folder gone → the session's own copy.
    expect(appCssForSession({ ...studio, id: "gone" }, roots)).toBe(studio.appCss);
  });

  it("reaches the agent runner through the engine's session port (regression: it was dropped)", () => {
    const studio = snapshotTheme(resolveTheme("studio", { builtin: builtinThemesDir(), user: "" }));
    const s = store.createSession({ workspacePath: tmp, theme: studio });
    const engine = new Engine(store, createTestPermissionStore(path.join(tmp, "permissions.json")));
    expect(engine.getSession(s.sessionId)?.theme).toEqual(studio);
  });

  it("can change before the first message and is fixed after it", () => {
    const classic = sessionThemeOrClassic(undefined);
    const s = store.createSession({ workspacePath: tmp });
    expect(store.setSessionTheme(s.sessionId, classic).theme?.id).toBe("classic");
    store.markStarted(s.sessionId);
    expect(() => store.setSessionTheme(s.sessionId, classic)).toThrow(/fixed once the session has started/);
  });

  it("sessions from before themes are Classic (the original taste, verbatim)", () => {
    const legacy = parseSessionSidecar(JSON.stringify({ sessionId: "old", workspacePath: tmp }));
    expect(legacy?.theme).toBeUndefined();
    const theme = sessionThemeOrClassic(legacy?.theme);
    expect(theme.id).toBe("classic");
    expect(theme.taste).toContain("no gradients or glow");
  });
});

describe("theme in the agents' prompts", () => {
  const studio = snapshotTheme(resolveTheme("studio", { builtin: builtinThemesDir(), user: "" }));

  it("main and box prompts carry the session theme's Taste + Example and the precedence rule", () => {
    const main = buildCanvasSystemPrompt("s1", studio);
    const box = buildBoxAgentPrompt("charts", "s1", studio);
    for (const p of [main, box]) {
      expect(p).toContain("## Theme: Studio");
      expect(p).toContain(studio.taste);
      expect(p).toContain("what the user asks > this theme > your own idea");
      expect(p).not.toContain("no gradients or glow");
    }
    // The boxes section still follows the theme in the main prompt.
    expect(main.indexOf("## Theme: Studio")).toBeLessThan(main.indexOf("## Sub-agent boxes"));
  });

  it("theme text is never rewritten by the NAME / SESSION_DIR substitutions", () => {
    const custom = { ...studio, taste: "- label every NAME field; keep SESSION_DIR literal" };
    expect(buildBoxAgentPrompt("charts", "s1", custom)).toContain("- label every NAME field; keep SESSION_DIR literal");
  });
});

describe("theme CSS on canvas pages", () => {
  it("links the session theme after the kit (both modes) and before the agent's own CSS", () => {
    const html = buildIframeDocument({ html: "<p>x</p>", css: "p{}", sessionId: "s 1", serverOrigin: "http://h" });
    const kit = html.indexOf("/canvas/vendor/ui-kit.css");
    const theme = html.indexOf('href="/api/canvas/theme/s%201"');
    expect(kit).toBeGreaterThan(-1);
    expect(theme).toBeGreaterThan(kit);
    expect(html.indexOf("data-canvas-node-css")).toBeGreaterThan(theme);
    const tsx = buildIframeDocument({ mode: "tsx", compiled: "", sessionId: "s1", serverOrigin: "http://h" });
    expect(tsx).toContain('href="/api/canvas/theme/s1"');
    expect(buildIframeDocument({ html: "<p/>" })).not.toContain("/api/canvas/theme/");
  });
});
