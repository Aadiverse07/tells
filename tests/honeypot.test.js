// Intent: software that touches the page is scored, and a trace that appears after a verdict is scored at once (#223).
import { describe, expect, it } from "vitest";
import { traceToScore } from "../public/honeypot.js";
import { DECISIVE_REASON_IDS, scoreAgentControl } from "../src/report-verdict.js";

const score = (honeypot) => {
  const ids = [];
  scoreAgentControl({ tells: { honeypot } }, (points, id) => ids.push(id));
  return ids;
};

describe("honeypot", () => {
  it("scores a trap click as decisive, and nothing else", () => {
    expect(score(1)).toEqual(["honeypot_triggered"]);
    expect(DECISIVE_REASON_IDS.has("honeypot_triggered")).toBe(true);
    for (const value of [0, undefined, -1, "1", 1.5]) expect(score(value)).toEqual([]);
  });

  it("asks for one more run when a new trace appears after a clean verdict", () => {
    const human = { classification: "likely_human", reasons: [] };
    expect(traceToScore(["pointer_zero_pressure"], human, new Set())).toBe("pointer_zero_pressure");
    expect(traceToScore(["pointer_zero_pressure"], human, new Set(["pointer_zero_pressure"]))).toBeNull();
    expect(traceToScore([], human, new Set())).toBeNull();
  });

  it("leaves a run that already reads as a bot alone, except for a trap click", () => {
    const bot = { classification: "likely_bot", reasons: [{ id: "navigator_webdriver" }] };
    expect(traceToScore(["pointer_zero_pressure"], bot, new Set())).toBeNull();
    expect(traceToScore(["honeypot_triggered"], bot, new Set())).toBe("honeypot_triggered");
  });
});
