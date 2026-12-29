import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

// Counted from the catalogs, so adding a product to one does not break this suite.
const catalogIds = (file, key) => JSON.parse(readFileSync(new URL(`../../schemas/${file}`, import.meta.url), "utf8"))[key].map((entry) => entry.product_id);
const PRODUCT_COUNT = new Set([...catalogIds("extension-probes.json", "probes"), ...catalogIds("extension-markers.json", "markers")]).size;

const BASE = { enabled: true, empty: false, cards: [], as_of: "2026-01-12" };
const EXT = { runs_with_checks: 40, since: "2026-01-02", min_runs: 5, note: "Detection is partial.", products: [], weeks: [] };
const RANKED = {
  ...EXT,
  products: [{ id: "grammarly", name: "Grammarly", runs: 10, share: 25 }],
  weeks: [{ week: "2026-01-05", runs: 40, products: [{ id: "grammarly", runs: 10, share: 25 }] }]
};

const serve = (page, body) => page.route("**/api/insights?*", (route) => route.fulfill({ json: body }));

test("the extensions report is linked from insights and lists each catalog product once", async ({ page }) => {
  await serve(page, { ...BASE, extensions: EXT });
  await page.goto("/insights/");
  await page.getByRole("link", { name: "Read the extensions report" }).click();
  await expect(page).toHaveURL(/\/insights\/extensions\/$/);
  await expect(page.locator("#catalog tr").filter({ hasText: "Grammarly" })).toHaveCount(1);
  await expect(page.locator("#catalog tr").filter({ hasText: "Grammarly" })).toContainText("File, Page mark");
  await expect(page.locator("#t-named")).toHaveText(`Tells can name ${PRODUCT_COUNT} extensions from a public list`);
});

for (const [name, extensions, headline] of [
  ["a build without the block", undefined, "The figures are not ready yet"],
  ["no counted runs", { ...EXT, runs_with_checks: 0, since: null }, "No runs with extension checks in the last 30 days"],
  ["runs but no product over the minimum", EXT, "Too early to rank: 40 runs counted"],
  ["ranked products", RANKED, "Grammarly was found in 25% of runs with extension checks"]
]) {
  test(`the extensions report states ${name}`, async ({ page }) => {
    await serve(page, { ...BASE, extensions });
    await page.goto("/insights/extensions/");
    await expect(page.locator("#t-found")).toHaveText(headline);
    await expect(page.locator("#foundActions")).toBeVisible({ visible: extensions === RANKED });
  });
}

test("the extensions report does not scroll sideways on a narrow phone", async ({ page }) => {
  await serve(page, { ...BASE, extensions: RANKED });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto("/insights/extensions/");
  await expect(page.locator("#t-found")).toContainText("Grammarly");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});
