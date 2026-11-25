/**
 * Tests: THIRD_PARTY_NOTICES.md (scripts/third-party-notices.mjs) lists the
 * code and fonts bundled into public/canvas/vendor and the prebuilt app, and
 * is not stale.
 */

import fs from "fs";
import path from "path";
import { describe, it, expect } from "vitest";
import { collect, staleFiles } from "../scripts/third-party-notices.mjs";

const root = path.join(__dirname, "..");

describe("third-party notices", () => {
  it("THIRD_PARTY_NOTICES.md and the font licenses match the bundled packages (else: npm run notices)", async () => {
    expect(await staleFiles()).toEqual([]);
  }, 120_000);

  it("covers the vendored canvas bundles, shadcn/ui and both fonts, each with a license text", async () => {
    const { packages, fonts } = await collect();
    const names = packages.map((p: { name: string }) => p.name);
    for (const n of ["react", "react-dom", "radix-ui", "lucide-react", "recharts", "class-variance-authority", "clsx", "tailwind-merge", "tailwindcss", "shadcn/ui", "next"]) {
      expect(names).toContain(n);
    }
    expect(fonts.map((f: { name: string }) => f.name)).toEqual(["@fontsource-variable/inter", "@fontsource/jetbrains-mono"]);
    for (const p of [...packages, ...fonts]) expect((p.text ?? "").length).toBeGreaterThan(100);
    for (const f of ["OFL-Inter.txt", "OFL-JetBrains-Mono.txt"]) {
      expect(fs.readFileSync(path.join(root, "public", "canvas", "vendor", "fonts", f), "utf8")).toMatch(/SIL Open Font License, Version 1\.1/);
    }
  }, 120_000);
});
