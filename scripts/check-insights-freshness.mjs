#!/usr/bin/env node
// Reads the insights report a deployed Tells serves and fails when any window's report is older than allowed.
// The read is a normal GET, the same request the page makes, so the check sees what a visitor would receive.
// The Worker rebuilds the report from its own scheduled job. With --refresh, a stale report is republished
// through POST /api/insights/refresh and checked again. A first read that is only transport or HTTP errors
// is tried once more before that POST. A 429 waits for Retry-After (at most 60 seconds) and the POST is
// tried once more. .github/workflows/insights-freshness.yml runs that path twice a day, at 09:41 and 21:41 UTC.
// The later run is the fallback for a dropped morning run. Without --refresh the command only reads, which
// is what `pnpm check:insights` does.

import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { WINDOWS } from "../src/insights.js";
import { validateInsightsRefreshRequest } from "../public/generated/validate-insights-refresh-request.js";
import { validateInsightsRefreshResponse } from "../public/generated/validate-insights-refresh-response.js";

const DEFAULT_ORIGIN = "https://tells.blowhorn.ai";
const DEFAULT_MAX_AGE_HOURS = 24;
export const FETCH_TIMEOUT_MS = 30000;
export const REFRESH_TIMEOUT_MS = 120000;
// One short wait when the first read is only transport or HTTP errors, before the refresh is called.
export const UNREADABLE_REREAD_DELAY_MS = 2000;
const RETRY_AFTER_CAP_SECONDS = 60;
// Immediate read, then two waits, so a published snapshot can be fetched before the run decides it is still stale.
export const RECHECK_DELAYS_MS = [0, 5000, 20000];

const HELP = `Check that the Tells insights report is being rebuilt.

Fetches /api/insights for each window (${WINDOWS.join(", ")} days) from a deployed Tells and reports when each
was built. Exits 1 when a report is older than the allowed age, was never built, is switched off, or cannot be
read. A report is judged by its built_at time; one from a Worker that predates built_at is judged by its
as_of day instead.

With --refresh, a stale report is republished: the command POSTs /api/insights/refresh with
INSIGHTS_REFRESH_SECRET (a bearer token, taken from the environment, never from a flag) and checks again.
If the first read cannot be reached, it reads once more before that POST and succeeds when the second read
is fresh. A rate-limited POST waits for Retry-After, at most 60 seconds, and is tried once more.
It exits 0 only when the live report is fresh afterwards.

Usage: node scripts/check-insights-freshness.mjs [--origin <url>] [--max-age-hours <hours>] [--refresh]

Options:
  --origin <url>           The site to read. Default: ${DEFAULT_ORIGIN}
  --max-age-hours <hours>  The oldest a report may be. Default: ${DEFAULT_MAX_AGE_HOURS}
  --refresh                When the report is stale, ask the Worker to rebuild it. Needs INSIGHTS_REFRESH_SECRET.
  --help                   Show this text.

Examples:
  node scripts/check-insights-freshness.mjs
  node scripts/check-insights-freshness.mjs --max-age-hours 8
  node scripts/check-insights-freshness.mjs --origin http://127.0.0.1:8787   # a local "pnpm dev"
  node scripts/check-insights-freshness.mjs --refresh                         # republish when stale

Exit codes: 0 every window is fresh (after a refresh, when --refresh is set). 1 a window is stale or unreadable, the refresh secret is missing, or the refresh did not make the report fresh. 2 a bad flag.`;

export function parseFreshnessArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      origin: { type: "string", default: DEFAULT_ORIGIN },
      "max-age-hours": { type: "string", default: String(DEFAULT_MAX_AGE_HOURS) },
      refresh: { type: "boolean", default: false },
      help: { type: "boolean", default: false }
    }
  });
  let origin;
  try {
    origin = new URL(values.origin).origin;
  } catch (_) {
    throw new Error(`--origin must be a URL such as ${DEFAULT_ORIGIN}, got "${values.origin}"`);
  }
  const maxAgeHours = Number(values["max-age-hours"]);
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) {
    throw new Error(`--max-age-hours must be a number above 0, got "${values["max-age-hours"]}"`);
  }
  return { origin, maxAgeHours, refresh: values.refresh, help: values.help };
}

