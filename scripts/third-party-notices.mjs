#!/usr/bin/env node
// THIRD_PARTY_NOTICES.md: the licenses of the third-party code and fonts
// that web-agent ships inside its own files (as opposed to npm dependencies,
// which npm installs with their own license files).
//
//   1. public/canvas/vendor/*.js : the exact npm packages esbuild bundles into
//      react.js and ui-kit*.js (same options as scripts/build-canvas-kit.mjs)
//   2. public/canvas/vendor/ui-kit.css and the app's CSS : the CSS packages
//      imported by src/styles/canvas-kit.css and src/app/globals.css
//   3. the prebuilt app (dist/app/.next-package) : next, plus the npm packages
//      the app's pages and routes import (resolved the same way, with the
//      packages next.config.ts keeps external left out)
//   4. src/components/ui : components derived from shadcn/ui
//   5. public/canvas/vendor/fonts : Inter and JetBrains Mono (SIL OFL 1.1),
//      whose license files sit next to the fonts
//
//   node scripts/third-party-notices.mjs          write THIRD_PARTY_NOTICES.md
//   node scripts/third-party-notices.mjs --check  fail if it is stale
//                                                 (run by build-package --check and the tests)

import { build } from "esbuild";
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FONTS, bundleOptions } from "./build-canvas-kit.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const NOTICES_FILE = "THIRD_PARTY_NOTICES.md";

/** Kept out of the app bundles by next.config.ts (serverExternalPackages) or never bundled. */
const APP_EXTERNAL = ["next", "esbuild", "@tailwindcss/node", "@tailwindcss/oxide", "@anthropic-ai/claude-agent-sdk"];

const mit = (copyright) => `MIT License

${copyright}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/** Code that is in the repo, derived from a project without an npm package to read the license from. */
const DERIVED = [
  {
    name: "shadcn/ui",
    version: "components copied and adapted into src/components/ui",
    license: "MIT",
    url: "https://github.com/shadcn-ui/ui",
    usedIn: ["app", "canvas (ui-kit*.js)"],
    text: mit("Copyright (c) 2023 shadcn"),
  },
];

/**
 * MIT packages whose npm tarball has no license file (license only in
 * package.json / README): the standard MIT text with the author's copyright.
 * Only used when the package is still MIT and still has no license file.
 */
const MIT_WITHOUT_FILE = {
  "react-remove-scroll-bar": "Copyright (c) Anton Korzunov",
};

/** node_modules/<name> of the repo (require.resolve fails on packages whose exports hide package.json). */
function topPackageDir(name) {
  const dir = path.join(root, "node_modules", ...name.split("/"));
  if (!fs.existsSync(path.join(dir, "package.json"))) throw new Error(`package ${name} is not installed (npm ci)`);
  return dir;
}

const LICENSE_FILE_RE = /^(licen[cs]e|copying)([.-].*)?$/i;

/** The package directory (nearest package.json with a name) that owns `file`. */
function packageDirOf(file) {
  let dir = path.dirname(file);
  while (dir.includes(`${path.sep}node_modules${path.sep}`)) {
    const pj = path.join(dir, "package.json");
    if (fs.existsSync(pj)) {
      const json = JSON.parse(fs.readFileSync(pj, "utf8"));
      if (json.name && json.version) return dir;
    }
    dir = path.dirname(dir);
  }
  throw new Error(`no package.json for ${file}`);
}

/** Package dirs of every node_modules file esbuild bundles with `options`. */
async function bundledPackageDirs(options) {
  const { outfile, banner, footer, ...rest } = options;
  const result = await build({ ...rest, write: false, metafile: true, outdir: path.join(root, ".notices-tmp"), logLevel: "silent" });
  const dirs = new Set();
  for (const input of Object.keys(result.metafile.inputs)) {
    const file = path.resolve(root, input.replace(/^[a-z-]+:/, ""));
    if (file.includes(`${path.sep}node_modules${path.sep}`)) dirs.add(packageDirOf(file));
  }
  return dirs;
}

/** Package dirs of the bare `@import "pkg"` lines of a CSS file. */
function cssImportDirs(cssFile) {
  const dirs = new Set();
  const css = fs.readFileSync(cssFile, "utf8");
  for (const [, spec] of css.matchAll(/@import\s+"([^".][^"]*)"/g)) {
    const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
    dirs.add(topPackageDir(name));
  }
  return dirs;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/** Package dirs the app's pages, layouts and routes bundle (what Next would put in its chunks). */
async function appPackageDirs() {
  const entries = walk(path.join(root, "src", "app")).filter((f) => /(^|[\\/])(page|layout|route)\.tsx?$/.test(f));
  const external = [...APP_EXTERNAL, ...APP_EXTERNAL.map((p) => `${p}/*`), ...builtinModules, ...builtinModules.map((m) => `node:${m}`)];
  const dirs = await bundledPackageDirs({
    entryPoints: entries,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    tsconfig: path.join(root, "tsconfig.json"),
    external,
    loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"' },
  });
  dirs.add(topPackageDir("next"));
  for (const d of cssImportDirs(path.join(root, "src", "app", "globals.css"))) dirs.add(d);
  return dirs;
}

function licenseText(dir) {
  const file = fs.readdirSync(dir).filter((f) => LICENSE_FILE_RE.test(f)).sort()[0];
  if (!file) return null;
  return fs.readFileSync(path.join(dir, file), "utf8").replace(/\r\n/g, "\n").trim();
}

/** https URL of a package.json `repository` (full URL, git@host:path, github:owner/repo or owner/repo). */
function repoUrl(repo) {
  if (!repo) return null;
  const url = repo
    .replace(/^git\+/, "")
    .replace(/\.git$/, "")
    .replace(/\/$/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/^git@([^:]+):/, "https://$1/")
    .replace(/^github:/, "https://github.com/");
  return /^https?:\/\//.test(url) ? url : `https://github.com/${url}`;
}

