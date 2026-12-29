// Page traces a browser agent leaves while it works in a tab. Shared by the page's probe and the
// Worker's scoring. Two traces are read, and neither is page or visitor text:
//
// 1. Fixed ids. Some versions of the Claude in Chrome extension add elements with the ids below to
//    the page DOM. Only the matching id is recorded. A match must be a direct child of <body> or
//    <html>, which is where an extension appends, and the page's own markup carries none of them.
//    Claude in Chrome 1.0.125 renders its overlays inside a CLOSED shadow root, so for that version
//    these ids are not visible to the page at all and this trace never fires.
// 2. The shadow host. What the page can still see of 1.0.125 is the host element of that closed
//    shadow root: a bare <div> appended to <body> or <html> after load, with no attributes, no
//    children and no open shadow root, whose computed display is "contents" (from the shadow
//    tree's :host rule). The extension adds it only while it shows its working indicator in a
//    visible tab. Only a count of such hosts is recorded. THIS TRACE DEPENDS ON THE EXTENSION'S
//    CURRENT MARKUP: a release that adds an attribute, a class or an id, or stops using display
//    contents, stops matching, and the signal has to be re-checked against each release.
//
//    Ordinary extensions (password managers, grammar tools, translators, ad blockers) also use a
//    closed shadow root with a display contents host, but their host carries a custom tag name, an
//    id, a class or a style attribute, so the zero-attribute DIV shape does not match them. A host
//    the page had at boot never counts, and neither does anything this page creates: its only
//    appended <div> is the content-blocker bait, which has attributes and is removed at once, and no
//    stylesheet here gives a div display contents.
//
// 3. The Muse overlay host. "Muse from Meta" 2.1.125 draws its overlay inside a closed shadow root
//    on an element with a random five-letter, six-letter tag name, popover="manual" and an inline
//    style that stretches it over the whole window at the highest z-index, appended to <html> or to an
//    open dialog. No other attributes, no children. It carries no name, so the shape is the trace:
//    THIS TRACE DEPENDS ON THE EXTENSION'S CURRENT MARKUP, like the one above. It is recorded as
//    the fixed label "muse-overlay-host", never the random tag. The overlay can be injected before
//    this page's script runs, so a host present at boot counts: the page never creates one. An
//    installed but idle Muse leaves nothing a page can see.
//
// claude-static-indicator-container is the marker the extension shows in tabs it is NOT controlling.
// It is deliberately absent from this list: seeing it says the extension is installed, not that
// it is driving this tab.

export const AGENT_MARKER_IDS = Object.freeze([
  "claude-agent-glow-border",
  "claude-agent-stop-container",
  "claude-agent-stop-button",
  "claude-phantom-cursor",
  "claude-cursor-layer",
  "claude-cursor"
]);

// Plain words for each id, for the report. The ids themselves stay in the evidence.
export const AGENT_MARKER_LABELS = Object.freeze({
  "claude-agent-glow-border": "glow border",
  "claude-agent-stop-container": "stop control",
  "claude-agent-stop-button": "stop button",
  "claude-phantom-cursor": "phantom cursor",
  "claude-cursor-layer": "cursor layer",
  "claude-cursor": "cursor",
  "muse-overlay-host": "Muse overlay"
});

const MARKER_SET = new Set(AGENT_MARKER_IDS);

// Not an element id: the label recorded for the Muse overlay host, which has no fixed name.
export const MUSE_HOST_MARKER = "muse-overlay-host";
const MUSE_HOST_TAG = /^[a-z]{5}-[a-z]{6}$/;
// The inline styles that make the host cover the whole window on top of everything. All of them are
// required, so another extension's small widget with a tag of the same shape does not match.
const MUSE_HOST_STYLE = Object.freeze({
  position: "fixed",
  top: "0px",
  right: "0px",
  bottom: "0px",
  left: "0px",
  width: "auto",
  height: "auto",
  margin: "0px",
  padding: "0px",
  zIndex: "2147483647"
});

// The shadow tree's :host rule can be applied after the shadow root is populated, so a host is
// checked again after these delays (milliseconds) as well as at collect time.
export const HOST_RECHECK_DELAYS = Object.freeze([250, 1500]);

export function isMuseOverlayHost(element, doc) {
  if (!element || element.nodeType !== 1 || !MUSE_HOST_TAG.test(element.localName || "")) return false;
  if (!isTopLevel(element, doc) && element.parentElement?.localName !== "dialog") return false;
  if (element.getAttribute?.("popover") !== "manual" || element.attributes?.length !== 2) return false;
  if (element.childNodes?.length !== 0 || element.shadowRoot) return false;
  const style = element.style;
  return Boolean(style) && Object.entries(MUSE_HOST_STYLE).every(([name, value]) => style[name] === value);
}

function recordIfMuse(probe, element, doc) {
  if (isMuseOverlayHost(element, doc)) probe.seen.add(MUSE_HOST_MARKER);
}

