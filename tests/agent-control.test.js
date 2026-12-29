// Intent: a browser under an agent's remote control does not pass the inspection (issue #210).
// Three signals, each decisive, judged by the Worker from posted evidence, plus the rule that a
// check which can never run on this zone is not shown and not counted.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  AGENT_MARKER_IDS, classifyAgentMarkers, collectAgentMarkers, createAgentMarkerProbe, observeAgentMarkers, scanAgentMarkers, isMuseOverlayHost } from "../public/agent-markers.js";
import { classifyPointerTells, countPointerTell, createPointerTells, isChromium } from "../public/pointer-tells.js";
import { buildCheckRows } from "../public/checks-view-model.js";
import { buildNetworkIdentitySummary } from "../public/report-view-model.js";
import { DECISIVE_REASON_IDS, detectionMatrix, scoreReport } from "../src/report-verdict.js";
import { redactForShare } from "../src/share.js";
import { knownGoodBrowserReports } from "./e2e/fixtures/known-good-browsers.js";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
const FIREFOX = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0";
const SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const known = knownGoodBrowserReports[0];

function scoreClient(tellsPatch, userAgent = known.client.browser.userAgent) {
  const client = { ...known.client, browser: { ...known.client.browser, userAgent }, tells: { ...known.client.tells, ...tellsPatch } };
  return scoreReport({ server: { userAgent, ...(known.server || {}) }, client });
}
const idsOf = (verdict) => verdict.reasons.map((reason) => reason.id);

// A tiny stand-in for the DOM the probe reads: elements with an id and a parent.
function fakeDoc() {
  const body = { nodeType: 1, id: "", parentElement: null };
  const documentElement = { nodeType: 1, id: "", parentElement: null };
  body.parentElement = documentElement;
  const byId = new Map();
  body.children = [];
  documentElement.children = [];
  const doc = {
    body, documentElement,
    // addHost makes a top-level element shaped like a shadow host; display is what getComputedStyle reports.
    addHost(patch = {}, parent = body) {
      const element = { nodeType: 1, id: "", tagName: "DIV", attributes: { length: 0 }, childNodes: { length: 0 }, shadowRoot: null, display: "contents", parentElement: parent, ...patch };
      parent.children.push(element);
      return element;
    },
    getComputedStyle: (element) => ({ display: element.display }),
    getElementById: (id) => byId.get(id) || null,
    add(id, parent = body) {
      const element = { nodeType: 1, id, tagName: "DIV", parentElement: parent };
      byId.set(id, element);
      return element;
    },
    remove(id) { byId.delete(id); }
  };
  return doc;
}

