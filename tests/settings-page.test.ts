import fs from "fs";
import os from "os";
import path from "path";
import { describe, expect, it } from "vitest";
import {
  applyConnectionPatch,
  connectionEnv,
  levelConnection,
  maskSecret,
  parseConnectionPatch,
  readSettingsEnvBlock,
  readSettingsEnvs,
  resolveConnection,
  writeConnectionEnv,
  type SettingsEnv,
} from "@/agent/connection";
import { applyCustomModelsPatch, getCustomModels, parseCustomModelsPatch, setCustomModels } from "@/agent/app-prefs";
import { buildAgentEnv } from "@/agent/auth";
import {
  SettingsChangedError,
  parseSettingsText,
  readDefaultMode,
  readModelPrefs,
  readSettingsText,
  startModelPrefs,
  writeDefaultMode,
  writeModelPrefs,
  writeSettingsText,
} from "@/agent/claude-settings";
import { CUSTOM_MODEL_DESCRIPTION, withCustomModels, type ModelInfo } from "@/lib/models";
import { isBackPath, settingsHref } from "@/lib/connection-labels";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "wa-settings-"));
}

const KEY = "sk-ant-api03-" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ-a1b2";

describe("maskSecret", () => {
  it("keeps the prefix and last 4 chars only", () => {
    expect(maskSecret(KEY)).toBe("sk-ant-api03-…a1b2");
    expect(maskSecret("sk-or-v1-0123456789abcdef")).toBe("sk-or-v1-…cdef");
    expect(maskSecret("plainlongtokenwithoutdashes")).toBe("plai…shes");
  });
  it("never reveals a short secret", () => {
    expect(maskSecret("short")).not.toContain("short");
    expect(maskSecret("abcdefghijkl")).toMatch(/^•+$/);
  });
});

describe("connection in a settings.json env block", () => {
  it("validates patches", () => {
    expect(parseConnectionPatch({ ANTHROPIC_API_KEY: ` ${KEY} `, ANTHROPIC_AUTH_TOKEN: "" })).toEqual({
      ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_AUTH_TOKEN: null,
    });
    expect(() => parseConnectionPatch({ OTHER: "x" })).toThrow(/Unknown/);
    expect(() => parseConnectionPatch({ ANTHROPIC_BASE_URL: "ftp://x" })).toThrow(/http/);
    expect(() => parseConnectionPatch({ ANTHROPIC_API_KEY: "a b" })).toThrow(/spaces/);
    expect(() => parseConnectionPatch({ ANTHROPIC_API_KEY: 1 })).toThrow(/string or null/);
  });

  it("applyConnectionPatch keeps other env entries and keys, drops an emptied env block", () => {
    const obj = { model: "opus", env: { ANTHROPIC_API_KEY: "a", DEBUG: "1" } };
    expect(applyConnectionPatch(obj, { ANTHROPIC_API_KEY: null, ANTHROPIC_BASE_URL: "https://b" })).toEqual({
      model: "opus",
      env: { DEBUG: "1", ANTHROPIC_BASE_URL: "https://b" },
    });
    expect(applyConnectionPatch({ env: { ANTHROPIC_API_KEY: "a" }, x: 1 }, { ANTHROPIC_API_KEY: null })).toEqual({ x: 1 });
    expect(obj.env).toEqual({ ANTHROPIC_API_KEY: "a", DEBUG: "1" }); // never mutated
    expect(() => applyConnectionPatch({ env: "nope" }, { ANTHROPIC_API_KEY: "k" })).toThrow(/env/);
  });

  it("writeConnectionEnv: read-modify-write, creates a missing file, never clobbers a broken one", () => {
    const dir = tmpDir();
    const file = path.join(dir, ".claude", "settings.local.json");
    writeConnectionEnv({ ANTHROPIC_API_KEY: KEY }, file); // folder + file created
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ env: { ANTHROPIC_API_KEY: KEY } });
    fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ["Read"] }, env: { DEBUG: "1", ANTHROPIC_API_KEY: KEY } }));
    writeConnectionEnv({ ANTHROPIC_API_KEY: null, ANTHROPIC_BASE_URL: "https://gw" }, file);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      permissions: { allow: ["Read"] },
      env: { DEBUG: "1", ANTHROPIC_BASE_URL: "https://gw" },
    });
    fs.writeFileSync(file, "{ broken");
    expect(() => writeConnectionEnv({ ANTHROPIC_API_KEY: KEY }, file)).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe("{ broken");
  });

  it("levelConnection: one file's values, secrets masked", () => {
    const file = path.join(tmpDir(), "settings.json");
    fs.writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: "https://gw", OTHER: "x" } }));
    expect(levelConnection(file)).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-…a1b2", ANTHROPIC_BASE_URL: "https://gw" });
    expect(levelConnection(path.join(tmpDir(), "missing.json"))).toEqual({});
  });
});

