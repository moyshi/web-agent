/**
 * Tests: the npm/npx package — CLI args, port picking, state
 * paths, the current-folder rule. Auth: auth.test.ts. Leak check: package-check.test.ts.
 */

import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { describe, it, expect } from "vitest";
import { parseArgs, CliArgError } from "../src/cli/args";
import { pickPort, isPortFree, PortError, DEFAULT_PORT } from "../src/cli/port";
import { browserCommand } from "../src/cli/main";
import { appStateDir, claudeConfigDir, launchDir } from "@/agent/app-paths";
import { sessionsDir, sessionSidecarPath, SessionStore } from "@/agent/session-store";
import { defaultPermissionsFilePath, createTestPermissionStore } from "@/agent/permission-store";

function tmp(prefix = "wa-pkg-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("CLI arguments", () => {
  it("defaults: auto port, open the browser", () => {
    expect(parseArgs([])).toEqual({ open: true, help: false, version: false });
  });

  it("--port N / --port=N force a port; --no-open skips the browser", () => {
    expect(parseArgs(["--port", "4000"]).port).toBe(4000);
    expect(parseArgs(["--port=4001"]).port).toBe(4001);
    expect(parseArgs(["-p", "4002", "--no-open"])).toMatchObject({ port: 4002, open: false });
    expect(parseArgs(["--help"]).help).toBe(true);
    expect(parseArgs(["-v"]).version).toBe(true);
  });

  it("rejects bad ports and unknown arguments", () => {
    expect(() => parseArgs(["--port"])).toThrow(CliArgError);
    expect(() => parseArgs(["--port", "abc"])).toThrow(/Invalid port/);
    expect(() => parseArgs(["--port", "0"])).toThrow(/Invalid port/);
    expect(() => parseArgs(["--port", "70000"])).toThrow(/Invalid port/);
    expect(() => parseArgs(["--open"])).toThrow(/Unknown argument "--open"/);
  });
});

describe("port picking", () => {
  it("3000 when free, else the next free port", async () => {
    expect(await pickPort({}, async () => true)).toBe(DEFAULT_PORT);
    const busy = new Set([3000, 3001]);
    expect(await pickPort({}, async (p) => !busy.has(p))).toBe(3002);
  });

  it("a forced port is used as is, and is an error when busy (no silent switch)", async () => {
    expect(await pickPort({ forced: 5555 }, async () => true)).toBe(5555);
    await expect(pickPort({ forced: 5555 }, async () => false)).rejects.toThrow(/5555 is already in use/);
    await expect(pickPort({ start: 3000, limit: 3 }, async () => false)).rejects.toThrow(PortError);
  });

  it("isPortFree sees a real listener", async () => {
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as net.AddressInfo).port;
    try {
      expect(await isPortFree(port)).toBe(false);
      expect(await pickPort({ start: port, limit: 20 })).toBeGreaterThan(port);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
    expect(await isPortFree(port)).toBe(true);
  });

  it("opens the browser with the OS's own command", () => {
    expect(browserCommand("http://127.0.0.1:3000", "win32")).toEqual(["cmd", ["/c", "start", "", "http://127.0.0.1:3000"]]);
    expect(browserCommand("http://x", "darwin")).toEqual(["open", ["http://x"]]);
    expect(browserCommand("http://x", "linux")).toEqual(["xdg-open", ["http://x"]]);
  });
});

describe("state paths", () => {
  it("app state lives in ~/.claude/web-agent (CLAUDE_CONFIG_DIR / WEB_AGENT_STATE_DIR respected)", () => {
    expect(appStateDir({})).toBe(path.join(os.homedir(), ".claude", "web-agent"));
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "/cfg" })).toBe("/cfg");
    expect(appStateDir({ CLAUDE_CONFIG_DIR: "/cfg" })).toBe(path.join("/cfg", "web-agent"));
    expect(appStateDir({ WEB_AGENT_STATE_DIR: "/state" })).toBe("/state");
  });

  it("sidecars + permissions go to the state dir; nothing is written into the project", () => {
    const state = process.env.WEB_AGENT_STATE_DIR!;
    expect(sessionsDir()).toBe(path.join(state, "sessions"));
    expect(defaultPermissionsFilePath()).toBe(path.join(state, "permissions.json"));

    const project = tmp();
    const store = new SessionStore();
    const s = store.createSession({ workspacePath: project });
    expect(fs.existsSync(sessionSidecarPath(s.sessionId))).toBe(true);
    expect(fs.existsSync(path.join(project, ".claude"))).toBe(false);
    // another store (another process) finds it whatever the project
    expect(new SessionStore().findSession(s.sessionId)?.workspacePath).toBe(project);
  });

  it("the launch folder is WEB_AGENT_CWD (set by the CLI), else process.cwd()", () => {
    expect(launchDir({ WEB_AGENT_CWD: "/proj" })).toBe("/proj");
    expect(launchDir({})).toBe(process.cwd());
  });
});
