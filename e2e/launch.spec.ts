import { test, expect } from "@playwright/test";

test.describe("Web Agent - Launch Page", () => {
  test("starts a new session straight away", async ({ page }) => {
    await page.goto("/");

    // Product name in the tab title.
    await expect(page).toHaveTitle("web-agent");

    // No welcome screen: "/" starts a session and moves to its page.
    await expect(page).toHaveURL(/\/session\/[0-9a-f-]{36}$/i, { timeout: 15000 });
  });
});
