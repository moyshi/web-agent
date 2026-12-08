/**
 * Tests: session history sidebar.
 *
 *  - server list: Claude Code's own list, only sessions with a web-agent
 *    record; title order /rename → summary → first prompt; fork tag
 *  - live feed: status flips (working / waiting / idle), rows pushed on
 *    turn end / rename
 *  - view model: grouping + sorting, current folder first, "New session",
 *    filter across folders, live event reducer, Ctrl+B
 *  - prefs: open / width / don't-ask-again in the app's prefs file
 *  - routes: GET /api/sessions/sidebar, POST rename, PATCH /api/prefs
 */

import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { Engine, defaultEngine } from "@/agent/engine";
import { SessionStore, defaultSessionManager } from "@/agent/session-store";
import { createTestPermissionStore } from "@/agent/permission-store";
import { SessionIndex } from "@/agent/session-index";
import { transcriptSessionId, watchTranscripts } from "@/agent/session-index-watcher";
import {
  SessionListFeed,
  sidebarStatus,
  sidebarTitle,
  type SessionListEvent,
  type SidebarSession,
} from "@/agent/session-list";
import {
  INITIAL_SIDEBAR_LIST,
  applyListEvent,
  createSingleFlight,
  mergeLoadedPrefs,
  sidebarListReducer,
  type SessionListStreamEvent,
  type SidebarListState,
  folderKey,
  folderName,
  groupSessions,
  isActivityToggleKey,
  isSidebarToggleKey,
  timeAgo,
} from "@/lib/session-sidebar";
import { ACTIVITY_PANEL_WIDTH, SESSIONS_PANEL_WIDTH, clampPanelWidth } from "@/lib/panel-width";
import {
  appPrefsPath,
  DEFAULT_SIDEBAR_PREFS,
  getSidebarPrefs,
  parseSidebarPatch,
  setSidebarPrefs,
} from "@/agent/app-prefs";
import { appStateDir } from "@/agent/app-paths";
import { GET as getSidebar } from "@/app/api/sessions/sidebar/route";
import { POST as postRename } from "@/app/api/sessions/[sessionId]/rename/route";
import { PATCH as patchPrefs } from "@/app/api/prefs/route";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const req = (url: string, init?: RequestInit) =>
  new Request(`http://127.0.0.1:3000${url}`, {
    ...init,
    headers: { host: "127.0.0.1:3000", "content-type": "application/json", ...(init?.headers ?? {}) },
  });

function sdkInfo(p: Partial<SDKSessionInfo> & { sessionId: string }): SDKSessionInfo {
  return { summary: "", lastModified: 0, ...p };
}

