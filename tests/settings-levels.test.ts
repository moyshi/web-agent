/**
 * Settings levels + per-folder settings: project / local settings.json come
 * from the session's folder (its cwd), like Claude Code. Level → file,
 * folder validation, the per-folder agent env and caches, badges, and the
 * settings.json editor route on project / local files.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { folderKey, isSettingsLevel, settingsLevelFiles, settingsLevelPath } from "@/agent/settings-levels";
import { resetCurrentWorkspace, setCurrentWorkspace } from "@/agent/app-prefs";
import { readSettingsEnvs, resolveConnection } from "@/agent/connection";
import { buildAgentEnv } from "@/agent/auth";
import { AgentSdkRunner, type SdkQueryFn } from "@/agent/sdk-runner";
import { PermissionBroker } from "@/agent/permission-broker";
import { createTestPermissionStore } from "@/agent/permission-store";
import { defaultEngine } from "@/agent/engine";
import { GET as getJson, PUT as putJson } from "@/app/api/settings/claude-json/route";
import { GET as getSettings, PATCH as patchSettings } from "@/app/api/settings/route";
import { PROJECT_SHARED_WARNING, folderName, settingsHref, sessionIdOfPath, sourceLabel } from "@/lib/connection-labels";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "wa-levels-"));
}

const loopback = (url: string, init?: RequestInit) =>
  new Request(`http://127.0.0.1:3000${url}`, { ...init, headers: { host: "127.0.0.1:3000", ...(init?.headers ?? {}) } });

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetCurrentWorkspace();
});

/** The current project = `folder` (the start screen's), with a temp User config dir. */
function useProject(folder: string): { config: string } {
  const config = tmp();
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  setCurrentWorkspace(folder);
  return { config };
}

describe("level → file", () => {
  it("maps user / project / local like Claude Code", () => {
    const env = { CLAUDE_CONFIG_DIR: path.join("/h", ".claude") };
    const folder = path.resolve("/code/app");
    expect(settingsLevelPath("user", folder, env)).toBe(path.join("/h", ".claude", "settings.json"));
    expect(settingsLevelPath("project", folder, env)).toBe(path.join(folder, ".claude", "settings.json"));
    expect(settingsLevelPath("local", folder, env)).toBe(path.join(folder, ".claude", "settings.local.json"));
    expect(isSettingsLevel("project")).toBe(true);
    expect(isSettingsLevel("web-agent")).toBe(false);
    expect(isSettingsLevel("../x")).toBe(false);
  });
});

describe("no folder picker", () => {
  it("the folder-choices route is gone", () => {
    expect(fs.existsSync(path.join(process.cwd(), "src", "app", "api", "settings", "folders"))).toBe(false);
  });

  it("settingsLevelFiles: user, project, local, lowest first; the shared file once", () => {
    const home = tmp();
    const config = path.join(home, ".claude");
    const folder = tmp();
    expect(settingsLevelFiles(folder, { CLAUDE_CONFIG_DIR: config })).toEqual([
      path.join(config, "settings.json"),
      path.join(folder, ".claude", "settings.json"),
      path.join(folder, ".claude", "settings.local.json"),
    ]);
    expect(settingsLevelFiles(home, { CLAUDE_CONFIG_DIR: config })).toHaveLength(2);
  });
});

