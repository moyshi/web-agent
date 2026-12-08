#!/usr/bin/env node
/**
 * Runs the app from this checkout exactly as the npm package runs it: the
 * prebuilt standalone server in dist/ (scripts/build-package.mjs) started
 * by the `web-agent` CLI. Every page and API route is compiled ahead of
 * time, so the first page load and every new session are as fast as later
 * ones. `next dev` instead compiles each route on its first request (tens of
 * seconds after every restart).
 *
 * Rebuilds only when a source file is newer than the last build, so a normal
 * launch starts in about a second. The Next build lives in .next-package/
 * so `npm run dev` (.next/) never clobbers it.
 *
 * Like `web-agent`, it runs under portless (a dependency; Node 24+)
 * (http://web-agent.localhost; else http://127.0.0.1:3000+, see src/cli/portless.ts).
 * In a linked git worktree the branch's last segment becomes a subdomain
 * (branch test/fix-ui → http://fix-ui.web-agent.localhost, as `portless run`
 * names worktrees), so a test server runs beside the user's app; the
 * one-instance lock is per name, so it does not block it either.
 *
 * Usage: npm run app                        (opens the browser; portless when it can run)
 *        npm run app -- --portless          (portless or an error)
 *        npm run app -- --no-portless --port 3101 --no-open   (any `web-agent` option)
 *        npm run app -- --no-worktree       (plain web-agent name even in a worktree)
 *        npm run app -- --rebuild
 */
import { spawnSync, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { instanceNameFor } from "./instance-name.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const builtMarker = join(dist, "app", "server.js");
const cli = join(dist, "cli", "main.js");

const LAUNCHER_FLAGS = ["--rebuild", "--no-worktree"];
const args = process.argv.slice(2);
const forceRebuild = args.includes("--rebuild");
const noWorktree = args.includes("--no-worktree");
const cliArgs = args.filter((a) => !LAUNCHER_FLAGS.includes(a));

function git(...gitArgs) {
  const res = spawnSync("git", gitArgs, { cwd: root, encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : "";
}

function instanceName() {
  if (noWorktree) return "web-agent";
  const gitDir = git("rev-parse", "--path-format=absolute", "--git-dir");
  const commonDir = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  const isLinkedWorktree = Boolean(gitDir && commonDir && resolve(gitDir) !== resolve(commonDir));
  return instanceNameFor({ isLinkedWorktree, branch: git("rev-parse", "--abbrev-ref", "HEAD"), folder: root.split(/[\\/]/).pop() });
}

const inputs = [
  "src",
  "public",
  "themes",
  "next.config.ts",
  "package-lock.json",
  "postcss.config.mjs",
  "tsconfig.json",
  "tsconfig.cli.json",
  "scripts/build-package.mjs",
];

function newestMtime(p) {
  const full = join(root, p);
  if (!existsSync(full)) return 0;
  const st = statSync(full);
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const entry of readdirSync(full)) newest = Math.max(newest, newestMtime(join(p, entry)));
  return newest;
}

const stale =
  forceRebuild ||
  !existsSync(builtMarker) ||
  !existsSync(cli) ||
  Math.max(...inputs.map(newestMtime)) > statSync(builtMarker).mtimeMs;

if (stale) {
  console.log("[app] sources changed since the last build: building (about a minute)…");
  const build = spawnSync(process.execPath, [join(root, "scripts", "build-package.mjs")], {
    cwd: root,
    env: process.env,
    stdio: "inherit",
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
} else {
  console.log("[app] build is up to date");
}

// The CLI serves the folder it is run in: the repo root, as before.
const name = instanceName();
if (name !== "web-agent") console.log(`[app] git worktree: instance "${name}" (http://${name}.localhost through portless)`);
const server = spawn(process.execPath, [cli, ...cliArgs], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, WEB_AGENT_NAME: name },
});
server.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.kill(sig));
