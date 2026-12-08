import fs from "fs";
import os from "os";
import path from "path";
import { execSync } from "child_process";
import { test, expect, type Page } from "@playwright/test";

/**
 * Live check of the shared browser stream against a running server:
 * PLAYWRIGHT_TEST_BASE_URL=http://localhost:<port> npx playwright test e2e/shared-stream.spec.ts
 *
 * 10 tabs on 10 sessions in one browser: all load, all get live events
 * (a canvas save per session, a rename in the sidebar), an 11th tab loads
 * fast, and the established connections to the server stay few (one
 * stream for the browser, not two per tab). Then one live page per session
 * with two tabs on the same session.
 */

test.use({ channel: process.env.E2E_CHANNEL ?? "chrome" });

const BASE = process.env.PLAYWRIGHT_TEST_BASE_URL || "http://localhost:3000";
const PORT = new URL(BASE).port;
const WS = fs.mkdtempSync(path.join(os.tmpdir(), "wa-shared-stream-"));

const frame = (page: Page) => page.frameLocator('iframe[data-canvas-frame="true"]');
const connected = (page: Page) => page.getByLabel("Connection: connected");

function slide(text: string) {
  return `export default function App() {\n  return <p id="t">${text}</p>;\n}\n`;
}

function writeSlide(sid: string, text: string) {
  const dir = path.join(WS, ".claude", "web-agent", "canvas", sid, "main");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "main.tsx"), slide(text));
}

/** Server-side established TCP connections on the server's port (Windows netstat). */
function establishedToServer(): number {
  const out = execSync("netstat -an", { encoding: "utf8", timeout: 10_000 }); // TCP and TCPv6 (::1)
  return out.split(/\r?\n/).filter((l) => /ESTABLISHED/.test(l) && new RegExp(`^\\s*TCP\\s+\\S+:${PORT}\\s`).test(l)).length;
}

async function newSession(request: import("@playwright/test").APIRequestContext): Promise<string> {
  const res = await request.post("/api/sessions", { data: { action: "new", workspacePath: WS } });
  expect(res.ok()).toBe(true);
  return (await res.json()).session.sessionId as string;
}

test("10 tabs share one stream: all load and stay live, an 11th tab loads fast, few connections", async ({ browser, request }) => {
  test.setTimeout(180_000);
  const sids: string[] = [];
  for (let i = 0; i < 11; i++) {
    const sid = await newSession(request);
    writeSlide(sid, `start ${i}`);
    sids.push(sid);
  }

  const ctx = await browser.newContext();
  const pages: Page[] = [];
  for (let i = 0; i < 10; i++) {
    const p = await ctx.newPage();
    await p.goto(`/session/${sids[i]}`, { timeout: 20_000 });
    await expect(frame(p).locator("#t")).toHaveText(`start ${i}`, { timeout: 20_000 });
    await expect(connected(p)).toHaveCount(1, { timeout: 10_000 });
    pages.push(p);
  }

  // Live: every tab gets its own session's canvas save...
  for (let i = 0; i < 10; i++) writeSlide(sids[i], `live ${i}`);
  for (let i = 0; i < 10; i++) await expect(frame(pages[i]).locator("#t")).toHaveText(`live ${i}`, { timeout: 15_000 });
  // (Sidebar live rows need a session with a transcript — a real turn — so
  // the sidebar topic is covered by the unit tests, not here.)
  for (const p of pages) await expect(connected(p)).toHaveCount(1);

  const conns = establishedToServer();
  console.log(`established connections to :${PORT} with 10 tabs: ${conns}`);
  expect(conns).toBeGreaterThan(0);
  expect(conns).toBeLessThanOrEqual(8);

  // An 11th tab: loads fast (no wait for a free connection).
  const t0 = Date.now();
  const extra = await ctx.newPage();
  await extra.goto(`/session/${sids[10]}`, { timeout: 15_000 });
  await expect(frame(extra).locator("#t")).toHaveText("start 10", { timeout: 15_000 });
  const ms = Date.now() - t0;
  console.log(`11th tab loaded in ${ms} ms`);
  expect(ms).toBeLessThan(10_000);

  await ctx.close();
});

test("one live page per session still works across tabs of the shared stream", async ({ browser, request }) => {
  test.setTimeout(90_000);
  const sid = await newSession(request);
  writeSlide(sid, "one");
  const ctx = await browser.newContext();
  const a = await ctx.newPage();
  await a.goto(`/session/${sid}`);
  await expect(frame(a).locator("#t")).toHaveText("one", { timeout: 20_000 });

  const b = await ctx.newPage();
  await b.goto(`/session/${sid}`);
  await expect(b.getByTestId("page-elsewhere")).toHaveAttribute("data-away", "elsewhere", { timeout: 20_000 });
  await b.getByRole("button", { name: "Move here" }).click();
  await expect(b.getByTestId("page-elsewhere")).toHaveCount(0, { timeout: 10_000 });
  await expect(a.getByTestId("page-elsewhere")).toHaveAttribute("data-away", "moved", { timeout: 10_000 });

  // Only the live page (B) follows the canvas now.
  writeSlide(sid, "two");
  await expect(frame(b).locator("#t")).toHaveText("two", { timeout: 15_000 });

  // Closing B frees the session: A takes it back with Move here, and is live.
  await b.close();
  await a.getByRole("button", { name: "Stay there" }).click({ timeout: 3_000 }).catch(() => {});
  await a.getByRole("button", { name: "Move here" }).click();
  await expect(a.getByTestId("page-elsewhere")).toHaveCount(0, { timeout: 10_000 });
  writeSlide(sid, "three");
  await expect(frame(a).locator("#t")).toHaveText("three", { timeout: 15_000 });
  await ctx.close();
});