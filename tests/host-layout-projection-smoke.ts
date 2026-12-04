import assert from "node:assert/strict";
import {
  projectHostWorkspace, compareHostWorkspaces, assessHostBrowserPair,
} from "../src/core/host-layout-projection";

function browser(id: string, url: string) {
  return { type: "leaf", id: "host-" + id,
    state: { type: "unified-browser-core-view", title: "Transient",
      state: { lifecycleId: id, url, containerId: "default",
        transientHistory: [{ kind: "web", url }], transientIndex: 0 } } };
}
function markdown(id: string, path: string) {
  return { type: "leaf", id,
    state: { type: "markdown", title: "Dynamic title",
      state: { file: path, mode: "source" } } };
}
function layout(): Record<string, unknown> {
  return {
    active: "host-a",
    main: { type: "split", direction: "vertical",
      children: [{ type: "tabs", currentTab: 0, children: [
        browser("a", "https://example.test/a"),
        browser("b", "https://example.test/b"),
      ] }] },
    left: { type: "split", width: 250, children: [
      { type: "tabs", currentTab: 0, children: [
        { type: "leaf", id: "search-leaf",
          state: { type: "search", title: "Dynamic",
            state: { query: "engineering", sortOrder: "byScore" } } },
      ] },
    ] },
    right: { type: "split", width: 350, children: [
      { type: "tabs", currentTab: 0, children: [markdown("markdown-id", "Diary/Research.md")] },
    ] },
    floating: [{ type: "window", x: -1600, y: 80, width: 1200, height: 900,
      children: [{ type: "tabs", currentTab: 0,
        children: [browser("c", "https://example.test/c")] }],
    }],
  };
}
const before = layout();
const baseline = projectHostWorkspace(before);
const checkpoint = {
  capturedAt: 100,
  leaves: ["a", "b", "c"].map((id) => ({
    sourceLifecycleId: id,
    url: "https://example.test/" + id,
    containerId: "default",
    pinned: false,
    manualRetention: "default" as const,
    transientHistory: [{ kind: "web" as const, url: "https://example.test/" + id }],
    transientIndex: 0,
  })),
};
const coherent = assessHostBrowserPair(before, checkpoint);
assert.deepEqual({
  host: coherent.hostBrowserLeaves, checkpoint: coherent.checkpointLeaves,
  missing: coherent.missingInHost, divergent: coherent.divergent,
  notRecorded: coherent.unrepresentedHost,
}, { host: 3, checkpoint: 3, missing: 0, divergent: 0, notRecorded: 0 });

const staleBrowserCheckpoint = JSON.parse(JSON.stringify(checkpoint));
staleBrowserCheckpoint.leaves[0].url = "https://older.example";
assert.equal(assessHostBrowserPair(before, staleBrowserCheckpoint).divergent, 1);
assert.equal(assessHostBrowserPair(before, staleBrowserCheckpoint).missingInHost, 0);
const partialHost = JSON.parse(JSON.stringify(before));
partialHost.main.children[0].children.splice(1, 1);
assert.equal(assessHostBrowserPair(partialHost, checkpoint).missingInHost, 1);
const extraHost = JSON.parse(JSON.stringify(before));
extraHost.main.children[0].children.push(browser("new", "https://example.test/new"));
assert.equal(assessHostBrowserPair(extraHost, checkpoint).unrepresentedHost, 1);

assert.equal(baseline.leafCount, 5);
assert.equal(baseline.browserLeafCount, 3);
assert.equal(baseline.floatingLeafCount, 1);
assert.equal(baseline.windowContainerCount, 1);
assert.deepEqual(baseline.byRegion, { main: 2, left: 1, right: 1, floating: 1 });
assert.equal(baseline.activePosition, "main:.0.0");
assert.ok(!JSON.stringify(baseline).includes("example.test"), "Diagnostic model must not contain plain URLs");
assert.ok(!JSON.stringify(baseline).includes("Research.md"), "Diagnostic model must not contain note paths");

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
function compare(change: (value: Record<string, any>) => void) {
  const candidate = clone(before) as Record<string, any>;
  change(candidate);
  return compareHostWorkspaces(baseline, projectHostWorkspace(candidate));
}
assert.equal(compare(() => {}).structureChanged, false);
const changedRibbon = compare((l) => { l["left-ribbon"] = { hidden: true }; });
assert.equal(changedRibbon.structureChanged, true,
  "A ribbon visibility change is part of the complete Obsidian workspace");
