/**
 * Activity panel prefs in the app prefs file (~/.claude/web-agent/prefs.json):
 * open by default, per session, the last manual choice as the default of
 * sessions with no state of their own, Auto open off by default, validated
 * PATCH, and a deleted session's entry pruned.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appPrefsPath,
  applyActivityPanelPatch,
  DEFAULT_ACTIVITY_PANEL_PREFS,
  forgetActivityPanelSession,
  getActivityPanelPrefs,
  getSidebarPrefs,
  parseActivityPanelPatch,
  pruneActivityPanelSession,
  resolveActivityPanel,
  setActivityPanelPrefs,
  setSidebarPrefs,
} from "@/agent/app-prefs";
import { GET as getPrefs, PATCH as patchPrefs } from "@/app/api/prefs/route";
import { Engine } from "@/agent/engine";
import { SessionStore } from "@/agent/session-store";
import { createTestPermissionStore } from "@/agent/permission-store";

function tempFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-ap-prefs-")), "prefs.json");
}

const req = (url: string, init?: RequestInit) =>
  new Request(`http://127.0.0.1:3000${url}`, {
    ...init,
    headers: { host: "127.0.0.1:3000", "content-type": "application/json", ...(init?.headers ?? {}) },
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("activity panel prefs (pure)", () => {
  it("defaults: open, Auto open off", () => {
    expect(DEFAULT_ACTIVITY_PANEL_PREFS).toEqual({ open: true, autoOpen: false, width: 380 });
    expect(resolveActivityPanel({})).toEqual({ open: true, autoOpen: false, width: 380 });
    expect(resolveActivityPanel({}, "a")).toEqual({ open: true, autoOpen: false, width: 380 });
  });

  it("a session's own state wins; else the last manual choice", () => {
    const stored = { lastOpen: false, sessions: { a: true } };
    expect(resolveActivityPanel(stored, "a").open).toBe(true);
    expect(resolveActivityPanel(stored, "new").open).toBe(false);
    expect(resolveActivityPanel(stored).open).toBe(false);
  });

  it("a manual open/close sets the session AND the last choice; other sessions keep theirs", () => {
    let s = applyActivityPanelPatch({}, { sessionId: "a", open: false });
    s = applyActivityPanelPatch(s, { sessionId: "b", open: true });
    expect(s).toEqual({ lastOpen: true, sessions: { a: false, b: true } });
    expect(resolveActivityPanel(s, "a").open).toBe(false);
    expect(resolveActivityPanel(s, "c").open).toBe(true);
  });

  it("the Auto open switch alone touches neither sessions nor the last choice", () => {
    expect(applyActivityPanelPatch({ lastOpen: false }, { autoOpen: true })).toEqual({
      lastOpen: false,
      autoOpen: true,
    });
  });

  it("width: global, clamped, kept by open/close patches", () => {
    let s = applyActivityPanelPatch({}, { width: 500 });
    s = applyActivityPanelPatch(s, { sessionId: "a", open: false });
    expect(resolveActivityPanel(s, "b").width).toBe(500);
    expect(parseActivityPanelPatch({ width: 5000 })).toEqual({ width: 720 });
    expect(parseActivityPanelPatch({ width: 10 })).toEqual({ width: 300 });
    expect(() => parseActivityPanelPatch({ width: "wide" })).toThrow(/number/);
  });

  it("prune drops only the deleted session (same object when absent)", () => {
    const s = { lastOpen: false, sessions: { a: true, b: false } };
    expect(pruneActivityPanelSession(s, "a")).toEqual({ lastOpen: false, sessions: { b: false } });
    expect(pruneActivityPanelSession(s, "zzz")).toBe(s);
    expect(pruneActivityPanelSession({}, "a")).toEqual({});
  });

  it("rejects bad patches instead of dropping them", () => {
    expect(() => parseActivityPanelPatch({ open: "yes", sessionId: "a" })).toThrow(/boolean/);
    expect(() => parseActivityPanelPatch({ autoOpen: 1 })).toThrow(/boolean/);
    expect(() => parseActivityPanelPatch({ color: "red" })).toThrow(/Unknown/);
    expect(() => parseActivityPanelPatch({ open: true })).toThrow(/sessionId/);
    expect(() => parseActivityPanelPatch({ open: true, sessionId: "" })).toThrow(/sessionId/);
    expect(() => parseActivityPanelPatch(null)).toThrow();
    expect(() => parseActivityPanelPatch([])).toThrow();
    expect(parseActivityPanelPatch({ open: false, sessionId: "a", autoOpen: true })).toEqual({
      open: false,
      sessionId: "a",
      autoOpen: true,
    });
  });
});

describe("activity panel prefs (file)", () => {
  it("empty file → open + Auto open off", () => {
    expect(getActivityPanelPrefs("a", tempFile())).toEqual({ open: true, autoOpen: false, width: 380 });
  });

  it("saves, merges, keeps the sidebar prefs", () => {
    const file = tempFile();
    setSidebarPrefs({ width: 300 }, file);
    expect(setActivityPanelPrefs({ sessionId: "a", open: false }, file)).toEqual({ open: false, autoOpen: false, width: 380 });
    setActivityPanelPrefs({ autoOpen: true }, file);
    expect(getActivityPanelPrefs("a", file)).toEqual({ open: false, autoOpen: true, width: 380 });
    expect(getActivityPanelPrefs("new", file)).toEqual({ open: false, autoOpen: true, width: 380 });
    expect(getSidebarPrefs(file).width).toBe(300);
  });

  it("bad stored fields fall back to the defaults", () => {
    const file = tempFile();
    fs.writeFileSync(file, JSON.stringify({ activityPanel: { lastOpen: "no", autoOpen: 1, sessions: { a: "x", b: false } } }));
    expect(getActivityPanelPrefs("a", file)).toEqual({ open: true, autoOpen: false, width: 380 });
    expect(getActivityPanelPrefs("b", file).open).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ activityPanel: { width: "x" } }));
    expect(getActivityPanelPrefs("a", file).width).toBe(380);
    fs.writeFileSync(file, JSON.stringify({ activityPanel: { width: 9999 } }));
    expect(getActivityPanelPrefs("a", file).width).toBe(720);
  });

  it("forget removes the session's entry, keeps the last choice", () => {
    const file = tempFile();
    setActivityPanelPrefs({ sessionId: "a", open: true }, file);
    setActivityPanelPrefs({ sessionId: "b", open: false }, file);
    forgetActivityPanelSession("b", file);
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(raw.activityPanel).toEqual({ lastOpen: false, sessions: { a: true } });
  });

  it("forget on a missing file writes nothing", () => {
    const file = tempFile();
    forgetActivityPanelSession("a", file);
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("/api/prefs activityPanel", () => {
  it("PATCH stores a manual close; GET ?session resolves it (and new sessions take the last choice)", async () => {
    const id = `sess-${Date.now()}`;
    const res = await patchPrefs(
      req("/api/prefs", { method: "PATCH", body: JSON.stringify({ activityPanel: { sessionId: id, open: false } }) })
    );
    expect(res.status).toBe(200);
    expect((await res.json()).activityPanel).toEqual({ open: false, autoOpen: false, width: 380 });
    const own = await (await getPrefs(req(`/api/prefs?session=${id}`))).json();
    expect(own.activityPanel.open).toBe(false);
    const other = await (await getPrefs(req("/api/prefs?session=never-seen"))).json();
    expect(other.activityPanel.open).toBe(false);
    // restore the shared state dir's default for other tests
    await patchPrefs(
      req("/api/prefs", { method: "PATCH", body: JSON.stringify({ activityPanel: { sessionId: id, open: true } }) })
    );
    forgetActivityPanelSession(id);
  });

  it("PATCH validates (400 on a bad or empty patch)", async () => {
    for (const body of [{ activityPanel: { open: 1 } }, { activityPanel: { open: true } }, {}]) {
      const res = await patchPrefs(req("/api/prefs", { method: "PATCH", body: JSON.stringify(body) }));
      expect(res.status).toBe(400);
    }
  });
});

describe("session delete", () => {
  it("prunes the session's Activity panel entry", async () => {
    const store = new SessionStore();
    const e = new Engine(
      store,
      createTestPermissionStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-ap-p-")), "p.json"))
    );
    const s = store.createSession({ workspacePath: fs.mkdtempSync(path.join(os.tmpdir(), "wa-ap-del-")) });
    vi.spyOn(e.runner, "deleteSessionById").mockResolvedValue();
    setActivityPanelPrefs({ sessionId: s.sessionId, open: true });
    const before = JSON.parse(fs.readFileSync(appPrefsPath(), "utf8"));
    expect(before.activityPanel.sessions[s.sessionId]).toBe(true);
    await e.deleteSession(s.sessionId);
    const after = JSON.parse(fs.readFileSync(appPrefsPath(), "utf8"));
    expect(after.activityPanel.sessions[s.sessionId]).toBeUndefined();
  });
});
