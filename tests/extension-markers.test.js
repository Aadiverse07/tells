import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it, vi } from "vitest";
import { buildCheckRows } from "../public/checks-view-model.js";
import { collectExtensionMarkers, readMarkers, walletFromAnnouncement } from "../public/collect-extension-markers.js";
import { collectExtensions } from "../public/collect-extensions.js";
import { buildExtensionInsights, namedExtensions } from "../public/extension-insights.js";
import { EXTENSION_MARKER_CATALOG } from "../public/generated/extension-markers.js";
import { extensionProbeSummaryHtml } from "../public/surface-ui.js";
import { buildExtensionProbeSummary } from "../public/surface-view-model.js";
import { buildExtensionMarkerModule } from "../scripts/build-extension-probes.mjs";
import { scoreReport } from "../src/report-verdict.js";

const load = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const catalog = load("../schemas/extension-markers.json");
const ajv = new Ajv2020({ allErrors: true, strict: false });
const validateCatalog = ajv.compile(load("../schemas/extension-markers.schema.json"));
const validateDiscovery = ajv.compile(load("../schemas/extension-discovery.schema.json"));

const FIREFOX_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0";
const SAFARI_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15";
const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const element = (attributes) => ({ hasAttribute: (name) => attributes.includes(name) });

function pageEnv({ html = [], body = [], ids = [], globals = {}, userAgent = FIREFOX_UA } = {}) {
  const env = new EventTarget();
  return Object.assign(env, {
    Event,
    navigator: { userAgent },
    document: {
      documentElement: { outerHTML: "<html></html>", ...element(html) },
      body: { ...element(body), appendChild() {} },
      createElement: () => ({ style: {}, setAttribute() {}, remove() {} }),
      getElementById: (id) => (ids.includes(id) ? {} : null)
    },
    getComputedStyle: () => ({ display: "block", visibility: "visible", height: "2px", width: "2px" }),
    probeHooks: { fetch: async () => ({ ok: false }), Image: class { set src(_) { this.onerror?.(); } }, setTimeout: () => 1, clearTimeout() {} },
    ...globals
  });
}

function wallet(env, info) {
  const announce = () => {
    const event = new Event("eip6963:announceProvider");
    event.detail = { info, get provider() { throw new Error("the provider must never be read"); } };
    env.dispatchEvent(event);
  };
  env.addEventListener("eip6963:requestProvider", announce);
}

