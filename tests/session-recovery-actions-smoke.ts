import assert from "node:assert/strict";
import type { BrowserSessionCheckpoint } from "../src/core/model";
import type { LiveSessionRepresentation } from "../src/core/session-restore";
import { recoverMissingSessionTabs } from "../src/core/session-recovery-actions";

const checkpoint: BrowserSessionCheckpoint = {
  capturedAt: 100,
  leaves: ["a", "b", "c"].map((id) => ({
    sourceLifecycleId: id,
    url: "https://example.com/" + id,
    containerId: "default",
    pinned: false,
    manualRetention: "default" as const,
  })),
};
const live = (id: string): LiveSessionRepresentation => ({
  lifecycleId: id,
  state: { url: "https://example.com/" + id, containerId: "default" },
});

const events: string[] = [];
const represented = [live("b")];
const finished = await recoverMissingSessionTabs({
  checkpoint,
  observe: () => represented,
  backup: async () => { events.push("backup"); },
  open: async (leaf) => {
    events.push("open-" + leaf.sourceLifecycleId);
    represented.push(live(leaf.sourceLifecycleId));
  },
});
assert.deepEqual(events, ["backup", "open-a", "open-c"],
  "The backup must be completed before any missing tab is reopened");
assert.deepEqual(finished, { requested: 2, restored: 2, skipped: 0, failed: 0, interrupted: false });
const again = await recoverMissingSessionTabs({
  checkpoint, observe: () => represented,
  backup: async () => { throw Error("Must never back up when nothing is missing"); },
  open: async () => { throw Error("Must never re-open a represented source"); },
});
assert.equal(again.restored, 0);
assert.equal(again.requested, 0);

let openedAfterBackupFailure = 0;
await assert.rejects(recoverMissingSessionTabs({
  checkpoint, observe: () => [],
  backup: async () => { throw Error("Storage unavailable"); },
  open: async () => { openedAfterBackupFailure++; },
}), /Storage unavailable/);
assert.equal(openedAfterBackupFailure, 0, "No mutation without successful backup");

const changing = [live("b")];
const opened: string[] = [];
const concurrentUser = await recoverMissingSessionTabs({
  checkpoint,
  observe: () => changing,
  backup: async () => {},
  open: async (leaf) => {
    opened.push(leaf.sourceLifecycleId);
    changing.push(live(leaf.sourceLifecycleId));
    if (leaf.sourceLifecycleId === "a") changing.push(live("c"));
  },
});
assert.deepEqual(opened, ["a"], "Another actor opening a tab must win over stale recovery intent");
assert.deepEqual(concurrentUser, {
  requested: 2, restored: 1, skipped: 1, failed: 0, interrupted: false,
});

let backupOnConflict = 0;
const conflicting = await recoverMissingSessionTabs({
  checkpoint,
  observe: () => [
    live("a"),
    { lifecycleId: "b", state: { url: "https://newer.example/", containerId: "default" } },
    live("c"),
  ],
  backup: async () => { backupOnConflict++; },
  open: async () => { throw Error("Should not overwrite a divergent live tab"); },
});
assert.equal(conflicting.requested, 0);
assert.equal(backupOnConflict, 0);

const errorSequence: string[] = [];
const fails = await recoverMissingSessionTabs({
  checkpoint,
  observe: () => [live("b")],
  backup: async () => { errorSequence.push("backup"); },
  open: async (leaf) => {
    errorSequence.push(leaf.sourceLifecycleId);
    if (leaf.sourceLifecycleId === "a") throw Error("Guest unavailable");
  },
});
assert.equal(fails.failed, 1);
assert.equal(fails.restored, 1);
assert.deepEqual(errorSequence, ["backup", "a", "c"]);

let stopped = false;
const interrupted = await recoverMissingSessionTabs({
  checkpoint,
  observe: () => [live("b")],
  backup: async () => {},
  open: async () => { stopped = true; },
  shouldStop: () => stopped,
});
assert.equal(interrupted.interrupted, true);
assert.equal(interrupted.restored, 1);

const unidentified = await recoverMissingSessionTabs({
  checkpoint,
  observe: () => [{ lifecycleId: "" }],
  backup: async () => { throw Error("Uncertain host state is not a reason to create tabs"); },
  open: async () => { throw Error("Uncertain host state is not a reason to create tabs"); },
});
assert.equal(unidentified.requested, 0);

// Model-check deterministic interleavings. A tab that the host has (even
// with a divergent URL) must never be opened twice.
for (let seed = 1; seed <= 8; seed++) {
  let rng = seed;
  const next = () => (rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0);
  const large: BrowserSessionCheckpoint = {
    capturedAt: 10,
    leaves: Array.from({ length: 50 }, (_, i) => ({
      sourceLifecycleId: "s" + i, url: "https://example.com/" + i,
      containerId: "default", pinned: false, manualRetention: "default",
    })),
  };
  for (let run = 0; run < 20; run++) {
    const host: LiveSessionRepresentation[] = large.leaves
      .filter(() => next() % 4 === 0)
      .map((leaf) => ({ lifecycleId: leaf.sourceLifecycleId, state: {
        url: leaf.url, containerId: leaf.containerId,
      } }));
    const originalHost = new Set(host.map((item) => item.lifecycleId));
    const openedIds: string[] = [];
    const result = await recoverMissingSessionTabs({
      checkpoint: large,
      observe: () => host,
      backup: async () => {},
      open: async (leaf) => {
        assert.ok(!originalHost.has(leaf.sourceLifecycleId), "Never overwrite an existing source");
        assert.ok(!openedIds.includes(leaf.sourceLifecycleId), "Never open the same source twice");
        openedIds.push(leaf.sourceLifecycleId);
        host.push({ lifecycleId: leaf.sourceLifecycleId, state: {
          url: leaf.url, containerId: leaf.containerId,
        } });
      },
    });
    assert.equal(result.failed, 0);
    assert.equal(host.length, large.leaves.length);
    assert.equal(result.restored + originalHost.size, large.leaves.length);
  }
}
console.log("Manual recovery transaction safety, concurrency and 8-seed model tests passed");