// Judges one /api/insights body. Returns { ok, detail }; detail is one sentence for the log.
export function assessInsights(payload, now, maxAgeHours) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, detail: "the answer is not a JSON object" };
  }
  if (payload.enabled !== true) {
    return { ok: false, detail: "the report is switched off (enabled is not true): the Worker has no reports database" };
  }
  const maxAgeMs = maxAgeHours * 3600 * 1000;
  if (payload.built_at !== undefined) {
    const built = new Date(payload.built_at);
    if (Number.isNaN(built.getTime())) return { ok: false, detail: `built_at is not a time: ${JSON.stringify(payload.built_at)}` };
    const hours = Math.round(((now - built) / 3600000) * 10) / 10;
    return now - built <= maxAgeMs
      ? { ok: true, detail: `built ${hours} hours ago (${built.toISOString()})` }
      : { ok: false, detail: `built ${hours} hours ago (${built.toISOString()}), older than the ${maxAgeHours} hours allowed` };
  }
  if (typeof payload.as_of === "string" && /^\d{4}-\d{2}-\d{2}$/.test(payload.as_of)) {
    // A day has no hour, so the oldest day that could still be inside the allowed age passes.
    const oldest = new Date(now.getTime() - maxAgeMs).toISOString().slice(0, 10);
    return payload.as_of >= oldest
      ? { ok: true, detail: `as of ${payload.as_of} (no built_at; judged by day)` }
      : { ok: false, detail: `as of ${payload.as_of}, before ${oldest}: older than the ${maxAgeHours} hours allowed` };
  }
  return { ok: false, detail: "the report was never built: the answer has neither built_at nor as_of" };
}

export async function checkFreshness({ origin, maxAgeHours, now = new Date(), fetchImpl = fetch }) {
  const results = [];
  for (const days of WINDOWS) {
    const url = `${origin}/api/insights?window=${days}`;
    let result;
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      result = response.ok
        ? assessInsights(await response.json(), now, maxAgeHours)
        : { ok: false, unreadable: true, detail: `${url} answered HTTP ${response.status}` };
    } catch (error) {
      // fetch reports every network failure as "fetch failed"; the reason is on the cause.
      const reason = [error?.message || String(error), error?.cause?.code || error?.cause?.message].filter(Boolean).join(": ");
      result = { ok: false, unreadable: true, detail: `${url} could not be read: ${reason}` };
    }
    results.push({ window: days, ...result });
  }
  return results;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function failureReason(error) {
  return [error?.message || String(error), error?.cause?.code || error?.cause?.message].filter(Boolean).join(": ");
}

function retryAfterMs(response) {
  const raw = response.headers?.get?.("retry-after");
  if (raw === null || raw === undefined || String(raw).trim() === "") return RETRY_AFTER_CAP_SECONDS * 1000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return RETRY_AFTER_CAP_SECONDS * 1000;
  return Math.min(RETRY_AFTER_CAP_SECONDS, seconds) * 1000;
}

