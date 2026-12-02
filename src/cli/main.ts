#!/usr/bin/env node
/**
 * `web-agent` / `npx web-agent`: starts the prebuilt Next standalone server
 * (shipped in the package's `dist/app/` dir) for the folder the command was
 * run in, then opens the browser.
 *
 * Package layout: dist/cli/main.js (this file, compiled) · dist/app/server.js
 * + dist/app/.next + dist/app/public (the standalone build, see
 * scripts/build-package.mjs).
 */

import { spawn, type ChildProcess } from "child_process";
import fs from "fs";
import http from "http";
import path from "path";
import { CliArgError, parseArgs, USAGE } from "./args";
import { PortError, pickPort } from "./port";

const HOST = "127.0.0.1";
const READY_TIMEOUT_MS = 60_000;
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
function waitForServer(url: string, child: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    let settled = false;
    const onExit = (code: number | null) => {
      if (settled) return;
      settled = true;
      reject(new Error(`the server exited (code ${code}) before it was ready`));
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
        reject(new Error(`the server did not answer within ${timeoutMs / 1000}s`));
        return;
      }
      setTimeout(attempt, 250);
    };
    attempt();
  });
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

  let port: number;
  try {
    port = await pickPort({ forced: opts.port });
  } catch (err) {
    if (err instanceof PortError) fail(err.message);
    throw err;
  }

  const url = `http://${HOST}:${port}`;
  const child = spawn(process.execPath, [serverJs], {
    cwd: appDir,
    stdio: ["ignore", "inherit", "inherit"],
    env: {
      ...process.env,
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
      PORT: String(port),
      HOSTNAME: HOST,
      // The standalone server chdirs into appDir; this is the user's folder.
      WEB_AGENT_CWD: process.cwd(),
    },
  });

  const stop = () => {
    if (child.exitCode === null) child.kill();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  child.on("exit", (code, signal) => {
    process.exit(code ?? (signal ? 0 : 1));
  });

  try {
    await waitForServer(`${url}/api/health`, child, READY_TIMEOUT_MS);
  } catch (err) {
    stop();
    fail(`could not start: ${(err as Error).message}`);
  }

  console.log(`\nweb-agent is running at ${url}  (folder: ${process.cwd()})`);
  console.log("Press Ctrl+C to stop.\n");
  if (opts.open) await openBrowser(url);
}

if (require.main === module) {
  main().catch((err) => fail(err instanceof Error ? err.stack ?? err.message : String(err)));
}
