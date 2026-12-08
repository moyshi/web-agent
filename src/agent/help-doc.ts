/**
 * The user-facing guide to web-agent itself (docs/how-it-works.md). The
 * agents' prompt points at it so "how does this app work?" questions are
 * answered from the guide, not guessed.
 *
 * Located like the built-in themes (themes.ts): relative to the app root,
 * which is the repo root under `npm run dev` / `npm run app` and the
 * package's dist/app/ when installed (scripts/build-package.mjs copies the
 * file there).
 */

import path from "path";

/** Relative to the app root; also listed in build-package.mjs runtimeFiles. */
export const HELP_DOC_RELATIVE_PATH = "docs/how-it-works.md";

/** Absolute path of the guide for this running app. */
export function helpDocPath(appRoot = process.cwd()): string {
  return path.join(appRoot, ...HELP_DOC_RELATIVE_PATH.split("/"));
}

/**
 * The features the guide must cover: each one is a `## <name>` heading in
 * docs/how-it-works.md (tests/help-doc.test.ts). Add a feature here and the
 * test fails until it is documented.
 */
export const HELP_FEATURES = [
  "Canvas",
  "Replying on the canvas",
  "Attachments",
  "Activity panel",
  "Sub-agent boxes",
  "Terminal boxes",
  "Live task list",
  "Sessions",
  "Working folder",
  "Model and effort",
  "Context",
  "Permissions and approvals",
  "Themes",
  "Starting web-agent",
  "First-run tour",
  "Bugs and feature requests",
] as const;