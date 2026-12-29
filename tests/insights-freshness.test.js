// Intent (issue 198): scripts/check-insights-freshness.mjs is how a live insights report that has stopped being
// rebuilt gets noticed. It must pass a report inside the allowed age and fail every other answer.
import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import worker from "../src/worker.js";
import { refreshInsights } from "../src/insights-store.js";
import { FETCH_TIMEOUT_MS, REFRESH_TIMEOUT_MS, UNREADABLE_REREAD_DELAY_MS, assessInsights, checkFreshness, ensureInsightsFresh, parseFreshnessArgs, requestInsightsRefresh } from "../scripts/check-insights-freshness.mjs";
import { createWorkerEnv } from "./worker-env.js";
import { createD1, createR2 } from "./d1-sqlite.js";

const NOW = new Date("2026-12-24T12:00:00Z");
const hoursAgo = (hours) => new Date(NOW.getTime() - hours * 3600 * 1000).toISOString();

describe("judging one insights answer", () => {
  it("passes a report built inside the allowed age and fails an older one", () => {
    expect(assessInsights({ enabled: true, built_at: hoursAgo(7) }, NOW, 24)).toMatchObject({ ok: true });
    expect(assessInsights({ enabled: true, built_at: hoursAgo(24) }, NOW, 24)).toMatchObject({ ok: true });
    expect(assessInsights({ enabled: true, built_at: hoursAgo(25) }, NOW, 24)).toMatchObject({ ok: false, detail: expect.stringContaining("built 25 hours ago") });
    expect(assessInsights({ enabled: true, built_at: hoursAgo(7) }, NOW, 6)).toMatchObject({ ok: false });
  });

  it("judges a report without built_at by its day", () => {
    expect(assessInsights({ enabled: true, as_of: "2026-12-24" }, NOW, 24)).toMatchObject({ ok: true });
    expect(assessInsights({ enabled: true, as_of: "2026-12-23" }, NOW, 24)).toMatchObject({ ok: true });
    expect(assessInsights({ enabled: true, as_of: "2026-12-22" }, NOW, 24)).toMatchObject({ ok: false, detail: expect.stringContaining("as of 2026-12-22") });
  });

  it("prefers built_at, so a stale build with today's day still fails", () => {
    expect(assessInsights({ enabled: true, as_of: "2026-12-24", built_at: hoursAgo(30) }, NOW, 24).ok).toBe(false);
  });

  it("fails a report that is off, never built, or malformed", () => {
    expect(assessInsights({ enabled: false, empty: true, cards: [] }, NOW, 24)).toMatchObject({ ok: false, detail: expect.stringContaining("switched off") });
    expect(assessInsights({ enabled: true, empty: true, cards: [], sample: 0, window_days: 30 }, NOW, 24)).toMatchObject({ ok: false, detail: expect.stringContaining("never built") });
    expect(assessInsights({ enabled: true, built_at: "soon" }, NOW, 24).ok).toBe(false);
    expect(assessInsights([], NOW, 24).ok).toBe(false);
    expect(assessInsights(null, NOW, 24).ok).toBe(false);
  });
});

describe("checking a site", () => {
  const viaWorker = (env) => (url) => worker.fetch(new Request(url), env, {});

  it("passes every window of a Worker whose hourly job has just run", async () => {
    const env = createWorkerEnv({ REPORTS: createD1(), RAW: createR2() });
    await worker.scheduled({ scheduledTime: NOW.getTime() }, env, { waitUntil() {} });
    const results = await checkFreshness({ origin: "https://t.example", maxAgeHours: 24, now: new Date(NOW.getTime() + 3600 * 1000), fetchImpl: viaWorker(env) });
    expect(results.map((r) => [r.window, r.ok])).toEqual([[7, true], [30, true], [90, true]]);
  });

  it("fails every window once that build is over a day old, and before any build", async () => {
    const env = createWorkerEnv({ REPORTS: createD1(), RAW: createR2() });
    const unbuilt = await checkFreshness({ origin: "https://t.example", maxAgeHours: 24, now: NOW, fetchImpl: viaWorker(env) });
    expect(unbuilt.every((r) => !r.ok && /never built/.test(r.detail))).toBe(true);
    await worker.scheduled({ scheduledTime: NOW.getTime() }, env, { waitUntil() {} });
    const later = await checkFreshness({ origin: "https://t.example", maxAgeHours: 24, now: new Date(NOW.getTime() + 25 * 3600 * 1000), fetchImpl: viaWorker(env) });
    expect(later.map((r) => r.ok)).toEqual([false, false, false]);
  });

  it("fails a window that answers an error or cannot be reached", async () => {
    const down = await checkFreshness({ origin: "https://t.example", maxAgeHours: 24, now: NOW, fetchImpl: async () => new Response("no", { status: 503 }) });
    expect(down.every((r) => !r.ok && /HTTP 503/.test(r.detail))).toBe(true);
    const unreachable = await checkFreshness({ origin: "https://t.example", maxAgeHours: 24, now: NOW, fetchImpl: async () => { throw new Error("getaddrinfo ENOTFOUND"); } });
    expect(unreachable.every((r) => !r.ok && /ENOTFOUND/.test(r.detail))).toBe(true);
  });
});