describe("connection precedence (Claude Code's: local > project > user > env var)", () => {
  const user: SettingsEnv = { source: "settings:user", file: "u.json", env: { ANTHROPIC_BASE_URL: "https://user" } };
  const local: SettingsEnv = { source: "settings:local", file: "l.json", env: { ANTHROPIC_BASE_URL: "https://local" } };

  it("the real env applies when no settings.json sets the key", () => {
    const env = connectionEnv({ ANTHROPIC_API_KEY: "env-key", PATH: "/bin" }, [user]);
    expect(env).toMatchObject({ ANTHROPIC_API_KEY: "env-key", ANTHROPIC_BASE_URL: "https://user", PATH: "/bin" });
  });

  it("settings.json env wins over the env var, local over user, in any input order", () => {
    expect(connectionEnv({ ANTHROPIC_BASE_URL: "https://env" }, [user, local]).ANTHROPIC_BASE_URL).toBe("https://local");
    expect(connectionEnv({}, [local, user]).ANTHROPIC_BASE_URL).toBe("https://local");
  });

  it("never mutates the env passed in", () => {
    const base = { X: "1" };
    connectionEnv(base, [user]);
    expect(base).toEqual({ X: "1" });
  });

  it("buildAgentEnv applies settings.json env and still drops a subscription token", () => {
    const env = buildAgentEnv({ CLAUDE_CODE_OAUTH_TOKEN: "oat" }, [
      { source: "settings:user", file: "u.json", env: { ANTHROPIC_API_KEY: KEY } },
    ]);
    expect(env.ANTHROPIC_API_KEY).toBe(KEY);
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("resolveConnection lists every source highest first and masks secrets", () => {
    const fields = resolveConnection({ ANTHROPIC_API_KEY: "sk-ant-api03-" + "ENVENVENVENVENV-zzzz" }, [
      user,
      { ...local, env: { ...local.env, ANTHROPIC_API_KEY: KEY } },
    ]);
    const key = fields.find((f) => f.key === "ANTHROPIC_API_KEY")!;
    expect(key.winner).toBe("settings:local");
    expect(key.values.map((v) => v.source)).toEqual(["settings:local", "env"]);
    expect(JSON.stringify(fields)).not.toContain(KEY);
    expect(key.values[0].display).toBe("sk-ant-api03-…a1b2");

    const url = fields.find((f) => f.key === "ANTHROPIC_BASE_URL")!;
    expect(url.values.map((v) => v.source)).toEqual(["settings:local", "settings:user"]);
    expect(url.values[0].display).toBe("https://local"); // not a secret: shown in full

    const token = fields.find((f) => f.key === "ANTHROPIC_AUTH_TOKEN")!;
    expect(token.winner).toBeUndefined();
    expect(token.values).toEqual([]);
  });

  it("reads settings.json env blocks (user, project, local), tolerating broken files", () => {
    const home = tmpDir();
    const folder = tmpDir();
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "u", N: 5 } }));
    fs.mkdirSync(path.join(folder, ".claude"));
    fs.writeFileSync(path.join(folder, ".claude", "settings.local.json"), "{ broken");
    const envs = readSettingsEnvs(folder, { CLAUDE_CONFIG_DIR: home });
    expect(envs.map((e) => e.source)).toEqual(["settings:user", "settings:project", "settings:local"]);
    expect(envs[0].env).toEqual({ ANTHROPIC_API_KEY: "u" });
    expect(envs[2].env).toEqual({});
    expect(readSettingsEnvBlock(path.join(folder, "missing.json"))).toEqual({});
  });
});

describe("custom models", () => {
  it("adds without duplicates and removes", () => {
    expect(applyCustomModelsPatch(["a"], { add: "a" })).toEqual(["a"]);
    expect(applyCustomModelsPatch(["a"], { add: "b" })).toEqual(["a", "b"]);
    expect(applyCustomModelsPatch(["a", "b"], { remove: "a" })).toEqual(["b"]);
  });

  it("validates patches", () => {
    expect(parseCustomModelsPatch({ add: " z-ai/glm-5.3 " })).toEqual({ add: "z-ai/glm-5.3" });
    expect(() => parseCustomModelsPatch({ add: "has space" })).toThrow();
    expect(() => parseCustomModelsPatch({ rename: "x" })).toThrow(/Unknown/);
    expect(() => parseCustomModelsPatch({})).toThrow();
  });

  it("stores the list in the prefs file", () => {
    const file = path.join(tmpDir(), "prefs.json");
    setCustomModels({ add: "z-ai/glm-5.3" }, file);
    setCustomModels({ add: "x/y" }, file);
    expect(getCustomModels(file)).toEqual(["z-ai/glm-5.3", "x/y"]);
  });

  it("appends ids the SDK list lacks (by value or resolvedModel)", () => {
    const sdk: ModelInfo[] = [
      { value: "default", displayName: "Default", description: "" },
      { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "" },
    ];
    const merged = withCustomModels(sdk, ["opus", "claude-opus-5-5", "z-ai/glm-5.3", "z-ai/glm-5.3"]);
    expect(merged.map((m) => m.value)).toEqual(["default", "opus", "z-ai/glm-5.3"]);
    expect(merged[2]).toEqual({ value: "z-ai/glm-5.3", displayName: "z-ai/glm-5.3", description: CUSTOM_MODEL_DESCRIPTION });
  });
});