describe("agent page markers", () => {
  it("the decisive set names all three signals", () => {
    for (const id of ["agent_page_markers", "pointer_twist", "pointer_zero_pressure"]) expect(DECISIVE_REASON_IDS.has(id)).toBe(true);
  });

  it("records a marker found at boot", () => {
    const doc = fakeDoc();
    doc.add("claude-agent-stop-button");
    const probe = scanAgentMarkers(createAgentMarkerProbe(), doc);
    expect(collectAgentMarkers(probe, doc)).toEqual({ scanned: true, found: ["claude-agent-stop-button"], shadowHosts: 0 });
  });

  it("keeps a marker that was removed before the report was built", () => {
    const doc = fakeDoc();
    let callback;
    const win = { MutationObserver: class { constructor(fn) { callback = fn; } observe() {} } };
    const probe = observeAgentMarkers(createAgentMarkerProbe(), doc, win);
    callback([{ addedNodes: [doc.add("claude-agent-glow-border")] }]);
    doc.remove("claude-agent-glow-border");
    expect(collectAgentMarkers(probe, doc).found).toEqual(["claude-agent-glow-border"]);
  });

  it("matches only the fixed ids and only as a direct child of body or html", () => {
    const doc = fakeDoc();
    const container = doc.add("page-container");
    doc.add("claude-cursor", container);
    doc.add("claude-agent-glow-border-extra");
    doc.add("some-visitor-text");
    const probe = scanAgentMarkers(createAgentMarkerProbe(), doc);
    expect(collectAgentMarkers(probe, doc).found).toEqual([]);
    doc.add("claude-cursor-layer", doc.documentElement);
    expect(collectAgentMarkers(probe, doc).found).toEqual(["claude-cursor-layer"]);
  });

  it("ignores the static indicator, which is shown in tabs that are not being controlled", () => {
    const doc = fakeDoc();
    doc.add("claude-static-indicator-container");
    expect(AGENT_MARKER_IDS).not.toContain("claude-static-indicator-container");
    expect(collectAgentMarkers(scanAgentMarkers(createAgentMarkerProbe(), doc), doc).found).toEqual([]);
    expect(classifyAgentMarkers({ found: ["claude-static-indicator-container"] })).toBeNull();
  });

  it("reports an unscanned page without guessing, and the page's own markup carries none of the ids", () => {
    expect(collectAgentMarkers(null, fakeDoc())).toEqual({ scanned: false, found: [], shadowHosts: 0 });
    const page = ["index.html", "methodology/index.html", "agents/index.html"].map((file) => readFileSync(new URL(`../public/${file}`, import.meta.url), "utf8")).join("\n");
    for (const id of AGENT_MARKER_IDS) expect(page).not.toMatch(new RegExp(`id=["']${id}["']`));
  });

  it("fails the row in plain words and decides the verdict", () => {
    const verdict = scoreClient({ agentMarkers: { scanned: true, found: ["claude-agent-stop-button", "claude-cursor"] } });
    expect(idsOf(verdict)).toContain("agent_page_markers");
    expect(verdict.classification).toBe("likely_bot");
    expect(verdict.classification_rule).toBe("decisive:agent_page_markers");
    const reason = verdict.reasons.find((item) => item.id === "agent_page_markers");
    expect(reason.message).toContain("Claude in Chrome");
    expect(reason.message).toContain("stop button");
    const row = buildCheckRows({ server: {}, client: { ...known.client, tells: { ...known.client.tells, agentMarkers: { scanned: true, found: ["claude-agent-stop-button"] } } }, verdict })
      .find((item) => item.name === "Remote-control tells");
    expect(row.status).toBe("fail");
    expect(row.result).toContain("agent page elements: stop button");
  });

  it("does not trust posted ids outside the list", () => {
    expect(idsOf(scoreClient({ agentMarkers: { scanned: true, found: ["injected", "<script>"] } }))).not.toContain("agent_page_markers");
  });
});

