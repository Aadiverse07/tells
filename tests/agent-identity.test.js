// Intent: the report and the catalog row say which agent was there, and keep claims apart from observations (#224).
import { describe, expect, it } from "vitest";
import probes from "../schemas/extension-probes.json" with { type: "json" };
import { KNOWN_AGENTS, identifyAgent } from "../src/agent-identity.js";
import { redactReport } from "../src/report-catalog.js";
import { redactForShare } from "../src/share.js";

const markers = (found, shadowHosts = 0) => ({ tells: { agentMarkers: { scanned: true, found, shadowHosts } } });
const RUN = "3f1c2a84-5b6d-4e7f-8a9b-000000000001";

describe("agent identity", () => {
  it("names Muse from its overlay, with its id and the markup version", () => {
    const agent = identifyAgent(markers(["muse-overlay-host"]), {});
    expect(agent.observed).toEqual([{ agent: "muse", name: "Muse", extension_id: KNOWN_AGENTS.muse.extension_id, evidence: ["muse-overlay-host"], markup_version: "2.1.125", driving: true }]);
    expect(JSON.parse(redactReport({ agent }, RUN).agent)).toEqual(agent);
    expect(redactForShare({ agent }).agents).toEqual(["Muse"]);
  });

  it("tells a driving Claude from an installed one", () => {
    expect(identifyAgent(markers([], 1), {}).observed[0]).toMatchObject({ agent: "claude", driving: true, markup_version: "1.0.125" });
    const installed = identifyAgent({ surfaces: { extensions: { results: [{ detected: true, product_id: "claude-in-chrome" }] } } }, {});
    expect(installed.observed[0]).toMatchObject({ agent: "claude", driving: false });
    expect(redactForShare({ agent: installed }).agents).toEqual([]);
    expect(redactReport({ agent: installed }, RUN).agent).toBeNull();
    expect(KNOWN_AGENTS.claude.extension_id).toBe(probes.probes.find((probe) => probe.product_id === "claude-in-chrome").extension_id);
  });

  it("records claims as claims, bounded and cleaned", () => {
    const agent = identifyAgent({ tells: { declared: "Muse, model <x> me@example.com " + "y".repeat(100) } }, { userAgent: "Mozilla/5.0 (compatible; ClaudeBot/1.0)", headers: { "signature-agent": '"https://chatgpt.com"' } });
    expect(agent.observed).toEqual([]);
    expect(agent.claimed.map((claim) => claim.via)).toEqual(["signature-agent", "user-agent", "check-in"]);
    expect(agent.claimed[1].value).toBe("ClaudeBot/1.0");
    expect(agent.claimed[2].value).toHaveLength(64);
    expect(agent.claimed[2].value).not.toMatch(/[<>@,]/);
  });

  it("says nothing for an ordinary visitor", () => {
    expect(identifyAgent(markers([]), { userAgent: "Mozilla/5.0 Chrome/159" })).toBeNull();
    expect(redactReport({}, RUN).agent).toBeNull();
  });
});
