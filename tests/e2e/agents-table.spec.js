import { expect, test } from "@playwright/test";
import { stubSharedCards } from "./support/cards.js";

// At 320px the /agents/ API routes table is wider than its scroll container, so the hidden
// columns are only reachable if the container itself can take keyboard focus (#249).
test.describe("/agents/ table at 320px", () => {
  test.use({ viewport: { width: 320, height: 900 } });

  test.beforeEach(async ({ page }) => stubSharedCards(page));

  test("can be tabbed to, shows a focus outline, and scrolls sideways with the arrow keys", async ({ page }) => {
    await page.goto("/agents/");
    await page.evaluate(() => document.fonts.ready);

    const wrap = page.locator(".table-wrap");
    await expect(wrap).toHaveCount(1);
    await expect(wrap).toHaveAttribute("role", "region");
    await expect(wrap).toHaveAttribute("aria-label", "API routes table");
    await expect(wrap).toHaveAttribute("tabindex", "0");

    const dims = await wrap.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
    expect(dims.scrollWidth, "table overflows its container at 320px").toBeGreaterThan(dims.clientWidth);

    let reached = false;
    for (let attempt = 0; attempt < 30 && !reached; attempt++) {
      await page.keyboard.press("Tab");
      reached = await wrap.evaluate((el) => document.activeElement === el);
    }
    expect(reached, "tabbing reaches the table container").toBe(true);

    const outline = await wrap.evaluate((el) => {
      const style = getComputedStyle(el);
      return { style: style.outlineStyle, width: style.outlineWidth };
    });
    expect(outline.style).toBe("solid");
    expect(Number.parseFloat(outline.width)).toBeGreaterThan(0);

    const before = await wrap.evaluate((el) => el.scrollLeft);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect
      .poll(() => wrap.evaluate((el) => el.scrollLeft))
      .toBeGreaterThan(before);
  });
});