assert.equal(compare((l) => {
  l.left.children[0].children[0].state.state = {
    sortOrder: "byScore",
    query: "engineering",
  };
}).structureChanged, false,
  "Reordering JSON object keys must not create a false workspace change");
assert.equal(compare((l) => {
  l.main.children[0].children[0].state.title = "A completely different title";
}).structureChanged, false, "Volatile titles are not a workspace change");
const movedWindow = compare((l) => { l.floating[0].x = -2200; });
assert.equal(movedWindow.structureChanged, true);
assert.equal(movedWindow.missingLeaves, 0);
assert.equal(movedWindow.popupLeafCountChanged, false);
const vanishedPopout = compare((l) => {
  l.main.children[0].children.push(l.floating[0].children[0].children[0]);
  l.floating = [];
});
assert.equal(vanishedPopout.movedLeaves, 1,
  "The browser must be recognized as relocated rather than a missing URL");
assert.equal(vanishedPopout.popupLeafCountChanged, true);
assert.equal(vanishedPopout.windowContainerCountChanged, true);
assert.equal(vanishedPopout.missingBrowserLeaves, 0);
const missingForeign = compare((l) => { l.right.children = []; });
assert.equal(missingForeign.missingForeignLeaves, 1);
assert.equal(missingForeign.missingBrowserLeaves, 0);
const missingBrowser = compare((l) => { l.main.children[0].children.splice(1, 1); });
assert.equal(missingBrowser.missingBrowserLeaves, 1);
const changedURL = compare((l) => {
  l.main.children[0].children[0].state.state.url = "https://example.test/newer";
});
assert.equal(changedURL.missingBrowserLeaves, 0);
assert.equal(changedURL.changedBrowserLeaves, 1);
const changedSearch = compare((l) => {
  l.left.children[0].children[0].state.state.query = "mathematics";
});
assert.equal(changedSearch.changedForeignLeaves, 1);
const activeChanged = compare((l) => { l.active = "host-b"; });
assert.equal(activeChanged.activePositionChanged, true);
const popoutTabChanged = compare((l) => {
  l.floating[0].children[0].children[0].state.state.url = "https://example.test/new";
});
assert.equal(popoutTabChanged.changedBrowserLeaves, 1);

const ambiguous = compare((l) => {
  const duplicate = clone(l.right.children[0].children[0]);
  duplicate.id = "another-id";
  l.right.children[0].children.push(duplicate);
});
assert.equal(ambiguous.ambiguousIdentities, 1,
  "Two identical files must not become a confident unique mapping");
assert.equal(ambiguous.missingForeignLeaves, 0);
assert.equal(ambiguous.newLeaves, 0);

// Eight fixed seeds stress geometry, missing views, current-tab selection,
// navigation and third-party views, without mutating the host workspace.
for (let seed = 1; seed <= 8; seed++) {
  let state = seed >>> 0;
  const rand = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  for (let iteration = 0; iteration < 100; iteration++) {
    const index = rand() % 8;
    const diff = compare((l) => {
      if (index === 0) l.main.children[0].children[0].state.state.url += "#change";
      else if (index === 1) l.left.children[0].children[0].state.state.query += " changed";
      else if (index === 2) l.floating[0].x = -(rand() % 2000) - 1;
      else if (index === 3) l.right.children = [];
      else if (index === 4) l.floating = [];
      else if (index === 5) l.active = "host-b";
      else if (index === 6) l.main.children[0].currentTab = 1;
      else l.main.children[0].children[0].state.title = "title-" + rand();
    });
    assert.equal(diff.structureChanged, index !== 7,
      "Title-only changes must not affect the semantic layout fingerprint");
    assert.ok(diff.missingLeaves >= 0 && diff.newLeaves >= 0);
  }
}
console.log("Host layout projection, popout geometry, non-browser state and 8-seed tests passed");
