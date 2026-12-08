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
import {
  acquireInstanceLock,
  cliStateDir,
  HALF_WRITTEN_GRACE_MS,
  instanceName,
  InstanceError,
  isPidAlive,
  lockPath,
  lockVerdict,
} from "../src/cli/instance";
import {
  appCommand,
  decidePortless,
  findPortless,
  portlessArgs,
  portlessEnv,
  ownPortlessDir,
  portlessPlatformEnv,
  PORTLESS_UNPRIVILEGED_PORT,
  requestViaProxy,
  type PortlessDecisionInput,
} from "../src/cli/portless";
import { instanceNameFor } from "../scripts/instance-name.mjs";
import { appStateDir, claudeConfigDir, launchDir } from "@/agent/app-paths";
import { sessionsDir, sessionSidecarPath, SessionStore } from "@/agent/session-store";
import { defaultPermissionsFilePath, createTestPermissionStore } from "@/agent/permission-store";

function tmp(prefix = "wa-pkg-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("CLI arguments", () => {
  it("defaults: portless auto, auto port, open the browser", () => {
    expect(parseArgs([])).toEqual({ portless: "auto", open: true, help: false, version: false });
  });

  it("--portless = force, --no-portless = off (keeps --port); both together is an error", () => {
    expect(parseArgs(["--portless"]).portless).toBe("force");
    expect(parseArgs(["--no-portless"]).portless).toBe("off");
    expect(parseArgs(["--no-portless", "--port", "3005"])).toMatchObject({ portless: "off", port: 3005 });
    expect(() => parseArgs(["--portless", "--no-portless"])).toThrow(/cannot be used together/);
    expect(() => parseArgs(["--portless=yes"])).toThrow(CliArgError);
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
    expect(() => parseArgs(["--open"])).toThrow(/Unknown option '--open'/);
    expect(() => parseArgs(["stray"])).toThrow(CliArgError);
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

  it("the CLI's own copy of the state dir rule matches appStateDir()", () => {
    for (const env of [{}, { CLAUDE_CONFIG_DIR: "/cfg" }, { WEB_AGENT_STATE_DIR: "/state" }]) {
      expect(cliStateDir(env)).toBe(appStateDir(env));
    }
  });
});

describe("one instance at a time", () => {
  const env = () => ({ WEB_AGENT_STATE_DIR: tmp("wa-lock-") });

  it("a second start with a live holder fails with the running URL and folder", () => {
    const e = env();
    const a = acquireInstanceLock("web-agent", { url: "http://web-agent.localhost", folder: "C:\\shop" }, { env: e, pid: 111, isAlive: () => true });
    expect(() =>
      acquireInstanceLock("web-agent", { url: "http://127.0.0.1:3000", folder: "/other" }, { env: e, pid: 222, isAlive: () => true })
    ).toThrow("already running at http://web-agent.localhost (folder C:\\shop). Open it, or stop it first.");
    a.release();
    expect(fs.existsSync(lockPath("web-agent", e))).toBe(false);
    // released: the next one starts
    acquireInstanceLock("web-agent", { url: "x", folder: "/other" }, { env: e, pid: 222, isAlive: () => true }).release();
  });

  it("a lock left by a dead process is replaced", () => {
    const e = env();
    acquireInstanceLock("web-agent", { url: "old", folder: "/a" }, { env: e, pid: 111, isAlive: () => true }); // never released (crash)
    const b = acquireInstanceLock("web-agent", { url: "new", folder: "/b" }, { env: e, pid: 222, isAlive: (p) => p !== 111 });
    expect(JSON.parse(fs.readFileSync(lockPath("web-agent", e), "utf8"))).toMatchObject({ pid: 222, url: "new", folder: "/b" });
    b.update("http://web-agent.localhost:8443");
    expect(JSON.parse(fs.readFileSync(lockPath("web-agent", e), "utf8")).url).toBe("http://web-agent.localhost:8443");
    b.release();
  });

  it("a fresh, half-written lock (another launch between create and write) is held, an old one is stale", () => {
    const e = env();
    const file = lockPath("web-agent", e);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, ""); // created with O_EXCL, not written yet
    expect(() => acquireInstanceLock("web-agent", { url: "u", folder: "/b" }, { env: e, pid: 222, isAlive: () => true })).toThrow(
      InstanceError
    );
    expect(fs.readFileSync(file, "utf8")).toBe(""); // not taken over
    const later = Date.now() + HALF_WRITTEN_GRACE_MS + 1000;
    const b = acquireInstanceLock("web-agent", { url: "u", folder: "/b" }, { env: e, pid: 222, isAlive: () => true, now: () => later });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).pid).toBe(222);
    b.release();
  });

  it("lockVerdict", () => {
    const info = { pid: 1, url: "", folder: "", startedAt: "" };
    expect(lockVerdict(info, 0, 2, () => true)).toBe("held");
    expect(lockVerdict(info, 0, 2, () => false)).toBe("stale");
    expect(lockVerdict(info, 0, 1, () => true)).toBe("stale"); // our own pid
    expect(lockVerdict(undefined, 100, 2, () => true)).toBe("held");
    expect(lockVerdict(undefined, HALF_WRITTEN_GRACE_MS, 2, () => true)).toBe("stale");
  });

  it("locks are per name: a worktree test server runs beside the user's app", () => {
    const e = env();
    const a = acquireInstanceLock("web-agent", { url: "u1", folder: "/a" }, { env: e, pid: 111, isAlive: () => true });
    const b = acquireInstanceLock("fix-ui.web-agent", { url: "u2", folder: "/b" }, { env: e, pid: 222, isAlive: () => true });
    a.release();
    b.release();
  });

  it("release never removes someone else's lock", () => {
    const e = env();
    const a = acquireInstanceLock("web-agent", { url: "u1", folder: "/a" }, { env: e, pid: 111, isAlive: () => false });
    const b = acquireInstanceLock("web-agent", { url: "u2", folder: "/b" }, { env: e, pid: 222, isAlive: () => false });
    a.release();
    expect(JSON.parse(fs.readFileSync(lockPath("web-agent", e), "utf8")).pid).toBe(222);
    b.release();
  });

  it("isPidAlive: this process yes, a nonsense pid no", () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(-1)).toBe(false);
    expect(isPidAlive(0)).toBe(false);
  });

  it("instance name: WEB_AGENT_NAME (dev launcher) or web-agent; validated", () => {
    expect(instanceName({})).toBe("web-agent");
    expect(instanceName({ WEB_AGENT_NAME: "fix-ui.web-agent" })).toBe("fix-ui.web-agent");
    expect(() => instanceName({ WEB_AGENT_NAME: "Bad Name" })).toThrow(InstanceError);
    expect(() => instanceName({ WEB_AGENT_NAME: "../x" })).toThrow(InstanceError);
  });

  it("dev launcher names worktrees by the branch's last segment", () => {
    expect(instanceNameFor({ isLinkedWorktree: false, branch: "main", folder: "web-agent" })).toBe("web-agent");
    expect(instanceNameFor({ isLinkedWorktree: true, branch: "test/fix-ui", folder: "x" })).toBe("fix-ui.web-agent");
    expect(instanceNameFor({ isLinkedWorktree: true, branch: "feat/Portless_Default", folder: "x" })).toBe("portless-default.web-agent");
    expect(instanceNameFor({ isLinkedWorktree: true, branch: "HEAD", folder: "test-abc" })).toBe("test-abc.web-agent");
  });
});