// POSTs the refresh endpoint and checks the body against the response schema. The secret is sent only as a
// bearer token. The detail line names the outcome and never the token. A 429 waits for Retry-After, capped
// at 60 seconds (60 when the header is missing), and the POST is tried once more.
export async function requestInsightsRefresh({ origin, secret, fetchImpl = fetch, sleep = defaultSleep }) {
  const requestBody = {};
  if (!validateInsightsRefreshRequest(requestBody)) {
    return { ok: false, detail: "the refresh request does not match its schema" };
  }
  const url = `${origin}/api/insights/refresh`;
  const call = async () => {
    try {
      return {
        response: await fetchImpl(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${secret}`,
            "content-type": "application/json"
          },
          body: "{}",
          redirect: "manual",
          cache: "no-store",
          signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS)
        })
      };
    } catch (error) {
      return { error };
    }
  };
  let attempt = await call();
  if (attempt.response?.status === 429) {
    await sleep(retryAfterMs(attempt.response));
    attempt = await call();
  }
  if (attempt.error) return { ok: false, detail: `${url} could not be called: ${failureReason(attempt.error)}` };
  const response = attempt.response;
  if (response.status >= 300 && response.status < 400) {
    return { ok: false, detail: `${url} answered HTTP ${response.status}` };
  }
  let payload;
  try {
    payload = await response.json();
  } catch (_) {
    return { ok: false, detail: `${url} answered HTTP ${response.status} with a body that is not JSON` };
  }
  if (!validateInsightsRefreshResponse(payload)) {
    return { ok: false, detail: `${url} answered HTTP ${response.status} with a body that does not match the insights refresh schema` };
  }
  // rebuilt false with skipped "fresh" means the stored build is under six hours old: nothing was written,
  // and the re-check decides whether the live report is fresh.
  const settled = payload.rebuilt === true || payload.skipped === "fresh";
  if (!response.ok || payload.ok !== true || !settled) {
    const why = payload.error || payload.skipped || `HTTP ${response.status}`;
    return { ok: false, detail: `${url} did not rebuild the report (${why})` };
  }
  const built = (payload.windows || []).map((window) => `${window.window}-day at ${window.built_at}`).join(", ");
  return { ok: true, detail: built ? `rebuilt ${built}` : "rebuilt", payload };
}

// Checks, and when the report is stale asks the Worker to rebuild it, then checks again. Succeeds only when
// the live report is fresh. A missing secret fails before any refresh call.
export async function ensureInsightsFresh({
  origin,
  maxAgeHours,
  now,
  fetchImpl = fetch,
  secret,
  sleep = defaultSleep,
  delays = RECHECK_DELAYS_MS
}) {
  const read = () => checkFreshness({ origin, maxAgeHours, now, fetchImpl });
  let first = await read();
  if (first.every((result) => result.ok)) {
    return { ok: true, refreshed: false, first, results: first };
  }
  // A blip that makes every window unreadable is not yet a reason to rebuild. Read once more, and
  // succeed when that read is fresh. A stale or still-unreadable answer continues to the refresh.
  if (first.every((result) => result.unreadable === true)) {
    await sleep(UNREADABLE_REREAD_DELAY_MS);
    const reread = await read();
    if (reread.every((result) => result.ok)) {
      return { ok: true, refreshed: false, first: reread, results: reread };
    }
    first = reread;
  }
  const token = typeof secret === "string" ? secret.trim() : "";
  if (token.length === 0) {
    return { ok: false, refreshed: false, reason: "missing-secret", first, results: first };
  }
  const refresh = await requestInsightsRefresh({ origin, secret: token, fetchImpl, sleep });
  // The refresh answer can fail after the rebuild was stored (a timeout, a lost response), so the live report
  // is read again either way, and a fresh report succeeds.
  let results = first;
  for (const delay of delays) {
    if (delay > 0) await sleep(delay);
    results = await read();
    if (results.every((result) => result.ok)) {
      return { ok: true, refreshed: true, first, results, refresh };
    }
  }
  return { ok: false, refreshed: false, reason: refresh.ok ? "still-stale" : "refresh-failed", first, results, refresh };
}

function printResults(origin, results) {
  for (const result of results) {
    console.log(`${result.ok ? "fresh" : "STALE"}  ${origin} ${result.window}-day report: ${result.detail}`);
  }
}

function failureLine(outcome, maxAgeHours) {
  if (outcome.reason === "missing-secret") {
    return "INSIGHTS_REFRESH_SECRET is not set, so the stale insights report was not refreshed. Set that secret on the Worker and as a GitHub Actions secret of the same name. See \"Insights report\" in README.md.";
  }
  if (outcome.reason === "refresh-failed") {
    return `The insights refresh did not rebuild the report: ${outcome.refresh?.detail || "the refresh failed"}.`;
  }
  return `The insights report is still older than the ${maxAgeHours} hours allowed after a refresh. The Worker's scheduled job rebuilds it (src/worker.js, src/insights-store.js); see "Insights report" in README.md.`;
}

async function main(argv) {
  let options;
  try {
    options = parseFreshnessArgs(argv);
  } catch (error) {
    console.error(`${error.message}\n\n${HELP}`);
    return 2;
  }
  if (options.help) {
    console.log(HELP);
    return 0;
  }
  if (options.refresh) {
    const outcome = await ensureInsightsFresh({
      origin: options.origin,
      maxAgeHours: options.maxAgeHours,
      secret: process.env.INSIGHTS_REFRESH_SECRET
    });
    printResults(options.origin, outcome.first);
    if (outcome.refresh) {
      console.log(`${outcome.refresh.ok ? "refreshed" : "REFRESH FAILED"}  ${outcome.refresh.detail}`);
    }
    if (outcome.results !== outcome.first) printResults(options.origin, outcome.results);
    if (!outcome.ok) {
      console.error(failureLine(outcome, options.maxAgeHours));
      return 1;
    }
    return 0;
  }
  const results = await checkFreshness(options);
  printResults(options.origin, results);
  const stale = results.filter((result) => !result.ok);
  if (stale.length) {
    console.error(`${stale.length} of ${results.length} insights reports failed the check. The daily workflow refreshes a stale report; this command only checks unless --refresh is set. The Worker's hourly scheduled job also rebuilds them (src/worker.js, src/insights-store.js); see "Insights report" in README.md for what stops it.`);
    return 1;
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
