import assert from "node:assert/strict";
import { decideStartupBrowserRecovery } from "../src/core/startup-browser-recovery-policy";

const checkpoint = (capturedAt: number, urls = ["a", "b", "c"]) => ({
  capturedAt,
  leaves: urls.map((id) => ({
    sourceLifecycleId: id, url: "https://example.test/" + id,
    containerId: "default", pinned: false,
    manualRetention: "default" as const,
  })),
});
const cp = checkpoint(100_000);
const fixed = {
  startupMode: "restore",
  checkpoint: cp,
};
assert.equal(decideStartupBrowserRecovery({
  ...fixed, hostSavedAt: 101_500,
}).allowMissingTabRecovery, false,
  "A later disk layout can reflect intentional tab closures");
assert.equal(decideStartupBrowserRecovery({
  ...fixed, hostSavedAt: 90_000,
}).reason, "newer-checkpoint");
assert.equal(decideStartupBrowserRecovery({
  ...fixed, hostSavedAt: 99_600,
}).allowMissingTabRecovery, false,
  "Ambiguous save order must not resurrect intentionally closed tabs");
assert.equal(decideStartupBrowserRecovery({
  ...fixed, hostSavedAt: 101_500,
  mostRecentAutomatic: {
    archivedAt: 110_000, checkpoint: checkpoint(99_000), coherent: true,
  },
}).reason, "newer-automatic-generation");
assert.equal(decideStartupBrowserRecovery({
  ...fixed, hostSavedAt: 101_500,
  mostRecentAutomatic: {
    archivedAt: 110_000, checkpoint: checkpoint(99_000, ["a", "other"]), coherent: true,
  },
}).allowMissingTabRecovery, false,
  "Unrelated automatic generations cannot restore an old UBC checkpoint");
assert.equal(decideStartupBrowserRecovery({
  ...fixed, hostSavedAt: 101_500,
  mostRecentAutomatic: {
    archivedAt: 110_000, checkpoint: checkpoint(99_000), coherent: false,
  },
}).allowMissingTabRecovery, false);
assert.equal(decideStartupBrowserRecovery({
  ...fixed, hostSavedAt: null,
}).allowMissingTabRecovery, false);
assert.equal(decideStartupBrowserRecovery({
  ...fixed, hostSavedAt: 101_500, hostLayoutAlreadyReplayed: true,
}).reason, "replayed-coherent-layout");
assert.equal(decideStartupBrowserRecovery({
  ...fixed, hostSavedAt: 90_000, startupMode: "home",
}).allowMissingTabRecovery, false);
assert.equal(decideStartupBrowserRecovery({
  ...fixed, hostSavedAt: 90_000, checkpoint: checkpoint(100_000, []),
}).allowMissingTabRecovery, false,
  "A deliberately saved empty session is a first-class state, not data loss");

// Eight-seed deterministic transition model: persisted user closures win
// over stale checkpoints; when a coherent newer auto-generation is present,
// its epoch can prove the host's disk layout is older.
for (let seed = 1; seed <= 8; seed++) {
  let rng = seed >>> 0;
  const rand = () => rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
  for (let i = 0; i < 160; i++) {
    const host = 90_000 + rand() % 30_000;
    const automaticAt = 110_000 + rand() % 10_000;
    const autoMatches = rand() % 2 === 0;
    const coherent = rand() % 2 === 0;
    const candidate = checkpoint(100_000, autoMatches ? ["a", "b", "c"] : ["a", "z"]);
    const result = decideStartupBrowserRecovery({
      ...fixed,
      hostSavedAt: host,
      mostRecentAutomatic: { archivedAt: automaticAt, checkpoint: candidate, coherent },
    });
    const expected = host < 99_000
      || (autoMatches && coherent && automaticAt > host + 3_000);
    assert.equal(result.allowMissingTabRecovery, expected,
      "Automatic restoration must require provable newer state");
  }
}
console.log("Startup browser auto-recovery: closed-tab intent, chronology and 8-seed tests passed");
