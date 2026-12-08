/**
 * Nicer address: web-agent runs behind portless
 * (https://github.com/vercel-labs/portless) at http://web-agent.localhost
 * instead of http://127.0.0.1:3000. Plain HTTP only (PORTLESS_HTTPS=0): no
 * certificate, no OpenSSL.
 *
 * portless is a regular dependency of the package: its own copy is used
 * first, a global one on PATH second. When it cannot run (Node < 24, start
 * failure) web-agent says why in one line and uses plain 127.0.0.1.
 *
 * Never a sudo prompt: plain HTTP wants port 80, which macOS / Linux only
 * give to root. portless only asks for sudo when its stdin is a TTY (ours is
 * not), and portlessPlatformEnv picks a mode that needs no elevation.
 */

import { execFile } from "child_process";
import fs from "fs";
import http from "http";
import { createRequire } from "module";
import path from "path";
import type { PortlessFlag } from "./args";

/** portless's "engines" (it uses Node 24 APIs). */
export const PORTLESS_MIN_NODE = 24;

/** portless's own port for a proxy that runs without elevation (URLs then carry :1355). */
export const PORTLESS_UNPRIVILEGED_PORT = 1355;

export type Env = Record<string, string | undefined>;

export function nodeMajor(version: string): number {
  return Number(version.replace(/^v/, "").split(".")[0]) || 0;
}

// ---------------------------------------------------------------- decision

export interface PortlessDecisionInput {
  flag: PortlessFlag;
  nodeVersion: string;
  portlessFound: boolean;
}

export type PortlessDecision =
  | { action: "run-portless" }
  /** `line`: at most one quiet line to print. */
  | { action: "run-plain"; line?: string }
  | { action: "error"; message: string };

/**
 * auto (default): portless (Node 24+), else plain with one line saying why.
 * force (--portless): portless, or an error saying why not.
 * off (--no-portless): plain, nothing printed.
 */
export function decidePortless(i: PortlessDecisionInput): PortlessDecision {
  if (i.flag === "off") return { action: "run-plain" };
  const oldNode = nodeMajor(i.nodeVersion) < PORTLESS_MIN_NODE;
  if (i.flag === "force") {
    if (!i.portlessFound) {
      return { action: "error", message: "--portless: portless was not found (reinstall @moyshi/web-agent)." };
    }
    if (oldNode) {
      return { action: "error", message: `--portless: portless needs Node ${PORTLESS_MIN_NODE}+ (this is ${i.nodeVersion}).` };
    }
    return { action: "run-portless" };
  }
  if (!i.portlessFound) {
    return { action: "run-plain", line: "portless was not found (reinstall @moyshi/web-agent): using http://127.0.0.1." };
  }
  if (oldNode) {
    return {
      action: "run-plain",
      line: `portless needs Node ${PORTLESS_MIN_NODE}+ (this is ${i.nodeVersion}): using http://127.0.0.1.`,
    };
  }
  return { action: "run-portless" };
}

// ---------------------------------------------------------------- no sudo

export interface PortlessPlatform {
  platform: NodeJS.Platform;
  /** Running as root (uid 0): port 80 is fine everywhere. */
  isRoot: boolean;
  /** Linux net.ipv4.ip_unprivileged_port_start (undefined: unknown / not Linux). */
  unprivilegedPortStart?: number;
}

/**
 * The PORTLESS_* settings that start the proxy without elevation:
 * - Windows, or root: nothing (port 80 on loopback just works).
 * - macOS: PORTLESS_UNPRIVILEGED=1. Port 80 on the wildcard address needs
 *   no root on macOS; portless then serves loopback peers only.
 *   → http://web-agent.localhost
 * - Linux whose ip_unprivileged_port_start allows port 80: the same.
 * - Other Linux / Unix: PORTLESS_PORT=1355, above 1024, no elevation.
 *   → http://web-agent.localhost:1355
 * The user's own PORTLESS_PORT / PORTLESS_UNPRIVILEGED win (portlessEnv).
 */
