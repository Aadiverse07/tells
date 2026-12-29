import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it, vi } from "vitest";
import { buildValidatorSource, VALIDATORS } from "../scripts/build-validators.mjs";
import { insightsCacheRequests } from "../src/insights-cache.js";
import { refreshInsights } from "../src/insights-store.js";
import { persistReport } from "../src/report-catalog.js";
import { compactReports } from "../src/report-store.js";
import { handleInsightsRefresh, insightsRefreshResponse, secretsEqual } from "../src/insights-refresh.js";
import { buildApiRateLimitKey } from "../src/rate-limit.js";
import { validateInsightsRefreshResponse } from "../public/generated/validate-insights-refresh-response.js";
import worker from "../src/worker.js";
import { createD1, createR2 } from "./d1-sqlite.js";
import { createWorkerEnv } from "./worker-env.js";

const SECRET = "test-refresh-secret";
const ORIGIN = "https://t.example";
const schema = JSON.parse(readFileSync(new URL("../schemas/insights-refresh-response.schema.json", import.meta.url), "utf8"));
const validateResponse = new Ajv2020({ allErrors: true, strict: false }).compile(schema);

function envWith(overrides = {}) {
  return createWorkerEnv({
    REPORTS: createD1(),
    RAW: createR2(),
    INSIGHTS_REFRESH_SECRET: SECRET,
    ...overrides
  });
}

async function builtAt(env, days = 30) {
  return (await env.REPORTS.prepare("SELECT built_at FROM insights_snapshot WHERE window = ?").bind(days).first())?.built_at ?? null;
}

function post(env, { authorization, body } = {}) {
  const headers = { "content-type": "application/json", "cf-connecting-ip": "203.0.113.8" };
  if (authorization !== undefined) headers.authorization = authorization;
  return worker.fetch(new Request(`${ORIGIN}/api/insights/refresh`, {
    method: "POST",
    headers,
    body: body === undefined ? "{}" : body
  }), env, {});
}

describe("insights refresh schema", () => {
  it("regenerates byte-identical validators from the checked-in schemas", () => {
    for (const name of ["validateInsightsRefreshRequest", "validateInsightsRefreshResponse"]) {
      const validator = VALIDATORS.find((item) => item.exportName === name);
      const committed = readFileSync(new URL(`../${validator.outputPath}`, import.meta.url), "utf8");
      expect(buildValidatorSource(undefined, validator)).toBe(committed);
    }
  });

  it("requires a rebuilt success to name windows 7, 30 and 90 once each", () => {
    const stamp = "2026-12-24T12:00:00.000Z";
    const entry = (days, built_at = stamp) => ({ window: days, built_at });
    const body = (windows) => ({ ok: true, rebuilt: true, skipped: null, windows });
    expect(validateResponse(body([7, 30, 90].map((days) => entry(days))))).toBe(true);
    expect(validateInsightsRefreshResponse(body([7, 30, 90].map((days) => entry(days))))).toBe(true);
    expect(validateResponse(body([entry(7), entry(7), entry(30)]))).toBe(false);
    expect(validateResponse(body([entry(7), entry(30), entry(7, "2026-12-24T13:00:00.000Z")]))).toBe(false);
    expect(validateInsightsRefreshResponse(body([entry(7), entry(30), entry(90), entry(90)]))).toBe(false);
  });
});

