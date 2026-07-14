import { test, expect } from "@playwright/test"

test("home page loads", async ({ page }) => {
  await page.goto("/")
  // "ThreatDex" appears in both the brand link and the heading — target the
  // heading specifically so the locator is unambiguous.
  await expect(page.getByRole("heading", { name: /ThreatDex/ })).toBeVisible()
  await expect(page.getByPlaceholder(/search/i)).toBeVisible()
})