// The probe state the page keeps from boot: the ids seen so far, so a marker removed or hidden
// before the report is built is still on record, and the shadow hosts seen so far.
export function createAgentMarkerProbe() {
  return { seen: new Set(), hosts: new Set(), boot: new Set(), observer: null, win: null };
}

function isTopLevel(element, doc) {
  return element.parentElement === doc.body || element.parentElement === doc.documentElement;
}

function recordIfMarker(probe, element, doc) {
  if (!element || element.nodeType !== 1) return;
  if (MARKER_SET.has(element.id) && isTopLevel(element, doc)) probe.seen.add(element.id);
}

// The agent's shadow host: a bare top-level DIV added after boot that renders with display contents.
// The cheap shape tests come first, so computed style is read only for a bare, empty, closed host.
export function isAgentShadowHost(probe, element, doc) {
  if (!element || element.nodeType !== 1 || probe.boot.has(element)) return false;
  if (element.tagName !== "DIV" || !isTopLevel(element, doc)) return false;
  if (element.id || element.attributes?.length !== 0 || element.childNodes?.length !== 0 || element.shadowRoot) return false;
  const win = probe.win || doc.defaultView;
  if (typeof win?.getComputedStyle !== "function") return false;
  return win.getComputedStyle(element).display === "contents";
}

function recordIfHost(probe, element, doc) {
  if (!probe.hosts.has(element) && isAgentShadowHost(probe, element, doc)) probe.hosts.add(element);
}

function topLevelElements(doc) {
  return [...(doc.body?.children || []), ...(doc.documentElement?.children || [])];
}

export function scanAgentMarkers(probe, doc) {
  for (const id of AGENT_MARKER_IDS) recordIfMarker(probe, doc.getElementById(id), doc);
  for (const element of topLevelElements(doc)) {
    recordIfHost(probe, element, doc);
    recordIfMuse(probe, element, doc);
  }
  return probe;
}

// A scan at boot, then a MutationObserver for everything added after it. What the page holds at
// boot is its own and never counts as a shadow host.
export function observeAgentMarkers(probe, doc, win) {
  if (!probe) return probe;
  probe.win = win;
  for (const element of topLevelElements(doc)) probe.boot.add(element);
  scanAgentMarkers(probe, doc);
  if (typeof win.MutationObserver !== "function" || !doc.documentElement) return probe;
  const observer = new win.MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes || []) {
        if (node?.nodeType !== 1) continue;
        // A marker is a direct child of body or html, so only the added node itself is inspected.
        recordIfMarker(probe, node, doc);
        recordIfHost(probe, node, doc);
        recordIfMuse(probe, node, doc);
        // The host's display only reads contents once its shadow root is populated: look again.
        if (node.tagName === "DIV" && typeof win.setTimeout === "function") {
          for (const delay of HOST_RECHECK_DELAYS) win.setTimeout(() => recordIfHost(probe, node, doc), delay);
        }
      }
    }
  });
  observer.observe(doc.documentElement, { childList: true, subtree: true });
  probe.observer = observer;
  return probe;
}

// Evidence for the report: the ids seen since boot plus a fresh scan now, and a count of the
// shadow hosts seen (a host remembered once seen, even if it was removed since).
export function collectAgentMarkers(probe, doc = document) {
  if (!probe?.seen) return { scanned: false, found: [], shadowHosts: 0 };
  scanAgentMarkers(probe, doc);
  return { scanned: true, found: [...AGENT_MARKER_IDS, MUSE_HOST_MARKER].filter((id) => probe.seen.has(id)), shadowHosts: probe.hosts.size };
}

// Pure classification of posted evidence, re-run by the Worker. Keeps only known ids and a bounded
// count, so the client cannot post anything else into the verdict. Returns the ids found and the
// host count, or null when neither trace is present.
export function classifyAgentMarkers(evidence) {
  const found = Array.isArray(evidence?.found) ? evidence.found : [];
  const known = [...AGENT_MARKER_IDS, MUSE_HOST_MARKER].filter((id) => found.includes(id));
  const hosts = Number.isInteger(evidence?.shadowHosts) && evidence.shadowHosts > 0 ? Math.min(evidence.shadowHosts, 10) : 0;
  return known.length || hosts ? { found: known, shadowHosts: hosts } : null;
}

// Which agents the traces belong to, in words.
export function agentNames(markers) {
  const names = [];
  if (markers.shadowHosts || markers.found.some((id) => id !== MUSE_HOST_MARKER)) names.push("Claude in Chrome");
  if (markers.found.includes(MUSE_HOST_MARKER)) names.push("Muse");
  return names.join(" and ");
}

// Plain words for the report, from a classification.
export function describeAgentMarkers(markers) {
  const parts = markers.found.map((id) => AGENT_MARKER_LABELS[id]);
  if (markers.shadowHosts) parts.push("working indicator host");
  return parts.join(", ");
}
