import { isCollectionOn, setCollection } from "./collection.js";

// The footer checkbox. On by default; unchecking it also removes the copy of this page's run already posted.
export function setupCollectionToggle() {
  const toggle = document.getElementById("collectToggle");
  const note = document.getElementById("collectNote");
  if (!toggle) return;
  toggle.checked = isCollectionOn();
  let latestChange = 0;
  const describe = (removed) => {
    if (!note) return;
    if (toggle.checked) {
      note.textContent = "";
      return;
    }
    let text = "Report collection is off for future runs in this browser.";
    if (removed === true) {
      text += " This run is out of the catalog. A redacted copy already in storage may stay until its 90 days end, and the run may remain in anonymous daily totals, including extension counts.";
    } else if (removed === false) {
      text += " We could not confirm removal of this run from the catalog.";
    }
    note.textContent = text;
  };
  describe();
  toggle.addEventListener("change", async () => {
    const change = ++latestChange;
    const removal = setCollection(toggle.checked);
    describe();
    const removed = await removal;
    if (change === latestChange) describe(removed);
  });
}

// The total number of reports collected, from the aggregate counter. Hidden until storage is on.
export async function showCollectedTotal() {
  const el = document.getElementById("collectTotal");
  if (!el) return;
  try {
    const response = await fetch("/api/stats");
    const stats = await response.json();
    if (!stats.enabled) return;
    el.textContent = `Reports collected so far: ${Number(stats.total_collected).toLocaleString("en-US")} (a sample of visitors, not the whole web).`;
    el.hidden = false;
  } catch (_) {
    // The figure is optional.
  }
}
