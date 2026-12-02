import fs from "fs";
import path from "path";
import { test, expect, type Page } from "@playwright/test";

/**
 * Live check of the live task list against a running server with a REAL
 * agent (costs tokens):
 * PLAYWRIGHT_TEST_BASE_URL=http://localhost:<port> TASKS_WS=<empty workspace> npx playwright test e2e/live-task-list.spec.ts
 *
 * The agent makes a 3-step task list, shows it once with <TaskList /> and
 * works the steps without re-saving. Checks: state.json "tasks" changes per
 * step, the slide follows WITHOUT a canvas reload, a page-sent "tasks" is
 * ignored and a page-sent "taskNotes" shows under its task.
 * Also checks: the frame loads only for the agent's one save (not on task updates,
 * the turn end) and setState({tasks}) warns.
 * Writes test-results/live-tasks.json (timeline) for the report.
 */

const WS = process.env.TASKS_WS || "";
const outFile = (name: string) => {
  const dir = path.join(process.cwd(), "test-results");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
};

const PROMPT = `Live test of the canvas task list. Do exactly this:
1. Make a task list with your task-list tool with exactly 3 steps: "Write a.txt", "Write b.txt", "Write c.txt" (all pending).
2. Save main.tsx ONCE: a heading "Task test" and <TaskList /> imported from "ui". Do not save main.tsx again in this turn.
3. Then for each step in order: mark it in_progress, write the file tmp-tasks/<name> in the workspace (one short line), wait about 10 seconds with a sleep command, then mark it completed.
4. End the turn with a one-line text. Do not use run_js.`;

const frame = (page: Page) => page.frameLocator('iframe[data-canvas-frame="true"]');

test("live task list: host-mirrored, live without reload, read-only, notes", async ({ page, request }) => {
  test.skip(!WS, "set TASKS_WS");
  test.setTimeout(15 * 60_000);
  const res = await request.post("/api/sessions", { data: { action: "new", workspacePath: WS } });
  expect(res.ok()).toBe(true);
  const sid: string = (await res.json()).session.sessionId;
  fs.writeFileSync(outFile("live-tasks-sid.txt"), sid);
  await request.put("/api/permissions", { data: { scope: "session", sessionId: sid, mode: "bypassPermissions" } });

  const stateFile = path.join(WS, ".claude", "web-agent", "canvas", sid, "main", "state.json");
  const timeline: unknown[] = [];
  const t0 = Date.now();
  const warnings: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "warning") warnings.push(m.text());
  });
  let canvasLoads = 0;
  page.on("framenavigated", (f) => {
    if (f !== page.mainFrame()) {
      canvasLoads++;
      timeline.push({ t: Date.now() - t0, ev: "frame navigated", url: f.url().slice(0, 120) });
    } else timeline.push({ t: Date.now() - t0, ev: "TOP navigated" });
  });

  await page.goto(`/session/${sid}`);
  await page.waitForTimeout(2000);
  const chat = await request.post("/api/chat", { data: { sessionId: sid, message: PROMPT } });
  expect(chat.ok()).toBe(true);

  // Watch state.json + the DOM until all 3 are completed.
  let lastState = "";
  let lastDom = "";
  const domStatuses = async () => {
    try {
      return (await frame(page).locator(".task-item").evaluateAll((els) =>
        els.map((e) => `${e.getAttribute("data-status")}:${e.textContent}`).join(" | ")
      )) as string;
    } catch {
      return "";
    }
  };
  const deadline = Date.now() + 12 * 60_000;
  let done = false;
  while (Date.now() < deadline && !done) {
    if (fs.existsSync(stateFile)) {
      const raw = fs.readFileSync(stateFile, "utf8");
      if (raw !== lastState) {
        lastState = raw;
        timeline.push({ t: Date.now() - t0, ev: "state.json", tasks: JSON.parse(raw).tasks });
      }
    }
    const dom = await domStatuses();
    if (dom !== lastDom) {
      lastDom = dom;
      timeline.push({ t: Date.now() - t0, ev: "dom", dom, canvasLoads });
    }
    const tasks = lastState ? JSON.parse(lastState).tasks : undefined;
    done = Array.isArray(tasks) && tasks.length === 3 && tasks.every((t: any) => t.status === "completed") && /completed.*completed.*completed/.test(dom);
    await page.waitForTimeout(300);
  }
  fs.writeFileSync(outFile("live-tasks.json"), JSON.stringify({ sid, timeline }, null, 2));
  expect(done).toBe(true);
  // Past the turn end (its Stop hook re-reads the canvas dir).
  await page.waitForTimeout(15_000);
  // The first load + the agent's ONE save of main.tsx. Task updates, the
  // turn end must not reload it.
  expect(canvasLoads).toBe(2);

  // Read-only "tasks", writable "taskNotes" (as run_js / the page would).
  const before = JSON.parse(fs.readFileSync(stateFile, "utf8")).tasks;
  const first = before[0];
  const key = first.id ?? first.content;
  const loadsBefore = canvasLoads;
  const canvasFrame = page.frames().find((f) => f !== page.mainFrame())!;
  await canvasFrame.evaluate((k) => {
    (window as any).canvas.setState({ tasks: [] });
    (window as any).canvas.setState({ taskNotes: { [k]: "note-from-page" } });
  }, key);
  await expect(frame(page).locator(".task-note")).toHaveText("note-from-page");
  await expect
    .poll(() => JSON.parse(fs.readFileSync(stateFile, "utf8")).taskNotes?.[key])
    .toBe("note-from-page");
  expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).tasks).toEqual(before);
  expect(await frame(page).locator(".task-item").count()).toBe(3);
  expect(canvasLoads).toBe(loadsBefore);
  expect(warnings.some((w) => /"tasks" is read-only/.test(w))).toBe(true);
  fs.writeFileSync(
    outFile("live-tasks.json"),
    JSON.stringify({ sid, timeline, final: JSON.parse(fs.readFileSync(stateFile, "utf8")) }, null, 2)
  );
});
