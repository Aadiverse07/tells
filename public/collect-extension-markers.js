// Extension discovery from what an extension leaves on the page, so it works in every browser,
// Safari and Firefox included. Two sources:
//   1. The generated marker catalog: attributes, element ids and globals of named products.
//   2. Wallet announcements (EIP-6963): a wallet answers a page event with its own name, so no
//      list is needed. The name is self-reported and is shown that way.
// A marker that is absent is inconclusive. Any script can leave the same mark, so a hit is a
// strong hint, not proof. Nothing in this module changes the score.

import { EXTENSION_MARKER_CATALOG } from "./generated/extension-markers.js";

const ANNOUNCE_EVENT = "eip6963:announceProvider";
const REQUEST_EVENT = "eip6963:requestProvider";
const MAX_WALLETS = 16;
const MAX_NAME_LENGTH = 64;
const RDNS_PATTERN = /^(?=.{3,128}$)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

export async function collectExtensionMarkers(env = globalThis, catalog = EXTENSION_MARKER_CATALOG) {
  const wallets = listenForWallets(env);
  try {
    await waitForPageAge(env, catalog.settle_ms);
    // Ask again: a wallet injected after the first request has not answered it.
    wallets.request();
    return {
      catalog_version: catalog.catalog_version,
      settle_ms: catalog.settle_ms,
      checked: catalog.markers.length,
      detected: readMarkers(env, catalog),
      wallets: wallets.found()
    };
  } finally {
    wallets.stop();
  }
}

export function readMarkers(env, catalog = EXTENSION_MARKER_CATALOG) {
  const hits = [];
  for (const marker of catalog.markers) {
    const matched = marker.names.find((name) => markerPresent(env, marker, name));
    if (!matched) continue;
    hits.push({
      product_id: marker.product_id,
      name: marker.display_name,
      category: marker.category,
      method: marker.method,
      marker: matched
    });
  }
  return hits;
}

function markerPresent(env, marker, name) {
  const doc = env?.document;
  if (marker.method === "html_attribute") return doc?.documentElement?.hasAttribute?.(name) === true;
  if (marker.method === "body_attribute") return doc?.body?.hasAttribute?.(name) === true;
  if (marker.method === "element_id") return Boolean(doc?.getElementById?.(name));
  // An own-property test never runs the extension's getter.
  if (marker.method === "global") return Object.hasOwn(env, name);
  throw new Error(`Unknown extension marker method: ${marker.method}`);
}

// Content scripts can run as late as the load event. The wait counts from navigation, so a page
// that is already old enough does not wait at all.
function waitForPageAge(env, settleMs) {
  const age = env?.performance?.now?.();
  if (!Number.isFinite(age) || age >= settleMs) return Promise.resolve();
  return new Promise((resolve) => { env.setTimeout(resolve, settleMs - age); });
}

function listenForWallets(env) {
  const found = new Map();
  if (typeof env?.addEventListener !== "function" || typeof env.dispatchEvent !== "function") {
    return { request() {}, found: () => [], stop() {} };
  }
  const onAnnounce = (event) => {
    const wallet = walletFromAnnouncement(event);
    if (wallet && !found.has(wallet.rdns) && found.size < MAX_WALLETS) found.set(wallet.rdns, wallet);
  };
  const request = () => env.dispatchEvent(new env.Event(REQUEST_EVENT));
  env.addEventListener(ANNOUNCE_EVENT, onAnnounce);
  request();
  return {
    request,
    found: () => [...found.values()],
    stop: () => env.removeEventListener(ANNOUNCE_EVENT, onAnnounce)
  };
}

// Reads the self-reported name and reverse-DNS id only, never the provider object.
// An announcement that does not follow the standard is not a wallet and is ignored.
export function walletFromAnnouncement(event) {
  const info = event?.detail?.info;
  if (typeof info?.name !== "string" || typeof info.rdns !== "string") return null;
  const name = info.name.replace(/\p{C}/gu, "").trim().slice(0, MAX_NAME_LENGTH).trim();
  if (!name || !RDNS_PATTERN.test(info.rdns)) return null;
  return { name, rdns: info.rdns.toLowerCase() };
}
