import type { NextConfig } from "next";
import { createHash } from "crypto";
import { readdirSync, readFileSync } from "fs";
import { dirname, join, relative } from "path";
import { fileURLToPath } from "url";

const root = dirname(fileURLToPath(import.meta.url));

/**
 * Canvas files (public/canvas: runtime.js, the kit, React, fonts) are
 * loaded by every canvas iframe. A production build versions them with
 * one content hash: src/renderer/iframe-document.ts appends `?v=<hash>`
 * and those URLs are served `immutable`, so the browser never asks the
 * server for them again until a build changes a file (new hash = new URL).
 * `next dev` leaves them unversioned and revalidated, so edits show at once.
 */
function canvasAssetVersion(): string {
  const dir = join(root, "public", "canvas");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(dir);
  const hash = createHash("sha256");
  for (const f of files.sort()) {
    hash.update(relative(dir, f).replace(/\\/g, "/"));
    hash.update(readFileSync(f));
  }
  return hash.digest("hex").slice(0, 12);
}
const CANVAS_ASSET_VERSION = process.env.NODE_ENV === "production" ? canvasAssetVersion() : "";

const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // Worktree safety: Next auto-detects the parent repo as the workspace root
  // when multiple lockfiles exist, which breaks prerendering (/404, /_error).
  // Pin the tracing root to this worktree directory explicitly.
  outputFileTracingRoot: root,
  // The npm package ships this prebuilt server (scripts/build-package.mjs).
  output: "standalone",
  // File tracing copies files it thinks the server reads at runtime into the
  // standalone output; repo source and dev folders never are (the bundles
  // hold the code). build-package.mjs filters them too, and its leak check
  // fails if any source file would be packed.
  outputFileTracingExcludes: {
    "*": ["src/**/*.{ts,tsx}", "tests/**", "e2e/**", "scripts/**", "docs/**", ".worktree/**", ".claude/**"],
  },
  reactStrictMode: true,
  // Loaded from node_modules at runtime, never bundled (npm installs them
  // next to the package):
  // - canvas compiler (src/agent/canvas-compiler.ts): native binaries;
  // - the Agent SDK: spawns its per-platform Claude Code binary, and
  //   bundling it into every API route dominated dev compile time.
  serverExternalPackages: ["esbuild", "@tailwindcss/node", "@tailwindcss/oxide", "@anthropic-ai/claude-agent-sdk"],
  experimental: {
    // `radix-ui` is an umbrella of ~30 packages and is not in Next's default list.
    optimizePackageImports: ["radix-ui"],
  },
  poweredByHeader: false,
  // Inlined into the server AND client bundles (both build canvas documents).
  env: { CANVAS_ASSET_VERSION },
  async headers() {
    return [
      ...(CANVAS_ASSET_VERSION
        ? [
            {
              // Versioned canvas files (?v=<content hash>) never change under the same URL.
              source: "/canvas/:path*",
              has: [{ type: "query" as const, key: "v" }],
              headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
            },
          ]
        : []),
      {
        source: "/(.*)",
        headers: [
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            // SAMEORIGIN (not DENY) so the session page can embed its canvas
            // in same-origin iframes; external sites still can't frame us.
            key: "X-Frame-Options",
            value: "SAMEORIGIN",
          },
          {
            key: "Content-Security-Policy",
            value: "frame-ancestors 'self'",
          },
          {
            key: "Referrer-Policy",
            value: "no-referrer",
          },
        ],
      },
      {
        // Box frames get an absolute <base> built from the request URL, which
        // Next normalizes to localhost; opened via 127.0.0.1 the kit fonts
        // become cross-origin and fonts require CORS.
        source: "/canvas/vendor/fonts/:file*",
        headers: [{ key: "Access-Control-Allow-Origin", value: "*" }],
      },
    ];
  },
};

export default nextConfig;