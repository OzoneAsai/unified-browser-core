import assert from "node:assert/strict";
import { decideAutomaticHostRecovery, resolveStartupContinuityIntent } from "../src/core/automatic-host-recovery-policy";

const now = 1_000_000_000_000;
const leaf = (id: string, url: string) => ({
  type: "leaf", id: "host-" + id,
  state: { type: "unified-browser-core-view",
    state: { lifecycleId: id, url, containerId: "default", pinned: false, manualRetention: "default" } },
});
const markdown = (file: string) => ({
  type: "leaf", id: file,
  state: { type: "markdown", state: { file, mode: "source" } },
});
const layout = (ids: string[], documents: string[] = []) => ({
  main: { type: "split", children: [{
    type: "tabs", currentTab: 0,
    children: [...ids.map((id) => leaf(id, "https://example.test/" + id)),
      ...documents.map(markdown)],
  }] },
  left: { type: "split", children: [] },
  right: { type: "split", children: [] },
  floating: [],
});
const checkpoint = (ids: string[]) => ({
  capturedAt: now - 12_000,
  leaves: ids.map((id) => ({
    sourceLifecycleId: id,
    url: "https://example.test/" + id,
    containerId: "default", pinned: false, manualRetention: "default" as const,
  })),
});
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
function decision(options: {
  candidate?: ReturnType<typeof layout>;
  stored?: ReturnType<typeof layout>;
  live?: ReturnType<typeof layout>;
  createdAt?: number;
  hostModified?: number | null;
  mode?: string;
  checkpointIDs?: string[];
} = {}) {
  const candidate = options.candidate ?? layout(["a", "b", "c"], ["Work.md"]);
  const disk = options.stored ?? layout(["a", "b"], ["Work.md"]);
  return decideAutomaticHostRecovery({
    candidateLayout: candidate,
    candidateCheckpoint: checkpoint(options.checkpointIDs ?? ["a", "b", "c"]),
    persistedBrowserCheckpoint: checkpoint(["a", "b", "c"]),
    candidateCreatedAt: options.createdAt ?? now - 4_000,
    diskLayout: disk,
    diskModifiedAt: options.hostModified === undefined ? now - 12_000 : options.hostModified,
    currentLayout: options.live ?? clone(disk),
    now,
    startupMode: options.mode ?? "restore",
  });
}
assert.deepEqual(decision(), {
  restore: true, reason: "newer-coherent-snapshot", missingViews: 1,
});
assert.deepEqual(resolveStartupContinuityIntent({
  startupBehavior: "restore", homeStartupMode: "normal",
}), { automaticHostRestore: true, automaticMissingTabs: true });
assert.deepEqual(resolveStartupContinuityIntent({
  startupBehavior: "restore", homeStartupMode: "focus-or-open",
}), { automaticHostRestore: false, automaticMissingTabs: true });
assert.deepEqual(resolveStartupContinuityIntent({
  startupBehavior: "restore", homeStartupMode: "home-only",
}), { automaticHostRestore: false, automaticMissingTabs: false });
assert.deepEqual(resolveStartupContinuityIntent({
  startupBehavior: "home", homeStartupMode: "normal",
}), { automaticHostRestore: false, automaticMissingTabs: false });
assert.equal(decision({ hostModified: now - 1_000 }).restore, false,
  "A newer host layout may contain intentional user tab closures");
assert.equal(decision({ hostModified: null }).restore, false);
assert.equal(decision({ mode: "home-only" }).restore, false);
assert.equal(decision({ candidate: layout(["a", "b"]) }).restore, false);
assert.equal(decision({ candidate: layout(["a", "b", "c"]),
  stored: layout(["a", "b", "other"]) }).restore, false,
  "A newly opened tab is evidence of newer intentional work");
const changedHost = layout(["a", "b"]);
changedHost.main.children[0]!.children[0]!.state.state.url = "https://newer.example";
assert.equal(decision({ stored: changedHost }).restore, false);
assert.equal(decision({ createdAt: now - 95 * 24 * 60 * 60_000 }).restore, false);
assert.equal(decision({ candidate: layout(["a", "b", "c"]), checkpointIDs: ["a", "b"] }).restore, false);
const newerBrowserState = checkpoint(["a", "b", "c"]);
newerBrowserState.leaves[0]!.url = "https://newer-user-work.example/";
assert.equal(decideAutomaticHostRecovery({
  candidateLayout: layout(["a", "b", "c"], ["Work.md"]),
  candidateCheckpoint: checkpoint(["a", "b", "c"]),
  persistedBrowserCheckpoint: newerBrowserState,
  candidateCreatedAt: now - 4_000,
  diskLayout: layout(["a", "b"], ["Work.md"]),
  diskModifiedAt: now - 12_000,
  currentLayout: layout(["a", "b"], ["Work.md"]),
  now, startupMode: "restore",
}).reason, "checkpoint-newer-or-divergent",
  "The automatic layout may not replace more recent browser navigation");

const popup = layout(["a", "b", "c"]);
(popup.floating as unknown[]).push({ type: "window", x: -1600, children: [
  { type: "tabs", currentTab: 0, children: [markdown("Popout.md")] },
] });
assert.equal(decision({ candidate: popup }).restore, false,
  "Pop-out layout behavior needs host-version-specific testing");

// Mutation matrix: an intentionally changed host or a newer host revision
// is always higher priority than an older automatic archive.
for (let seed = 1; seed <= 8; seed++) {
  let rng = seed >>> 0;
  const rand = () => (rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0);
  for (let index = 0; index < 120; index++) {
    const count = 2 + rand() % 24;
    const ids = Array.from({ length: count }, (_, i) => "tab-" + i);
    const full = layout(ids);
    const removed = rand() % count;
    const disk = layout(ids.filter((_, i) => i !== removed));
    const isNewerHost = rand() % 2 === 0;
    const result = decideAutomaticHostRecovery({
      candidateLayout: full,
      candidateCheckpoint: checkpoint(ids),
      persistedBrowserCheckpoint: checkpoint(ids),
      candidateCreatedAt: now - 4_000,
      diskLayout: disk,
      diskModifiedAt: now - (isNewerHost ? 1_000 : 12_000),
      currentLayout: clone(disk),
      now, startupMode: "restore",
    });
    assert.equal(result.restore, !isNewerHost,
      "Only provably stale, strictly older host layout can be replayed");
  }
}
console.log("Automatic recovery policy: deliberate closures, stale host and 8-seed proofs passed");
