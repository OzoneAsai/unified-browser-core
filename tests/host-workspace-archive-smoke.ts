import assert from "node:assert/strict";
import { mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserSessionCheckpoint } from "../src/core/model";
import { HostWorkspaceArchive } from "../src/persistence/host-workspace-archive";

const makeLayout = () => ({
  main: { type: "split", direction: "vertical", children: [
    { type: "tabs", currentTab: 0, children: [
      { type: "leaf", id: "host-a",
        state: { type: "unified-browser-core-view", title: "Changing title",
          state: { lifecycleId: "a", containerId: "default", url: "https://private.example/a" } } },
    ] },
  ] },
  left: { type: "split", width: 200, children: [
    { type: "leaf", id: "host-search",
      state: { type: "search", state: { query: "confidential research" } } },
  ] },
  right: { type: "split", width: 300, children: [] },
  floating: [{
    type: "window", x: -1600, y: 100, width: 1200, height: 900,
    children: [{ type: "tabs", currentTab: 0, children: [
      { type: "leaf", id: "doc",
        state: { type: "markdown", state: { file: "Private Notes/Work.md" } } },
    ] }],
  }],
});
const makeCheckpoint = (): BrowserSessionCheckpoint => ({
  capturedAt: 100,
  leaves: [{ sourceLifecycleId: "a", url: "https://private.example/a",
    containerId: "default", pinned: false, manualRetention: "default" }],
});
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const folder = await mkdtemp(join(tmpdir(), "ubc-host-archive-"));
try {
  const store = new HostWorkspaceArchive(folder);
  assert.deepEqual(await store.list(), []);
  const originalLayout = makeLayout();
  const originalCheckpoint = makeCheckpoint();
  const saved = await store.archive(originalLayout, originalCheckpoint, "startup");
  assert.equal(saved.created, true);
  assert.equal(saved.summary.leafCount, 3);
  assert.equal(saved.summary.browserLeafCount, 1);
  assert.equal(saved.summary.floatingLeafCount, 1);
  assert.equal(saved.summary.windowContainerCount, 1);
  assert.equal(saved.summary.status, "unreviewed");
  assert.ok(!JSON.stringify(saved.summary).includes("private.example"));
  assert.ok(!JSON.stringify(saved.summary).includes("Work.md"));

  const titleOnly = clone(originalLayout);
  titleOnly.main.children[0]!.children[0]!.state.title = "An updated title";
  const changedTimestamp = { ...originalCheckpoint, capturedAt: 99999 };
  const duplicated = await store.archive(titleOnly, changedTimestamp, "startup");
  assert.equal(duplicated.created, false, "Volatile title/timestamp changes must deduplicate");
  const selected = await store.load(saved.summary.id, "startup");
  assert.equal(selected?.checkpoint.leaves[0]?.url, "https://private.example/a");
  assert.equal((selected?.layout.floating as any[])[0]?.x, -1600);
  assert.equal(await store.load("../secret", "startup"), null);
  assert.equal(await store.load(saved.summary.id, "manual"), null);

  const moved = clone(originalLayout);
  moved.floating[0]!.x = -1800;
  const second = await store.archive(moved, originalCheckpoint, "startup");
  assert.equal(second.created, true);
  assert.equal((await store.list()).length, 2);
  assert.notEqual(saved.summary.id, second.summary.id);

  const concurrent = clone(originalLayout);
  concurrent.right.width = 500;
  const results = await Promise.allSettled(
    Array.from({ length: 32 }, () => store.archive(concurrent, originalCheckpoint, "manual")),
  );
  assert.equal(results.filter((r) => r.status === "rejected").length, 0,
    "Atomic publication should not expose partially written generations");
  assert.equal(results.filter((r) => r.status === "fulfilled" && r.value.created).length, 1,
    "Exactly one concurrent request may claim file creation");
  assert.equal((await store.list()).length, 3);

  const name = `workspace-startup-${saved.summary.id}.json`;
  const originalBytes = await readFile(join(folder, name));
  assert.equal(originalBytes[0], 123, "UTF-8 JSON must not have a BOM");
  assert.ok(!originalBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
  await writeFile(join(folder, name), originalBytes.subarray(0, originalBytes.length - 31));
  assert.equal(await store.load(saved.summary.id, "startup"), null,
    "Truncated snapshot cannot be used to restore any host views");
  assert.equal((await store.list()).length, 2);
  await assert.rejects(store.archive(originalLayout, originalCheckpoint, "startup"),
    /verification failed/, "A corrupt historical generation must not be overwritten");

  const oversized = join(folder, `workspace-manual-${"a".repeat(64)}.json`);
  const file = await open(oversized, "wx");
  await file.truncate(32 * 1024 * 1024 + 1);
  await file.close();
  assert.ok(!(await store.list()).some((p) => p.id === "a".repeat(64)));
  assert.ok((await readdir(folder)).some((f) => f.includes(second.summary.id)),
    "An older valid generation must survive a failed later archive");

  for (let seed = 1; seed <= 8; seed++) {
    let random = seed >>> 0;
    const next = () => random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    for (let iteration = 0; iteration < 40; iteration++) {
      const base = clone(originalLayout);
      const source = clone(originalCheckpoint);
      if (next() % 2 === 0) base.floating[0]!.x = -(next() % 3000);
      else source.leaves[0]!.url += "?v=" + next();
      const result = await store.archive(base, source, "manual");
      assert.equal(result.summary.status, "unreviewed");
    }
  }
  assert.ok((await store.list()).length > 4);

  // Sustained use creates many automatically captured layouts. Keep bounded
  // generations, never pruning startup/manual recovery points.
  const oldProtected = (await store.list())
    .filter((item) => item.reason !== "automatic")
    .map((item) => item.id).sort();
  const liveAutos = 92;
  for (let i = 0; i < liveAutos; i++) {
    const changing = clone(originalLayout);
    changing.right.width = 1000 + i;
    const result = await store.archive(changing, originalCheckpoint, "automatic");
    assert.equal(result.created, true);
  }
  const removed = await store.pruneAutomatic(12);
  assert.ok(removed >= 80, "Automatic generations must obey the retention cap");
  const remaining = await store.list();
  assert.ok(remaining.filter((item) => item.reason === "automatic").length <= 12);
  assert.deepEqual(remaining.filter((item) => item.reason !== "automatic")
    .map((item) => item.id).sort(), oldProtected,
    "Never remove manual or startup generations through auto-retention");
  assert.ok(remaining.every((item) => item.status === "unreviewed"),
    "Automatic retention must not invent user approval");

  console.log("Paired host workspace archive, immutable popouts, 32-way concurrency, bounded autosaves and seeded tests passed");
} finally {
  await rm(folder, { recursive: true, force: true });
}
