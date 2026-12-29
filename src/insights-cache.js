import { CARD_IDS, WINDOWS } from "./insights.js";

// The GET handlers and the refresh purge must build the same cache keys. caches.default is what
// GET /api/insights and the share-card SVGs write, so a refresh deletes those entries and the next
// read publishes the snapshot just stored.

export function insightsApiCacheRequest(origin, days) {
  return new Request(`${origin}/api/insights?window=${days}`);
}

export function insightsCardCacheRequest(origin, cardId, days) {
  return new Request(`${origin}/insights/card/${cardId}.svg?window=${days}`);
}

export function insightsCacheRequests(origin) {
  const requests = [];
  for (const days of WINDOWS) {
    requests.push(insightsApiCacheRequest(origin, days));
    for (const cardId of CARD_IDS) requests.push(insightsCardCacheRequest(origin, cardId, days));
  }
  return requests;
}

export async function purgeInsightsCache(origin, cache) {
  if (!cache || typeof cache.delete !== "function") return;
  await Promise.all(insightsCacheRequests(origin).map((request) => cache.delete(request)));
}

// A cached report is shown to visitors only while it is inside this age. Past it, every data center ignores
// its copy and reads the stored row. The browser max-age is capped at an hour and also at the time left
// before the report reaches this age, so a browser cache cannot outlive the report.
export const INSIGHTS_FRESH_MS = 24 * 60 * 60 * 1000;
export const INSIGHTS_CACHE_MAX_AGE_SECONDS = 3600;
const EMPTY_CACHE_MAX_AGE_SECONDS = 300;

export function insightsBuiltAtFresh(builtAt, now = new Date()) {
  const built = new Date(builtAt);
  if (Number.isNaN(built.getTime())) return false;
  return now.getTime() - built.getTime() <= INSIGHTS_FRESH_MS;
}

export function insightsCacheMaxAgeSeconds(builtAt, now = new Date()) {
  const built = new Date(builtAt);
  if (Number.isNaN(built.getTime())) return 0;
  const remaining = Math.floor((built.getTime() + INSIGHTS_FRESH_MS - now.getTime()) / 1000);
  if (remaining <= 0) return 0;
  return Math.min(INSIGHTS_CACHE_MAX_AGE_SECONDS, remaining);
}

// No builtAt is the empty never-built response, which keeps the short cache it had. A real build is capped
// so the browser copy expires by the time that build turns 24 hours old.
export function insightsCacheControl(builtAt, now = new Date()) {
  const maxAge = builtAt ? insightsCacheMaxAgeSeconds(builtAt, now) : EMPTY_CACHE_MAX_AGE_SECONDS;
  return `public, max-age=${maxAge}`;
}

export function insightsLastModified(builtAt) {
  const built = new Date(builtAt);
  if (Number.isNaN(built.getTime())) return null;
  return built.toUTCString();
}

// False for an empty never-built body (no built_at) and for a report older than 24 hours. The caller then
// reads D1. A body that is not JSON is a miss too.
export async function cachedInsightsFresh(response, now = new Date()) {
  if (!response || typeof response.clone !== "function") return false;
  try {
    const payload = await response.clone().json();
    return insightsBuiltAtFresh(payload?.built_at, now);
  } catch (_) {
    return false;
  }
}

// Share cards have no JSON body, so the snapshot time rides on Last-Modified. A cached card from before
// that header existed has nothing to judge and is a miss.
export function cachedCardFresh(response, now = new Date()) {
  if (!response?.headers?.get) return false;
  const modified = response.headers.get("last-modified");
  if (!modified) return false;
  return insightsBuiltAtFresh(modified, now);
}
