import { expect, test } from "@playwright/test";
import { stubSharedCards } from "./support/cards.js";
import { docPagePaths } from "./support/doc-pages.js";

// Long API names in check page text ("document.hasStorageAccess().") must wrap inside their card.
// body hides horizontal overflow, so each card is measured as well as the page.
for (const width of [320, 360]) {
  test.describe(`check pages at ${width}px`, () => {
    test.use({ viewport: { width, height: 800 } });

    test.beforeEach(async ({ page }) => stubSharedCards(page));

    test("nothing is wider than its card or the screen", async ({ page }) => {
      const paths = docPagePaths().filter((path) => path.startsWith("/checks/"));
      expect(paths).toContain("/checks/tracker-blocking/");
      for (const path of paths) {
        await page.goto(path);
        await page.evaluate(() => document.fonts.ready);
        const overflow = await page.evaluate(() => ({
          page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          cards: [...document.querySelectorAll("main .panel")]
            .filter((card) => card.scrollWidth > card.clientWidth)
            .map((card) => card.querySelector("h2")?.textContent)
        }));
        expect(overflow, path).toEqual({ page: 0, cards: [] });
      }
    });
  });
}
