import fs from "fs";
import os from "os";
import path from "path";
import { describe, expect, it } from "vitest";
import {
  effortForModel,
  effortLevelsFor,
  findModel,
  initialCursor,
  moveCursor,
  pickAtCursor,
  pickFor,
  pickLabel,
  type ModelInfo,
} from "@/lib/models";
import { parseModelPick, readModelPrefs, startModelPrefs, writeModelPrefs } from "@/agent/claude-settings";
import { getCurrentWorkspace, setCurrentWorkspace, resetCurrentWorkspace } from "@/agent/app-prefs";
import { migrateLegacyModel, parseSessionSidecar } from "@/agent/session-store";
import { AgentSdkRunner, modelOptions, type SdkQueryFn } from "@/agent/sdk-runner";

// Shape copied from a live supportedModels() probe (2026-11-11).
const MODELS: ModelInfo[] = [
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Opus 5.5", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", description: "complex", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "claude-sonnet-4-6", resolvedModel: "claude-sonnet-4-6", displayName: "Sonnet 4.6", description: "routine", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "max"] },
  { value: "claude-haiku-4-5-20251001", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", description: "fast" },
];

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "wa-prefs-"));
}

describe("SDK model list helpers", () => {
  it("finds rows by value, then by resolvedModel (never the default row)", () => {
    expect(findModel(MODELS, undefined)?.value).toBe("default");
    expect(findModel(MODELS, "opus")?.value).toBe("opus");
    expect(findModel(MODELS, "claude-opus-5-5")?.value).toBe("opus");
    expect(findModel(MODELS, "nope")).toBeUndefined();
  });

  it("lists only the model's own effort levels", () => {
    expect(effortLevelsFor(findModel(MODELS, "claude-sonnet-4-6"))).toEqual(["low", "medium", "high", "max"]);
    expect(effortLevelsFor(findModel(MODELS, "claude-haiku-4-5-20251001"))).toEqual([]);
    expect(effortForModel(findModel(MODELS, "claude-sonnet-4-6"), "xhigh")).toBeUndefined();
    expect(effortForModel(findModel(MODELS, "claude-sonnet-4-6"), "high")).toBe("high");
  });
});

describe("nested model + effort dropdown", () => {
  it("labels the button 'Model · effort', or just the model on auto / no levels", () => {
    expect(pickLabel(MODELS, { model: "opus", effort: "high" })).toBe("Opus 5.5 · high");
    expect(pickLabel(MODELS, { model: "opus" })).toBe("Opus 5.5");
    expect(pickLabel(MODELS, {})).toBe("Default (recommended)");
    expect(pickLabel(MODELS, { effort: "low" })).toBe("Default (recommended) · low");
    expect(pickLabel(MODELS, { model: "claude-haiku-4-5-20251001", effort: "high" })).toBe("Haiku 4.5");
    expect(pickLabel(MODELS, { model: "claude-sonnet-4-6", effort: "xhigh" })).toBe("Sonnet 4.6");
  });

  it("a model name picks auto effort (old effort not carried); a chip picks model + effort", () => {
    expect(pickFor("claude-sonnet-4-6")).toEqual({ model: "claude-sonnet-4-6" });
    expect(pickFor("opus", "high")).toEqual({ model: "opus", effort: "high" });
    expect(pickFor("default")).toEqual({});
    expect(pickFor("default", "low")).toEqual({ effort: "low" });
  });

  it("opens on the selected model and its lit chip (name when auto)", () => {
    expect(initialCursor(MODELS, { model: "opus", effort: "high" })).toEqual({ row: 1, chip: 2 });
    expect(initialCursor(MODELS, { model: "claude-sonnet-4-6" })).toEqual({ row: 2, chip: -1 });
    expect(initialCursor(MODELS, {})).toEqual({ row: 0, chip: -1 });
    expect(initialCursor(MODELS, { model: "unknown" })).toEqual({ row: 0, chip: -1 });
  });

  it("↑↓ move between models, ←→ between that model's chips, clamped", () => {
    let c = { row: 1, chip: 2 };
    c = moveCursor(MODELS, c, "ArrowDown");
    expect(c).toEqual({ row: 2, chip: -1 });
    c = moveCursor(MODELS, c, "ArrowRight");
    expect(c).toEqual({ row: 2, chip: 0 });
    for (let i = 0; i < 10; i++) c = moveCursor(MODELS, c, "ArrowRight");
    expect(c).toEqual({ row: 2, chip: 3 }); // sonnet has 4 levels
    c = moveCursor(MODELS, c, "ArrowDown");
    expect(c).toEqual({ row: 3, chip: -1 });
    expect(moveCursor(MODELS, c, "ArrowRight")).toEqual({ row: 3, chip: -1 }); // haiku: no chips
    expect(moveCursor(MODELS, c, "ArrowDown")).toEqual({ row: 3, chip: -1 });
    expect(moveCursor(MODELS, { row: 0, chip: -1 }, "ArrowUp")).toEqual({ row: 0, chip: -1 });
    expect(moveCursor(MODELS, { row: 0, chip: 0 }, "ArrowLeft")).toEqual({ row: 0, chip: -1 });
  });

  it("Enter picks what the cursor is on", () => {
    expect(pickAtCursor(MODELS, { row: 1, chip: 2 })).toEqual({ model: "opus", effort: "high" });
    expect(pickAtCursor(MODELS, { row: 2, chip: -1 })).toEqual({ model: "claude-sonnet-4-6" });
    expect(pickAtCursor(MODELS, { row: 0, chip: 0 })).toEqual({ effort: "low" });
    expect(pickAtCursor(MODELS, { row: 9, chip: -1 })).toBeUndefined();
  });
});

