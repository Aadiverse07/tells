// Page markers a browser agent leaves while it works in a tab. The Claude in Chrome extension
// adds elements with fixed ids to the page DOM, so the page can read them. Shared by the page's
// probe and the Worker's scoring.
//
// Only the fixed ids below are ever matched, never page or visitor text, and only the matching id
// is recorded. The page's own markup carries none of these ids, and a match must be a direct
// child of <body> or <html>, which is where an extension appends, so an element the page renders
// inside its own containers never counts.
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
  "claude-cursor": "cursor"
});

const MARKER_SET = new Set(AGENT_MARKER_IDS);

// The probe state the page keeps from boot: the ids seen so far, so a marker removed or hidden
// before the report is built is still on record.
export function createAgentMarkerProbe() {
  return { seen: new Set(), observer: null };
}

function isTopLevel(element, doc) {
  return element.parentElement === doc.body || element.parentElement === doc.documentElement;
}

function recordIfMarker(probe, element, doc) {
  if (!element || element.nodeType !== 1) return;
  if (MARKER_SET.has(element.id) && isTopLevel(element, doc)) probe.seen.add(element.id);
}

export function scanAgentMarkers(probe, doc) {
  for (const id of AGENT_MARKER_IDS) recordIfMarker(probe, doc.getElementById(id), doc);
  return probe;
}

// A scan at boot, then a MutationObserver for everything added after it.
export function observeAgentMarkers(probe, doc, win) {
  if (!probe) return probe;
  scanAgentMarkers(probe, doc);
  if (typeof win.MutationObserver !== "function" || !doc.documentElement) return probe;
  const observer = new win.MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes || []) {
        if (node?.nodeType !== 1) continue;
        // A marker is a direct child of body or html, so only the added node itself is inspected.
        recordIfMarker(probe, node, doc);
      }
    }
  });
  observer.observe(doc.documentElement, { childList: true, subtree: true });
  probe.observer = observer;
  return probe;
}

// Evidence for the report: the ids seen since boot plus a fresh scan now.
export function collectAgentMarkers(probe, doc = document) {
  if (!probe?.seen) return { scanned: false, found: [] };
  scanAgentMarkers(probe, doc);
  return { scanned: true, found: AGENT_MARKER_IDS.filter((id) => probe.seen.has(id)) };
}

// Pure classification of posted evidence, re-run by the Worker. Keeps only known ids, so the
// client cannot post anything else into the verdict. Returns the ids found, or null.
export function classifyAgentMarkers(evidence) {
  const found = Array.isArray(evidence?.found) ? evidence.found : [];
  const known = AGENT_MARKER_IDS.filter((id) => found.includes(id));
  return known.length ? { found: known } : null;
}