describe("per-folder env", () => {
  it("project / local settings.json come from the session's folder", () => {
    const home = tmp();
    const one = tmp();
    const two = tmp();
    writeJson(path.join(home, "settings.json"), { env: { ANTHROPIC_BASE_URL: "https://user" } });
    writeJson(path.join(one, ".claude", "settings.json"), { env: { ANTHROPIC_API_KEY: "key-one" } });
    writeJson(path.join(two, ".claude", "settings.local.json"), { env: { ANTHROPIC_API_KEY: "key-two-local" } });
    const env = { CLAUDE_CONFIG_DIR: home };

    const envOne = buildAgentEnv({}, readSettingsEnvs(one, env));
    const envTwo = buildAgentEnv({}, readSettingsEnvs(two, env));
    expect(envOne).toMatchObject({ ANTHROPIC_API_KEY: "key-one", ANTHROPIC_BASE_URL: "https://user" });
    expect(envTwo).toMatchObject({ ANTHROPIC_API_KEY: "key-two-local", ANTHROPIC_BASE_URL: "https://user" });

    // The "in use" view names the level and the project.
    const key = resolveConnection({}, readSettingsEnvs(one, env)).find((f) => f.key === "ANTHROPIC_API_KEY")!;
    expect(key.values[0]).toMatchObject({ source: "settings:project", folder: one });
    expect(sourceLabel(key.values[0])).toBe(`Project · ${path.basename(one)}`);
    expect(sourceLabel({ source: "settings:user" })).toBe("User");
    expect(sourceLabel({ source: "env" })).toBe("env var");
  });

  it("a session in the config folder's parent reads the shared file once (as user)", () => {
    const home = tmp();
    const config = path.join(home, ".claude");
    writeJson(path.join(config, "settings.json"), { env: { ANTHROPIC_API_KEY: "u" } });
    const envs = readSettingsEnvs(home, { CLAUDE_CONFIG_DIR: config });
    expect(envs.map((e) => e.source)).toEqual(["settings:user", "settings:local"]);
  });

  it("folderKey ignores case where the file system does", () => {
    const dir = tmp();
    if (process.platform === "win32") expect(folderKey(dir.toUpperCase())).toBe(folderKey(dir.toLowerCase()));
    expect(folderKey(path.join(dir, "."))).toBe(folderKey(dir));
  });
});

