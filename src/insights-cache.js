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

// True when the caller asked not to be served a cached copy. caches.default is per data center, so a purge
// done by a refresh in one data center leaves copies in the others until their hour is up. The freshness
// workflow sends Cache-Control: no-cache so its re-check reads the stored row.
export function wantsFreshInsights(request) {
  const directives = (request.headers.get('cache-control') || '').toLowerCase().split(',').map((part) => part.trim());
  return directives.includes('no-cache') || directives.includes('no-store');
}