function row(p: Partial<SidebarSession> & { sessionId: string }): SidebarSession {
  return { title: p.sessionId, folder: "C:\\work\\a", lastModified: 0, status: "idle", forked: false, ...p };
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------- server list

describe("server list", () => {
  it("titles: /rename title, then auto summary, then first prompt", () => {
    expect(sidebarTitle({ customTitle: "Mine", summary: "Auto", firstPrompt: "hi" })).toBe("Mine");
    expect(sidebarTitle({ customTitle: " ", summary: "Auto", firstPrompt: "hi" })).toBe("Auto");
    expect(sidebarTitle({ summary: "", firstPrompt: "hi there" })).toBe("hi there");
    expect(sidebarTitle({ summary: "" })).toBe("Untitled session");
  });

  it("maps native status to the dot", () => {
    expect(sidebarStatus("running")).toBe("working");
    for (const s of ["ready", "completed", "background_work", "interrupted", "failed", undefined] as const) {
      expect(sidebarStatus(s)).toBe("idle");
    }
  });

  it("keeps only sessions with a web-agent record, newest first, fork tagged", async () => {
    const index = new SessionIndex({
      listSessions: async () => [
        sdkInfo({ sessionId: "old", summary: "Old", lastModified: 10, cwd: "/w" }),
        sdkInfo({ sessionId: "terminal", summary: "CLI only", lastModified: 99, cwd: "/w" }),
        sdkInfo({ sessionId: "new", summary: "New", lastModified: 50, cwd: "/x" }),
      ],
      sessionInfo: async () => undefined,
      findRecord: (id) =>
        id === "terminal" ? undefined : { workspacePath: "/w", ...(id === "new" ? { isForkedFrom: "old" } : {}) },
      status: (id) => (id === "new" ? "working" : "idle"),
    });
    await index.ready();
    const rows = index.snapshot();
    expect(rows.map((r) => r.sessionId)).toEqual(["new", "old"]);
    expect(rows[0]).toMatchObject({ title: "New", folder: "/x", status: "working", forked: true });
    expect(rows[1]).toMatchObject({ forked: false, folder: "/w" });
  });

  it("engine: record check reads the sidecar in the session's own cwd", async () => {
    const ws = tempDir("wa-sb-ws-");
    const store = new SessionStore();
    const engine = new Engine(store, createTestPermissionStore(path.join(tempDir("wa-sb-p-"), "p.json")));
    const mine = store.createSession({ workspacePath: ws });
    // A fresh store (server restart) still finds it through the sidecar.
    const engine2 = new Engine(new SessionStore(), createTestPermissionStore(path.join(tempDir("wa-sb-p-"), "p.json")));
    for (const e of [engine, engine2]) {
      vi.spyOn(e.runner, "listAllSessions").mockResolvedValue([
        sdkInfo({ sessionId: mine.sessionId, summary: "Mine", lastModified: 5, cwd: ws }),
        sdkInfo({ sessionId: "11111111-2222-4333-8444-555555555555", summary: "Terminal", lastModified: 9, cwd: ws }),
      ]);
      const rows = await e.listSidebarSessions();
      expect(rows.map((r) => r.title)).toEqual(["Mine"]);
    }
  });

  it("SDK errors propagate (no silent empty list), and the next request retries", async () => {
    const e = new Engine(new SessionStore(), createTestPermissionStore(path.join(tempDir("wa-sb-p-"), "p.json")));
    const list = vi.spyOn(e.runner, "listAllSessions").mockRejectedValueOnce(new Error("transcripts unreadable"));
    await expect(e.listSidebarSessions()).rejects.toThrow("transcripts unreadable");
    list.mockResolvedValueOnce([]);
    await expect(e.listSidebarSessions()).resolves.toEqual([]);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("GET /api/sessions/sidebar returns the rows (from the index, listed once)", async () => {
    const ws = tempDir("wa-sb-route-");
    const s = defaultSessionManager.createSession({ workspacePath: ws });
    const list = vi.spyOn(defaultEngine.runner, "listAllSessions").mockResolvedValue([
      sdkInfo({ sessionId: s.sessionId, summary: "Route row", lastModified: 1, cwd: ws }),
    ]);
    const res = await getSidebar(req("/api/sessions/sidebar"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.sessions).toEqual([
      { sessionId: s.sessionId, title: "Route row", folder: ws, lastModified: 1, status: "idle", forked: false },
    ]);
    await getSidebar(req("/api/sessions/sidebar"));
    expect(list).toHaveBeenCalledTimes(1);
  });
});

// --------------------------------------------------------------- session index

describe("session index", () => {
  function deps(over: Partial<ConstructorParameters<typeof SessionIndex>[0]> = {}) {
    const records = new Set(["a", "b"]);
    return {
      records,
      d: {
        listSessions: vi.fn(async () => [
          sdkInfo({ sessionId: "a", summary: "A", lastModified: 1 }),
          sdkInfo({ sessionId: "b", summary: "B", lastModified: 2 }),
        ]),
        sessionInfo: vi.fn(async (id: string) => sdkInfo({ sessionId: id, summary: `${id} fresh`, lastModified: 9 })),
        findRecord: (id: string) => (records.has(id) ? { workspacePath: "/w" } : undefined),
        status: () => "idle" as const,
        ...over,
      },
    };
  }

  it("concurrent ready() calls share one listing", async () => {
    const { d } = deps();
    const index = new SessionIndex(d);
    await Promise.all([index.ready(), index.ready(), index.ready()]);
    await index.ready();
    expect(d.listSessions).toHaveBeenCalledTimes(1);
    expect(index.snapshot().map((r) => r.sessionId)).toEqual(["b", "a"]);
  });

  it("refresh updates one row; a session without a record is dropped", async () => {
    const { d, records } = deps();
    const index = new SessionIndex(d);
    await index.ready();
    const row = await index.refresh("a");
    expect(row).toMatchObject({ sessionId: "a", title: "a fresh", lastModified: 9 });
    expect(index.snapshot()[0].sessionId).toBe("a");
    records.delete("b");
    expect(await index.refresh("b")).toBeUndefined();
    expect(index.has("b")).toBe(false);
    expect(d.listSessions).toHaveBeenCalledTimes(1);
  });

  it("a refresh during the build is not overwritten by the (older) listing", async () => {
    let release!: () => void;
    const { d } = deps({
      listSessions: vi.fn(async () => {
        await new Promise<void>((r) => (release = r));
        return [sdkInfo({ sessionId: "a", summary: "stale", lastModified: 1 })];
      }),
    });
    const index = new SessionIndex(d);
    const building = index.ready();
    await index.refresh("a");
    release();
    await building;
    expect(index.snapshot()[0].title).toBe("a fresh");
  });

  it("remove drops the row; a removed session stays removed", async () => {
    const { d, records } = deps();
    const index = new SessionIndex(d);
    await index.ready();
    records.delete("a");
    expect(index.remove("a")).toBe(true);
    expect(index.remove("a")).toBe(false);
    expect(index.snapshot().map((r) => r.sessionId)).toEqual(["b"]);
  });

  it("engine: delete pushes a remove event", async () => {
    const store = new SessionStore();
    const e = new Engine(store, createTestPermissionStore(path.join(tempDir("wa-sb-p-"), "p.json")));
    const s = store.createSession({ workspacePath: tempDir("wa-sb-del-") });
    vi.spyOn(e.runner, "listAllSessions").mockResolvedValue([sdkInfo({ sessionId: s.sessionId, summary: "X" })]);
    vi.spyOn(e.runner, "deleteSessionById").mockResolvedValue();
    await e.listSidebarSessions();
    const events: SessionListEvent[] = [];
    e.sessionList.subscribe((ev) => events.push(ev));
    await e.deleteSession(s.sessionId);
    expect(events).toContainEqual({ kind: "remove", sessionId: s.sessionId });
    expect(await e.listSidebarSessions()).toEqual([]);
  });
});

describe("transcript watcher", () => {
  it("maps a transcript file name to its session id", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    expect(transcriptSessionId(`C--Users-x-proj${path.sep}${id}.jsonl`)).toBe(id);
    expect(transcriptSessionId(`proj/${id}/subagents/agent-1.jsonl`)).toBeUndefined();
    expect(transcriptSessionId("proj/notes.txt")).toBeUndefined();
    expect(transcriptSessionId(null)).toBeUndefined();
  });

  it("reports one change per burst of writes", async () => {
    const root = tempDir("wa-sb-watch-");
    const project = path.join(root, "C--proj");
    fs.mkdirSync(project);
    const id = "11111111-2222-4333-8444-555555555555";
    const seen: string[] = [];
    const stop = watchTranscripts(root, (sid) => seen.push(sid), 100);
    try {
      await stop.ready;
      const file = path.join(project, `${id}.jsonl`);
      for (let i = 0; i < 5; i++) fs.appendFileSync(file, `{"n":${i}}\n`);
      await vi.waitFor(() => expect(seen).toEqual([id]), { timeout: 3000 });
      await new Promise((r) => setTimeout(r, 250));
      expect(seen).toEqual([id]);
    } finally {
      stop();
    }
  });

  it("a missing root is reported, not thrown", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stop = watchTranscripts(path.join(tempDir("wa-sb-nowatch-"), "missing"), () => {});
    expect(warn).toHaveBeenCalled();
    stop();
  });
});

// ------------------------------------------------------------------ live feed

describe("live feed", () => {
  function setup() {
    const ws = tempDir("wa-sb-live-");
    const store = new SessionStore();
    const engine = new Engine(store, createTestPermissionStore(path.join(tempDir("wa-sb-p-"), "p.json")));
    const session = store.createSession({ workspacePath: ws });
    const events: SessionListEvent[] = [];
    engine.sessionList.subscribe((e) => events.push(e));
    const info = vi
      .spyOn(engine.runner, "sessionInfo")
      .mockResolvedValue(sdkInfo({ sessionId: session.sessionId, summary: "Fresh title", lastModified: 77, cwd: ws }));
    return { engine, store, session, events, info, ws };
  }

  it("pushes working status, and a fresh row when the turn ends", async () => {
    const { engine, session, events } = setup();
    engine.setStatus(session.sessionId, "running");
    expect(events).toEqual([{ kind: "status", sessionId: session.sessionId, status: "working" }]);
    engine.setStatus(session.sessionId, "ready");
    await vi.waitFor(() => expect(events.some((e) => e.kind === "upsert")).toBe(true));
    expect(events).toContainEqual({ kind: "status", sessionId: session.sessionId, status: "idle" });
    expect(events.find((e) => e.kind === "upsert")).toMatchObject({
      kind: "upsert",
      change: "done",
      session: { sessionId: session.sessionId, title: "Fresh title", lastModified: 77 },
    });
  });

  it("first message (SDK init) pushes the row as new", async () => {
    const { engine, session, events } = setup();
    engine.markStarted(session.sessionId);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({ kind: "upsert", change: "new" });
  });

  it("no transcript summary yet → nothing pushed", async () => {
    const { engine, session, events, info } = setup();
    info.mockResolvedValue(undefined);
    engine.publishListRow(session.sessionId, "new");
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual([]);
  });

  it("an open approval card makes the dot amber", () => {
    const { engine, session } = setup();
    vi.spyOn(engine.broker, "pendingCount").mockReturnValue(1);
    expect(engine.sidebarStatus(session.sessionId)).toBe("waiting");
  });

  it("rename goes through the SDK and is pushed live", async () => {
    const { engine, session, events } = setup();
    const rename = vi.spyOn(engine.runner, "renameSessionById").mockResolvedValue();
    await engine.renameSession(session.sessionId, "Better");
    expect(rename).toHaveBeenCalledWith(session.sessionId, "Better", session.workspacePath);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({ kind: "upsert", change: "renamed" });
  });

  it("nothing is computed when the index is not built and no sidebar is listening", () => {
    const store = new SessionStore();
    const engine = new Engine(store, createTestPermissionStore(path.join(tempDir("wa-sb-p-"), "p.json")));
    const s = store.createSession({ workspacePath: tempDir("wa-sb-q-") });
    const info = vi.spyOn(engine.runner, "sessionInfo");
    engine.setStatus(s.sessionId, "ready");
    expect(info).not.toHaveBeenCalled();
  });

  it("feed: a throwing listener does not break the others; unsubscribe works", () => {
    const feed = new SessionListFeed();
    const got: SessionListEvent[] = [];
    feed.subscribe(() => {
      throw new Error("closed");
    });
    const off = feed.subscribe((e) => got.push(e));
    const ev: SessionListEvent = { kind: "status", sessionId: "a", status: "working" };
    feed.publish(ev);
    off();
    feed.publish(ev);
    expect(got).toEqual([ev]);
    expect(feed.size).toBe(1);
  });
});

// --------------------------------------------------------------- rename route

describe("POST /api/sessions/:id/rename", () => {
  it("rejects an empty title", async () => {
    const res = await postRename(req("/x", { method: "POST", body: JSON.stringify({ title: "  " }) }), {
      params: Promise.resolve({ sessionId: "whatever" }),
    });
    expect(res.status).toBe(400);
  });

  it("unknown session → 404", async () => {
    const res = await postRename(req("/x", { method: "POST", body: JSON.stringify({ title: "T" }) }), {
      params: Promise.resolve({ sessionId: "deadbeef-0000-4000-8000-00000000abcd" }),
    });
    expect(res.status).toBe(404);
  });

  it("renames a web-agent session", async () => {
    const s = defaultSessionManager.createSession({ workspacePath: tempDir("wa-sb-rn-") });
    const rename = vi.spyOn(defaultEngine.runner, "renameSessionById").mockResolvedValue();
    const res = await postRename(req("/x", { method: "POST", body: JSON.stringify({ title: " New name " }) }), {
      params: Promise.resolve({ sessionId: s.sessionId }),
    });
    expect(res.status).toBe(200);
    expect(rename).toHaveBeenCalledWith(s.sessionId, "New name", s.workspacePath);
  });
});

// ----------------------------------------------------------------- view model

describe("view model", () => {
  const now = 1_000_000_000;

  it("groups by folder: current first, others by newest session; rows newest first", () => {
    const groups = groupSessions(
      [
        row({ sessionId: "a1", folder: "C:\\work\\a", lastModified: 5 }),
        row({ sessionId: "b1", folder: "C:\\work\\b", lastModified: 30 }),
        row({ sessionId: "c1", folder: "C:\\work\\c", lastModified: 20 }),
        row({ sessionId: "a2", folder: "c:/work/a/", lastModified: 50 }),
      ],
      { currentFolder: "C:\\work\\c", now }
    );
    expect(groups.map((g) => g.name)).toEqual(["c", "a", "b"]);
    expect(groups[0].isCurrent).toBe(true);
    expect(groups[1].sessions.map((s) => s.sessionId)).toEqual(["a2", "a1"]);
  });

  it("the session you're in shows as 'New session' until it's in the list", () => {
    const groups = groupSessions([row({ sessionId: "x", folder: "/p", lastModified: 1 })], {
      currentFolder: "/q",
      currentSessionId: "me",
      now,
    });
    expect(groups[0]).toMatchObject({ folder: "/q", isCurrent: true });
    expect(groups[0].sessions[0]).toMatchObject({ sessionId: "me", title: "New session" });
    // Once listed, the real row wins.
    const listed = groupSessions([row({ sessionId: "me", folder: "/q", title: "Real" })], {
      currentFolder: "/q",
      currentSessionId: "me",
    });
    expect(listed[0].sessions).toHaveLength(1);
    expect(listed[0].sessions[0].title).toBe("Real");
  });

  it("start page: the picked folder gets a group even with no sessions", () => {
    const groups = groupSessions([row({ sessionId: "x", folder: "/p", lastModified: 1 })], { currentFolder: "/picked" });
    expect(groups.map((g) => [g.folder, g.isCurrent, g.sessions.length])).toEqual([
      ["/picked", true, 0],
      ["/p", false, 1],
    ]);
  });

  it("filter matches titles across every folder (case-insensitive)", () => {
    const groups = groupSessions(
      [
        row({ sessionId: "1", title: "Fix login bug", folder: "/a" }),
        row({ sessionId: "2", title: "Write docs", folder: "/a" }),
        row({ sessionId: "3", title: "LOGIN page", folder: "/b" }),
      ],
      { currentFolder: "/c", filter: "login" }
    );
    expect(groups.flatMap((g) => g.sessions.map((s) => s.sessionId)).sort()).toEqual(["1", "3"]);
    expect(groups.some((g) => g.folder === "/c")).toBe(false);
  });

  it("live events: status flip, upsert of a known row, new row on top", () => {
    const rows = [row({ sessionId: "a" }), row({ sessionId: "b" })];
    const flipped = applyListEvent(rows, { kind: "status", sessionId: "b", status: "waiting" });
    expect(flipped[1].status).toBe("waiting");
    expect(applyListEvent(rows, { kind: "status", sessionId: "zzz", status: "working" })).toBe(rows);
    const renamed = applyListEvent(rows, { kind: "upsert", change: "renamed", session: row({ sessionId: "a", title: "R" }) });
    expect(renamed.map((r) => r.title)).toEqual(["R", "b"]);
    const added = applyListEvent(rows, { kind: "upsert", change: "new", session: row({ sessionId: "c" }) });
    expect(added.map((r) => r.sessionId)).toEqual(["c", "a", "b"]);
  });

  it("folder helpers + time ago + Ctrl+B", () => {
    expect(folderKey("C:\\Work\\A\\")).toBe(folderKey("c:/work/a"));
    expect(folderKey("/Users/x")).not.toBe(folderKey("/users/x"));
    expect(folderName("C:\\Users\\alice\\web-agent")).toBe("web-agent");
    expect(timeAgo(now - 10_000, now)).toBe("now");
    expect(timeAgo(now - 5 * 60_000, now)).toBe("5m");
    expect(timeAgo(now - 3 * 3600_000, now)).toBe("3h");
    expect(timeAgo(now - 2 * 86400_000, now)).toBe("2d");
    expect(timeAgo(now - 14 * 86400_000, now)).toBe("2w");
    const k = { key: "b", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
    expect(isSidebarToggleKey(k)).toBe(true);
    expect(isSidebarToggleKey({ ...k, ctrlKey: false })).toBe(false);
    expect(isSidebarToggleKey({ ...k, shiftKey: true })).toBe(false);
    expect(isSidebarToggleKey({ ...k, altKey: true })).toBe(false);
    // Ctrl+Alt+B is the Activity panel's twin shortcut (⌥B types "∫" on macOS: matched by code).
    expect(isActivityToggleKey({ ...k, altKey: true })).toBe(true);
    expect(isActivityToggleKey({ ...k, key: "∫", code: "KeyB", ctrlKey: false, metaKey: true, altKey: true })).toBe(true);
    expect(isActivityToggleKey(k)).toBe(false);
    expect(isActivityToggleKey({ ...k, altKey: true, shiftKey: true })).toBe(false);
  });

  it("panel widths: clamped to each panel's limits, bad → default", () => {
    expect(clampPanelWidth(9999, SESSIONS_PANEL_WIDTH)).toBe(520);
    expect(clampPanelWidth(10, ACTIVITY_PANEL_WIDTH)).toBe(300);
    expect(clampPanelWidth(NaN, ACTIVITY_PANEL_WIDTH)).toBe(380);
    expect(clampPanelWidth(300.6, SESSIONS_PANEL_WIDTH)).toBe(301);
  });
});

// ------------------------------------------------------- client state machine

describe("sidebar list sync (stream only)", () => {
  const stream = (s: SidebarListState, event: SessionListStreamEvent) => sidebarListReducer(s, { type: "stream", event });

  it("skeleton until the snapshot; then live changes apply to it", () => {
    expect(INITIAL_SIDEBAR_LIST.loaded).toBe(false);
    let s = stream(INITIAL_SIDEBAR_LIST, { kind: "snapshot", sessions: [row({ sessionId: "a" }), row({ sessionId: "b" })] });
    expect(s.loaded).toBe(true);
    s = stream(s, { kind: "status", sessionId: "a", status: "working" });
    s = stream(s, { kind: "upsert", change: "new", session: row({ sessionId: "c" }) });
    s = stream(s, { kind: "remove", sessionId: "b" });
    expect(s.rows.map((r) => [r.sessionId, r.status])).toEqual([
      ["c", "idle"],
      ["a", "working"],
    ]);
  });

  it("a reconnect's snapshot replaces the rows and clears an earlier failure", () => {
    let s = stream(INITIAL_SIDEBAR_LIST, { kind: "failed", error: "transcripts unreadable" });
    expect(s).toMatchObject({ loaded: true, error: "transcripts unreadable" });
    s = stream(s, { kind: "snapshot", sessions: [row({ sessionId: "x" })] });
    expect(s).toMatchObject({ error: null, rows: [{ sessionId: "x" }] });
  });

  it("local rename shows at once; dismiss clears the error", () => {
    let s = stream(INITIAL_SIDEBAR_LIST, { kind: "snapshot", sessions: [row({ sessionId: "a", title: "Old" })] });
    s = sidebarListReducer(s, { type: "localRename", sessionId: "a", title: "New" });
    expect(s.rows[0].title).toBe("New");
    s = stream(s, { kind: "failed", error: "boom" });
    expect(sidebarListReducer(s, { type: "dismissError" }).error).toBeNull();
  });
});

describe("sidebar prefs merge + single flight", () => {
  it("a prefs fetch resolving after the user's Ctrl+B does not undo it", () => {
    const server = { open: true, width: 300, skipLeaveConfirm: false };
    const local = { open: false, width: 260, skipLeaveConfirm: false };
    expect(mergeLoadedPrefs(server, local, new Set(["open"] as const))).toEqual({
      open: false,
      width: 300,
      skipLeaveConfirm: false,
    });
    expect(mergeLoadedPrefs(server, local, new Set())).toEqual(server);
  });

  it("a second create while one runs is refused (no double session)", async () => {
    const flight = createSingleFlight();
    let release!: () => void;
    let calls = 0;
    const create = () => {
      calls++;
      return new Promise<void>((r) => (release = r));
    };
    const first = flight.run(create);
    expect(first).toBeDefined();
    expect(flight.run(create)).toBeUndefined();
    expect(calls).toBe(1);
    release();
    await first;
    expect(flight.running).toBe(false);
    expect(flight.run(async () => {})).toBeDefined();
  });
});

// ---------------------------------------------------------------------- prefs

describe("sidebar prefs (app prefs file)", () => {
  it("defaults: open, 260px, ask before leaving", () => {
    const file = path.join(tempDir("wa-sb-prefs-"), "prefs.json");
    expect(getSidebarPrefs(file)).toEqual(DEFAULT_SIDEBAR_PREFS);
    expect(DEFAULT_SIDEBAR_PREFS).toEqual({ open: true, width: 260, skipLeaveConfirm: false });
  });

  it("saves + merges, clamps width", () => {
    const dir = tempDir("wa-sb-prefs-");
    const file = path.join(dir, "prefs.json");
    setSidebarPrefs({ open: false }, file);
    setSidebarPrefs({ width: 9999, skipLeaveConfirm: true }, file);
    expect(getSidebarPrefs(file)).toEqual({ open: false, width: 520, skipLeaveConfirm: true });
  });

  it("lives in the app state dir (~/.claude/web-agent/prefs.json)", () => {
    expect(appPrefsPath()).toBe(path.join(appStateDir(), "prefs.json"));
  });

  it("rejects bad patches instead of dropping them", () => {
    expect(() => parseSidebarPatch({ open: "yes" })).toThrow(/boolean/);
    expect(() => parseSidebarPatch({ color: "red" })).toThrow(/Unknown/);
    expect(() => parseSidebarPatch(null)).toThrow();
    expect(parseSidebarPatch({ width: 100 })).toEqual({ width: 180 });
  });

  it("PATCH /api/prefs validates (400 on a bad patch)", async () => {
    const res = await patchPrefs(req("/api/prefs", { method: "PATCH", body: JSON.stringify({ sidebar: { open: 1 } }) }));
    expect(res.status).toBe(400);
  });
});
