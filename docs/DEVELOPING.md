# Developing web-agent

Not part of the npm package (`files` in package.json ships `dist/`, `LICENSE` and `THIRD_PARTY_NOTICES.md`; npm adds README.md and package.json).

Auth is the same everywhere (dev server, `npm run app`, tests, the package): an API key (`ANTHROPIC_API_KEY`), a gateway (`ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` or key) or a cloud provider (Bedrock / Vertex / Foundry). A Claude subscription is refused. The decision is `authVerdict()` in `src/agent/auth.ts`.

```sh
npm install
npm run dev              # http://localhost:3000, compiles routes on first request
npm run app              # the packaged app from this checkout (dist/), rebuilt if sources changed:
                         #   http://web-agent.localhost through portless (a dependency, Node 24+; no global
                         #   install), in a git worktree http://<branch>.web-agent.localhost; when portless
                         #   cannot run, one line why + http://127.0.0.1:3000+. Never sudo: macOS / Linux use
                         #   portless's unprivileged mode or port 1355 (src/cli/portless.ts portlessPlatformEnv)
                         #   npm run app -- --portless                 must use portless (error if it cannot run)
                         #   npm run app -- --no-portless [--port N]   plain http://127.0.0.1:3000+
                         #   npm run app -- --no-worktree              plain web-agent name even in a worktree
npx vitest run
npx tsc --noEmit
npm run build:package    # dist/ (standalone server + CLI) for npm pack
node scripts/build-package.mjs --check   # dist/ complete + notices up to date + leak check of the files npm would pack
npm run notices          # regenerate THIRD_PARTY_NOTICES.md + the font licenses (after dependency / kit changes)
```

## Third-party notices

`scripts/third-party-notices.mjs` writes `THIRD_PARTY_NOTICES.md` and the font licenses next to the fonts (`public/canvas/vendor/fonts/OFL-*.txt`). It lists what web-agent's own files contain: the npm packages esbuild bundles into `public/canvas/vendor/*.js` (same options as `scripts/build-canvas-kit.mjs`), the CSS packages of the kit and app styles, the packages the app's pages and routes bundle, the shadcn/ui-derived components in `src/components/ui`, and the Inter / JetBrains Mono fonts (copied from `@fontsource-variable/inter` and `@fontsource/jetbrains-mono`, SIL OFL 1.1). After a dependency bump or a kit change, run `npm run build:canvas-kit` and `npm run notices`; `build-package --check` (prepack) and `tests/third-party-notices.test.ts` fail while it is stale.

## The package leak check

`scripts/package-check.mjs` lists the exact files `npm pack --dry-run --json` would ship and fails if any of them is a source file (`.ts`, `.tsx`, …) or contains wording that must not ship (`STRICT_PATTERNS`, plus your own deny terms read at run time, never written in the repo: `WEB_AGENT_PACK_DENY`, comma separated, and/or `WEB_AGENT_PACK_DENY_FILE`, a file with one term per line; a term is a literal or `/regex/flags`, a `word:` prefix makes it word-level). `prepack` runs it, so `npm pack` / `npm publish` cannot ship a leaking package, and the release workflow runs it before staging. Tests: `tests/package-check.test.ts`.

## Releases

Bump `version` in package.json (a version npm has ever seen, even one later deleted, can never be reused), then push a tag `vX.Y.Z` matching it → GitHub Actions tests, builds, checks, and **stages** it on npm (`npm stage publish`, needs the `NPM_TOKEN` repo secret: a granular "Read and write (stage only)" token, no 2FA bypass). Nothing is public until a maintainer approves it with 2FA: npmjs.com → Staged Packages → Approve, or `npm stage approve <stage-id> --otp <code>`.