describe("POST /api/insights/refresh", () => {
  it("rejects a missing token and a wrong token with the same body, and does not rebuild", async () => {
    const env = envWith();
    await refreshInsights(env, new Date(Date.now() - 60 * 1000));
    const before = await builtAt(env);
    const missing = await post(env, {});
    const wrong = await post(env, { authorization: "Bearer not-the-secret" });
    const prefix = await post(env, { authorization: `Bearer ${SECRET.slice(0, 4)}` });
    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(prefix.status).toBe(401);
    expect(await missing.json()).toEqual({ ok: false, error: "Unauthorized" });
    expect(await wrong.json()).toEqual(await prefix.json());
    expect(await builtAt(env)).toBe(before);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(missing.headers.get("access-control-allow-headers") || "").not.toMatch(/authorization/i);
  });

  it("compares the bearer in constant time, including a token of a different length", async () => {
    const seen = [];
    const previous = crypto.subtle.timingSafeEqual;
    crypto.subtle.timingSafeEqual = function (left, right) {
      if (this !== crypto.subtle) throw new TypeError("Illegal invocation");
      seen.push([left.byteLength, right.byteLength]);
      let diff = 0;
      const a = new Uint8Array(left.buffer, left.byteOffset, left.byteLength);
      const b = new Uint8Array(right.buffer, right.byteOffset, right.byteLength);
      for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
      return diff === 0;
    };
    try {
      const env = envWith();
      const short = await post(env, { authorization: "Bearer x" });
      const missing = await post(env, {});
      const accepted = await post(env, { authorization: `Bearer ${SECRET}` });
      expect(short.status).toBe(401);
      expect(missing.status).toBe(401);
      expect(accepted.status).toBe(200);
      expect((await accepted.json()).ok).toBe(true);
      expect(await secretsEqual(SECRET, SECRET)).toBe(true);
      expect(seen.length).toBeGreaterThanOrEqual(3);
      for (const [left, right] of seen) {
        expect(left).toBe(32);
        expect(right).toBe(32);
      }
    } finally {
      if (previous) crypto.subtle.timingSafeEqual = previous;
      else delete crypto.subtle.timingSafeEqual;
    }
  });

  it("compares every digest byte when the runtime has no timingSafeEqual", async () => {
    const previous = crypto.subtle.timingSafeEqual;
    delete crypto.subtle.timingSafeEqual;
    try {
      expect(await secretsEqual("same-token", "same-token")).toBe(true);
      expect(await secretsEqual("short", "a-much-longer-secret")).toBe(false);
      expect(await secretsEqual(`${"a".repeat(40)}x`, `${"a".repeat(40)}y`)).toBe(false);
    } finally {
      if (typeof previous === "function") crypto.subtle.timingSafeEqual = previous;
    }
  });

  it("rejects the call when the secret is not configured, even with a bearer", async () => {
    for (const secret of [undefined, ""]) {
      const env = envWith({ INSIGHTS_REFRESH_SECRET: secret });
      await refreshInsights(env, new Date(Date.now() - 60 * 1000));
      const before = await builtAt(env);
      const response = await post(env, { authorization: `Bearer ${SECRET}` });
      expect(response.status).toBe(503);
      const body = await response.json();
      expect(body).toEqual({ ok: false, error: "Insights refresh is not configured" });
      expect(validateResponse(body), JSON.stringify(validateResponse.errors)).toBe(true);
      expect(await builtAt(env)).toBe(before);
    }
  });

  it("rate limits the route with its own key before rebuilding", async () => {
    const env = envWith({
      API_RATE_LIMITER: { async limit() { return { success: false }; } }
    });
    await refreshInsights(env, new Date(Date.now() - 60 * 1000));
    const before = await builtAt(env);
    const request = new Request(`${ORIGIN}/api/insights/refresh`, {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.8", authorization: `Bearer ${SECRET}` }
    });
    expect(buildApiRateLimitKey(request)).toBe("POST:/api/insights/refresh:203.0.113.8");
    const response = await worker.fetch(request, env, {});
    expect(response.status).toBe(429);
    const body = await response.json();
    expect(body).toEqual({
      ok: false,
      error: "Rate limit exceeded. Please retry shortly."
    });
    expect(validateInsightsRefreshResponse(body)).toBe(true);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(await builtAt(env)).toBe(before);
  });

  it("rebuilds a report older than the six-hour window and returns a schema-valid status", async () => {
    const env = envWith({ INSIGHTS_REFRESH_SECRET: `${SECRET}\n` });
    const first = new Date(Date.now() - 7 * 3600 * 1000);
    await refreshInsights(env, first);
    const scans = () => env.REPORTS.queries.filter((query) => /FROM agg_counts/.test(query)).length;
    const beforeScans = scans();
    const response = await post(env, { authorization: `Bearer ${SECRET}` });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.rebuilt).toBe(true);
    expect(body.skipped).toBeNull();
    expect(body.windows.map((window) => window.window)).toEqual([7, 30, 90]);
    expect(JSON.stringify(body)).not.toMatch(/cards|sample|payload|rowsRead/);
    expect(validateInsightsRefreshResponse(body), JSON.stringify(validateInsightsRefreshResponse.errors)).toBe(true);
    expect(validateResponse(body), JSON.stringify(validateResponse.errors)).toBe(true);
    expect(scans()).toBeGreaterThan(beforeScans);
    expect(body.windows[1].built_at).toBe(await builtAt(env));
    expect(body.windows[1].built_at).not.toBe(first.toISOString());
  });

  it("does not scan again inside the six-hour window, and says so with skipped fresh", async () => {
    const env = envWith();
    const first = new Date(Date.now() - 60 * 1000);
    await refreshInsights(env, first);
    const scans = () => env.REPORTS.queries.filter((query) => /FROM agg_counts/.test(query)).length;
    const beforeScans = scans();
    const response = await post(env, { authorization: `Bearer ${SECRET}` });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ ok: true, rebuilt: false, skipped: "fresh" });
    expect(validateInsightsRefreshResponse(body)).toBe(true);
    expect(scans()).toBe(beforeScans);
    expect(await builtAt(env)).toBe(first.toISOString());
  });

  it("does not scan or write while the budget has stopped writes", async () => {
    const env = envWith({ COLLECT_DISABLED: "1" });
    await refreshInsights(env, new Date(Date.now() - 30 * 3600 * 1000));
    const before = await builtAt(env);
    const scans = () => env.REPORTS.queries.filter((query) => /FROM agg_counts/.test(query)).length;
    const beforeScans = scans();
    const response = await post(env, { authorization: `Bearer ${SECRET}` });
    const body = await response.json();
    expect(response.status).toBe(503);
    expect(body).toMatchObject({ ok: false, rebuilt: false, skipped: "budget-off" });
    expect(validateInsightsRefreshResponse(body)).toBe(true);
    expect(scans()).toBe(beforeScans);
    expect(await builtAt(env)).toBe(before);
  });

  it("does not rebuild when the body is not an empty object, and a wrong token hides that", async () => {
    const env = envWith();
    await refreshInsights(env, new Date(Date.now() - 60 * 1000));
    const before = await builtAt(env);
    const rejected = await post(env, { authorization: `Bearer ${SECRET}`, body: JSON.stringify({ force: false }) });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ ok: false, error: "Insights refresh takes an empty JSON object" });
    expect(await builtAt(env)).toBe(before);
    const hidden = await post(env, { authorization: "Bearer wrong", body: JSON.stringify({ force: false }) });
    expect(hidden.status).toBe(401);
  });

  it("answers no-db without a report when storage is off", async () => {
    const env = createWorkerEnv({ INSIGHTS_REFRESH_SECRET: SECRET });
    const response = await post(env, { authorization: `Bearer ${SECRET}` });
    const body = await response.json();
    expect(response.status).toBe(503);
    expect(body).toEqual({ ok: false, rebuilt: false, skipped: "no-db", windows: [] });
    expect(validateResponse(body)).toBe(true);
  });

  it("purges the cached insights responses and card images so the next read is the rebuild", async () => {
    const env = envWith();
    const postedAt = new Date();
    postedAt.setUTCMinutes(0, 0, 0);
    postedAt.setUTCHours(postedAt.getUTCHours() - 2);
    await persistReport(env, {
      schema_version: 1,
      verdict: { score: 40, classification: "likely_bot", risk: "high", reasons: [{ id: "ua_mismatch", severity: "high", points: 30 }] },
      server: { userAgent: "x", cf: { country: "gb" } },
      client: {},
      detections: []
    }, "3f1c2a84-5b6d-4e7f-8a9b-000000000010", postedAt);
    await compactReports(env, new Date());
    await refreshInsights(env, new Date(Date.now() - 60 * 1000));
    const store = new Map();
    const deleted = [];
    const cache = {
      async match(request) {
        const hit = store.get(request.url);
        return hit ? hit.clone() : undefined;
      },
      async put(request, response) {
        store.set(request.url, response.clone());
      },
      async delete(request) {
        deleted.push(request.url);
        store.delete(request.url);
        return true;
      }
    };
    const keys = insightsCacheRequests(ORIGIN);
    const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    store.set(keys[0].url, new Response(JSON.stringify({
      enabled: true, built_at: recent, cards: [{ id: "reasons" }]
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const cardKey = keys.find((request) => request.url.includes("/insights/card/reasons.svg"));
    store.set(cardKey.url, new Response("STALE-SVG", {
      status: 200,
      headers: { "content-type": "image/svg+xml", "last-modified": new Date(recent).toUTCString() }
    }));
    globalThis.caches = { default: cache };
    try {
      const stale = await worker.fetch(new Request(keys[0].url), env, {});
      expect((await stale.json()).built_at).toBe(recent);
      expect(await (await worker.fetch(new Request(cardKey.url), env, {})).text()).toBe("STALE-SVG");
      const response = await post(env, { authorization: `Bearer ${SECRET}` });
      expect(response.status).toBe(200);
      expect(deleted.sort()).toEqual(keys.map((request) => request.url).sort());
      const fresh = await worker.fetch(new Request(keys[0].url), env, {});
      const body = await fresh.json();
      expect(body.built_at).not.toBe("2020-01-01T00:00:00.000Z");
      expect(Date.now() - new Date(body.built_at).getTime()).toBeLessThan(5 * 60_000);
      const svg = await worker.fetch(new Request(cardKey.url), env, {});
      expect(await svg.text()).not.toBe("STALE-SVG");
      expect(svg.headers.get("content-type")).toContain("image/svg+xml");
    } finally {
      delete globalThis.caches;
    }
  });

  it("ignores a cached report that is over 24 hours old or was never built, and still serves a fresh one", async () => {
    const env = envWith();
    const postedAt = new Date();
    postedAt.setUTCMinutes(0, 0, 0);
    postedAt.setUTCHours(postedAt.getUTCHours() - 2);
    await persistReport(env, {
      schema_version: 1,
      verdict: { score: 40, classification: "likely_bot", risk: "high", reasons: [{ id: "ua_mismatch", severity: "high", points: 30 }] },
      server: { userAgent: "x", cf: { country: "gb" } },
      client: {},
      detections: []
    }, "3f1c2a84-5b6d-4e7f-8a9b-000000000011", postedAt);
    await compactReports(env, new Date());
    await refreshInsights(env, new Date(Date.now() - 60 * 1000));
    const storedBuiltAt = await builtAt(env);
    const store = new Map();
    const cache = {
      async match(request) {
        const hit = store.get(request.url);
        return hit ? hit.clone() : undefined;
      },
      async put() { return undefined; },
      async delete() { return true; }
    };
    const key = insightsCacheRequests(ORIGIN)[0].url;
    const cardKey = insightsCacheRequests(ORIGIN).find((request) => request.url.includes("/insights/card/reasons.svg")).url;
    globalThis.caches = { default: cache };
    try {
      store.set(key, new Response(JSON.stringify({
        enabled: true, built_at: "2020-01-01T00:00:00.000Z", cards: [], marker: "old"
      }), { status: 200 }));
      const old = await worker.fetch(new Request(key), env, {});
      const oldBody = await old.json();
      expect(oldBody.marker).toBeUndefined();
      expect(oldBody.built_at).toBe(storedBuiltAt);
      expect(old.headers.get("cache-control")).toBe("public, max-age=3600");

      store.set(key, new Response(JSON.stringify({
        enabled: true, empty: true, cards: [], sample: 0, window_days: 30, marker: "empty"
      }), { status: 200 }));
      const emptyBody = await (await worker.fetch(new Request(key), env, {})).json();
      expect(emptyBody.marker).toBeUndefined();
      expect(emptyBody.built_at).toBe(storedBuiltAt);

      const freshBuilt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      store.set(key, new Response(JSON.stringify({
        enabled: true, built_at: freshBuilt, cards: [], marker: "fresh"
      }), { status: 200 }));
      for (const headers of [undefined, { "Cache-Control": "no-cache" }, { "Cache-Control": "max-age=0, no-store" }]) {
        const hit = await worker.fetch(new Request(key, headers ? { headers } : {}), env, {});
        expect((await hit.json()).marker).toBe("fresh");
      }

      store.set(cardKey, new Response("LEGACY", { status: 200, headers: { "content-type": "image/svg+xml" } }));
      const legacy = await worker.fetch(new Request(cardKey), env, {});
      expect(await legacy.text()).not.toBe("LEGACY");
      expect(legacy.headers.get("last-modified")).toBe(new Date(storedBuiltAt).toUTCString());
      expect(legacy.headers.get("cache-control")).toBe("public, max-age=3600");

      store.set(cardKey, new Response("OLD-CARD", {
        status: 200,
        headers: { "content-type": "image/svg+xml", "last-modified": new Date("2020-01-01T00:00:00.000Z").toUTCString() }
      }));
      expect(await (await worker.fetch(new Request(cardKey), env, {})).text()).not.toBe("OLD-CARD");

      store.set(cardKey, new Response("FRESH-CARD", {
        status: 200,
        headers: { "content-type": "image/svg+xml", "last-modified": new Date().toUTCString() }
      }));
      expect(await (await worker.fetch(new Request(cardKey), env, {})).text()).toBe("FRESH-CARD");
    } finally {
      delete globalThis.caches;
    }
  });

  it("caps the browser cache so it expires by the time the report turns 24 hours old", async () => {
    const env = envWith();
    const built = new Date(Date.now() - (24 * 3600 - 1800) * 1000);
    await refreshInsights(env, built);
    const response = await worker.fetch(new Request(`${ORIGIN}/api/insights?window=30`), env, {});
    const maxAge = Number(/max-age=(\d+)/.exec(response.headers.get("cache-control"))[1]);
    expect(maxAge).toBeGreaterThan(0);
    expect(maxAge).toBeLessThanOrEqual(1800);
    expect(maxAge).toBeLessThanOrEqual(3600);
    const older = envWith();
    await refreshInsights(older, new Date(Date.now() - 30 * 3600 * 1000));
    const aged = await worker.fetch(new Request(`${ORIGIN}/api/insights?window=30`), older, {});
    expect(aged.headers.get("cache-control")).toBe("public, max-age=0");
    const unbuilt = envWith();
    const empty = await worker.fetch(new Request(`${ORIGIN}/api/insights?window=30`), unbuilt, {});
    expect(empty.headers.get("cache-control")).toBe("public, max-age=300");
  });

  it("does not send a body that fails the schema", async () => {
    const response = insightsRefreshResponse({
      ok: true,
      rebuilt: true,
      skipped: null,
      windows: [],
      cards: [{ id: "reasons", headline: "secret-looking" }]
    }, 200);
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body).toEqual({ ok: false, error: "Insights refresh response failed its schema" });
    expect(JSON.stringify(body)).not.toContain("cards");
    expect(validateInsightsRefreshResponse(body)).toBe(true);
    expect(validateResponse(body)).toBe(true);
  });

  it("logs the cause of a failure that the response does not carry", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [table, status] of [["agg_counts", 500], ["ledger", 503]]) {
        logged.mockClear();
        const env = envWith();
        const cause = new Error(`D1 failed reading ${table}`);
        const prepare = env.REPORTS.prepare.bind(env.REPORTS);
        env.REPORTS.prepare = (query) => {
          if (query.includes(`FROM ${table}`)) throw cause;
          return prepare(query);
        };
        const response = await post(env, { authorization: `Bearer ${SECRET}` });
        expect(response.status).toBe(status);
        expect(await response.text()).not.toContain(cause.message);
        expect(logged.mock.calls.flat()).toContain(cause);
      }
    } finally {
      logged.mockRestore();
    }
  });

  it("leaves other methods on the refresh path alone", async () => {
    const env = envWith();
    await refreshInsights(env, new Date(Date.now() - 60 * 1000));
    const before = await builtAt(env);
    const response = await worker.fetch(new Request(`${ORIGIN}/api/insights/refresh`, {
      headers: { authorization: `Bearer ${SECRET}`, "cf-connecting-ip": "203.0.113.8" }
    }), env, {});
    expect(response.status).toBe(404);
    expect(await builtAt(env)).toBe(before);
  });

  it("can be called with a fixed clock", async () => {
    const env = envWith();
    const now = new Date("2026-11-25T12:00:00.000Z");
    const response = await handleInsightsRefresh(
      new Request(`${ORIGIN}/api/insights/refresh`, {
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
        body: "{}"
      }),
      env,
      null,
      now
    );
    const body = await response.json();
    expect(body.windows.every((window) => window.built_at === now.toISOString())).toBe(true);
  });

  it("compacts waiting reports and prunes expired rows before publishing a due snapshot", async () => {
    const env = envWith();
    const now = new Date();
    const postedAt = new Date(now);
    postedAt.setUTCMinutes(0, 0, 0);
    postedAt.setUTCHours(postedAt.getUTCHours() - 2);
    await persistReport(env, {
      schema_version: 1,
      verdict: { score: 40, classification: "likely_bot", risk: "high", reasons: [{ id: "ua_mismatch", severity: "high", points: 30 }] },
      server: { userAgent: "x", cf: { country: "gb" } },
      client: {},
      detections: []
    }, "3f1c2a84-5b6d-4e7f-8a9b-000000000012", postedAt);
    env.REPORTS.db.prepare(
      "INSERT INTO shared_reports (id, created_at, expires_at, body) VALUES (?, ?, ?, ?)"
    ).run("expiredshare0000000000", "2020-01-01T00:00:00.000Z", "2020-02-01T00:00:00.000Z", "{}");
    env.REPORTS.db.prepare(
      "INSERT INTO shared_reports (id, created_at, expires_at, body) VALUES (?, ?, ?, ?)"
    ).run("keptshare0000000000000", now.toISOString(), new Date(now.getTime() + 86400000).toISOString(), "{}");
    env.REPORTS.db.prepare(
      "INSERT INTO reports (run_id, received_at, received_day, expires_at, reasons, detections, state) VALUES (?, ?, ?, ?, '[]', '[]', 1)"
    ).run("old-aggregated", "2020-01-01T00:00:00.000Z", "2020-01-01", "2020-04-01T00:00:00.000Z");
    await refreshInsights(env, new Date(now.getTime() - 30 * 3600 * 1000));
    const response = await post(env, { authorization: `Bearer ${SECRET}` });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.rebuilt).toBe(true);
    expect(validateInsightsRefreshResponse(body)).toBe(true);
    const stored = JSON.parse((await env.REPORTS.prepare("SELECT payload FROM insights_snapshot WHERE window = 30").first()).payload);
    expect(stored.sample).toBe(1);
    expect(stored.cards.find((card) => card.id === "reasons").data.reasons[0].id).toBe("ua_mismatch");
    expect(env.REPORTS.db.prepare("SELECT COUNT(*) AS n FROM reports WHERE state = 0").get().n).toBe(0);
    expect(env.REPORTS.db.prepare("SELECT COUNT(*) AS n FROM reports WHERE run_id = 'old-aggregated'").get().n).toBe(0);
    expect(env.REPORTS.db.prepare("SELECT id FROM shared_reports").all().map((row) => row.id)).toEqual(["keptshare0000000000000"]);
  });

  it("does not compact waiting reports inside the six-hour guard", async () => {
    const env = envWith();
    const postedAt = new Date();
    postedAt.setUTCMinutes(0, 0, 0);
    postedAt.setUTCHours(postedAt.getUTCHours() - 2);
    await persistReport(env, {
      schema_version: 1,
      verdict: { score: 40, classification: "likely_bot", risk: "high", reasons: [{ id: "ua_mismatch", severity: "high", points: 30 }] },
      server: { userAgent: "x", cf: { country: "gb" } },
      client: {},
      detections: []
    }, "3f1c2a84-5b6d-4e7f-8a9b-000000000013", postedAt);
    await refreshInsights(env, new Date());
    const response = await post(env, { authorization: `Bearer ${SECRET}` });
    expect((await response.json()).skipped).toBe("fresh");
    expect(env.REPORTS.db.prepare("SELECT COUNT(*) AS n FROM reports WHERE state = 0").get().n).toBe(1);
    const stored = JSON.parse((await env.REPORTS.prepare("SELECT payload FROM insights_snapshot WHERE window = 30").first()).payload);
    expect(stored.sample).toBe(0);
  });

  it("does not publish a new snapshot when compaction fails", async () => {
    const env = envWith();
    const first = new Date(Date.now() - 30 * 3600 * 1000);
    await refreshInsights(env, first);
    const postedAt = new Date();
    postedAt.setUTCMinutes(0, 0, 0);
    postedAt.setUTCHours(postedAt.getUTCHours() - 2);
    await persistReport(env, {
      schema_version: 1,
      verdict: { score: 40, classification: "likely_bot", risk: "high", reasons: [{ id: "ua_mismatch", severity: "high", points: 30 }] },
      server: { userAgent: "x", cf: { country: "gb" } },
      client: {},
      detections: []
    }, "3f1c2a84-5b6d-4e7f-8a9b-000000000014", postedAt);
    env.RAW.put = async () => { throw new Error("R2 put refused"); };
    const response = await post(env, { authorization: `Bearer ${SECRET}` });
    const body = await response.json();
    expect(response.status).toBe(500);
    expect(body).toEqual({ ok: false, error: "Insights refresh failed" });
    expect(validateInsightsRefreshResponse(body)).toBe(true);
    expect(JSON.stringify(body)).not.toContain("R2 put refused");
    expect(await builtAt(env)).toBe(first.toISOString());
  });

  it("does not publish when reports from before this hour remain after compaction", async () => {
    const env = envWith();
    const first = new Date(Date.now() - 30 * 3600 * 1000);
    await refreshInsights(env, first);
    const postedAt = new Date();
    postedAt.setUTCMinutes(0, 0, 0);
    postedAt.setUTCHours(postedAt.getUTCHours() - 2);
    const received = postedAt.toISOString();
    const day = received.slice(0, 10);
    const insert = env.REPORTS.db.prepare(
      "INSERT INTO reports (run_id, received_at, received_day, expires_at, reasons, detections, state) VALUES (?, ?, ?, ?, '[]', '[]', 0)"
    );
    env.REPORTS.db.exec("BEGIN");
    for (let i = 0; i < 2001; i += 1) insert.run(`behind-${i}`, received, day, "2099-01-01T00:00:00.000Z");
    env.REPORTS.db.exec("COMMIT");
    const response = await post(env, { authorization: `Bearer ${SECRET}` });
    const body = await response.json();
    expect(response.status).toBe(503);
    expect(body).toEqual({ ok: false, error: "Insights compaction is still behind, so the report was not rebuilt" });
    expect(validateInsightsRefreshResponse(body)).toBe(true);
    expect(await builtAt(env)).toBe(first.toISOString());
    expect(env.REPORTS.db.prepare("SELECT COUNT(*) AS n FROM reports WHERE state = 0").get().n).toBeGreaterThan(0);
    const again = await post(env, { authorization: `Bearer ${SECRET}` });
    const rebuilt = await again.json();
    expect(again.status).toBe(200);
    expect(rebuilt.rebuilt).toBe(true);
    expect(env.REPORTS.db.prepare("SELECT COUNT(*) AS n FROM reports WHERE state = 0").get().n).toBe(0);
    const stored = JSON.parse((await env.REPORTS.prepare("SELECT payload FROM insights_snapshot WHERE window = 30").first()).payload);
    expect(stored.sample).toBe(2001);
  });

  it("returns budget-off without publishing when compaction reports that writes are stopped", async () => {
    const env = envWith();
    const first = new Date(Date.now() - 30 * 3600 * 1000);
    await refreshInsights(env, first);
    const postedAt = new Date();
    postedAt.setUTCMinutes(0, 0, 0);
    postedAt.setUTCHours(postedAt.getUTCHours() - 2);
    await persistReport(env, {
      schema_version: 1,
      verdict: { score: 40, classification: "likely_bot", risk: "high", reasons: [{ id: "ua_mismatch", severity: "high", points: 30 }] },
      server: { userAgent: "x", cf: { country: "gb" } },
      client: {},
      detections: []
    }, "3f1c2a84-5b6d-4e7f-8a9b-000000000015", postedAt);
    const prepare = env.REPORTS.prepare.bind(env.REPORTS);
    env.REPORTS.prepare = (query) => {
      if (query.startsWith("DELETE FROM shared_reports")) env.COLLECT_DISABLED = "1";
      return prepare(query);
    };
    const scans = () => env.REPORTS.queries.filter((query) => /FROM agg_counts/.test(query)).length;
    const beforeScans = scans();
    const response = await post(env, { authorization: `Bearer ${SECRET}` });
    const body = await response.json();
    expect(response.status).toBe(503);
    expect(body).toMatchObject({ ok: false, rebuilt: false, skipped: "budget-off" });
    expect(validateInsightsRefreshResponse(body)).toBe(true);
    expect(await builtAt(env)).toBe(first.toISOString());
    expect(env.REPORTS.db.prepare("SELECT COUNT(*) AS n FROM reports WHERE state = 0").get().n).toBe(1);
    expect(scans()).toBe(beforeScans);
  });
});
