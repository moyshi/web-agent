#!/usr/bin/env node
/**
 * `web-agent` / `npx web-agent`: starts the prebuilt Next standalone server
 * (shipped in the package's `dist/app/` dir) for the folder the command was
 * run in, then opens the browser.
 *
 * Address: http://web-agent.localhost through portless (a dependency, Node
 * 24+, see portless.ts), the server on an internal 127.0.0.1 port. When
 * portless cannot run, the reason in one line and plain
 * http://127.0.0.1:3000 (or the next free port). Either way only one
 * web-agent runs at a time (instance.ts).
 *
 * Package layout: dist/cli/main.js (this file, compiled) · dist/app/server.js
 * + dist/app/.next + dist/app/public (the standalone build, see
 * scripts/build-package.mjs).
 */

import { spawn, spawnSync, type ChildProcess } from "child_process";
import fs from "fs";
import http from "http";
import path from "path";
import { CliArgError, parseArgs, USAGE } from "./args";
import { acquireInstanceLock, instanceName, InstanceError, type InstanceLock } from "./instance";
import { PortError, pickPort } from "./port";
import {
  appCommand,
  currentPortlessPlatform,
  decidePortless,
  findPortless,
  portlessArgs,
  portlessEnv,
  portlessPlatformEnv,
  portlessUrl,
  requestViaProxy,
  type PortlessCommand,
} from "./portless";
const HOST = "127.0.0.1";
const READY_TIMEOUT_MS = 60_000;
/** Includes portless starting its proxy on the first run. */
const PORTLESS_READY_TIMEOUT_MS = 90_000;
/** After the app answers: how long the portless route may take to answer too. */
const PROXY_TIMEOUT_MS = 20_000;
/** portless gives apps ports 4000-4999; the internal port is picked from there. */
const PORTLESS_APP_PORT_START = 4000;
/** Same as package.json "engines" (chokidar and write-file-atomic need 20.19). */
const MIN_NODE: [number, number] = [20, 19];

const packageRoot = path.resolve(__dirname, "..", "..");

function readVersion(): string {
  const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as { version?: string };
  return pkg.version ?? "unknown";
}

function fail(message: string): never {
  console.error(`web-agent: ${message}`);
  process.exit(1);
}

/** Resolves once GET `url` answers (any status < 500), rejects on timeout or server exit. */
function waitForServer(url: string, child: ChildProcess, timeoutMs: number, what = "the server"): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    let settled = false;
    const onExit = (code: number | null) => {
      if (settled) return;
      settled = true;
      reject(new Error(`${what} exited (code ${code}) before it was ready`));
    };
    child.once("exit", onExit);
    const attempt = () => {
      if (settled) return;
      const req = http.get(url, (res) => {
        res.resume();
        if ((res.statusCode ?? 500) < 500) {
          settled = true;
          child.off("exit", onExit);
          resolve();
        } else retry();
      });
      req.on("error", retry);
      req.setTimeout(2000, () => req.destroy());
    };
    const retry = () => {
      if (settled) return;
      if (Date.now() > deadline) {
        settled = true;
        child.off("exit", onExit);
        reject(new Error(`${what} did not answer within ${timeoutMs / 1000}s`));
        return;
      }
      setTimeout(attempt, 250);
    };
    attempt();
  });
}

/** Resolves once `url`/api/health answers 200 through the portless proxy. */
function waitForProxy(url: string, child: ChildProcess, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    let last = "no answer";
    const attempt = () => {
      if (child.exitCode !== null) return reject(new Error(`portless exited (code ${child.exitCode})`));
      requestViaProxy(url, "/api/health").then(
        (status) => (status === 200 ? resolve() : retry(`HTTP ${status}`)),
        (err: Error) => retry(err.message)
      );
    };
    const retry = (why: string) => {
      last = why;
      if (Date.now() > deadline) reject(new Error(`${url} does not answer (${last} after ${timeoutMs / 1000}s)`));
      else setTimeout(attempt, 250);
    };
    attempt();
  });
}

/** Stops the server and everything it started (portless → cmd → node on Windows). */
function killTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return Promise.resolve();
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill();
  }
  return Promise.race([exited, new Promise<void>((r) => setTimeout(r, 5000))]);
}

/** Opens `url` in the default browser (the `open` package: Windows, macOS, Linux, WSL). */
async function openBrowser(url: string): Promise<void> {
  const report = (err: Error) =>
    console.error(`web-agent: could not open the browser (${err.message}). Open ${url} yourself.`);
  try {
    // ESM-only package: a real import() (tsconfig.cli.json keeps it one).
    const { default: open } = await import("open");
    const child = await open(url);
    child.on("error", report);
  } catch (err) {
    report(err instanceof Error ? err : new Error(String(err)));
  }
}

async function choosePort(forced: number | undefined, start?: number): Promise<number> {
  try {
    return await pickPort(start === undefined ? { forced } : { forced, start });
  } catch (err) {
    if (err instanceof PortError) fail(err.message);
    throw err;
  }
}

