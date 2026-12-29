// Recognizing a flagged agent on a later visit (issue #238). Display and record only: nothing here changes the score.
//
// Only a visit flagged as an agent gets a code: it clicked the hidden button, or left a browser agent's traces.
// The code is an HMAC, keyed with the Worker secret AGENT_CODE_SECRET, of traits that stay put between visits. With no
// secret set there is no code. Changing the secret changes every code. It names a browser setup, not one agent:
// identical machines share it, and a browser that randomizes canvas or audio, or changes its graphics, gets a new one.
// The IP address, headers and the traits themselves are never stored.

import { osFamily, uaFamily } from "./report-catalog.js";

const FLAGS = new Set(["honeypot_triggered", "agent_page_markers"]);

export function isFlaggedAgent(report) {
  return (report?.verdict?.reasons || []).some((reason) => FLAGS.has(reason?.id))
    || (report?.agent?.observed || []).some((row) => row.driving);
}

// Null for an unflagged visit, without the secret, and when neither graphics hash was read: too little to tell setups apart.
export async function agentCode(report, secret) {
  if (!secret || !isFlaggedAgent(report)) return null;
  const browser = report.client?.browser || {};
  const prints = report.client?.fingerprints || {};
  const graphics = [prints.canvas?.hash, prints.webgl?.fingerprintHash];
  if (!graphics.some((hash) => typeof hash === "string" && hash)) return null;
  const traits = [
    "tells-agent-1",
    uaFamily(report.server?.userAgent), osFamily(report.server?.userAgent),
    browser.platform, browser.languages, browser.timezone, browser.hardwareConcurrency, browser.deviceMemory,
    browser.screen?.width, browser.screen?.height, browser.screen?.colorDepth,
    ...graphics, prints.audio?.hash, prints.fonts?.hash
  ];
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify(traits)));
  return [...new Uint8Array(digest)].slice(0, 16).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// The code, and how many stored runs carried it before. One visit can make several runs, so this is not a visit count. Null when there is no code or no storage. A read
// that fails leaves the code with no history rather than claiming this is the first visit.
export async function recognizeAgent(env, report, runId, now = new Date()) {
  const code = env?.REPORTS ? await agentCode(report, env.AGENT_CODE_SECRET) : null;
  if (!code) return null;
  try {
    const seen = await env.REPORTS.prepare(
      "SELECT COUNT(*) n, MIN(received_at) first FROM reports WHERE agent_code = ? AND run_id <> ? AND expires_at > ?"
    ).bind(code, runId || "", now.toISOString()).first();
    return { code, earlier_runs: seen?.n || 0, first_seen: seen?.first || null };
  } catch (_) {
    return { code };
  }
}