describe("extension marker catalog", () => {
  it("is valid, unique, under its cap and matches the generated module", () => {
    expect(validateCatalog(catalog), JSON.stringify(validateCatalog.errors)).toBe(true);
    expect(catalog.markers.length).toBeLessThanOrEqual(catalog.max_markers);
    const ids = catalog.markers.map((entry) => entry.product_id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(EXTENSION_MARKER_CATALOG).toEqual(catalog);
    expect(buildExtensionMarkerModule()).toBe(readFileSync(new URL("../public/generated/extension-markers.js", import.meta.url), "utf8"));
  });

  it("uses the same name and category as the probe catalog, so one product is never listed twice", () => {
    const probes = load("../schemas/extension-probes.json").probes;
    for (const marker of catalog.markers) {
      for (const probe of probes.filter((entry) => entry.product_id === marker.product_id)) {
        expect(marker.display_name).toBe(probe.display_name);
        expect(marker.category).toBe(probe.category);
      }
    }
  });
});

describe("readMarkers", () => {
  it.each(catalog.markers.flatMap((marker) => marker.names.map((name) => [marker.display_name, marker.method, name])))(
    "names %s from its %s %s and nothing else",
    (product, method, name) => {
      const where = { html_attribute: { html: [name] }, body_attribute: { body: [name] }, element_id: { ids: [name] }, global: { globals: { [name]: {} } } };
      expect(readMarkers(pageEnv(where[method])).map((hit) => [hit.name, hit.marker])).toEqual([[product, name]]);
    }
  );

  it("finds nothing on a clean page and never runs a global's getter", () => {
    expect(readMarkers(pageEnv())).toEqual([]);
    const env = pageEnv();
    const getter = vi.fn();
    Object.defineProperty(env, "__REQUESTLY__", { get: getter });
    expect(readMarkers(env).map((hit) => hit.name)).toEqual(["Requestly"]);
    expect(getter).not.toHaveBeenCalled();
  });

  it("refuses an unknown method instead of reporting a miss", () => {
    const bad = { markers: [{ method: "smell", names: ["x"] }] };
    expect(() => readMarkers(pageEnv(), bad)).toThrow(/Unknown extension marker method/);
  });
});

describe("collectExtensionMarkers", () => {
  it("names any wallet that announces itself, once, without reading its provider", async () => {
    const env = pageEnv();
    wallet(env, { name: "Some New Wallet", rdns: "com.example.wallet" });
    const result = await collectExtensionMarkers(env);
    expect(result.wallets).toEqual([{ name: "Some New Wallet", rdns: "com.example.wallet" }]);
  });

  it("cleans a self-reported name and ignores an announcement that breaks the standard", () => {
    const from = (info) => walletFromAnnouncement({ detail: { info } });
    expect(from({ name: ` A\u0000\u202e${"b".repeat(100)}`, rdns: "IO.Example" })).toEqual({ name: `A${"b".repeat(63)}`, rdns: "io.example" });
    for (const info of [undefined, {}, { name: "x" }, { name: 1, rdns: "io.x" }, { name: "  ", rdns: "io.x" }, { name: "x", rdns: "<script>" }]) {
      expect(from(info)).toBeNull();
    }
  });

  it("caps how many wallets one page can add and stops listening afterwards", async () => {
    const env = pageEnv();
    env.addEventListener("eip6963:requestProvider", () => {
      for (let index = 0; index < 40; index += 1) {
        const event = new Event("eip6963:announceProvider");
        event.detail = { info: { name: `W${index}`, rdns: `io.w${index}` } };
        env.dispatchEvent(event);
      }
    });
    const remove = vi.spyOn(env, "removeEventListener");
    expect((await collectExtensionMarkers(env)).wallets).toHaveLength(16);
    expect(remove).toHaveBeenCalledOnce();
  });

  it("waits until the page is old enough, so a late content script is seen", async () => {
    const late = [];
    const env = pageEnv();
    env.document.documentElement.hasAttribute = (name) => late.includes(name);
    env.performance = { now: () => 200 };
    env.setTimeout = vi.fn((done) => { late.push("data-lt-installed"); done(); });
    expect((await collectExtensionMarkers(env)).detected.map((hit) => hit.name)).toEqual(["LanguageTool"]);
    expect(env.setTimeout).toHaveBeenCalledWith(expect.any(Function), catalog.settle_ms - 200);

    env.performance = { now: () => catalog.settle_ms };
    env.setTimeout.mockClear();
    await collectExtensionMarkers(env);
    expect(env.setTimeout).not.toHaveBeenCalled();
  });
});

describe("page markers in the report", () => {
  it.each([["Safari", SAFARI_UA], ["Firefox", FIREFOX_UA]])("names an extension on %s, where ids cannot be probed", async (_label, userAgent) => {
    const extensions = await collectExtensions(pageEnv({ userAgent, body: ["data-gr-ext-installed"] }));
    expect(validateDiscovery(extensions), JSON.stringify(validateDiscovery.errors)).toBe(true);
    expect(extensions.idProbing).toBe("unsupported");
    expect(namedExtensions(extensions).map((row) => [row.name, row.via])).toEqual([["Grammarly", "marker"]]);
    expect(extensions.insights.find((item) => item.id === "count").text).toContain("found 1 named extension ");
    expect(extensions.insights.map((item) => item.id)).toContain("writing_assistant");

    const row = buildCheckRows({ client: { surfaces: { extensions } } }).find((item) => item.name === "Fingerprint surfaces");
    expect(JSON.stringify(row)).toContain("1 named extension seen from page markers");
  });

  it("counts a product once when its file and its marker are both seen", () => {
    const extensions = {
      detectedCount: 1,
      checked: 11,
      detected: [{ name: "Dark Reader", category: "appearance" }],
      markers: { checked: 8, detected: [{ name: "Dark Reader", category: "appearance" }], wallets: [{ name: "Rabby", rdns: "io.rabby" }] }
    };
    expect(namedExtensions(extensions).map((row) => [row.name, row.via])).toEqual([["Dark Reader", "file"], ["Rabby", "announcement"]]);
    expect(buildExtensionInsights(extensions)[0].text).toContain("found 2 named extensions");
    expect(buildExtensionInsights(extensions)[0].text).toContain("11 resources and 8 page markers");
  });

  it("shows how each name was found, escapes a wallet's name and drops the matching inconclusive row", async () => {
    const env = pageEnv({ userAgent: CHROME_UA, html: ["data-lt-installed"] });
    wallet(env, { name: "<img src=x>", rdns: "io.evil" });
    const extensions = await collectExtensions(env);
    const summary = buildExtensionProbeSummary({ client: { surfaces: { extensions } } });
    const html = extensionProbeSummaryHtml(summary);
    expect(html).toContain("found, page marker");
    expect(html).toContain("found, self-reported");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).not.toContain("<img");
    expect(extensions.inconclusive.map((row) => row.name)).toContain("LanguageTool");
    expect(summary.inconclusive.map((row) => row.name)).not.toContain("LanguageTool");
  });

  it("never changes the score", async () => {
    const report = async (page) => ({
      server: { userAgent: CHROME_UA },
      client: { browser: { userAgent: CHROME_UA }, surfaces: { extensions: await collectExtensions(pageEnv({ userAgent: CHROME_UA, ...page })) } }
    });
    const clean = scoreReport(await report({}));
    const busy = scoreReport(await report({ html: ["data-lt-installed", "data-darkreader-mode"], body: ["data-gr-ext-installed"], globals: { __REQUESTLY__: {} } }));
    expect(busy).toEqual(clean);
  });
});