async function main(): Promise<void> {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof CliArgError) fail(err.message);
    throw err;
  }
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  if (opts.version) {
    console.log(readVersion());
    return;
  }

  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1])) {
    fail(`Node ${MIN_NODE.join(".")} or newer is required (this is ${process.versions.node}).`);
  }

  const appDir = path.join(packageRoot, "dist", "app");
  const serverJs = path.join(appDir, "server.js");
  if (!fs.existsSync(serverJs)) {
    fail(`the prebuilt app is missing (${serverJs}). In the repo, run "npm run build:package" first, or use "npm run dev".`);
  }

  // One web-agent at a time (per name, see instance.ts), whatever the mode.
  let name: string;
  let lock: InstanceLock;
  try {
    name = instanceName();
    lock = acquireInstanceLock(name, { url: "", folder: process.cwd() });
  } catch (err) {
    if (err instanceof InstanceError) fail(err.message);
    throw err;
  }
  process.on("exit", () => lock.release());

  // The running child (portless or the server); signals stop it.
  let child: ChildProcess | undefined;
  let starting = true;
  for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    process.on(sig, () => {
      const c = child;
      const done = c ? killTree(c) : Promise.resolve();
      if (starting) void done.then(() => process.exit(code));
    });
  }

  const serverEnv = (port: number): NodeJS.ProcessEnv => ({
    ...process.env,
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    PORT: String(port),
    HOSTNAME: HOST,
    // The standalone server chdirs into appDir; this is the user's folder.
    WEB_AGENT_CWD: process.cwd(),
  });

  /** Under portless: resolves with the public URL, or rejects with why (child stopped). */
  const startUnderPortless = async (pl: PortlessCommand): Promise<string> => {
    const port = await choosePort(opts.port, PORTLESS_APP_PORT_START);
    const noSudo = portlessPlatformEnv(currentPortlessPlatform());
    const app = appCommand(process.execPath, serverJs, portlessEnv(serverEnv(port), noSudo));
    const c = spawn(pl.file, [...pl.prefix, ...portlessArgs(name, port, app.command)], {
      cwd: appDir,
      stdio: ["ignore", "inherit", "inherit"],
      env: app.env as NodeJS.ProcessEnv,
      shell: pl.shell,
    });
    child = c;
    try {
      await new Promise<void>((resolve, reject) => {
        c.once("error", reject);
        waitForServer(`http://${HOST}:${port}/api/health`, c, PORTLESS_READY_TIMEOUT_MS, "portless").then(resolve, reject);
      });
      const url = await portlessUrl(pl, name, portlessEnv(process.env, noSudo));
      // An http route is checked through the proxy; a proxy someone already
      // runs with HTTPS for other apps keeps its own scheme (trusted as is).
      if (url.startsWith("http://")) await waitForProxy(url, c, PROXY_TIMEOUT_MS);
      return url;
    } catch (err) {
      await killTree(c);
      child = undefined;
      throw err;
    }
  };

  const startPlain = async (): Promise<string> => {
    const port = await choosePort(opts.port);
    const c = spawn(process.execPath, [serverJs], { cwd: appDir, stdio: ["ignore", "inherit", "inherit"], env: serverEnv(port) });
    child = c;
    try {
      await waitForServer(`http://${HOST}:${port}/api/health`, c, READY_TIMEOUT_MS);
    } catch (err) {
      await killTree(c);
      fail(`could not start: ${(err as Error).message}`);
    }
    return `http://${HOST}:${port}`;
  };

  // portless (nicer address) or plain; see portless.ts decidePortless.
  const portless = opts.portless === "off" ? undefined : findPortless();
  const decision = decidePortless({
    flag: opts.portless,
    nodeVersion: process.versions.node,
    portlessFound: Boolean(portless),
  });
  if (decision.action === "error") fail(decision.message);
  if (decision.action === "run-plain" && decision.line) console.log(decision.line);

  let url: string | undefined;
  if (decision.action === "run-portless" && portless) {
    try {
      url = await startUnderPortless(portless);
    } catch (err) {
      const why = `portless could not start (${(err as Error).message}).`;
      if (opts.portless === "force") fail(why);
      console.error(`web-agent: ${why} Using http://127.0.0.1 instead.`);
    }
  }
  if (!url) url = await startPlain();
  lock.update(url);

  const running = child!;
  starting = false;
  if (running.exitCode !== null) process.exit(running.exitCode);
  running.on("exit", (code, signal) => process.exit(code ?? (signal ? 0 : 1)));

  console.log(`\nweb-agent is running at ${url}  (folder: ${process.cwd()})`);
  console.log("Press Ctrl+C to stop.\n");
  if (opts.open) await openBrowser(url);
}

if (require.main === module) {
  main().catch((err) => fail(err instanceof Error ? err.stack ?? err.message : String(err)));
}
