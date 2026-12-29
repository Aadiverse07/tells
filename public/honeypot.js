// Draws a visiting agent or bot into touching the page, and scores it as soon as it does (issue #223).
//
// The lure is the visible check-in button: pressing it only runs the inspection, and a controller's click carries
// the pointer readings the Worker already judges. The trap is a button no person can reach (off screen, out of the
// tab order, hidden from assistive technology), so a click on it comes from software walking the page.
//
// The page scores itself once on load, so an agent that arrives later would keep the earlier verdict. When a
// decisive trace shows up after a verdict, the inspection runs again on its own, at most once for each kind.

import { classifyAgentMarkers, collectAgentMarkers } from "./agent-markers.js";
import { $ } from "./dom.js";
import { classifyPointerTells } from "./pointer-tells.js";

export const WATCH_INTERVAL_MS = 1000;
const ALWAYS_SCORED = new Set(["honeypot_triggered", "agent_page_markers"]);

// The decisive reasons the Worker would give for what the page has seen so far.
export function decisiveTraces(state, userAgent, doc) {
  const traces = [];
  if (state.honeypot > 0) traces.push("honeypot_triggered");
  if (classifyAgentMarkers(collectAgentMarkers(state.agentMarkers, doc))) traces.push("agent_page_markers");
  const pointer = classifyPointerTells(state.pointerTells, userAgent);
  if (pointer?.twist) traces.push("pointer_twist");
  if (pointer?.zeroPressureDown) traces.push("pointer_zero_pressure");
  return traces;
}

// Which trace calls for another run. A run that already reads as a bot is left alone, except for the trap and an
// agent's own elements, which say more about who is there and are worth recording.
export function traceToScore(traces, verdict, scored) {
  const known = new Set((verdict?.reasons || []).map((reason) => reason.id));
  const flagged = verdict?.classification === "likely_bot";
  return traces.find((id) => !scored.has(id) && !known.has(id) && (ALWAYS_SCORED.has(id) || !flagged)) || null;
}

export function setupHoneypot(state, runChecks) {
  $("#agentTrap")?.addEventListener("click", () => { state.honeypot += 1; });
  $("#agentCheckIn")?.addEventListener("click", () => runChecks(state));
  const scored = new Set();
  setInterval(() => {
    // Wait while there is no verdict yet, or a run is still going.
    if (!state.report || $("#runBtn").disabled) return;
    const trace = traceToScore(decisiveTraces(state, navigator.userAgent, document), state.report.verdict, scored);
    if (!trace) return;
    scored.add(trace);
    runChecks(state, { sameRun: true });
  }, WATCH_INTERVAL_MS);
}