describe("agent shadow host", () => {
  // The Claude in Chrome 1.0.125 trace: a bare DIV appended after boot whose display is contents.
  const observed = () => {
    const doc = fakeDoc();
    doc.defaultView = { getComputedStyle: doc.getComputedStyle };
    let callback;
    const timers = [];
    const win = { getComputedStyle: doc.getComputedStyle, setTimeout: (fn, delay) => timers.push({ fn, delay }), MutationObserver: class { constructor(fn) { callback = fn; } observe() {} } };
    return { doc, win, timers, probe: () => observeAgentMarkers(createAgentMarkerProbe(), doc, win), added: (node) => callback([{ addedNodes: [node] }]) };
  };

  it("counts a bare display contents DIV added after boot, in the body or the html element", () => {
    const t = observed();
    const probe = t.probe();
    t.added(t.doc.addHost());
    t.added(t.doc.addHost({}, t.doc.documentElement));
    expect(collectAgentMarkers(probe, t.doc)).toEqual({ scanned: true, found: [], shadowHosts: 2 });
    const verdict = scoreClient({ agentMarkers: { scanned: true, found: [], shadowHosts: 1 } });
    expect(verdict.classification).toBe("likely_bot");
    expect(verdict.classification_rule).toBe("decisive:agent_page_markers");
    expect(verdict.reasons.find((item) => item.id === "agent_page_markers").message).toContain("working indicator host");
  });

  it("re-checks after a delay, because display reads contents only once the shadow root is populated", () => {
    const t = observed();
    const probe = t.probe();
    const host = t.doc.addHost({ display: "block" });
    t.added(host);
    expect(collectAgentMarkers(probe, t.doc).shadowHosts).toBe(0);
    host.display = "contents";
    expect(t.timers.length).toBeGreaterThan(0);
    t.timers.forEach((timer) => timer.fn());
    expect(probe.hosts.size).toBe(1);
  });

  it("remembers a host that was removed before the report was built", () => {
    const t = observed();
    const probe = t.probe();
    const host = t.doc.addHost();
    t.added(host);
    t.doc.body.children.length = 0;
    expect(collectAgentMarkers(probe, t.doc).shadowHosts).toBe(1);
  });

  it("does not match what the page had at boot", () => {
    const t = observed();
    t.doc.addHost();
    const probe = t.probe();
    expect(collectAgentMarkers(probe, t.doc).shadowHosts).toBe(0);
  });

  it("does not match ordinary extension hosts or lookalikes", () => {
    const t = observed();
    const probe = t.probe();
    const near = [
      { tagName: "GRAMMAR-HOST" },
      { id: "password-manager-root" },
      { attributes: { length: 1 } },
      { childNodes: { length: 1 } },
      { shadowRoot: {} },
      { display: "block" },
      { tagName: "SPAN" },
      { parentElement: { nodeType: 1 } }
    ];
    for (const patch of near) t.added(t.doc.addHost(patch));
    expect(collectAgentMarkers(probe, t.doc).shadowHosts).toBe(0);
    expect(idsOf(scoreClient({ agentMarkers: collectAgentMarkers(probe, t.doc) }))).not.toContain("agent_page_markers");
  });

  it("bounds a posted count and ignores a non-count", () => {
    expect(classifyAgentMarkers({ found: [], shadowHosts: 999 }).shadowHosts).toBe(10);
    for (const bad of [0, -1, 1.5, "3", null, NaN]) expect(classifyAgentMarkers({ found: [], shadowHosts: bad })).toBeNull();
  });

  it("says the signal depends on the extension's current markup, and no longer claims ids detect it", () => {
    const methodology = readFileSync(new URL("../public/methodology/index.html", import.meta.url), "utf8");
    expect(methodology).toContain("depends on the extension's current markup");
    expect(methodology).toContain("closed shadow root");
  });
});

