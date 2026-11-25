// Leak check of the npm package: scans the exact files `npm pack` would ship
// (`npm pack --dry-run --json`) and fails on build-internal content.
// Used by scripts/build-package.mjs --check (prepack + the release workflow)
// and tests/package-check.test.ts.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Source files the runtime reads (none today: the runtime data is .json / .css / .md). */
export const ALLOWED_SOURCE_FILES = new Set([]);

/** Source / build-input extensions that must never be packed (.d.ts included). */
const SOURCE_RE = /\.(ts|tsx|mts|cts|jsx)$/i;

/**
 * Third-party license texts, shipped verbatim (THIRD_PARTY_NOTICES.md and the
 * font licenses next to the fonts): their wording is not ours, so only the
 * word-level patterns skip them; the strict ones scan them too.
 */
const LICENSE_TEXT_RE = /^(THIRD_PARTY_NOTICES\.md|dist\/app\/public\/canvas\/vendor\/fonts\/OFL-[\w-]+\.txt)$/;

/** Strict: never in any packed file (generic; the maintainer's own terms come from denyPatterns()). */
export const STRICT_PATTERNS = [
  { name: "do-not-publish marker", re: /\bDO[-_ ]NOT[-_ ]PUBLISH\b/i },
];

/** Word-level: never in our own packed files (third-party license texts exempt). */
export const WORD_PATTERNS = [];

/**
 * Extra deny terms of whoever runs the check, read at run time from outside
 * the repo, so the repo never spells them out:
 *   WEB_AGENT_PACK_DENY       comma separated terms
 *   WEB_AGENT_PACK_DENY_FILE  a file, one term per line (# comments, blank lines skipped)
 * A term is a literal (case-insensitive) or `/regex/flags`; a `word:` prefix
 * makes it word-level (third-party license texts exempt), else it is strict.
 * Returns { strict, word } pattern lists. No env set = none (CI: generic checks only).
 */
export function denyPatterns(env = process.env) {
  const terms = (env.WEB_AGENT_PACK_DENY ?? "").split(",");
  const file = env.WEB_AGENT_PACK_DENY_FILE?.trim();
  if (file) {
    if (!fs.existsSync(file)) throw new Error(`WEB_AGENT_PACK_DENY_FILE not found: ${file}`);
    terms.push(...fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => !l.trim().startsWith("#")));
  }
  const out = { strict: [], word: [] };
  for (const raw of terms.map((t) => t.trim()).filter(Boolean)) {
    const word = raw.startsWith("word:");
    const term = word ? raw.slice(5).trim() : raw;
    const rx = /^\/(.+)\/([a-z]*)$/.exec(term);
    const re = rx ? new RegExp(rx[1], rx[2]) : new RegExp(word ? `\\b${escapeRe(term)}\\b` : escapeRe(term), "i");
    (word ? out.word : out.strict).push({ name: `deny term #${out.strict.length + out.word.length + 1}`, re });
  }
  return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The patterns a scan uses: the committed ones + the run-time deny terms. */
export function activePatterns(env = process.env) {
  const deny = denyPatterns(env);
  return { strict: [...STRICT_PATTERNS, ...deny.strict], word: [...WORD_PATTERNS, ...deny.word] };
}

const TEXT_RE = /\.(js|cjs|mjs|json|md|txt|html|css|rsc|map|meta|body|yml|yaml|svg)$/i;

/** Whether a packed path (posix, relative to the package root) is a text file to scan. */
export function isTextFile(file) {
  const base = file.split("/").pop() ?? "";
  return TEXT_RE.test(file) || /^(LICENSE|README|NOTICE)(\.|$)/i.test(base) || !base.includes(".");
}

export function isForbiddenSource(file) {
  return SOURCE_RE.test(file) && !ALLOWED_SOURCE_FILES.has(file);
}

/** Findings for one packed text file: [{ file, pattern, excerpt }]. */
export function scanText(file, text, active = activePatterns()) {
  const patterns = LICENSE_TEXT_RE.test(file) ? active.strict : [...active.strict, ...active.word];
  const out = [];
  for (const { name, re } of patterns) {
    const m = re.exec(text);
    if (m) {
      const at = m.index;
      out.push({ file, pattern: name, excerpt: text.slice(Math.max(0, at - 40), at + 60).replace(/\s+/g, " ") });
    }
  }
  return out;
}

/** Findings for a list of packed files read from `root`. */
export function scanFiles(root, files, active = activePatterns()) {
  const findings = [];
  for (const file of files) {
    if (isForbiddenSource(file)) {
      findings.push({ file, pattern: "source file", excerpt: "" });
      continue;
    }
    if (!isTextFile(file)) continue;
    const full = path.join(root, file);
    if (!fs.existsSync(full)) continue;
    findings.push(...scanText(file, fs.readFileSync(full, "utf8"), active));
  }
  return findings;
}

/** The files `npm pack` would ship (scripts skipped, so prepack does not recurse). */
export function packedFiles(root) {
  const npmCli = process.env.npm_execpath;
  const args = ["pack", "--dry-run", "--json", "--ignore-scripts"];
  const res = npmCli && /\.c?js$/.test(npmCli)
    ? spawnSync(process.execPath, [npmCli, ...args], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    : spawnSync("npm", args, { cwd: root, encoding: "utf8", shell: process.platform === "win32", maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`npm pack --dry-run failed (exit ${res.status}): ${res.stderr}`);
  return parsePackJson(res.stdout);
}

/**
 * Packed paths from `npm pack --dry-run --json` output: npm <= 10 prints
 * `[ { files } ]`, npm 11 `{ "<name>": { files } }`; notices may surround it.
 */
export function parsePackJson(stdout) {
  const out = stdout.replace(/\r\n/g, "\n");
  const start = out.search(/^[[{]/m);
  const close = out[start] === "[" ? "\n]" : "\n}";
  const end = out.lastIndexOf(close);
  if (start === -1 || end === -1) throw new Error(`npm pack --dry-run --json: no JSON in output:\n${out.slice(0, 500)}`);
  const json = JSON.parse(out.slice(start, end + 2));
  const entries = Array.isArray(json) ? json : Object.values(json);
  if (entries.length !== 1 || !Array.isArray(entries[0]?.files)) {
    throw new Error("npm pack --dry-run --json: expected one package with a files list");
  }
  return entries[0].files.map((f) => f.path.replace(/\\/g, "/"));
}
