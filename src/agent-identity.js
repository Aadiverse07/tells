// Which agent was at the page (issue #224). Display and catalog only: nothing here changes the score.
//
// Observed: the agent whose own traces were on the page, the version of its markup the trace was written against,
// and that agent's published extension id. The id is looked up from the trace, not read from the browser.
// Claimed: what the visitor says it is (request headers, user agent, the check-in field). A claim is never
// verified, and a page cannot observe which model drives an agent, so a model name is only ever a claim.

import { MUSE_HOST_MARKER, classifyAgentMarkers } from "../public/agent-markers.js";

export const KNOWN_AGENTS = Object.freeze({
  claude: { name: "Claude in Chrome", extension_id: "fcoeoabgfenejglbffodgkkbkcdhcgfn" },
  muse: { name: "Muse", extension_id: "jnakhhjmpmoohbjgfccbccfoifnmbdjd" }
});

// The extension version each markup-dependent trace was written against.
const MUSE_MARKUP = "2.1.125";
const CLAUDE_HOST_MARKUP = "1.0.125";

const UA_AGENTS = /\b(ClaudeBot|Claude-User|Claude-SearchBot|GPTBot|ChatGPT-User|OAI-SearchBot|PerplexityBot|Perplexity-User|Meta-ExternalAgent|Meta-ExternalFetcher|Google-Agent|Googlebot|bingbot|Bytespider|CCBot|Amazonbot|Applebot)\b(?:\/(\d[\d.]{0,15}))?/i;
export const DECLARED_MAX = 64;

export function cleanDeclared(value) {
  if (typeof value !== "string") return null;
  return value.replace(/[^A-Za-z0-9 ._\/()-]/g, "").trim().slice(0, DECLARED_MAX) || null;
}

function observedAgents(client) {
  const found = [];
  const add = (agent, evidence, markup, driving) => found.push({ agent, ...KNOWN_AGENTS[agent], evidence, markup_version: markup, driving });
  const markers = classifyAgentMarkers(client?.tells?.agentMarkers);
  const installed = (client?.surfaces?.extensions?.results || []).some((row) => row?.detected === true && row.product_id === "claude-in-chrome");
  const claude = (markers?.found || []).filter((id) => id !== MUSE_HOST_MARKER);
  if (markers?.shadowHosts) claude.push("claude-shadow-host");
  if (claude.length) add("claude", claude, markers.shadowHosts ? CLAUDE_HOST_MARKUP : null, true);
  else if (installed) add("claude", ["extension-file"], null, false);
  if (markers?.found.includes(MUSE_HOST_MARKER)) add("muse", [MUSE_HOST_MARKER], MUSE_MARKUP, true);
  return found;
}

function claims(client, server) {
  const list = [];
  const signature = String(server?.headers?.["signature-agent"] || "").match(/https?:\/\/([a-z0-9.-]{1,64})/i);
  if (signature) list.push({ via: "signature-agent", value: signature[1].toLowerCase() });
  const ua = String(server?.userAgent || "").match(UA_AGENTS);
  if (ua) list.push({ via: "user-agent", value: ua[2] ? `${ua[1]}/${ua[2]}` : ua[1] });
  const typed = cleanDeclared(client?.tells?.declared);
  if (typed) list.push({ via: "check-in", value: typed });
  return list;
}

// Null when there is nothing to say.
export function identifyAgent(client, server) {
  const observed = observedAgents(client);
  const claimed = claims(client, server);
  return observed.length || claimed.length ? { observed, claimed } : null;
}
