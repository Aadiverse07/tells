import { expect, test } from "@playwright/test";

const human = {
  schema_version: 1,
  verdict: { classification: "likely_human", score: 92, reasons: [] },
  server: { ip: "203.0.113.10", headers: { "user-agent": "Mozilla/5.0" } },
  client: {
    browser: { webdriver: false, historyLength: 4, userAgent: "Mozilla/5.0", languages: ["en"] },
    network: { webrtc: { supported: true, candidates: [{ address: "203.0.113.20", port: 9 }] } }
  }
};

const bot = {
  schema_version: 1,
  verdict: {
    classification: "likely_bot",
    score: 18,
    reasons: [{ id: "navigator_webdriver", severity: "high", message: "navigator.webdriver is true" }]
  },
  server: { ip: "192.0.2.10", headers: { "user-agent": "Mozilla/5.0" } },
  client: { browser: { webdriver: true, userAgent: "Mozilla/5.0", languages: ["en"] } }
};

test("compare view loads, rejects invalid input, and shows a verdict difference", async ({ page }) => {
  const apiCalls = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/")) apiCalls.push(request.url());
  });

  await page.goto("/compare/");
  await expect(page.getByRole("heading", { level: 1, name: "Compare two reports" })).toBeVisible();
  await expect(page.locator("#verdictDiff")).toContainText("Label, score and reasons");

  await page.locator("#textA").fill("{");
  await page.locator("#textB").fill(JSON.stringify({ nope: true }));
  await page.getByRole("button", { name: "Compare" }).click();
  await expect(page.locator("#compareStatus")).toContainText("not valid JSON");
  await expect(page.locator("#compareStatus")).toContainText("not a Tells report");
  await expect(page.locator("#verdictDiff")).toContainText("No verdict");

  await page.locator("#textA").fill(JSON.stringify(human));
  await page.locator("#textB").fill(JSON.stringify(bot));
  await page.getByRole("button", { name: "Compare" }).click();
  await expect(page.locator("#verdictDiff")).toContainText("Looks human");
  await expect(page.locator("#verdictDiff")).toContainText("Looks like a bot");
  await expect(page.locator("#verdictDiff")).toContainText("92");
  await expect(page.locator("#verdictDiff")).toContainText("18");
  await expect(page.locator("#verdictDiff")).toContainText("WebDriver detected");
  await expect(page.locator("#checkDiff")).toContainText("Browser data");
  await expect(page.locator("#compareStatus")).toContainText("Nothing was uploaded");

  const body = await page.locator("#main").innerText();
  expect(body).not.toContain("203.0.113.10");
  expect(body).not.toContain("203.0.113.20");
  expect(body).not.toContain("192.0.2.10");
  expect(apiCalls).toEqual([]);
});

test("confirming a clear prevents a pending file read from restoring its report", async ({ page }) => {
  await page.addInitScript(() => {
    window.pendingFileReads = [];
    window.FileReader = class {
      result = null;
      onload = null;
      abort() {}
      readAsText(file) {
        this.file = file;
        window.pendingFileReads.push(this);
      }
      finish(text) {
        this.result = text;
        this.onload?.();
      }
    };
  });

  await page.goto("/compare/");
  await page.locator("#fileA").setInputFiles({
    name: "report.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(human))
  });
  await expect.poll(() => page.evaluate(() => window.pendingFileReads.length)).toBe(1);

  await page.getByRole("button", { name: "Clear Report A" }).click();
  await page.getByRole("button", { name: "Confirm clearing Report A" }).click();
  await page.evaluate(() => window.pendingFileReads[0].finish('{"late":true}'));

  await expect(page.locator("#textA")).toHaveValue("");
  await expect(page.getByRole("button", { name: "Clear Report A" })).toBeHidden();
});