describe("query options", () => {
  it("omits model for the default row and effort when unset", () => {
    expect(modelOptions(undefined)).toEqual({});
    expect(modelOptions({ model: "default" })).toEqual({});
    expect(modelOptions({ model: "opus", effort: "xhigh" })).toEqual({ model: "opus", effort: "xhigh" });
  });

  it("supportedModels() probes once, closes the query, and caches", async () => {
    let calls = 0;
    let closed = 0;
    const queryFn: SdkQueryFn = () => {
      calls++;
      return Object.assign(
        (async function* () {})(),
        { supportedModels: async () => MODELS, close: () => void closed++ }
      );
    };
    const runner = new AgentSdkRunner({ queryFn } as never);
    expect(await runner.supportedModels()).toEqual(MODELS);
    expect(await runner.supportedModels()).toEqual(MODELS);
    expect(calls).toBe(1);
    expect(closed).toBe(1);
  });
});

describe("remembered model/effort in Claude Code settings.json", () => {
  it("keeps other keys, deletes on default, never persists max", () => {
    const file = path.join(tmpDir(), "settings.json");
    fs.writeFileSync(file, JSON.stringify({ theme: "dark", effortLevel: "low" }));
    writeModelPrefs({ model: "opus", effort: "high" }, file);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ theme: "dark", model: "opus", effortLevel: "high" });
    expect(readModelPrefs(file)).toEqual({ model: "opus", effort: "high" });

    writeModelPrefs({ model: "sonnet", effort: "max" }, file); // max: session-only
    expect(readModelPrefs(file)).toEqual({ model: "sonnet", effort: "high" });

    writeModelPrefs({}, file);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ theme: "dark" });
  });

  it("refuses to clobber a broken settings file", () => {
    const file = path.join(tmpDir(), "settings.json");
    fs.writeFileSync(file, "{ not json");
    expect(() => writeModelPrefs({ model: "opus" }, file)).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe("{ not json");
  });

  it("starts with ANTHROPIC_MODEL over the remembered model, like Claude Code (gateways)", () => {
    const file = path.join(tmpDir(), "settings.json");
    fs.writeFileSync(file, JSON.stringify({ model: "opus", effortLevel: "high" }));
    expect(startModelPrefs({}, file)).toEqual({ model: "opus", effort: "high" });
    expect(startModelPrefs({ ANTHROPIC_MODEL: " z-ai/glm-5.3 " }, file)).toEqual({ model: "z-ai/glm-5.3", effort: "high" });
    expect(startModelPrefs({ ANTHROPIC_MODEL: "" }, file)).toEqual({ model: "opus", effort: "high" });
    expect(startModelPrefs({ ANTHROPIC_MODEL: "anthropic/claude-sonnet-4.5" }, path.join(tmpDir(), "none.json"))).toEqual({
      model: "anthropic/claude-sonnet-4.5",
    });
  });

  it("finds the ANTHROPIC_MODEL row supportedModels() adds (value = the id)", () => {
    // Shape from a live probe with ANTHROPIC_MODEL=z-ai/glm-5.3 (2026-11-21).
    const custom: ModelInfo = { value: "z-ai/glm-5.3", resolvedModel: "z-ai/glm-5.3", displayName: "z-ai/glm-5.3", description: "Custom model" };
    const models = [...MODELS, custom];
    expect(findModel(models, "z-ai/glm-5.3")).toBe(custom);
    expect(pickLabel(models, { model: "z-ai/glm-5.3", effort: "high" })).toBe("z-ai/glm-5.3");
    expect(modelOptions({ model: "z-ai/glm-5.3" })).toEqual({ model: "z-ai/glm-5.3" });
  });

  it("parses a client pick", () => {
    expect(parseModelPick({ model: "default", effort: "" })).toEqual({});
    expect(parseModelPick({ model: "opus", effort: "xhigh" })).toEqual({ model: "opus", effort: "xhigh" });
    expect(() => parseModelPick({ effort: "turbo" })).toThrow(/Unknown effort/);
  });
});

describe("current workspace folder", () => {
  it("starts at the launch folder, follows a switch, and falls back once the folder is gone", () => {
    resetCurrentWorkspace();
    const launch = tmpDir();
    process.env.WEB_AGENT_CWD = launch;
    try {
      expect(getCurrentWorkspace()).toBe(launch);
      const ws = tmpDir();
      setCurrentWorkspace(ws);
      expect(getCurrentWorkspace()).toBe(ws);
      fs.rmSync(ws, { recursive: true, force: true });
      expect(getCurrentWorkspace()).toBe(launch);
    } finally {
      delete process.env.WEB_AGENT_CWD;
      resetCurrentWorkspace();
    }
  });
});

describe("legacy sidecar models", () => {
  it("strips fake effort suffixes and drops non-Claude ids", () => {
    expect(migrateLegacyModel("claude-opus-5-5-high")).toBe("claude-opus-5-5");
    expect(migrateLegacyModel("z-ai/glm-5.3")).toBeUndefined();
    expect(migrateLegacyModel("gemini-4-argon-low")).toBeUndefined();
    expect(migrateLegacyModel("opus")).toBe("opus");
    const info = parseSessionSidecar(
      JSON.stringify({ sessionId: "s", workspacePath: "/w", model: "z-ai/glm-5.3", thinkingEffort: "high" })
    );
    expect(info?.model).toBeUndefined();
    expect(info?.effort).toBeUndefined();
  });
});
