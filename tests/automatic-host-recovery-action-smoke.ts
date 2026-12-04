import assert from "node:assert/strict";
import { applyProvenAutomaticHostRecovery } from "../src/core/automatic-host-recovery-action";

const now = 2_000_000_000_000;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const browser = (id: string) => ({
  type: "leaf", id: "host-" + id,
  state: { type: "unified-browser-core-view", state: {
    lifecycleId: id, url: "https://example.test/" + id,
    containerId: "default", pinned: false, manualRetention: "default",
  } },
});
const makeLayout = (ids: string[]) => ({
  active: "host-a",
  main: { type: "split", children: [{
    type: "tabs", currentTab: 0, children: ids.map(browser),
  }] },
  left: { type: "split", children: [] },
  right: { type: "split", children: [] },
  floating: [],
});
const full = makeLayout(["a", "b", "c"]);
const older = makeLayout(["a", "b"]);
const checkpoint = {
  capturedAt: now - 8_000,
  leaves: ["a", "b", "c"].map((id) => ({
    sourceLifecycleId: id,
    url: "https://example.test/" + id, containerId: "default",
    pinned: false, manualRetention: "default" as const,
  })),
};

function scenario(options: {
  hostSavedAt?: number;
  failApply?: boolean;
  failRollback?: boolean;
  mutateWhileSaving?: boolean;
  failBackup?: boolean;
  shutdown?: boolean;
} = {}) {
  let state = clone(older) as ReturnType<typeof makeLayout>;
  const events: string[] = [];
  let applications = 0;
  const run = () => applyProvenAutomaticHostRecovery({
    candidateLayout: clone(full), candidateCheckpoint: checkpoint,
    persistedBrowserCheckpoint: checkpoint,
    candidateCreatedAt: now - 4_000,
    diskLayout: clone(older),
    diskModifiedAt: options.hostSavedAt ?? now - 12_000,
    now, startupMode: "restore",
    readCurrentLayout: () => clone(state),
    archiveCurrentLayout: async () => {
      events.push("archive");
      if (options.failBackup) throw Error("Disk unavailable");
      if (options.mutateWhileSaving) {
        state.main.children[0]!.children.push(browser("newer"));
      }
    },
    applyLayout: async (layout) => {
      applications++;
      events.push("apply-" + applications);
      state = clone(layout) as ReturnType<typeof makeLayout>;
      if (applications === 1 && options.failApply) throw Error("Host rejected layout");
      if (applications === 1 && options.failRollback) {
        state.main.children[0]!.children.push(browser("damaged"));
      }
      if (applications === 2 && options.failRollback) throw Error("Rollback failed");
    },
    shouldStop: () => Boolean(options.shutdown),
  });
  return { run, events, getState: () => state };
}

const normal = scenario();
assert.deepEqual(await normal.run(), { status: "restored", missingViews: 1 });
assert.deepEqual(normal.events, ["archive", "apply-1"]);
assert.equal(normal.getState().main.children[0]!.children.length, 3);

const noRestore = scenario({ hostSavedAt: now - 1_000 });
const skipped = await noRestore.run();
assert.equal(skipped.status, "skipped");
assert.deepEqual(noRestore.events, [], "Newer host is trusted without any backup or question");

const changedDuringBackup = scenario({ mutateWhileSaving: true });
assert.deepEqual((await changedDuringBackup.run()).status, "skipped");
assert.deepEqual(changedDuringBackup.events, ["archive"]);

const unavailableBackup = scenario({ failBackup: true });
await assert.rejects(unavailableBackup.run(), /Disk unavailable/);
assert.deepEqual(unavailableBackup.events, ["archive"], "No mutation if backup failed");

const applyFailure = scenario({ failApply: true });
assert.equal((await applyFailure.run()).status, "rolled-back");
assert.deepEqual(applyFailure.events, ["archive", "apply-1", "apply-2"]);
assert.equal(applyFailure.getState().main.children[0]!.children.length, 2);

const rollbackFailure = scenario({ failRollback: true, failApply: true });
assert.equal((await rollbackFailure.run()).status, "rollback-failed");
assert.deepEqual(rollbackFailure.events, ["archive", "apply-1", "apply-2"]);

const shutdown = scenario({ shutdown: true });
assert.equal((await shutdown.run()).status, "skipped");
assert.deepEqual(shutdown.events, []);

// Eight-seed state transition search across intact/newer/recoverable states.
for (let seed = 1; seed <= 8; seed++) {
  let rng = seed >>> 0;
  const rand = () => rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
  for (let i = 0; i < 100; i++) {
    const modifiedAt = rand() % 2 ? now - 12_000 : now - 1_000;
    const trial = scenario({ hostSavedAt: modifiedAt });
    const outcome = await trial.run();
    assert.equal(outcome.status, modifiedAt === now - 12_000 ? "restored" : "skipped");
    assert.equal(trial.events[0], modifiedAt === now - 12_000 ? "archive" : undefined);
  }
}
console.log("Automatic full-host recovery: no prompts, rollback, backup-first and 8-seed transitions passed");