describe("portless decision (pure)", () => {
  const base: PortlessDecisionInput = { flag: "auto", nodeVersion: "24.1.0", portlessFound: true };
  const d = (over: Partial<PortlessDecisionInput>) => decidePortless({ ...base, ...over });

  it("default: portless (Node 24+), else plain + one line saying why (no install tip)", () => {
    expect(d({})).toEqual({ action: "run-portless" });
    expect(d({ portlessFound: false })).toEqual({
      action: "run-plain",
      line: "portless was not found (reinstall @moyshi/web-agent): using http://127.0.0.1.",
    });
    expect(d({ nodeVersion: "22.12.0" })).toEqual({
      action: "run-plain",
      line: "portless needs Node 24+ (this is 22.12.0): using http://127.0.0.1.",
    });
  });

  it("--no-portless: plain, nothing printed", () => {
    expect(d({ flag: "off" })).toEqual({ action: "run-plain" });
    expect(d({ flag: "off", portlessFound: false })).toEqual({ action: "run-plain" });
  });

  it("--portless: portless, or an error saying why not", () => {
    expect(d({ flag: "force" })).toEqual({ action: "run-portless" });
    expect(d({ flag: "force", portlessFound: false })).toEqual({
      action: "error",
      message: "--portless: portless was not found (reinstall @moyshi/web-agent).",
    });
    expect(d({ flag: "force", nodeVersion: "20.19.0" })).toEqual({
      action: "error",
      message: "--portless: portless needs Node 24+ (this is 20.19.0).",
    });
  });
});