function describe(dir, usedIn) {
  const pj = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const license = typeof pj.license === "string" ? pj.license : pj.license?.type ?? "UNKNOWN";
  const repo = typeof pj.repository === "string" ? pj.repository : pj.repository?.url;
  const url = repoUrl(repo) ?? pj.homepage ?? "";
  let text = licenseText(dir);
  if (!text && license === "MIT" && MIT_WITHOUT_FILE[pj.name]) text = mit(MIT_WITHOUT_FILE[pj.name]);
  return { name: pj.name, version: pj.version, license, url, usedIn: [...usedIn].sort(), text };
}

/** Every notice entry, sorted, plus the font license files to write next to the fonts. */
export async function collect() {
  const usage = new Map(); // dir -> Set(usedIn)
  const add = (dirs, where) => {
    for (const d of dirs) {
      if (!usage.has(d)) usage.set(d, new Set());
      usage.get(d).add(where);
    }
  };
  for (const [file, options] of Object.entries(bundleOptions())) add(await bundledPackageDirs(options), `canvas (${file})`);
  add(cssImportDirs(path.join(root, "src", "styles", "canvas-kit.css")), "canvas (ui-kit.css)");
  add(await appPackageDirs(), "app");

  const packages = [...usage].map(([dir, usedIn]) => describe(dir, usedIn));
  const fonts = FONTS.map((f) => {
    const dir = topPackageDir(f.pkg);
    const d = describe(dir, [`canvas + app (public/canvas/vendor/fonts/${f.licenseFile})`]);
    return { ...d, fontFiles: Object.values(f.files), licenseFile: f.licenseFile };
  });
  const missing = [...packages, ...fonts].filter((p) => !p.text);
  if (missing.length) {
    throw new Error(`no license file in: ${missing.map((p) => `${p.name}@${p.version}`).join(", ")} (add it to DERIVED with its text)`);
  }
  const byName = (a, b) => (a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name));
  return { packages: [...packages, ...DERIVED].sort(byName), fonts: fonts.sort(byName) };
}

function fence(text) {
  let ticks = "```";
  while (text.includes(ticks)) ticks += "`";
  return `${ticks}text\n${text}\n${ticks}`;
}

export function render({ packages, fonts }) {
  const all = [...packages, ...fonts];
  const lines = [
    "# Third-party notices",
    "",
    "<!-- Generated by scripts/third-party-notices.mjs (npm run notices). Do not edit by hand. -->",
    "",
    "web-agent itself is licensed under FSL-1.1-MIT (see LICENSE). Its files also contain",
    "third-party code and fonts, listed below with their licenses:",
    "",
    "- **canvas**: the files in `public/canvas/vendor/` (React, the UI kit and its CSS), bundled",
    "  by `scripts/build-canvas-kit.mjs`.",
    "- **app**: the prebuilt web app (pages and API routes) in the npm package.",
    "- **fonts**: `public/canvas/vendor/fonts/`, with each font's license file next to it.",
    "",
    "npm dependencies installed next to the package (for example the Claude Agent SDK, whose use",
    "is governed by Anthropic's terms) come with their own license files and are not repeated here.",
    "",
    "| Package | Version | License | Used in |",
    "| --- | --- | --- | --- |",
    ...all.map((p) => `| ${p.url ? `[${p.name}](${p.url})` : p.name} | ${p.version} | ${p.license} | ${p.usedIn.join(", ")} |`),
    "",
    "## Fonts",
    "",
    ...fonts.flatMap((f) => [
      `### ${f.name} ${f.version}`,
      "",
      `Files: ${f.fontFiles.map((x) => `\`${x}\``).join(", ")}. License: ${f.license}, also in \`public/canvas/vendor/fonts/${f.licenseFile}\`.`,
      "",
      fence(f.text),
      "",
    ]),
    "## Packages",
    "",
    ...packages.flatMap((p) => [`### ${p.name} ${p.version}`, "", `License: ${p.license}`, "", fence(p.text), ""]),
  ];
  return lines.join("\n");
}

/** The font license files, as they must be next to the fonts. */
export function fontLicenseFiles({ fonts }) {
  return fonts.map((f) => ({ file: path.join("public", "canvas", "vendor", "fonts", f.licenseFile), text: `${f.text}\n` }));
}

const norm = (s) => s.replace(/\r\n/g, "\n");

/** Stale outputs: [] when THIRD_PARTY_NOTICES.md and the font license files match the inputs. */
export async function staleFiles() {
  const data = await collect();
  const want = [{ file: NOTICES_FILE, text: render(data) }, ...fontLicenseFiles(data)];
  return want
    .filter(({ file, text }) => {
      const full = path.join(root, file);
      return !fs.existsSync(full) || norm(fs.readFileSync(full, "utf8")) !== norm(text);
    })
    .map((w) => w.file.replace(/\\/g, "/"));
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const stale = await staleFiles();
    if (stale.length) {
      console.error(`third-party-notices: stale vs the bundled packages / fonts: ${stale.join(", ")}\n  run: npm run notices`);
      process.exit(1);
    }
    console.log("third-party-notices: up to date");
  } else {
    const data = await collect();
    fs.writeFileSync(path.join(root, NOTICES_FILE), render(data));
    for (const { file, text } of fontLicenseFiles(data)) fs.writeFileSync(path.join(root, file), text);
    console.log(`third-party-notices: wrote ${NOTICES_FILE} (${data.packages.length} packages, ${data.fonts.length} fonts)`);
  }
}
