import { expect, test } from "@playwright/test";
import { stubSharedCards } from "./support/cards.js";

test.beforeEach(async ({ page }) => stubSharedCards(page));

const isReport = (res) => res.request().method() === "POST" && res.url().endsWith("/api/report");
const ids = (body) => body.verdict.reasons.map((reason) => reason.id);

// A headless run already reads as a bot, so these tests look for the trap, which is scored either way.
test("a script that clicks the trap is scored without pressing Run", async ({ page }) => {
  const first = page.waitForResponse(isReport);
  await page.goto("/");
  expect(ids(await (await first).json())).not.toContain("honeypot_triggered");
  await expect(page.locator("#runBtn")).toBeEnabled();

  const second = page.waitForResponse(isReport);
  await page.evaluate(() => document.getElementById("agentTrap").click());
  const rerun = await second;
  // The same visit read again: it keeps its run id, so it is stored and counted once.
  expect(rerun.request().headers()["x-tells-run"]).toBe((await first).request().headers()["x-tells-run"]);
  const body = await rerun.json();
  expect(ids(body)).toContain("honeypot_triggered");
  expect(body.verdict.classification).toBe("likely_bot");
});

test("the trap cannot be seen or reached by keyboard, and the check-in runs the inspection", async ({ page }) => {
  const first = page.waitForResponse(isReport);
  await page.goto("/");
  await first;
  await expect(page.locator("#agentTrap")).not.toBeInViewport();
  await expect(page.locator("#agentTrap")).toHaveAttribute("aria-hidden", "true");
  await expect(page.locator("#agentTrap")).toHaveAttribute("tabindex", "-1");
  await expect(page.getByRole("button", { name: /verify and continue/i })).toHaveCount(0);
  await expect(page.locator("#runBtn")).toBeEnabled();

  const second = page.waitForResponse(isReport);
  await page.getByRole("button", { name: "Check in as an agent" }).click();
  expect((await (await second).json()).client.tells.honeypot).toBe(0);
});
