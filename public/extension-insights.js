// Plain-language lines for extension discovery. Display only: nothing here changes the score.
// A miss is inconclusive, not proof that an extension is absent.

const CATEGORY_TEXT = [
  ["password_manager", "A password manager is present, which is typical of real users."],
  ["writing_assistant", "A writing assistant is present, which is typical of real users and is not a bot signal."],
  ["translator", "A translator extension is present, which is common for real users and is not a bot signal."],
  ["developer", "A developer extension is present. That is informational and is not scored."],
  ["wallet", "A wallet extension is present. That is informational and is not scored."],
  ["appearance", "An appearance extension is present. That is informational and is not scored."],
  ["browser_agent", "A browser agent's extension is installed. Installed does not mean it is driving, so this is not scored."]
];

const INSIGHT_ORDER = [
  "count",
  "password_manager",
  "writing_assistant",
  "translator",
  "content_blocker",
  "developer",
  "wallet",
  "appearance",
  "browser_agent",
  "no_named_detections",
  "safari_unsupported",
  "firefox_unsupported",
  "id_free_pass",
  "page_markers",
  "partial_probe"
];

export function extensionMethodLabel(method) {
  if (method === "both") return "ID probes and side effects";
  if (method === "id_probe") return "ID probes";
  if (method === "id_free") return "Side effects only";
  if (method === "none") return "No extension probes";
  return "Extension probe";
}

// Every named extension once, whichever way it was seen: a file that loaded, a page marker, or a
// wallet that announced itself. via is the strongest evidence for that name.
export function namedExtensions(extensions) {
  const source = extensions && typeof extensions === "object" && !Array.isArray(extensions) ? extensions : {};
  const files = Array.isArray(source.detected)
    ? source.detected
    : (Array.isArray(source.results) ? source.results : []).filter((row) => row?.detected);
  const markers = Array.isArray(source.markers?.detected) ? source.markers.detected : [];
  const wallets = Array.isArray(source.markers?.wallets) ? source.markers.wallets : [];
  const named = new Map();
  const add = (row, via) => {
    const key = String(row?.name || "").toLowerCase();
    if (key && !named.has(key)) named.set(key, { ...row, via });
  };
  for (const row of files) add(row, "file");
  for (const row of markers) add(row, "marker");
  for (const row of wallets) add({ ...row, category: "wallet" }, "announcement");
  return [...named.values()];
}

export function buildExtensionInsights(extensions) {
  const source = extensions && typeof extensions === "object" && !Array.isArray(extensions) ? extensions : {};
  const lines = new Map();
  const found = namedFound(source);
  const markersChecked = wholeNumber(source.markers?.checked);
  const checked = resourcesChecked(source);
  const skipped = wholeNumber(source.budgetSkipped);
  lines.set("count", {
    id: "count",
    text: countSentence(found, checked, skipped, markersChecked)
  });

  const categories = presentCategories(source);
  for (const [id, text] of CATEGORY_TEXT) {
    if (categories.has(id)) lines.set(id, { id, text });
  }
  if (source.idFree?.contentBlocker?.active === true) {
    lines.set("content_blocker", {
      id: "content_blocker",
      text: "A content blocker is hiding bait elements."
    });
  } else if (categories.has("content_blocker")) {
    lines.set("content_blocker", {
      id: "content_blocker",
      text: "A content blocker is present, which is common for real users."
    });
  }

  if (idProbesRan(source) && found === 0 && checked > 0) {
    lines.set("no_named_detections", {
      id: "no_named_detections",
      text: "No named extensions were detected. That is common in automation profiles and in a fresh or privacy-hardened browser, and it is not proof of automation."
    });
  }
  if (source.browserFamily === "safari" && source.idProbing === "unsupported") {
    lines.set("safari_unsupported", {
      id: "safari_unsupported",
      text: "Safari cannot be ID-probed. This browser uses per-launch or per-install UUIDs on safari-web-extension URLs, so only visible side effects can be checked."
    });
  }
  if (source.browserFamily === "firefox" && source.idProbing === "unsupported") {
    lines.set("firefox_unsupported", {
      id: "firefox_unsupported",
      text: "Firefox cannot be ID-probed. This browser uses per-profile UUIDs on moz-extension URLs, so only visible side effects can be checked."
    });
  }
  if (source.method === "id_free" || source.method === "both") {
    lines.set("id_free_pass", {
      id: "id_free_pass",
      text: "The id-free pass looked for extension-scheme URLs and a content-blocker bait."
    });
  }
  if (markersChecked > 0) {
    lines.set("page_markers", {
      id: "page_markers",
      text: "The page-marker pass looked for marks that some extensions leave on every page, and asked wallets to announce themselves. It works in every browser. A script can leave the same mark, so a hit is a strong hint, not proof."
    });
  }
  lines.set("partial_probe", {
    id: "partial_probe",
    text: "This is a partial probe of a short public list, not a complete inventory. Misses are inconclusive: an extension may be disabled, use use_dynamic_url, have a drifted path, be blocked by a content security policy, or have timed out."
  });

  return INSIGHT_ORDER.filter((id) => lines.has(id)).map((id) => lines.get(id));
}

function countSentence(found, checked, skipped, markersChecked) {
  const named = found === 1 ? "1 named extension" : `${found} named extensions`;
  const resources = checked === 1 ? "1 resource" : `${checked} resources`;
  const markers = markersChecked > 0 ? ` and ${markersChecked} page ${markersChecked === 1 ? "marker" : "markers"}` : "";
  let text = `This run found ${named} from a short public list of well-known products, after checking ${resources}${markers}.`;
  if (skipped > 0) {
    text += " Some probes did not start because the time budget ran out, and those are inconclusive.";
  }
  return text;
}

function presentCategories(extensions) {
  const found = new Set();
  for (const row of Array.isArray(extensions.results) ? extensions.results : []) {
    if (row?.detected && row.category) found.add(row.category);
  }
  for (const row of Array.isArray(extensions.detected) ? extensions.detected : []) {
    if (row?.category) found.add(row.category);
  }
  for (const row of namedExtensions(extensions)) {
    if (row.category) found.add(row.category);
  }
  return found;
}

function namedFound(extensions) {
  const fromResults = Array.isArray(extensions.results)
    ? extensions.results.filter((row) => row?.detected).length
    : 0;
  const named = namedExtensions(extensions);
  const fromFiles = Math.max(wholeNumber(extensions.detectedCount), fromResults, named.filter((row) => row.via === "file").length);
  return fromFiles + named.filter((row) => row.via !== "file").length;
}

function resourcesChecked(extensions) {
  if (Number.isInteger(extensions.checked) && extensions.checked >= 0) return extensions.checked;
  return Array.isArray(extensions.results) ? extensions.results.length : 0;
}

function idProbesRan(extensions) {
  if (extensions.method === "id_probe" || extensions.method === "both") return true;
  if (extensions.method === "id_free" || extensions.method === "none") return false;
  return extensions.idProbing === "ran";
}

function wholeNumber(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : 0;
}