export function portlessPlatformEnv(p: PortlessPlatform): Env {
  if (p.platform === "win32" || p.isRoot) return {};
  if (p.platform === "darwin") return { PORTLESS_UNPRIVILEGED: "1" };
  if (p.platform === "linux" && p.unprivilegedPortStart !== undefined && p.unprivilegedPortStart <= 80) {
    return { PORTLESS_UNPRIVILEGED: "1" };
  }
  return { PORTLESS_PORT: String(PORTLESS_UNPRIVILEGED_PORT) };
}

/** This machine's PortlessPlatform. */
export function currentPortlessPlatform(): PortlessPlatform {
  let unprivilegedPortStart: number | undefined;
  if (process.platform === "linux") {
    try {
      const n = parseInt(fs.readFileSync("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8").trim(), 10);
      if (!Number.isNaN(n)) unprivilegedPortStart = n;
    } catch {
      // unknown: the safe port
    }
  }
  return { platform: process.platform, isRoot: process.getuid?.() === 0, unprivilegedPortStart };
}

// ---------------------------------------------------------------- finding it

/** The PATH value of `env` (Windows spells it Path). */
export function pathValue(env: Env): string {
  for (const [k, v] of Object.entries(env)) if (k.toUpperCase() === "PATH" && v) return v;
  return "";
}

function pathDirs(env: Env, platform: NodeJS.Platform): string[] {
  return pathValue(env)
    .split(platform === "win32" ? ";" : ":")
    .map((d) => d.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
}

/** Executable file names for `name` (PATHEXT on Windows). */
function exeNames(name: string, env: Env, platform: NodeJS.Platform): string[] {
  if (platform !== "win32") return [name];
  const exts = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  return exts.map((e) => name + e.toLowerCase());
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** First `name` executable in `dirs`. */
export function findExecutable(name: string, dirs: string[], env: Env, platform: NodeJS.Platform): string | undefined {
  for (const dir of dirs) {
    for (const file of exeNames(name, env, platform)) {
      const full = path.join(dir, file);
      if (isFile(full)) return full;
    }
  }
  return undefined;
}

/** How to run portless: `file ...prefix <args>`. */
export interface PortlessCommand {
  file: string;
  prefix: string[];
  /** Windows shim we could not see through: run via the shell. */
  shell: boolean;
}

function binOf(pkgDir: string): string | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as {
      name?: string;
      bin?: string | Record<string, string>;
    };
    if (pkg.name !== "portless") return undefined;
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.portless;
    const cli = bin ? path.join(pkgDir, bin) : "";
    return cli && isFile(cli) ? cli : undefined;
  } catch {
    return undefined;
  }
}

/** The node_modules dirs Node would search for "portless" from this file. */
function moduleSearchPaths(): string[] {
  try {
    return createRequire(__filename).resolve.paths("portless") ?? [];
  } catch {
    return [];
  }
}

/**
 * The dir of the portless package this CLI resolves (its own dependency),
 * if any. Looked up by hand along Node's search path: portless's "exports"
 * hide package.json and offer no require() entry, so require.resolve fails.
 */
export function ownPortlessDir(searchPaths: string[] = moduleSearchPaths()): string | undefined {
  for (const dir of searchPaths) {
    const pkgDir = path.join(dir, "portless");
    if (fs.existsSync(path.join(pkgDir, "package.json"))) return pkgDir;
  }
  return undefined;
}

/**
 * How to run portless, always with this Node (no cmd.exe, no PATH quoting):
 * 1. the package's own copy (`ownDir`, a regular dependency);
 * 2. a global one on PATH: npm's Windows shim sits next to
 *    node_modules/portless; on macOS / Linux the bin is a symlink to the
 *    script (else the shim itself is run).
 */