describe("the command", () => {
  const script = new URL("../scripts/check-insights-freshness.mjs", import.meta.url).pathname;

  it("reads its flags and refuses bad ones", () => {
    expect(parseFreshnessArgs([])).toMatchObject({ origin: "https://tells.blowhorn.ai", maxAgeHours: 24, help: false });
    expect(parseFreshnessArgs(["--origin", "http://127.0.0.1:8787/insights/", "--max-age-hours", "8"])).toMatchObject({ origin: "http://127.0.0.1:8787", maxAgeHours: 8 });
    expect(() => parseFreshnessArgs(["--max-age-hours", "0"])).toThrow(/--max-age-hours/);
    expect(() => parseFreshnessArgs(["--origin", "nowhere"])).toThrow(/--origin/);
    expect(() => parseFreshnessArgs(["--nope"])).toThrow();
  });

  it("prints help with examples, and exits 2 on a bad flag", () => {
    expect(execFileSync("node", [script, "--help"], { encoding: "utf8" })).toMatch(/Examples:[\s\S]*--max-age-hours 8/);
    expect(spawnSync("node", [script, "--max-age-hours", "abc"]).status).toBe(2);
  });

  it("exits 1 when the site cannot be read", () => {
    const run = spawnSync("node", [script, "--origin", "http://127.0.0.1:9"], { encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stdout).toMatch(/STALE {2}http:\/\/127\.0\.0\.1:9 7-day report/);
  });

  it("accepts --refresh and still refuses a bad flag", () => {
    expect(parseFreshnessArgs(["--refresh"])).toMatchObject({ refresh: true, maxAgeHours: 24 });
    expect(execFileSync("node", [script, "--help"], { encoding: "utf8" })).toMatch(/--refresh[\s\S]*INSIGHTS_REFRESH_SECRET/);
  });

  it("exits 1 when --refresh has no secret, and does not print a bearer", () => {
    const run = spawnSync("node", [script, "--refresh", "--origin", "http://127.0.0.1:9"], {
      encoding: "utf8",
      timeout: 15000,
      env: { ...process.env, INSIGHTS_REFRESH_SECRET: "" }
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/INSIGHTS_REFRESH_SECRET is not set/);
    expect(`${run.stdout}\n${run.stderr}`).not.toMatch(/Bearer /);
  });
});

const builtAt = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString();

function insightsResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("refreshing a stale report", () => {
  it("does nothing when every window is already fresh", async () => {
    const calls = [];
    const gets = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push(init.method || "GET");
      if ((init.method || "GET") === "GET") gets.push(init);
      return insightsResponse({ enabled: true, built_at: builtAt(1) });
    };
    const outcome = await ensureInsightsFresh({ origin: "https://t.example", maxAgeHours: 24, fetchImpl, secret: "test-refresh-secret" });
    expect(outcome).toMatchObject({ ok: true, refreshed: false });
    expect(calls).toEqual(["GET", "GET", "GET"]);
    expect(gets.every((init) => init.headers == null && init.cache == null)).toBe(true);
  });

  it("rebuilds when stale, then succeeds once the live report is fresh", async () => {
    let fresh = false;
    const calls = [];
    const sleeps = [];
    const stamp = new Date().toISOString();
    const fetchImpl = async (url, init = {}) => {
      calls.push({ method: init.method || "GET", url, authorization: init.headers?.authorization, body: init.body });
      if ((init.method || "GET") === "POST") {
        fresh = true;
        return insightsResponse({
          ok: true,
          rebuilt: true,
          skipped: null,
          windows: [7, 30, 90].map((window) => ({ window, built_at: stamp }))
        });
      }
      return insightsResponse({ enabled: true, built_at: fresh ? stamp : builtAt(30) });
    };
    const outcome = await ensureInsightsFresh({
      origin: "https://t.example",
      maxAgeHours: 24,
      fetchImpl,
      secret: "test-refresh-secret\n",
      sleep: async (ms) => { sleeps.push(ms); },
      delays: [0, 25]
    });
    expect(outcome).toMatchObject({ ok: true, refreshed: true });
    expect(sleeps).toEqual([]);
    const post = calls.find((call) => call.method === "POST");
    expect(post.url).toBe("https://t.example/api/insights/refresh");
    expect(post.authorization).toBe("Bearer test-refresh-secret");
    expect(post.body).toBe("{}");
    expect(calls.filter((call) => call.method === "GET").length).toBe(6);
  });

  it("retries the re-check until the report is fresh", async () => {
    let reads = 0;
    const sleeps = [];
    const stamp = new Date().toISOString();
    const fetchImpl = async (url, init = {}) => {
      if ((init.method || "GET") === "POST") {
        return insightsResponse({
          ok: true,
          rebuilt: true,
          skipped: null,
          windows: [7, 30, 90].map((window) => ({ window, built_at: stamp }))
        });
      }
      reads += 1;
      // Three windows per read. The first read and the first re-check are stale; the second re-check is fresh.
      const staleRead = reads <= 6;
      return insightsResponse({ enabled: true, built_at: staleRead ? builtAt(30) : stamp });
    };
    const outcome = await ensureInsightsFresh({
      origin: "https://t.example",
      maxAgeHours: 24,
      fetchImpl,
      secret: "test-refresh-secret",
      sleep: async (ms) => { sleeps.push(ms); },
      delays: [0, 25, 50]
    });
    expect(outcome.ok).toBe(true);
    expect(sleeps).toEqual([25]);
  });

  it("fails without calling refresh when the secret is missing", async () => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push(init.method || "GET");
      return insightsResponse({ enabled: true, built_at: builtAt(30) });
    };
    for (const secret of ["", "   ", undefined]) {
      calls.length = 0;
      const outcome = await ensureInsightsFresh({ origin: "https://t.example", maxAgeHours: 24, fetchImpl, secret });
      expect(outcome).toMatchObject({ ok: false, reason: "missing-secret" });
      expect(calls).toEqual(["GET", "GET", "GET"]);
    }
  });

  it("fails when the refresh call is refused or the body is not the schema", async () => {
    const refused = async (url, init = {}) => {
      if ((init.method || "GET") === "POST") return insightsResponse({ ok: false, error: "Unauthorized" }, 401);
      return insightsResponse({ enabled: true, built_at: builtAt(30) });
    };
    expect(await ensureInsightsFresh({
      origin: "https://t.example", maxAgeHours: 24, fetchImpl: refused, secret: "test-refresh-secret", delays: [0]
    })).toMatchObject({ ok: false, reason: "refresh-failed" });

    const extra = async (url, init = {}) => {
      if ((init.method || "GET") === "POST") return insightsResponse({ ok: true, rebuilt: true, cards: [{ id: "reasons" }] });
      return insightsResponse({ enabled: true, built_at: builtAt(30) });
    };
    const outcome = await ensureInsightsFresh({
      origin: "https://t.example", maxAgeHours: 24, fetchImpl: extra, secret: "test-refresh-secret", delays: [0]
    });
    expect(outcome).toMatchObject({ ok: false, reason: "refresh-failed" });
    expect(outcome.refresh.detail).toMatch(/does not match the insights refresh schema/);
  });

  it("succeeds when the refresh call fails but the live report is fresh afterwards", async () => {
    let posted = false;
    const fetchImpl = async (url, init = {}) => {
      if ((init.method || "GET") === "POST") {
        posted = true;
        throw new Error("timeout");
      }
      return insightsResponse({ enabled: true, built_at: posted ? builtAt(1) : builtAt(30) });
    };
    const outcome = await ensureInsightsFresh({
      origin: "https://t.example", maxAgeHours: 24, fetchImpl, secret: "test-refresh-secret", delays: [0]
    });
    expect(posted).toBe(true);
    expect(outcome.ok).toBe(true);
  });

  it("accepts a refresh answer that skipped because the stored build is under six hours old", async () => {
    let posted = false;
    const windows = [7, 30, 90].map((window) => ({ window, built_at: builtAt(1) }));
    const fetchImpl = async (url, init = {}) => {
      if ((init.method || "GET") === "POST") {
        posted = true;
        return insightsResponse({ ok: true, rebuilt: false, skipped: "fresh", windows });
      }
      return insightsResponse({ enabled: true, built_at: posted ? builtAt(1) : builtAt(30) });
    };
    const outcome = await ensureInsightsFresh({
      origin: "https://t.example", maxAgeHours: 24, fetchImpl, secret: "test-refresh-secret", delays: [0]
    });
    expect(outcome.ok).toBe(true);
  });

  it("fails when the report is still stale after the re-checks", async () => {
    const fetchImpl = async (url, init = {}) => {
      if ((init.method || "GET") === "POST") {
        const stamp = new Date().toISOString();
        return insightsResponse({
          ok: true,
          rebuilt: true,
          skipped: null,
          windows: [7, 30, 90].map((window) => ({ window, built_at: stamp }))
        });
      }
      return insightsResponse({ enabled: true, built_at: builtAt(48) });
    };
    const sleeps = [];
    const outcome = await ensureInsightsFresh({
      origin: "https://t.example",
      maxAgeHours: 24,
      fetchImpl,
      secret: "test-refresh-secret",
      sleep: async (ms) => { sleeps.push(ms); },
      delays: [0, 15]
    });
    expect(outcome).toMatchObject({ ok: false, reason: "still-stale" });
    expect(sleeps).toEqual([15]);
    expect(outcome.results.every((result) => result.ok === false)).toBe(true);
  });

  it("refreshes a Worker whose stored report is over a day old and then passes", async () => {
    const now = new Date();
    const env = createWorkerEnv({
      REPORTS: createD1(),
      RAW: createR2(),
      INSIGHTS_REFRESH_SECRET: "test-refresh-secret"
    });
    await refreshInsights(env, new Date(now.getTime() - 30 * 3600 * 1000));
    const fetchImpl = (url, init) => worker.fetch(new Request(url, init), env, {});
    const outcome = await ensureInsightsFresh({
      origin: "https://t.example",
      maxAgeHours: 24,
      fetchImpl,
      secret: "test-refresh-secret",
      delays: [0]
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.refreshed).toBe(true);
    const stored = (await env.REPORTS.prepare("SELECT built_at FROM insights_snapshot WHERE window = 30").first()).built_at;
    expect(Date.now() - new Date(stored).getTime()).toBeLessThan(60_000);
  });

  it("re-reads once when every window is unreadable and skips refresh when that read is fresh", async () => {
    for (const failure of [
      async () => { throw new Error("getaddrinfo ENOTFOUND"); },
      async () => new Response("no", { status: 503 })
    ]) {
      let reads = 0;
      const methods = [];
      const sleeps = [];
      const fetchImpl = async (url, init = {}) => {
        methods.push(init.method || "GET");
        reads += 1;
        if (reads <= 3) return failure();
        return insightsResponse({ enabled: true, built_at: builtAt(1) });
      };
      const outcome = await ensureInsightsFresh({
        origin: "https://t.example",
        maxAgeHours: 24,
        fetchImpl,
        secret: "test-refresh-secret",
        sleep: async (ms) => { sleeps.push(ms); }
      });
      expect(outcome).toMatchObject({ ok: true, refreshed: false });
      expect(sleeps).toEqual([UNREADABLE_REREAD_DELAY_MS]);
      expect(methods).toEqual(["GET", "GET", "GET", "GET", "GET", "GET"]);
    }
  });

  it("refreshes when the re-read is still unreadable", async () => {
    const methods = [];
    const sleeps = [];
    const stamp = new Date().toISOString();
    let posts = 0;
    const fetchImpl = async (url, init = {}) => {
      methods.push(init.method || "GET");
      if ((init.method || "GET") === "POST") {
        posts += 1;
        return insightsResponse({
          ok: true,
          rebuilt: true,
          skipped: null,
          windows: [7, 30, 90].map((window) => ({ window, built_at: stamp }))
        });
      }
      if (posts === 0) return new Response("no", { status: 503 });
      return insightsResponse({ enabled: true, built_at: stamp });
    };
    const outcome = await ensureInsightsFresh({
      origin: "https://t.example",
      maxAgeHours: 24,
      fetchImpl,
      secret: "test-refresh-secret",
      sleep: async (ms) => { sleeps.push(ms); },
      delays: [0]
    });
    expect(outcome.ok).toBe(true);
    expect(posts).toBe(1);
    expect(sleeps).toEqual([UNREADABLE_REREAD_DELAY_MS]);
    expect(methods.filter((method) => method === "GET").length).toBe(9);
  });

  it("does not re-read before refresh when a window was readable but stale", async () => {
    const sleeps = [];
    let posts = 0;
    const stamp = new Date().toISOString();
    const fetchImpl = async (url, init = {}) => {
      if ((init.method || "GET") === "POST") {
        posts += 1;
        return insightsResponse({
          ok: true,
          rebuilt: true,
          skipped: null,
          windows: [7, 30, 90].map((window) => ({ window, built_at: stamp }))
        });
      }
      const days = new URL(url).searchParams.get("window");
      if (posts === 0 && days !== "7") return new Response("no", { status: 503 });
      return insightsResponse({ enabled: true, built_at: posts ? stamp : builtAt(30) });
    };
    const outcome = await ensureInsightsFresh({
      origin: "https://t.example",
      maxAgeHours: 24,
      fetchImpl,
      secret: "test-refresh-secret",
      sleep: async (ms) => { sleeps.push(ms); },
      delays: [0]
    });
    expect(outcome.ok).toBe(true);
    expect(posts).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("waits for Retry-After, capped at 60 seconds, and retries a rate-limited refresh once", async () => {
    const cases = [
      { header: "2", wait: 2000 },
      { header: "120", wait: 60000 },
      { header: null, wait: 60000 }
    ];
    for (const { header, wait } of cases) {
      let posts = 0;
      const sleeps = [];
      const stamp = new Date().toISOString();
      const fetchImpl = async (url, init = {}) => {
        if ((init.method || "GET") === "POST") {
          posts += 1;
          if (posts === 1) {
            const headers = { "content-type": "application/json" };
            if (header !== null) headers["retry-after"] = header;
            return new Response(JSON.stringify({ ok: false, error: "Rate limit exceeded. Please retry shortly." }), { status: 429, headers });
          }
          return insightsResponse({
            ok: true,
            rebuilt: true,
            skipped: null,
            windows: [7, 30, 90].map((window) => ({ window, built_at: stamp }))
          });
        }
        return insightsResponse({ enabled: true, built_at: posts > 1 ? stamp : builtAt(30) });
      };
      const outcome = await ensureInsightsFresh({
        origin: "https://t.example",
        maxAgeHours: 24,
        fetchImpl,
        secret: "test-refresh-secret",
        sleep: async (ms) => { sleeps.push(ms); },
        delays: [0]
      });
      expect(outcome.ok).toBe(true);
      expect(posts).toBe(2);
      expect(sleeps).toEqual([wait]);
    }
  });

  it("retries a rate limit only once and still rechecks after the refresh fails", async () => {
    let posts = 0;
    const sleeps = [];
    const fetchImpl = async (url, init = {}) => {
      if ((init.method || "GET") === "POST") {
        posts += 1;
        return new Response(JSON.stringify({ ok: false, error: "Rate limit exceeded. Please retry shortly." }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "90" }
        });
      }
      return insightsResponse({ enabled: true, built_at: builtAt(30) });
    };
    const outcome = await ensureInsightsFresh({
      origin: "https://t.example",
      maxAgeHours: 24,
      fetchImpl,
      secret: "test-refresh-secret",
      sleep: async (ms) => { sleeps.push(ms); },
      delays: [0, 15]
    });
    expect(outcome).toMatchObject({ ok: false, reason: "refresh-failed" });
    expect(posts).toBe(2);
    expect(sleeps).toEqual([60000, 15]);
  });

  it("gives the refresh POST two minutes and keeps the read at 30 seconds", async () => {
    const seen = [];
    const original = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => {
      seen.push(ms);
      return original.call(AbortSignal, ms);
    };
    try {
      const stamp = new Date().toISOString();
      await ensureInsightsFresh({
        origin: "https://t.example",
        maxAgeHours: 24,
        fetchImpl: async (url, init = {}) => {
          if ((init.method || "GET") === "POST") {
            return insightsResponse({
              ok: true,
              rebuilt: true,
              skipped: null,
              windows: [7, 30, 90].map((window) => ({ window, built_at: stamp }))
            });
          }
          return insightsResponse({ enabled: true, built_at: builtAt(30) });
        },
        secret: "test-refresh-secret",
        sleep: async () => {},
        delays: [0]
      });
    } finally {
      AbortSignal.timeout = original;
    }
    expect(seen.filter((ms) => ms === FETCH_TIMEOUT_MS).length).toBeGreaterThan(0);
    expect(seen).toContain(REFRESH_TIMEOUT_MS);
    expect(seen.filter((ms) => ms === REFRESH_TIMEOUT_MS)).toEqual([120000]);
    expect(REFRESH_TIMEOUT_MS).toBe(120000);
    expect(FETCH_TIMEOUT_MS).toBe(30000);
  });

  it("rejects a refresh body that is not the schema before trusting it", async () => {
    const bad = await requestInsightsRefresh({
      origin: "https://t.example",
      secret: "test-refresh-secret",
      fetchImpl: async () => insightsResponse({ ok: true, rebuilt: true, sample: 10 })
    });
    expect(bad.ok).toBe(false);
    expect(bad.detail).toMatch(/schema/);
  });
});
