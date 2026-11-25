import { test, expect } from "@playwright/test";

test.describe("Web Agent - Session Workspace & Canvas", () => {
  test("loads session workspace with responsive header and layout", async ({ page }) => {
    const testSessionId = "sess-playwright-test";
    await page.goto(`/session/${testSessionId}`);

    // Verify session ID in header
    await expect(page.locator(`text=${testSessionId}`)).toBeVisible({ timeout: 10000 });

    // Verify Back button exists
    const backBtn = page.getByRole("button", { name: /Back/i });
    await expect(backBtn).toBeVisible();

    // Verify Claude Code toggle button exists
    const claudeToggle = page.getByRole("button", { name: /Claude Code/i }).first();
    await expect(claudeToggle).toBeVisible();

    // Verify canvas area is rendered
    const mainArea = page.locator("main");
    await expect(mainArea).toBeVisible();
  });

  test("can toggle Claude Code side panel", async ({ page }) => {
    const testSessionId = "sess-playwright-panel";
    await page.goto(`/session/${testSessionId}`);

    const claudeToggle = page.getByRole("button", { name: /Claude Code/i }).first();
    await expect(claudeToggle).toBeVisible({ timeout: 10000 });

    // Initial state has side panel open
    await expect(page.locator("text=Hide Claude Code").first()).toBeVisible();

    // Click toggle to collapse
    await claudeToggle.click();
    await expect(page.getByRole("button", { name: />_ Claude Code/i }).first()).toBeVisible();

    // Click again to reopen
    await claudeToggle.click();
    await expect(page.locator("text=Hide Claude Code").first()).toBeVisible();
  });

  test("opens session, sends 'hi' from welcome screen, and triggers implementation", async ({ page }) => {
    const testSessionId = `sess-hi-${Date.now()}`;
    await page.goto(`/session/${testSessionId}`);

    // Wait for the canvas iframe to load
    const frameLocator = page.frameLocator('iframe[data-canvas-frame="true"]');

    // Verify welcome screen title is visible inside the iframe
    await expect(frameLocator.locator("text=Welcome to web-agent")).toBeVisible({ timeout: 15000 });

    // Locate the prompt textarea and type "hi"
    const promptInput = frameLocator.locator('textarea[name="prompt"]');
    await expect(promptInput).toBeVisible();
    await promptInput.fill("hi");

    // Click "Start Implementation →" button
    const submitBtn = frameLocator.getByRole("button", { name: /Start Implementation/i });
    await expect(submitBtn).toBeVisible();
    await submitBtn.click();

    // The iframe renders no waiting overlay (activity lives in the parent
    // page): the slide stays visible and interactive after the submit.
    await expect(frameLocator.locator("#agent-waiting-screen")).toHaveCount(0);
    await expect(promptInput).toBeVisible();
  });
});
