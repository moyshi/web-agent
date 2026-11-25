import fs from "fs";
import path from "path";
import { test, expect, type Page } from "@playwright/test";

/**
 * Live check of saved canvas state against a running server:
 * PLAYWRIGHT_TEST_BASE_URL=http://localhost:<port> CANVAS_STATE_WS=<workspace> npx playwright test e2e/canvas-state.spec.ts
 *
 * One session, one main.tsx with a useCanvasState counter. Checks: clicks
 * save without reloading the page, a second tab asks "Move it here?" and
 * takes the session over (and back), a reload of the live page shows no
 * box, a reload and a hand edit of state.json both show the saved value.
 */

const WS = process.env.CANVAS_STATE_WS || process.cwd();

const SLIDE = `export default function App() {
  const [n, setN] = useCanvasState("n", 0);
  return (
    <div className="p-6 space-y-3">
      <p id="n">{n}</p>
      <button id="inc" onClick={() => setN((v) => v + 1)}>inc</button>
      <input id="typed" />
    </div>
  );
}
`;

const frame = (page: Page) => page.frameLocator('iframe[data-canvas-frame="true"]');

test("canvas state: saved without reload, moves between pages, survives reload + hand edit", async ({ browser, request }) => {
  const res = await request.post("/api/sessions", { data: { action: "new", workspacePath: WS } });
  expect(res.ok()).toBe(true);
  const sid: string = (await res.json()).session.sessionId;
  fs.writeFileSync(path.join(process.cwd(), "test-results-canvas-state-sid.txt"), sid);
  const dir = path.join(WS, ".claude", "web-agent", "canvas", sid, "main");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "main.tsx"), SLIDE);
  const stateFile = path.join(dir, "state.json");

  const ctx = await browser.newContext();
  const a = await ctx.newPage();
  await a.goto(`/session/${sid}`);
  await expect(frame(a).locator("#n")).toHaveText("0", { timeout: 20000 });

  // Clicks update at once and are saved; typed text proves no reload.
  await frame(a).locator("#typed").fill("still here");
  for (let i = 0; i < 3; i++) await frame(a).locator("#inc").click();
  await expect(frame(a).locator("#n")).toHaveText("3");
  await expect.poll(() => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")).n : null)).toBe(3);
  await a.waitForTimeout(800); // a reload would have happened by now
  await expect(frame(a).locator("#typed")).toHaveValue("still here");

  // One live page per session: a second tab shows the saved value dimmed
  // and asks "Move it here?"; Move here takes the session from tab A.
  const b = await ctx.newPage();
  await b.goto(`/session/${sid}`);
  await expect(b.getByTestId("page-elsewhere")).toHaveAttribute("data-away", "elsewhere", { timeout: 20000 });
  await expect(frame(b).locator("#n")).toHaveText("3", { timeout: 20000 });
  await b.getByRole("button", { name: "Move here" }).click();
  await expect(b.getByTestId("page-elsewhere")).toHaveCount(0);
  await expect(a.getByTestId("page-elsewhere")).toHaveAttribute("data-away", "moved", { timeout: 10000 });
  await frame(b).locator("#inc").click();
  await expect(frame(b).locator("#n")).toHaveText("4");
  await expect.poll(() => JSON.parse(fs.readFileSync(stateFile, "utf8")).n).toBe(4);

  // Stay there → a small note with Move here; moving back shows the saved value.
  await a.getByRole("button", { name: "Stay there" }).click();
  await expect(a.getByText("Open in another page")).toBeVisible();
  await a.getByRole("button", { name: "Move here" }).click();
  await expect(a.getByTestId("page-elsewhere")).toHaveCount(0);
  await expect(frame(a).locator("#n")).toHaveText("4", { timeout: 20000 });
  await expect(b.getByTestId("page-elsewhere")).toHaveAttribute("data-away", "moved", { timeout: 10000 });

  // Reload of the live page: no box, it starts from state.json.
  await a.reload();
  await expect(frame(a).locator("#n")).toHaveText("4", { timeout: 20000 });
  await expect(a.getByTestId("page-elsewhere")).toHaveCount(0);

  // A hand edit of state.json is a normal save: the page reloads with it.
  fs.writeFileSync(stateFile, JSON.stringify({ n: 10 }));
  await expect(frame(a).locator("#n")).toHaveText("10", { timeout: 10000 });

  await ctx.close();
});

test("canvas state: after a server restart the page starts from state.json", async ({ page }) => {
  const sid = process.env.CANVAS_STATE_SID;
  test.skip(!sid, "set CANVAS_STATE_SID after restarting the server");
  await page.goto(`/session/${sid}`);
  await expect(frame(page).locator("#n")).toHaveText("10", { timeout: 20000 });
});
