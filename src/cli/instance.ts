/**
 * One web-agent at a time: a lock file per instance name in the app's state
 * dir (`~/.claude/web-agent/instances/<name>.json`, holding pid + url +
 * folder). Every mode takes it (portless or --no-portless), so a second
 * `web-agent` started from any folder stops with the running one's URL.
 *
 * The name is "web-agent" for every normal launch. The dev launcher
 * (scripts/start-app.mjs) run from a git worktree passes another name
 * (`WEB_AGENT_NAME`, e.g. "fix-ui.web-agent" → http://fix-ui.web-agent.localhost),
 * so test servers get their own lock and run beside the user's app.
 *
 * A lock whose pid is gone (crash, killed terminal) is stale and replaced.
 */

import fs from "fs";
import os from "os";
import path from "path";

export const DEFAULT_INSTANCE_NAME = "web-agent";

export type Env = Record<string, string | undefined>;

export interface InstanceInfo {
  pid: number;
  url: string;
  folder: string;
  startedAt: string;
}

export class InstanceError extends Error {}

/** Same rule as src/agent/app-paths.ts appStateDir() (the CLI is compiled on its own, so it cannot import it). */
export function cliStateDir(env: Env = process.env): string {
  return env.WEB_AGENT_STATE_DIR || path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "web-agent");
}

/** DNS labels joined by dots, e.g. "web-agent" or "fix-ui.web-agent" (it becomes <name>.localhost). */
export function isValidInstanceName(name: string): boolean {
  return name.length <= 200 && name.split(".").every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l));
}

/** The instance name: `WEB_AGENT_NAME` (dev launcher in a worktree) or "web-agent". */
export function instanceName(env: Env = process.env): string {
  const raw = env.WEB_AGENT_NAME?.trim();
  if (!raw) return DEFAULT_INSTANCE_NAME;
  if (!isValidInstanceName(raw)) {
    throw new InstanceError(`WEB_AGENT_NAME "${raw}" is not a valid name (lowercase letters, digits, "-" and ".").`);
  }
  return raw;
}

export function lockPath(name: string, env: Env = process.env): string {
  return path.join(cliStateDir(env), "instances", `${name}.json`);
}

/** Whether a process with this pid exists (EPERM = exists, owned by someone else). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLock(file: string): InstanceInfo | undefined {
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<InstanceInfo>;
    if (typeof info.pid !== "number") return undefined;
    return { pid: info.pid, url: String(info.url ?? ""), folder: String(info.folder ?? ""), startedAt: String(info.startedAt ?? "") };
  } catch {
    return undefined;
  }
}

export function alreadyRunningMessage(info: InstanceInfo): string {
  return `already running at ${info.url || "(starting)"} (folder ${info.folder || "unknown"}). Open it, or stop it first.`;
}

/**
 * An unreadable lock younger than this is another launch between its
 * create (O_EXCL) and its write: held, not stale.
 */
export const HALF_WRITTEN_GRACE_MS = 5_000;

/**
 * What an existing lock file means:
 *  - "held": a live process owns it (or it is a fresh, half-written lock)
 *  - "stale": its pid is gone, it is our own pid, or it is unreadable and old
 */
export function lockVerdict(
  held: InstanceInfo | undefined,
  ageMs: number,
  pid: number,
  isAlive: (pid: number) => boolean
): "held" | "stale" {
  if (held) return held.pid !== pid && isAlive(held.pid) ? "held" : "stale";
  return ageMs < HALF_WRITTEN_GRACE_MS ? "held" : "stale";
}

function lockAgeMs(file: string, now: number): number {
  try {
    return now - fs.statSync(file).mtimeMs;
  } catch {
    return Infinity;
  }
}

export interface InstanceLock {
  /** Rewrites the lock with the final URL once the server is up. */
  update(url: string): void;
  /** Removes the lock if it is still ours. Safe to call more than once. */
  release(): void;
}

/**
 * Takes the lock for `name`, or throws InstanceError ("already running at
 * <url> (folder <folder>)…") when a live process holds it.
 */
export function acquireInstanceLock(
  name: string,
  info: { url: string; folder: string },
  opts: { env?: Env; pid?: number; isAlive?: (pid: number) => boolean; now?: () => number } = {}
): InstanceLock {
  const env = opts.env ?? process.env;
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? isPidAlive;
  const now = opts.now ?? Date.now;
  const file = lockPath(name, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });

  const write = (url: string, flag: "wx" | "w") => {
    const body: InstanceInfo = { pid, url, folder: info.folder, startedAt: new Date().toISOString() };
    fs.writeFileSync(file, JSON.stringify(body, null, 2) + "\n", { flag });
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      write(info.url, "wx"); // atomic create: two launches cannot both win
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const held = readLock(file);
      if (lockVerdict(held, lockAgeMs(file, now()), pid, isAlive) === "held") {
        throw new InstanceError(
          held ? alreadyRunningMessage(held) : `another launch is starting right now (lock ${file}). Wait a few seconds and try again.`
        );
      }
      // Stale (dead pid) or unreadable and old: replace it.
      try {
        fs.unlinkSync(file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      if (attempt === 2) throw new InstanceError(`could not take the instance lock ${file}.`);
    }
  }

  let released = false;
  const ours = () => readLock(file)?.pid === pid;
  return {
    update(url: string) {
      if (!released && ours()) write(url, "w");
    },
    release() {
      if (released) return;
      released = true;
      try {
        if (ours()) fs.unlinkSync(file);
      } catch {
        // already gone
      }
    },
  };
}
