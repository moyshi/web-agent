// Builds the app as the npm package runs it (no build on the user's PC):
//   dist/cli/   the `web-agent` command (tsc -p tsconfig.cli.json)
//   dist/app/   the Next "standalone" server + static files + public/
//
// Runtime npm dependencies (next, react, the Agent SDK with its per-platform
// Claude Code binary, portless for http://web-agent.localhost, ...) are NOT copied: npm installs them next to the
// package, and the standalone server resolves them from there. That keeps
// the tarball small and gets the right SDK binary for each OS.
//
//   node scripts/build-package.mjs
//   node scripts/build-package.mjs --check   dist/ is complete, THIRD_PARTY_NOTICES.md is up to
//                                            date (scripts/third-party-notices.mjs) AND the files `npm pack` would
//                                            ship pass the leak check (scripts/package-check.mjs);
//                                            run by prepack and the release workflow

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packedFiles, scanFiles } from "./package-check.mjs";
import { NOTICES_FILE, staleFiles } from "./third-party-notices.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const appOut = path.join(dist, "app");
// Its own Next build dir, so `npm run dev` (.next/) never clobbers it.
const nextDistDir = ".next-package";

// The only repo files the server reads at runtime, relative to its cwd
// (dist/app/): the canvas TSX compiler (src/agent/canvas-compiler.ts) and
// the built-in themes (src/agent/themes.ts) and the guide the agents' prompt
// points at (src/agent/help-doc.ts). Nothing else from src/ ships.
const runtimeFiles = [
  "public/canvas/vendor/ui-kit-manifest.json",
  "src/styles/theme.css",
  "docs/how-it-works.md",
  "themes/classic/THEME.md",
  "themes/studio/THEME.md",
  "themes/midnight/THEME.md",
];

function fail(message) {
  console.error(`build-package: ${message}`);
  process.exit(1);
}

async function check() {
  const required = [
    path.join(dist, "cli", "main.js"),
    path.join(appOut, "server.js"),
    path.join(appOut, "public"),
    path.join(appOut, nextDistDir, "static"),
    ...runtimeFiles.map((f) => path.join(appOut, f)),
    path.join(root, NOTICES_FILE),
  ];
  const missing = required.filter((p) => !fs.existsSync(p));
  if (missing.length) {
    fail(`dist/ is incomplete, run "npm run build:package" first. Missing:\n  ${missing.join("\n  ")}`);
  }
  const stale = await staleFiles();
  if (stale.length) fail(`third-party notices are stale (${stale.join(", ")}), run "npm run notices"`);
  let files;
  try {
    files = packedFiles(root);
  } catch (err) {
    fail(err.message);
  }
  const findings = scanFiles(root, files);
  if (findings.length) {
    fail(
      `leak check failed, ${findings.length} finding(s) in the files npm would pack:\n` +
        findings.map((f) => `  ${f.file}: ${f.pattern}${f.excerpt ? `  …${f.excerpt}…` : ""}`).join("\n")
    );
  }
  return files.length;
}

if (process.argv.includes("--check")) {
  const count = await check();
  console.log(`build-package: dist/ is complete, notices are up to date; leak check passed on the ${count} files npm would pack`);
  process.exit(0);
}

function run(args, extraEnv = {}) {
  console.log(`> node ${args.join(" ")}`);
  const res = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit", env: { ...process.env, ...extraEnv } });
  if (res.status !== 0) fail(`"${args.join(" ")}" failed (exit ${res.status})`);
}

console.log("build-package: building into dist/");
fs.rmSync(dist, { recursive: true, force: true });

// NODE_ENV must be "production" or the /404 prerender fails.
// --webpack: Next 16's default (Turbopack) links serverExternalPackages into
// the standalone output under hashed names (symlinks, EPERM on Windows), but
// this package lets npm install the real ones next to it.
run([path.join(root, "node_modules", "next", "dist", "bin", "next"), "build", "--webpack"], {
  NODE_ENV: "production",
  NEXT_TELEMETRY_DISABLED: "1",
  NEXT_DIST_DIR: nextDistDir,
});
run([path.join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.cli.json", "--outDir", path.join(dist, "cli")]);

const nextDir = path.join(root, nextDistDir);
const standalone = path.join(nextDir, "standalone");
if (!fs.existsSync(path.join(standalone, "server.js"))) {
  fail(`${standalone}/server.js not found — is output: "standalone" set in next.config.ts?`);
}

// The standalone server minus its traced node_modules (npm installs the
// deps), the build cache and any repo source Next's file tracing pulled in
// (it copies files it thinks are read at runtime; only runtimeFiles are).
const isSource = (rel) => /\.(ts|tsx|mts|cts|jsx)$/i.test(rel);
fs.cpSync(standalone, appOut, {
  recursive: true,
  filter: (src) => {
    const relPath = path.relative(standalone, src);
    const rel = relPath.split(path.sep);
    if (rel[0] === "node_modules" || (rel[0] === nextDistDir && rel[1] === "cache")) return false;
    if (rel[0] === "src" && fs.statSync(src).isFile()) return runtimeFiles.includes(rel.join("/"));
    return !isSource(relPath);
  },
});
fs.cpSync(path.join(nextDir, "static"), path.join(appOut, nextDistDir, "static"), { recursive: true });
fs.cpSync(path.join(root, "public"), path.join(appOut, "public"), { recursive: true });
fs.mkdirSync(path.join(appOut, "src", "styles"), { recursive: true });
fs.copyFileSync(path.join(root, "src", "styles", "theme.css"), path.join(appOut, "src", "styles", "theme.css"));
// Built-in canvas themes (src/agent/themes.ts reads <cwd>/themes/ at runtime).
fs.cpSync(path.join(root, "themes"), path.join(appOut, "themes"), { recursive: true });
// The user guide the agents read for questions about web-agent (src/agent/help-doc.ts).
fs.mkdirSync(path.join(appOut, "docs"), { recursive: true });
fs.copyFileSync(path.join(root, "docs", "how-it-works.md"), path.join(appOut, "docs", "how-it-works.md"));

const count = await check();

let bytes = 0;
const walk = (p) => {
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const full = path.join(p, e.name);
    if (e.isDirectory()) walk(full);
    else bytes += fs.statSync(full).size;
  }
};
walk(dist);
console.log(`build-package: ready in dist/ (${(bytes / 1024 / 1024).toFixed(1)} MB, ${count} files to pack, leak check passed)`);