describe("pointer tells", () => {
  const down = (patch) => ({ type: "pointerdown", isTrusted: true, pointerType: "mouse", button: 0, buttons: 1, pressure: 0.5, twist: 0, ...patch });
  const counted = (...events) => {
    const tells = createPointerTells();
    for (const event of events) countPointerTell(tells, event);
    return tells;
  };

  it("counts a trusted mouse event with a nonzero twist", () => {
    expect(counted(down({ twist: 217 }), { type: "pointermove", isTrusted: true, pointerType: "mouse", twist: 217, pressure: 0 })).toEqual({ twist: 2, zeroPressureDown: 0 });
  });

  it("counts a trusted primary-button mouse press with zero pressure", () => {
    expect(counted(down({ pressure: 0 }))).toEqual({ twist: 0, zeroPressureDown: 1 });
  });

  it("leaves a real mouse, trackpad tap and hover alone", () => {
    expect(counted(down(), down({ pressure: 0.5 }), { type: "pointermove", isTrusted: true, pointerType: "mouse", buttons: 0, pressure: 0, twist: 0 })).toEqual({ twist: 0, zeroPressureDown: 0 });
  });

  it("leaves touch, pen, keyboard activation, untrusted events and other buttons alone", () => {
    expect(counted(
      down({ pointerType: "touch", pressure: 0 }),
      down({ pointerType: "pen", pressure: 0, twist: 90 }),
      down({ pointerType: "touch", twist: 30 }),
      { type: "click", isTrusted: true, pointerType: "", pressure: 0, buttons: 0, button: 0, twist: 0 },
      down({ isTrusted: false, pressure: 0, twist: 217 }),
      down({ pressure: 0, button: 2, buttons: 2 }),
      down({ pressure: 0, buttons: 0 })
    )).toEqual({ twist: 0, zeroPressureDown: 0 });
  });

  it("ignores a missing pressure or twist (an older or unusual browser)", () => {
    expect(counted({ type: "pointerdown", isTrusted: true, pointerType: "mouse", button: 0, buttons: 1 })).toEqual({ twist: 0, zeroPressureDown: 0 });
  });

  it("caps the counts so the evidence stays two small numbers", () => {
    const tells = createPointerTells();
    for (let i = 0; i < 500; i += 1) countPointerTell(tells, down({ pressure: 0, twist: 217 }));
    expect(tells.twist).toBeLessThanOrEqual(50);
    expect(tells.zeroPressureDown).toBeLessThanOrEqual(50);
  });

  it("recognizes Chromium browsers by user agent only", () => {
    expect(isChromium(CHROME)).toBe(true);
    expect(isChromium("Mozilla/5.0 HeadlessChrome/120.0 Safari/537.36")).toBe(true);
    expect(isChromium(`${CHROME} Edg/159.0`)).toBe(true);
    expect(isChromium(FIREFOX)).toBe(false);
    expect(isChromium(SAFARI)).toBe(false);
    expect(isChromium("Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 CriOS/159.0 Mobile Safari/604.1")).toBe(false);
    expect(isChromium(undefined)).toBe(false);
  });

  it("scores a twist as decisive in any browser", () => {
    for (const userAgent of [CHROME, FIREFOX]) {
      const verdict = scoreClient({ pointer: { twist: 3, zeroPressureDown: 0 } }, userAgent);
      expect(idsOf(verdict)).toContain("pointer_twist");
      expect(verdict.classification).toBe("likely_bot");
    }
  });

  it("scores zero pressure as decisive on Chromium only", () => {
    const evidence = { pointer: { twist: 0, zeroPressureDown: 1 } };
    const chrome = scoreClient(evidence, CHROME);
    expect(idsOf(chrome)).toContain("pointer_zero_pressure");
    expect(chrome.classification).toBe("likely_bot");
    expect(chrome.classification_rule).toBe("decisive:pointer_zero_pressure");
    for (const userAgent of [FIREFOX, SAFARI]) expect(idsOf(scoreClient(evidence, userAgent))).not.toContain("pointer_zero_pressure");
  });

  it("states what was found in plain words on the Remote-control tells row", () => {
    const client = { ...known.client, browser: { ...known.client.browser, userAgent: CHROME }, tells: { ...known.client.tells, pointer: { twist: 2, zeroPressureDown: 1 } } };
    const verdict = scoreReport({ server: { userAgent: CHROME }, client });
    const row = buildCheckRows({ server: {}, client, verdict }).find((item) => item.name === "Remote-control tells");
    expect(row.status).toBe("fail");
    expect(row.result).toContain("2 mouse events with a twist");
    expect(row.result).toContain("1 mouse press with zero pressure");
  });

  it("classifies nothing for a clean or missing reading", () => {
    expect(classifyPointerTells(undefined, CHROME)).toBeNull();
    expect(classifyPointerTells({ twist: 0, zeroPressureDown: 0 }, CHROME)).toBeNull();
    expect(classifyPointerTells({ twist: "5", zeroPressureDown: -1 }, CHROME)).toBeNull();
  });

  it("keeps a known-good human run clear of all three", () => {
    const ids = idsOf(scoreClient({ pointer: { twist: 0, zeroPressureDown: 0 }, agentMarkers: { scanned: true, found: [] } }));
    for (const id of ["agent_page_markers", "pointer_twist", "pointer_zero_pressure"]) expect(ids).not.toContain(id);
  });
});

