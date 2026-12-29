import { expect, test } from "@playwright/test";
import { stubSharedCards } from "./support/cards.js";

// Plays the part of installed extensions in a real browser: marks set at document start, one set
// after load as a late content script does, and a wallet that answers the EIP-6963 request.
test.beforeEach(async ({ page }) => stubSharedCards(page));

const isReport = (res) => res.request().method() === "POST" && res.url().endsWith("/api/report");

test("a clean page names no extension", async ({ page }) => {
  const response = page.waitForResponse(isReport);
  await page.goto("/");
  const { markers } = (await (await response).json()).client.surfaces.extensions;
  expect(markers.checked).toBeGreaterThan(0);
  expect(markers.detected).toEqual([]);
  expect(markers.wallets).toEqual([]);
});

test("marks and a wallet announcement are named in the report and on the page", async ({ page }) => {
  await page.addInitScript(() => {
    window.__REQUESTLY__ = {};
    addEventListener("DOMContentLoaded", () => document.body.setAttribute("data-gr-ext-installed", ""));
    addEventListener("load", () => setTimeout(() => document.documentElement.setAttribute("data-lt-installed", "true"), 300));
    addEventListener("eip6963:requestProvider", () => dispatchEvent(new CustomEvent("eip6963:announceProvider", {
      detail: { info: { uuid: "1", name: "Example Wallet", icon: "", rdns: "com.example.wallet" }, provider: {} }
    })));
  });
  const response = page.waitForResponse(isReport);
  await page.goto("/");
  const { markers } = (await (await response).json()).client.surfaces.extensions;
  expect(markers.detected.map((hit) => hit.name).sort()).toEqual(["Grammarly", "LanguageTool", "Requestly"]);
  expect(markers.wallets).toEqual([{ name: "Example Wallet", rdns: "com.example.wallet" }]);

  const panel = page.locator("#extensionProbeSummary");
  await expect(panel).toContainText("Grammarly (writing assistant)");
  await expect(panel).toContainText("found, page marker");
  await expect(panel).toContainText("Example Wallet (wallet)");
  await expect(panel).toContainText("found, self-reported");
});
