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
 * Usage: npm run app                        (port 3000 or the next free one, opens the browser)
 *        npm run app -- --port 3001 --no-open   (any `web-agent` option)
 *        npm run app -- --rebuild
 */
import { spawnSync, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const builtMarker = join(dist, "app", "server.js");
const cli = join(dist, "cli", "main.js");

const args = process.argv.slice(2);
const forceRebuild = args.includes("--rebuild");
const cliArgs = args.filter((a) => a !== "--rebuild");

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
const server = spawn(process.execPath, [cli, ...cliArgs], { cwd: root, stdio: "inherit" });
server.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.kill(sig));