export function findPortless(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
  /** null: no own copy (PATH only). */
  ownDir: string | null | undefined = ownPortlessDir()
): PortlessCommand | undefined {
  const own = ownDir ? binOf(ownDir) : undefined;
  if (own) return { file: execPath, prefix: [own], shell: false };
  const shim = findExecutable("portless", pathDirs(env, platform), env, platform);
  if (!shim) return undefined;
  const nextTo = binOf(path.join(path.dirname(shim), "node_modules", "portless"));
  if (nextTo) return { file: execPath, prefix: [nextTo], shell: false };
  try {
    const real = fs.realpathSync(shim);
    if (/\.(c|m)?js$/.test(real)) return { file: execPath, prefix: [real], shell: false };
  } catch {
    // fall through
  }
  return platform === "win32" ? { file: `"${shim}"`, prefix: [], shell: true } : { file: shim, prefix: [], shell: false };
}

// ---------------------------------------------------------------- running it

/**
 * `env` for portless: plain HTTP (no certificate, no OpenSSL), plus the
 * no-elevation settings (`platformEnv`, see portlessPlatformEnv) unless the
 * user set those PORTLESS_* variables already.
 */
export function portlessEnv(env: Env, platformEnv: Env = {}): Env {
  const out: Env = { ...env };
  for (const [k, v] of Object.entries(platformEnv)) if (out[k] === undefined) out[k] = v;
  out.PORTLESS_HTTPS = "0";
  return out;
}

/**
 * The command portless runs for the app server, plus the env to run it
 * with. On Windows portless joins the command with spaces and hands it to
 * `cmd.exe /s /c` without quoting, and Node escapes any quotes we add, so
 * a path with a space (C:\Program Files\nodejs\node.exe) cannot be passed
 * at all. There the command is a bare `node server.js` (run in the
 * server's dir), with this Node's dir first on PATH (one PATH key).
 * Elsewhere portless shell-escapes each argument, so absolute paths are used.
 */
export function appCommand(
  execPath: string,
  serverJs: string,
  env: Env,
  platform: NodeJS.Platform = process.platform
): { command: string[]; env: Env } {
  if (platform !== "win32") return { command: [execPath, serverJs], env };
  const out: Env = {};
  for (const [k, v] of Object.entries(env)) if (k.toUpperCase() !== "PATH") out[k] = v;
  out.PATH = [path.win32.dirname(execPath), pathValue(env)].filter(Boolean).join(";");
  return { command: ["node", path.win32.basename(serverJs)], env: out };
}

/** Arguments after the portless command: serve `command` at http://<name>.localhost with the app on `appPort`. */
export function portlessArgs(name: string, appPort: number, command: string[]): string[] {
  // A named launch keeps its name as is (--no-worktree: portless never adds
  // a branch prefix; the dev launcher already put it in the name).
  return [name, "--app-port", String(appPort), "--no-worktree", "--quiet", "--", ...command];
}

/** `portless get <name> --json`: the URL the running proxy serves `name` on. */
export function portlessUrl(pl: PortlessCommand, name: string, env: Env): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      pl.file,
      [...pl.prefix, "get", name, "--json", "--no-worktree"],
      { timeout: 15_000, shell: pl.shell, env: env as NodeJS.ProcessEnv },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`"portless get ${name}" failed: ${(stderr || err.message).trim()}`));
          return;
        }
        try {
          const { url } = JSON.parse(stdout) as { url?: string };
          if (!url) throw new Error("no url");
          resolve(url);
        } catch {
          reject(new Error(`"portless get ${name}" printed no URL: ${stdout.trim()}`));
        }
      }
    );
  });
}

/**
 * GET `pathname` on an http:// `publicUrl` through the proxy on 127.0.0.1
 * (Node does not resolve *.localhost names the way browsers do, so the Host
 * header is set by hand). Resolves with the status code.
 */
export function requestViaProxy(publicUrl: string, pathname: string, timeoutMs = 3000): Promise<number> {
  const u = new URL(publicUrl);
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: "127.0.0.1", port: Number(u.port) || 80, path: pathname, headers: { host: u.host } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }
    );
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error("timed out")));
  });
}
