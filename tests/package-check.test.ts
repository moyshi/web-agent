/**
 * Tests: the npm package leak check (scripts/package-check.mjs), run by
 * `node scripts/build-package.mjs --check` (prepack + release workflow).
 * Deny terms here are made up; real ones live outside the repo.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect } from "vitest";
import { activePatterns, denyPatterns, isForbiddenSource, isTextFile, parsePackJson, scanFiles, scanText } from "../scripts/package-check.mjs";

type Env = NodeJS.ProcessEnv;
const NONE = activePatterns({} as unknown as Env);
const DENY = activePatterns({ WEB_AGENT_PACK_DENY: "zebra-mode, /quokka[-_]?build/i, word:wombat" } as unknown as Env);
const patterns = (file: string, text: string, active = DENY) => scanText(file, text, active).map((f: { pattern: string }) => f.pattern);

describe("deny terms", () => {
  it("come from WEB_AGENT_PACK_DENY and WEB_AGENT_PACK_DENY_FILE only", () => {
    expect(denyPatterns({} as unknown as Env)).toEqual({ strict: [], word: [] });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wa-deny-")), "deny.txt");
    fs.writeFileSync(file, "# comment\n\nzebra-mode\r\nword:/\\bwombats?\\b/i\n");
    const d = denyPatterns({ WEB_AGENT_PACK_DENY: "quokka", WEB_AGENT_PACK_DENY_FILE: file } as unknown as Env);
    expect(d.strict.map((p: { re: RegExp }) => p.re.source)).toEqual(["quokka", "zebra-mode"]);
    expect(d.word.map((p: { re: RegExp }) => p.re.source)).toEqual(["\\bwombats?\\b"]);
    expect(() => denyPatterns({ WEB_AGENT_PACK_DENY_FILE: path.join(os.tmpdir(), "wa-no-such-file.txt") } as unknown as Env)).toThrow(/not found/);
  });

  it("finding names never spell the term out", () => {
    for (const p of [...DENY.strict, ...DENY.word]) expect(p.name).not.toMatch(/zebra|quokka|wombat/i);
  });
});

describe("scanText", () => {
  it("flags the committed and the deny terms in our own files", () => {
    expect(patterns("README.md", "DO NOT PUBLISH this section", NONE)).toContain("do-not-publish marker");
    expect(patterns("README.md", "Run npm run zebra-mode")).toHaveLength(1);
    expect(patterns("dist/app/server.js", 'require("./src/agent/Quokka_Build")')).toHaveLength(1);
    expect(patterns("package.json", '"description": "a wombat tool"')).toHaveLength(1);
  });

  it("passes clean text, including the subscription refusal message", () => {
    expect(
      scanText(
        "dist/app/.next-package/server/chunks/1.js",
        "web-agent works with API keys only, not a Claude subscription login. Set ANTHROPIC_API_KEY",
        DENY
      )
    ).toEqual([]);
    expect(scanText("README.md", "# web-agent\nnpx @moyshi/web-agent\nANTHROPIC_AUTH_TOKEN", DENY)).toEqual([]);
    // word-level: "wombats" / "wombatish" are not "wombat"
    expect(scanText("README.md", "wombatish themes; IntegerWombats", DENY)).toEqual([]);
    // without deny terms only the committed generic patterns apply (CI)
    expect(scanText("README.md", "zebra-mode quokka-build wombat", NONE)).toEqual([]);
  });

  it("third-party license texts only get the strict patterns", () => {
    for (const file of ["THIRD_PARTY_NOTICES.md", "dist/app/public/canvas/vendor/fonts/OFL-Inter.txt"]) {
      expect(scanText(file, "for wombat or commercial use", DENY)).toEqual([]);
      expect(patterns(file, "npm run zebra-mode")).toHaveLength(1);
      expect(patterns(file, "src/agent/quokka-build.ts")).toHaveLength(1);
    }
  });

  it("only those exact license files are exempt from the word-level patterns", () => {
    for (const file of ["dist/app/public/assets/index-abc.js", "dist/app/public/canvas/vendor/ui-kit.js", "docs/THIRD_PARTY_NOTICES.md", "dist/app/public/canvas/vendor/fonts/OFL-x.js"]) {
      expect(patterns(file, "for wombat use")).toHaveLength(1);
    }
  });
});

describe("packed files", () => {
  it("source files are forbidden, built and data files are not", () => {
    expect(isForbiddenSource("dist/app/src/agent/auth.ts")).toBe(true);
    expect(isForbiddenSource("dist/app/src/app/page.tsx")).toBe(true);
    expect(isForbiddenSource("dist/cli/main.d.ts")).toBe(true);
    expect(isForbiddenSource("dist/cli/main.js")).toBe(false);
    expect(isForbiddenSource("dist/app/src/styles/theme.css")).toBe(false);
    expect(isForbiddenSource("dist/app/public/canvas/vendor/ui-kit-manifest.json")).toBe(false);
  });

  it("reads npm pack --dry-run --json output (npm 10 array and npm 11 object shapes)", () => {
    const files = [{ path: "LICENSE" }, { path: "dist\\cli\\main.js" }];
    expect(parsePackJson(`npm notice x\n${JSON.stringify([{ files }], null, 2)}\n`)).toEqual(["LICENSE", "dist/cli/main.js"]);
    expect(parsePackJson(JSON.stringify({ "@moyshi/web-agent": { files } }, null, 2))).toEqual(["LICENSE", "dist/cli/main.js"]);
    expect(() => parsePackJson("npm error")).toThrow(/no JSON/);
  });

  it("text detection", () => {
    expect(isTextFile("README.md")).toBe(true);
    expect(isTextFile("LICENSE")).toBe(true);
    expect(isTextFile("package.json")).toBe(true);
    expect(isTextFile("dist/app/public/favicon.png")).toBe(false);
    expect(isTextFile("dist/app/public/fonts/inter.woff2")).toBe(false);
  });

  it("scanFiles reads the listed files and reports every finding", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wa-pack-"));
    fs.mkdirSync(path.join(root, "dist", "app", "src", "agent"), { recursive: true });
    fs.writeFileSync(path.join(root, "README.md"), "# web-agent\n## Wombat install\n");
    fs.writeFileSync(path.join(root, "package.json"), '{"name":"x","scripts":{"zebra-mode":"x"}}');
    fs.writeFileSync(path.join(root, "dist", "app", "src", "agent", "auth.ts"), "export {}");
    fs.writeFileSync(path.join(root, "LICENSE"), "MIT");
    const findings = scanFiles(root, ["README.md", "package.json", "dist/app/src/agent/auth.ts", "LICENSE"], DENY);
    expect(findings.map((f: { file: string }) => f.file).sort()).toEqual(["README.md", "dist/app/src/agent/auth.ts", "package.json"].sort());
    expect(findings.find((f: { file: string }) => f.file.endsWith("auth.ts"))?.pattern).toBe("source file");
    expect(scanFiles(root, ["LICENSE"], DENY)).toEqual([]);
  });
});

describe("this repo's packed metadata", () => {
  it("README.md and package.json are clean (committed patterns + your deny terms, if set)", () => {
    const root = path.join(__dirname, "..");
    expect(scanFiles(root, ["README.md", "package.json", "LICENSE", "THIRD_PARTY_NOTICES.md"])).toEqual([]);
  });
});