describe("a check that can never run is not counted", () => {
  const server = { userAgent: CHROME, ipIntel: { normalized: {} } };

  it("leaves managed_bot_score out of coverage when Bot Management is absent", () => {
    for (const cloudflareBotManagement of [undefined, { available: false }]) {
      const { coverage } = scoreReport({ server: { ...server, cloudflareBotManagement } });
      expect(coverage.checked).not.toContain("managed_bot_score");
      expect(coverage.unchecked).not.toContain("managed_bot_score");
    }
  });

  it("does not name it in the quotable line", () => {
    const line = scoreReport({ server }).one_line;
    expect(line).not.toMatch(/Cloudflare bot score/);
  });

  it("counts it when Bot Management is present, as before", () => {
    const { coverage } = scoreReport({ server: { ...server, cloudflareBotManagement: { available: true, score: 90 } } });
    expect(coverage.checked).toContain("managed_bot_score");
  });

  it("drops the detection rows, the check rows and the shared record entries when absent", () => {
    const absent = detectionMatrix({ cloudflareBotManagement: { available: false } }, null).map((row) => row.name);
    expect(absent).not.toContain("Managed bot score");
    expect(absent).not.toContain("TLS fingerprint");
    const present = detectionMatrix({ cloudflareBotManagement: { available: true } }, null).map((row) => row.name);
    expect(present).toEqual(expect.arrayContaining(["Managed bot score", "TLS fingerprint"]));

    const report = { server: { cloudflareBotManagement: { available: false } }, client: known.client, verdict: { reasons: [] } };
    expect(buildCheckRows(report).map((row) => row.name)).not.toContain("Managed bot score");
    expect(redactForShare(report).checks.map((check) => check.name)).not.toContain("TLS fingerprint");
    expect(Object.keys(buildNetworkIdentitySummary(report))).not.toContain("Managed bot");
    expect(Object.keys(buildNetworkIdentitySummary(report))).not.toContain("TLS fingerprint");
  });

  it("shows them when Bot Management is present", () => {
    const bot = { available: true, score: 80, verifiedBot: false, ja4: "t13d1516h2_8daaf6152771_02713d6af862", ja3Hash: "e7d705a3286e19ea42f587b344ee6865" };
    const report = { server: { cloudflareBotManagement: bot, cf: { tlsVersion: "TLSv1.3" } }, client: known.client, verdict: { reasons: [] } };
    expect(buildCheckRows(report).map((row) => row.name)).toEqual(expect.arrayContaining(["Managed bot score", "TLS fingerprint"]));
    expect(Object.keys(buildNetworkIdentitySummary(report))).toEqual(expect.arrayContaining(["Managed bot", "TLS fingerprint"]));
  });
});

describe("the Muse overlay host", () => {
  const doc = { body: {}, documentElement: {} };
  const full = {
    position: "fixed", top: "0px", right: "0px", bottom: "0px", left: "0px",
    width: "auto", height: "auto", margin: "0px", padding: "0px", zIndex: "2147483647"
  };
  const host = (overrides = {}) => ({
    nodeType: 1,
    localName: "czxej-jgewjs",
    parentElement: doc.documentElement,
    attributes: { length: 2 },
    getAttribute: (name) => (name === "popover" ? "manual" : null),
    childNodes: [],
    shadowRoot: null,
    style: full,
    ...overrides
  });

  it("matches the shape Muse 2.1.125 appends, also inside a dialog", () => {
    expect(isMuseOverlayHost(host(), doc)).toBe(true);
    expect(isMuseOverlayHost(host({ parentElement: { localName: "dialog" } }), doc)).toBe(true);
  });

  it.each([
    ["an ordinary custom element name", { localName: "grammarly-desktop-integration" }],
    ["an extra attribute", { attributes: { length: 3 } }],
    ["no manual popover", { getAttribute: () => null }],
    ["a child", { childNodes: [{}] }],
    ["a lower z-index", { style: { ...full, zIndex: "1000" } }],
    ["a 40px widget named modal-dialog", { localName: "modal-dialog", style: { ...full, right: "", bottom: "", width: "40px", height: "40px" } }],
    ["a 40px widget named float-button", { localName: "float-button", style: { ...full, top: "", left: "", width: "40px", height: "40px" } }],
    ["a nested element", { parentElement: { localName: "main" } }]
  ])("does not match %s", (_name, overrides) => {
    expect(isMuseOverlayHost(host(overrides), doc)).toBe(false);
  });

  it("names Muse in the verdict and decides it", () => {
    const verdict = scoreClient({ agentMarkers: { scanned: true, found: ["muse-overlay-host"], shadowHosts: 0 } });
    const reason = verdict.reasons.find((item) => item.id === "agent_page_markers");
    expect(reason.message).toContain("Muse");
    expect(reason.message).not.toContain("Claude");
    expect(verdict.classification).toBe("likely_bot");
  });
});
