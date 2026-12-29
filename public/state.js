import { createPointerTells } from "./pointer-tells.js";

export function createInitialState(clock = performance) {
  return {
    startedAt: clock.now(),
    report: null,
    // The readings last posted for scoring, kept so a deliberate share can send them again to be re-scored.
    rawClient: null,
    events: [],
    rafSamples: [],
    performanceSamples: [],
    sensorSamples: {
      orientation: [],
      motion: []
    },
    geometry: { samples: [], dropped: 0 },
    overlay: null,
    agentMarkers: null,
    pointerTells: createPointerTells(),
    // Clicks on the trap button no person can reach.
    honeypot: 0,
    lastPointerSampleAt: 0,
    interaction: {
      startMs: null,
      endMs: null,
      events: [],
      // Events lost because the buffer was full and nothing could be evicted. A run with any cannot be scored.
      dropped: 0,
      trail: [],
      lastMove: null,
      report: null
    }
  };
}

export const state = createInitialState();
