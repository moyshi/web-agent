import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { HELP_DOC_RELATIVE_PATH, HELP_FEATURES, helpDocPath } from "@/agent/help-doc";
import { buildBoxAgentPrompt, buildCanvasSystemPrompt, HELP_DOC_TOKEN } from "@/agent/system-prompt";
import { sessionThemeOrClassic } from "@/agent/themes";

const CLASSIC = sessionThemeOrClassic(undefined);
const doc = () => fs.readFileSync(helpDocPath(), "utf8");

describe("help doc (docs/how-it-works.md)", () => {
  it("the prompt tells the agent to Read the guide, at a path that exists", () => {
    for (const p of [buildCanvasSystemPrompt("sess-help", CLASSIC), buildBoxAgentPrompt("charts", "sess-help", CLASSIC)]) {
      const line = p.split("\n").find((l) => l.includes("QUESTIONS ABOUT WEB-AGENT ITSELF"));
      expect(line).toBeDefined();
      expect(line).toContain(`Read ${helpDocPath()} first and answer on the canvas`);
      expect(p).not.toContain(HELP_DOC_TOKEN);
    }
    expect(path.isAbsolute(helpDocPath())).toBe(true);
    expect(fs.existsSync(helpDocPath())).toBe(true);
  });

  it("resolves from the app root like the built-in themes", () => {
    expect(helpDocPath(path.join("x", "app"))).toBe(path.join("x", "app", "docs", "how-it-works.md"));
  });

  it("has a ## section for every feature in HELP_FEATURES", () => {
    const headings = new Set(
      doc()
        .split(/\r?\n/)
        .filter((l) => l.startsWith("## "))
        .map((l) => l.slice(3).trim())
    );
    const missing = HELP_FEATURES.filter((f) => !headings.has(f));
    expect(missing).toEqual([]);
  });

  it("ships in the npm package (build-package.mjs copies it into dist/app)", () => {
    const script = fs.readFileSync(path.join(process.cwd(), "scripts", "build-package.mjs"), "utf8");
    expect(script).toContain(`"${HELP_DOC_RELATIVE_PATH}"`);
  });
});
