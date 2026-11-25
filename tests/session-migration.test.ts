import fs from "fs";
import os from "os";
import path from "path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  legacySessionsDir,
  migrateLegacySidecars,
  migrationMarkerPath,
} from "@/agent/session-migration";
import { SessionStore } from "@/agent/session-store";

function sidecar(id: string, workspacePath: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ sessionId: id, nativeSessionId: `native-${id}`, workspacePath, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z", status: "ready", permissionMode: "prompt", ...extra });
}

let root: string;
let central: string;
let project: string;

function writeLegacy(dir: string, name: string, body: string): void {
  fs.mkdirSync(legacySessionsDir(dir), { recursive: true });
  fs.writeFileSync(path.join(legacySessionsDir(dir), name), body);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "wa-migrate-"));
  central = path.join(root, "state", "sessions");
  project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });
});

describe("legacy sidecar migration", () => {
  it("copies legacy sidecars into the central dir and leaves the originals", () => {
    writeLegacy(project, "a.json", sidecar("a", project, { model: "claude-opus-5-5" }));
    writeLegacy(project, "b.json", sidecar("b", project));

    const res = migrateLegacySidecars([project], { centralDir: central });

    expect(res.copied).toBe(2);
    expect(fs.existsSync(path.join(legacySessionsDir(project), "a.json"))).toBe(true);
    const store = new SessionStore(central);
    expect(store.findRecord("a")?.model).toBe("claude-opus-5-5");
    expect(store.findRecord("b")?.workspacePath).toBe(project);
  });

  it("keeps the central sidecar when both exist", () => {
    fs.mkdirSync(central, { recursive: true });
    fs.writeFileSync(path.join(central, "a.json"), sidecar("a", project, { model: "central-model" }));
    writeLegacy(project, "a.json", sidecar("a", project, { model: "legacy-model" }));

    const res = migrateLegacySidecars([project], { centralDir: central });

    expect(res).toMatchObject({ copied: 0, skippedExisting: 1 });
    expect(new SessionStore(central).findRecord("a")?.model).toBe("central-model");
  });

  it("skips corrupt files and still copies the good ones", () => {
    writeLegacy(project, "bad.json", "{not json");
    writeLegacy(project, "wrong-id.json", sidecar("other", project));
    writeLegacy(project, "good.json", sidecar("good", project));

    const res = migrateLegacySidecars([project], { centralDir: central });

    expect(res).toMatchObject({ copied: 1, skippedCorrupt: 2 });
    expect(fs.readdirSync(central).sort()).toEqual(["good.json"]);
  });

  it("is idempotent: a migrated dir is recorded and not rescanned while unchanged", () => {
    writeLegacy(project, "a.json", sidecar("a", project));
    expect(migrateLegacySidecars([project], { centralDir: central }).copied).toBe(1);

    const marker = JSON.parse(fs.readFileSync(migrationMarkerPath(central), "utf8"));
    expect(Object.keys(marker.dirs)).toHaveLength(1);

    const again = migrateLegacySidecars([project, project], { centralDir: central });
    expect(again).toMatchObject({ copied: 0, skippedExisting: 0, scannedDirs: [] });
  });

  it("rescans a legacy dir whose mtime changed (an older version still writing)", () => {
    writeLegacy(project, "a.json", sidecar("a", project));
    migrateLegacySidecars([project], { centralDir: central });

    writeLegacy(project, "late.json", sidecar("late", project));
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(legacySessionsDir(project), future, future);

    const res = migrateLegacySidecars([project], { centralDir: central });
    expect(res).toMatchObject({ copied: 1, skippedExisting: 1 });
    expect(fs.existsSync(path.join(central, "late.json"))).toBe(true);
  });

  it("ignores folders without a legacy dir and never throws on odd input", () => {
    const res = migrateLegacySidecars([undefined, "", path.join(root, "missing"), project], { centralDir: central });
    expect(res).toMatchObject({ copied: 0, scannedDirs: [] });
    expect(fs.existsSync(migrationMarkerPath(central))).toBe(false);
  });
});