describe("portless", () => {
  it("is a regular dependency (Apache-2.0); our engines stay >=20.19", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
    expect(pkg.dependencies.portless).toMatch(/^\^0\.19\./);
    expect(pkg.engines.node).toBe(">=20.19");
    const own = JSON.parse(fs.readFileSync(path.join(ownPortlessDir()!, "package.json"), "utf8"));
    expect(own.name).toBe("portless");
    expect(own.license).toBe("Apache-2.0");
  });

  function fakePortless(root: string): string {
    const pkgDir = path.join(root, "node_modules", "portless");
    fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "portless", bin: { portless: "./dist/cli.js" } }));
    fs.writeFileSync(path.join(pkgDir, "dist", "cli.js"), "");
    return pkgDir;
  }

  it("findPortless: the package's own copy first, run with this Node (no cmd.exe)", () => {
    const own = fakePortless(tmp("wa-plown-"));
    const g = tmp("wa-plg-");
    fakePortless(g);
    fs.writeFileSync(path.join(g, "portless.cmd"), "@echo off");
    const env = { PATH: g, PATHEXT: ".CMD" };
    expect(findPortless(env, "win32", "C:\\node\\node.exe", own)).toEqual({
      file: "C:\\node\\node.exe",
      prefix: [path.join(own, "dist", "cli.js")],
      shell: false,
    });
    // The real dependency resolves to node_modules/portless.
    expect(findPortless({ PATH: "" }, process.platform, "node")?.prefix[0]).toMatch(/node_modules[\\/]portless[\\/]/);
  });

  it("findPortless: else npm's Windows shim on PATH next to node_modules/portless; none → undefined", () => {
    const g = tmp("wa-plg-");
    const pkgDir = fakePortless(g);
    fs.writeFileSync(path.join(g, "portless.cmd"), "@echo off");
    const env = { PATH: `${tmp()};${g}`, PATHEXT: ".EXE;.CMD" };
    expect(findPortless(env, "win32", "C:\\node\\node.exe", null)).toEqual({
      file: "C:\\node\\node.exe",
      prefix: [path.join(pkgDir, "dist", "cli.js")],
      shell: false,
    });
    expect(findPortless({ PATH: tmp(), PATHEXT: ".CMD" }, "win32", "node", null)).toBeUndefined();
    expect(ownPortlessDir([tmp(), path.join(tmp(), "missing")])).toBeUndefined();
    expect(ownPortlessDir([tmp(), path.join(g, "node_modules")])).toBe(pkgDir);
  });

  it("plain HTTP only: no certificate, no OpenSSL", () => {
    expect(portlessEnv({ A: "1" })).toEqual({ A: "1", PORTLESS_HTTPS: "0" });
    expect(portlessEnv({ PORTLESS_HTTPS: "1" }).PORTLESS_HTTPS).toBe("0");
  });

  it("never a sudo prompt: no-elevation settings per platform", () => {
    expect(portlessPlatformEnv({ platform: "win32", isRoot: false })).toEqual({});
    expect(portlessPlatformEnv({ platform: "linux", isRoot: true })).toEqual({});
    expect(portlessPlatformEnv({ platform: "darwin", isRoot: false })).toEqual({ PORTLESS_UNPRIVILEGED: "1" });
    expect(portlessPlatformEnv({ platform: "linux", isRoot: false, unprivilegedPortStart: 0 })).toEqual({ PORTLESS_UNPRIVILEGED: "1" });
    expect(portlessPlatformEnv({ platform: "linux", isRoot: false, unprivilegedPortStart: 80 })).toEqual({ PORTLESS_UNPRIVILEGED: "1" });
    expect(portlessPlatformEnv({ platform: "linux", isRoot: false, unprivilegedPortStart: 1024 })).toEqual({ PORTLESS_PORT: "1355" });
    expect(portlessPlatformEnv({ platform: "linux", isRoot: false })).toEqual({ PORTLESS_PORT: "1355" });
    expect(portlessPlatformEnv({ platform: "freebsd", isRoot: false })).toEqual({ PORTLESS_PORT: "1355" });
    expect(PORTLESS_UNPRIVILEGED_PORT).toBe(1355);
  });

  it("the user's own PORTLESS_PORT / PORTLESS_UNPRIVILEGED win over ours", () => {
    expect(portlessEnv({ PORTLESS_PORT: "8080" }, { PORTLESS_PORT: "1355" })).toEqual({ PORTLESS_PORT: "8080", PORTLESS_HTTPS: "0" });
    expect(portlessEnv({}, { PORTLESS_UNPRIVILEGED: "1" })).toEqual({ PORTLESS_UNPRIVILEGED: "1", PORTLESS_HTTPS: "0" });
  });

  it("named launch with a fixed app port, no worktree prefix", () => {
    expect(portlessArgs("web-agent", 4001, ["node", "server.js"])).toEqual([
      "web-agent", "--app-port", "4001", "--no-worktree", "--quiet", "--", "node", "server.js",
    ]);
  });

  it("Windows: bare `node server.js` with this Node first on PATH (portless cannot quote paths with spaces)", () => {
    const exe = "C:\\Program Files\\nodejs\\node.exe";
    const win = appCommand(exe, "C:\\x y\\dist\\app\\server.js", { Path: "C:\\Windows", FOO: "1" }, "win32");
    expect(win.command).toEqual(["node", "server.js"]);
    expect(win.env.PATH).toBe("C:\\Program Files\\nodejs;C:\\Windows");
    expect(win.env.Path).toBeUndefined();
    expect(win.env.FOO).toBe("1");
    const nix = appCommand("/usr/bin/node", "/opt/wa/dist/app/server.js", { PATH: "/bin" }, "linux");
    expect(nix.command).toEqual(["/usr/bin/node", "/opt/wa/dist/app/server.js"]);
    expect(nix.env.PATH).toBe("/bin");
  });

  it("requestViaProxy sends the public Host to 127.0.0.1", async () => {
    const http = await import("http");
    let seenHost = "";
    const server = http.createServer((req, res) => {
      seenHost = req.headers.host ?? "";
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as net.AddressInfo).port;
    try {
      expect(await requestViaProxy(`http://web-agent.localhost:${port}`, "/api/health")).toBe(200);
      expect(seenHost).toBe(`web-agent.localhost:${port}`);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
