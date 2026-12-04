import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserSessionCheckpoint } from "../src/core/model";
import {
  semanticSessionFingerprint, SessionRecoveryArchive,
} from "../src/persistence/session-recovery-archive";

const folder = await mkdtemp(join(tmpdir(), "ubc-session-recovery-"));
try {
  const archive = new SessionRecoveryArchive(folder);
  assert.deepEqual(await archive.list(), [], "No files means no recovery snapshots");
  const checkpoint: BrowserSessionCheckpoint = {
    capturedAt: 100,
    leaves: [{
      sourceLifecycleId: "leaf-a",
      url: "https://private.example/a",
      containerId: "default",
      pinned: false,
      manualRetention: "default",
      transientHistory: [
        { kind: "web", url: "https://private.example/older", title: "Old title", webIndex: 0 },
        { kind: "web", url: "https://private.example/a", title: "Current title", webIndex: 1 },
      ],
      transientIndex: 1,
    }],
  };
  const before = semanticSessionFingerprint(checkpoint);
  const first = await archive.archive(checkpoint, "startup");
  assert.equal(first.created, true);
  assert.equal(first.summary.leafCount, 1);
  assert.equal(first.summary.reason, "startup");
  const loaded = await archive.load(first.summary.id, "startup");
  assert.equal(loaded?.leaves[0]?.url, "https://private.example/a");
  assert.equal(await archive.load("../../sensitive-path", "startup"), null,
    "Archive IDs must not permit path traversal");
  assert.equal(await archive.load(first.summary.id, "manual"), null,
    "Archive provenance must be part of the identifier");

  // No second generation for a timestamp/title-only change. Checkpoints are
  // immutable copies: modifying caller state cannot affect a previously saved file.
  const unchanged: BrowserSessionCheckpoint = {
    ...checkpoint,
    capturedAt: 200,
    leaves: checkpoint.leaves.map((item) => ({
      ...item, title: "An updated window title",
      transientHistory: item.transientHistory?.map((entry) =>
        entry.kind === "web" ? { ...entry, title: "Another title" } : { ...entry }),
    })),
  };
  assert.equal(semanticSessionFingerprint(unchanged), before);
  const duplicate = await archive.archive(unchanged, "startup");
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.summary.id, first.summary.id);

  // Explicit manual snapshots are a separate provenance, but never promoted
  // to an accepted last-known-good without user review.
  const manual = await archive.archive(checkpoint, "manual");
  assert.equal(manual.created, true);
  assert.equal((await archive.list()).length, 2);
  const updated: BrowserSessionCheckpoint = {
    capturedAt: 300,
    leaves: checkpoint.leaves.map((item) => ({ ...item, url: "https://private.example/new" })),
  };
  assert.notEqual(semanticSessionFingerprint(updated), before);
  const second = await archive.archive(updated, "startup");
  assert.equal(second.created, true);
  const summaries = await archive.list();
  assert.equal(summaries.length, 3, "New navigation must not delete previous generations");
  assert.ok(summaries.every((item) => !JSON.stringify(item).includes("private.example")),
    "Listing recovery snapshots must not disclose URLs");

  // Stored files are UTF-8 without BOM and are content-validated on every listing.
  const originalName = `checkpoint-startup-${before}.json`;
  const originalPath = join(folder, originalName);
  const bytes = await readFile(originalPath);
  assert.equal(bytes[0], 123, "JSON must begin with an object, not a UTF-8 BOM");
  const parsed = JSON.parse(bytes.toString("utf8"));
  assert.equal(parsed.checkpoint.leaves[0].url, "https://private.example/a");
  assert.equal(
    parsed.checkpointSha256,
    createHash("sha256").update(JSON.stringify(parsed.checkpoint), "utf8").digest("hex"),
  );
  await writeFile(originalPath, bytes.subarray(0, bytes.length - 17));
  assert.equal((await archive.list()).length, 2,
    "Truncated generations must never appear as usable recovery candidates");
  assert.equal(await archive.load(first.summary.id, "startup"), null,
    "Direct loading must reject a damaged archive, not just the list UI");
  await assert.rejects(archive.archive(checkpoint, "startup"),
    /verification failed/, "Never overwrite a corrupt existing generation");

  // An archived candidate remains separate from the live user workspace:
  // this class only creates/read files under its assigned root.
  const diskNames = await readdir(folder);
  assert.ok(diskNames.every((name) => /^checkpoint-(startup|manual)-[a-f0-9]{64}\.json$/.test(name)));
  // Concurrent attempts must converge on one complete generation.
  const concurrent: BrowserSessionCheckpoint = {
    capturedAt: 700,
    leaves: [{ sourceLifecycleId: "parallel", url: "https://parallel.example",
      containerId: "default", pinned: false, manualRetention: "default" }],
  };
  const attempts = await Promise.allSettled(
    Array.from({ length: 32 }, () => archive.archive(concurrent, "manual")),
  );
  assert.equal(attempts.filter((result) => result.status === "rejected").length, 0,
    "Concurrent same-generation archives must be idempotent");
  assert.equal(attempts.filter((result) => result.status === "fulfilled" && result.value.created).length, 1,
    "Exactly one caller creates the generation");
  const oversizedPath = join(folder, `checkpoint-manual-${"a".repeat(64)}.json`);
  const oversized = await open(oversizedPath, "wx");
  await oversized.truncate(16 * 1024 * 1024 + 1);
  await oversized.close();
  assert.ok(!(await archive.list()).some((entry) => entry.id === "a".repeat(64)),
    "Oversized archive files must be rejected before being loaded into memory");
  console.log("Session recovery archive integrity, deduplication, provenance and corruption tests passed");
} finally {
  await rm(folder, { force: true, recursive: true });
}