test("a newer file read replaces only the pending read in its own slot", async ({ page }) => {
  await page.addInitScript(() => {
    window.pendingFileReads = [];
    window.FileReader = class {
      result = null;
      onload = null;
      abort() {}
      readAsText(file) {
        this.file = file;
        window.pendingFileReads.push(this);
      }
      finish(text) {
        this.result = text;
        this.onload?.();
      }
    };
  });

  await page.goto("/compare/");
  await page.locator("#fileA").setInputFiles({
    name: "old.json",
    mimeType: "application/json",
    buffer: Buffer.from("{}")
  });
  await page.locator("#fileA").setInputFiles({
    name: "new.json",
    mimeType: "application/json",
    buffer: Buffer.from("{}")
  });
  await page.locator("#fileB").setInputFiles({
    name: "other.json",
    mimeType: "application/json",
    buffer: Buffer.from("{}")
  });
  await expect.poll(() => page.evaluate(() => window.pendingFileReads.length)).toBe(3);

  await page.evaluate(() => {
    window.pendingFileReads[0].finish("old A");
    window.pendingFileReads[2].finish("report B");
    window.pendingFileReads[1].finish("new A");
  });
  await expect(page.locator("#textA")).toHaveValue("new A");
  await expect(page.locator("#textB")).toHaveValue("report B");
});

test("a native click with no preceding press opens the confirmation", async ({ page }) => {
  await page.goto("/compare/");
  await page.locator("#textA").fill(JSON.stringify(human));

  // Native activation only: a click with no pointer or key event before it.
  await page.locator("#gooeyDeleteA .gooey-trigger").evaluate((el) => el.click());

  await expect(page.locator("#gooeyDeleteA .gooey-trigger")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#gooeyDeleteA")).toHaveClass(/gooey-is-open/);
});

test("a native click with no preceding press opens the confirmation at a mobile width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/compare/");
  await page.locator("#textA").fill(JSON.stringify(human));

  await page.locator("#gooeyDeleteA .gooey-trigger").evaluate((el) => el.click());

  await expect(page.locator("#gooeyDeleteA .gooey-trigger")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#gooeyDeleteA")).toHaveClass(/gooey-is-open/);
});

test("emptying a slot closes its confirmation so the next report starts closed", async ({ page }) => {
  await page.goto("/compare/");

  for (const slot of ["A", "B"]) {
    const text = page.locator(`#text${slot}`);
    const gooey = page.locator(`#gooeyDelete${slot}`);
    const trigger = page.getByRole("button", { name: `Clear Report ${slot}` });

    await text.fill(JSON.stringify(human));
    await expect(trigger).toBeVisible();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(gooey).toHaveClass(/gooey-is-open/);

    await text.fill("");
    await expect(gooey).toBeHidden();

    await text.fill(JSON.stringify(bot));
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(gooey).not.toHaveClass(/gooey-is-open/);
    await expect(gooey.locator(".gooey-pills")).toHaveAttribute("aria-hidden", "true");
    await expect.poll(() => gooey.locator(".gooey-pill--confirm").evaluate((el) => el.tabIndex)).toBe(-1);
    await expect.poll(() => gooey.locator(".gooey-pill--cancel").evaluate((el) => el.tabIndex)).toBe(-1);
    // Resetting while the slot was hidden must not move focus from the textarea.
    await expect(text).toBeFocused();
  }

  // Slot B's cycle leaves slot A closed and untouched.
  await expect(page.getByRole("button", { name: "Clear Report A" })).toHaveAttribute("aria-expanded", "false");
});

test("mouse and keyboard activation open once with no double toggle", async ({ page }) => {
  await page.goto("/compare/");
  await page.locator("#textA").fill(JSON.stringify(human));
  const trigger = page.getByRole("button", { name: "Clear Report A" });
  await expect(trigger).toBeVisible();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  // Mouse: pointerdown opens, so the click that follows must not toggle it shut.
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");

  await page.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();

  // Enter opens and moves focus to Cancel; Escape closes back onto the trigger.
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("button", { name: "Cancel clearing Report A" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();

  // Space opens again.
  await page.keyboard.press(" ");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
});