describe("runner caches per folder", () => {
  /** A runner whose probes answer by the probe's own env key (counted per folder). */
  function runner(folders: Record<string, string>) {
    const probes: Array<{ cwd: string; key?: string }> = [];
    const store = createTestPermissionStore(path.join(tmp(), "permissions.json"));
    const r = new AgentSdkRunner({
      store,
      broker: new PermissionBroker({ store, emitRequest: () => {}, emitResolved: () => {} }),
      events: { emitActivity: () => {}, setStatus: () => {} },
      canvasTools: { execute: async () => "{}" },
      sessions: { getSession: (id: string) => (folders[id] ? { workspacePath: folders[id] } : undefined) },
      queryFn: ((params: { options: { cwd: string; env: Record<string, string> } }) => {
        const key = params.options.env.ANTHROPIC_API_KEY || undefined;
        probes.push({ cwd: params.options.cwd, key });
        return Object.assign((async function* () {})(), {
          accountInfo: async () => (key ? { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" } : {}),
          supportedModels: async () => [{ value: `model-for-${key ?? "none"}`, displayName: "x", description: "" }],
          close: () => {},
        });
      }) as unknown as SdkQueryFn,
    });
    return { runner: r, probes };
  }

  it("auth verdict + model list are probed with each folder's env and cached per folder", async () => {
    const withKey = tmp();
    const without = tmp();
    writeJson(path.join(withKey, ".claude", "settings.local.json"), { env: { ANTHROPIC_API_KEY: "proj-key" } });
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("CLAUDE_CONFIG_DIR", tmp());
    const { runner: r, probes } = runner({});

    expect(await r.cachedAuthStatus({ folder: withKey })).toMatchObject({ allowed: true });
    expect(await r.cachedAuthStatus({ folder: without })).toMatchObject({ allowed: false });
    await r.cachedAuthStatus({ folder: withKey });
    expect(probes).toHaveLength(2);
    expect(probes[0]).toEqual({ cwd: withKey, key: "proj-key" });

    expect((await r.supportedModels(withKey))[0].value).toBe("model-for-proj-key");
    expect((await r.supportedModels(without))[0].value).toBe("model-for-none");
    await r.supportedModels(withKey);
    expect(probes).toHaveLength(4);

    // A connection change drops every folder's cache.
    r.connectionChanged();
    await r.cachedAuthStatus({ folder: withKey });
    await r.supportedModels(without);
    expect(probes).toHaveLength(6);
    vi.unstubAllEnvs();
  });
});

describe("settings.json editor route, per level", () => {
  it("edits project and local files of the current project, creating them on first save", async () => {
    const folder = tmp();
    useProject(folder);
    const q = (level: string) => `/api/settings/claude-json?level=${level}`;

    const missing = await (await getJson(loopback(q("project")))).json();
    expect(missing).toMatchObject({ level: "project", exists: false, path: path.join(folder, ".claude", "settings.json") });
    expect(fs.existsSync(path.join(folder, ".claude"))).toBe(false); // reading creates nothing

    const put = (level: string, body: unknown) =>
      putJson(loopback(q(level), { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    const changed = vi.spyOn(defaultEngine.runner, "connectionChanged");
    const saved = await put("project", { text: '{ "model": "opus" }' });
    expect(saved.status).toBe(200);
    expect(fs.readFileSync(path.join(folder, ".claude", "settings.json"), "utf8")).toBe('{ "model": "opus" }\n');
    expect(changed).toHaveBeenCalled();

    // Local: its own file; stale mtime → 409; invalid JSON → 400, nothing written.
    const local = await put("local", { text: "{}" });
    expect(local.status).toBe(200);
    const { mtimeMs } = (await local.json()) as { mtimeMs: number };
    expect(fs.existsSync(path.join(folder, ".claude", "settings.local.json"))).toBe(true);
    expect((await put("local", { text: '{"a":1}', mtimeMs: mtimeMs - 1000 })).status).toBe(409);
    expect((await put("local", { text: "{ nope", mtimeMs })).status).toBe(400);
    expect(fs.readFileSync(path.join(folder, ".claude", "settings.local.json"), "utf8")).toBe("{}\n");
  });

  it("never clobbers an unparseable file with a stale save", async () => {
    const folder = tmp();
    const file = path.join(folder, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "{ broken");
    useProject(folder);
    const q = `/api/settings/claude-json?level=project`;
    const loaded = await (await getJson(loopback(q))).json();
    expect(loaded.parseError).toMatch(/Not valid JSON/);
    const res = await putJson(
      loopback(q, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "{}" }) })
    );
    expect(res.status).toBe(409); // no mtime sent = "did not exist" ≠ the broken file on disk
    expect(fs.readFileSync(file, "utf8")).toBe("{ broken");
  });

  it("rejects a bad level or an unknown session; a hand-picked ?folder= is ignored", async () => {
    const folder = tmp();
    useProject(folder);
    expect((await getJson(loopback("/api/settings/claude-json?level=../../etc"))).status).toBe(400);
    expect((await getJson(loopback("/api/settings/claude-json?level=project&session=nope"))).status).toBe(404);
    const other = tmp();
    const res = await (await getJson(loopback(`/api/settings/claude-json?level=project&folder=${encodeURIComponent(other)}`))).json();
    expect(res.path).toBe(path.join(folder, ".claude", "settings.json"));
  });

  it("a session's own folder is its project", async () => {
    const start = tmp();
    const sessionFolder = tmp();
    useProject(start);
    vi.spyOn(defaultEngine, "resolveSession").mockImplementation(
      (id: string) => (id === "s1" ? { workspacePath: sessionFolder } : undefined) as never
    );
    const state = await (await getSettings(loopback("/api/settings?session=s1"))).json();
    expect(state.project).toEqual({ folder: sessionFolder, fromSession: true });
    expect(state.levels.local.path).toBe(path.join(sessionFolder, ".claude", "settings.local.json"));
    const startState = await (await getSettings(loopback("/api/settings"))).json();
    expect(startState.project).toEqual({ folder: start, fromSession: false });
  });
});

describe("/api/settings levels", () => {
  const KEY = "sk-ant-api03-" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ-a1b2";
  const patch = (level: string, body: unknown) =>
    patchSettings(
      loopback(`/api/settings?level=${level}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    );

  it("GET answers each level's file, masked connection, winner and the project warning flag", async () => {
    const folder = tmp();
    const { config } = useProject(folder);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    writeJson(path.join(folder, ".claude", "settings.json"), { model: "opus", env: { ANTHROPIC_BASE_URL: "https://proj" } });
    writeJson(path.join(config, "settings.json"), { env: { ANTHROPIC_API_KEY: KEY }, permissions: { defaultMode: "plan" } });
    const res = await getSettings(loopback("/api/settings"));
    expect(res.status).toBe(200);
    const state = await res.json();
    expect(JSON.stringify(state)).not.toContain(KEY);
    expect(state.project).toEqual({ folder, fromSession: false });
    expect(state.levels.user).toMatchObject({
      path: path.join(config, "settings.json"),
      exists: true,
      defaultMode: "plan",
      connection: { ANTHROPIC_API_KEY: "sk-ant-api03-…a1b2" },
    });
    expect(state.levels.user.warning).toBeUndefined();
    expect(state.levels.project).toMatchObject({
      exists: true,
      model: { model: "opus" },
      connection: { ANTHROPIC_BASE_URL: "https://proj" },
      warning: PROJECT_SHARED_WARNING,
    });
    expect(state.levels.local).toMatchObject({ exists: false, connection: {} });
    expect(state.levels.local.warning).toBeUndefined();
    const url = state.connection.find((f: { key: string }) => f.key === "ANTHROPIC_BASE_URL");
    expect(url.values[0]).toMatchObject({ source: "settings:project", folder });
    expect(state.connection.find((f: { key: string }) => f.key === "ANTHROPIC_API_KEY").winner).toBe("settings:user");
    expect(state).not.toHaveProperty("claudeSettingsPath");
  });

  it("PATCH connection writes the chosen level's env block, keeping other keys; local wins", async () => {
    const folder = tmp();
    const { config } = useProject(folder);
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-api03-" + "FROMTHEENVVARXX-envv");
    writeJson(path.join(config, "settings.json"), { model: "sonnet", env: { DEBUG: "1" } });
    const changed = vi.spyOn(defaultEngine.runner, "connectionChanged");

    for (const level of ["user", "project", "local"] as const) {
      const res = await patch(level, { connection: { ANTHROPIC_API_KEY: `${KEY}-${level}` } });
      expect(res.status).toBe(200);
      const file = settingsLevelPath(level, folder);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).env.ANTHROPIC_API_KEY).toBe(`${KEY}-${level}`);
      const state = await res.json();
      expect(JSON.stringify(state)).not.toContain(KEY);
      expect(state.connection.find((f: { key: string }) => f.key === "ANTHROPIC_API_KEY").winner).toBe(`settings:${level}`);
    }
    expect(changed).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fs.readFileSync(path.join(config, "settings.json"), "utf8"))).toEqual({
      model: "sonnet",
      env: { DEBUG: "1", ANTHROPIC_API_KEY: `${KEY}-user` },
    });

    // Clearing Local hands the win back to Project; clearing all of them to the env var.
    await patch("local", { connection: { ANTHROPIC_API_KEY: null } });
    await patch("project", { connection: { ANTHROPIC_API_KEY: "" } });
    const state = await (await patch("user", { connection: { ANTHROPIC_API_KEY: null } })).json();
    const key = state.connection.find((f: { key: string }) => f.key === "ANTHROPIC_API_KEY");
    expect(key.winner).toBe("env");
    expect(key.values.map((v: { source: string }) => v.source)).toEqual(["env"]);
    expect(JSON.parse(fs.readFileSync(settingsLevelPath("local", folder), "utf8"))).toEqual({});
  });

  it("PATCH model / permission mode write that level's file; bad input writes nothing", async () => {
    const folder = tmp();
    const { config } = useProject(folder);
    expect((await patch("local", { model: { model: "opus", effort: "high" }, defaultMode: "acceptEdits" })).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(settingsLevelPath("local", folder), "utf8"))).toEqual({
      model: "opus",
      effortLevel: "high",
      permissions: { defaultMode: "acceptEdits" },
    });
    expect(fs.existsSync(path.join(config, "settings.json"))).toBe(false);
    expect((await patch("web-agent", { defaultMode: "plan" })).status).toBe(400);
    expect((await patch("project", { connection: { ANTHROPIC_BASE_URL: "ftp://x" } })).status).toBe(400);
    expect((await patch("project", { connection: { ANTHROPIC_API_KEY: KEY }, defaultMode: "nope" })).status).toBe(400);
    expect(fs.existsSync(settingsLevelPath("project", folder))).toBe(false);
  });

  it("PATCH never overwrites a broken level file", async () => {
    const folder = tmp();
    useProject(folder);
    const file = settingsLevelPath("project", folder);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ broken");
    expect((await patch("project", { connection: { ANTHROPIC_API_KEY: KEY } })).status).toBe(500);
    expect(fs.readFileSync(file, "utf8")).toBe("{ broken");
    const state = await (await getSettings(loopback("/api/settings"))).json();
    expect(state.levels.project.error).toMatch(/JSON/);
  });
});

describe("Settings links", () => {
  it("carry only the back page (the project follows the session)", () => {
    expect(settingsHref("/session/abc")).toBe("/settings?from=%2Fsession%2Fabc");
    expect(settingsHref("/")).toBe("/settings");
    expect(sessionIdOfPath("/session/abc-1")).toBe("abc-1");
    expect(sessionIdOfPath("/evil")).toBeUndefined();
    expect(folderName("C:\\code\\web-agent")).toBe("web-agent");
    expect(folderName("/home/me/app/")).toBe("app");
  });
});