describe("settings.json editor", () => {
  it("rejects non-JSON and non-objects", () => {
    expect(() => parseSettingsText("{ nope")).toThrow(/Not valid JSON/);
    expect(() => parseSettingsText("[1]")).toThrow(/JSON object/);
    expect(() => parseSettingsText("null")).toThrow(/JSON object/);
    expect(parseSettingsText('{"a":1}')).toEqual({ a: 1 });
  });

  it("creates a missing file, then saves only with the loaded mtime", () => {
    const file = path.join(tmpDir(), "settings.json");
    const missing = readSettingsText(file);
    expect(missing).toMatchObject({ exists: false, text: "" });
    const saved = writeSettingsText('{ "model": "opus" }', undefined, file);
    expect(saved.exists).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe('{ "model": "opus" }\n'); // formatting kept
    expect(() => writeSettingsText("{}", undefined, file)).toThrow(SettingsChangedError);
    expect(() => writeSettingsText("{}", saved.mtimeMs! - 1000, file)).toThrow(SettingsChangedError);
    writeSettingsText("{}\n", saved.mtimeMs, file);
    expect(fs.readFileSync(file, "utf8")).toBe("{}\n");
  });

  it("never writes invalid text, and reports a broken file on disk", () => {
    const file = path.join(tmpDir(), "settings.json");
    fs.writeFileSync(file, "{ broken");
    const loaded = readSettingsText(file);
    expect(loaded.parseError).toMatch(/Not valid JSON/);
    expect(() => writeSettingsText("{ still broken", loaded.mtimeMs, file)).toThrow(/Not valid JSON/);
    expect(fs.readFileSync(file, "utf8")).toBe("{ broken");
    // The other writers never clobber it either.
    expect(() => writeDefaultMode("plan", file)).toThrow();
    expect(() => readModelPrefs(file)).toThrow();
  });

  it("default permission mode: set and clear, keeping other keys", () => {
    const file = path.join(tmpDir(), "settings.json");
    fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ["Read"] }, other: 1 }));
    writeDefaultMode("acceptEdits", file);
    expect(readDefaultMode(file)).toBe("acceptEdits");
    writeModelPrefs({ model: "opus" }, file);
    writeDefaultMode(undefined, file);
    expect(readDefaultMode(file)).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ permissions: { allow: ["Read"] }, other: 1, model: "opus" });
  });
});

describe("Settings back link", () => {
  it("only goes back to a session page", () => {
    expect(isBackPath("/session/abc-123")).toBe(true);
    expect(isBackPath("https://evil.example")).toBe(false);
    expect(isBackPath("//evil.example")).toBe(false);
    expect(settingsHref("/session/abc")).toBe("/settings?from=%2Fsession%2Fabc");
    expect(settingsHref("/")).toBe("/settings");
  });
});

describe("start model across levels", () => {
  it("a higher level's model / effort wins; ANTHROPIC_MODEL beats all; a broken project file is skipped", () => {
    const dir = tmpDir();
    const user = path.join(dir, "user.json");
    const project = path.join(dir, "project.json");
    const local = path.join(dir, "local.json");
    fs.writeFileSync(user, JSON.stringify({ model: "sonnet", effortLevel: "low" }));
    fs.writeFileSync(project, JSON.stringify({ model: "opus" }));
    expect(startModelPrefs({}, [user, project, local])).toEqual({ model: "opus", effort: "low" });
    fs.writeFileSync(local, JSON.stringify({ effortLevel: "high" }));
    expect(startModelPrefs({}, [user, project, local])).toEqual({ model: "opus", effort: "high" });
    expect(startModelPrefs({ ANTHROPIC_MODEL: "z-ai/glm-5.3" }, [user, project])).toEqual({ model: "z-ai/glm-5.3", effort: "low" });
    fs.writeFileSync(project, "{ broken");
    expect(startModelPrefs({}, [user, project])).toEqual({ model: "sonnet", effort: "low" });
    fs.writeFileSync(user, "{ broken");
    expect(() => startModelPrefs({}, [user])).toThrow();
  });
});
