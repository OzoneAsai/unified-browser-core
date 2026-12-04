import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserSessionCheckpoint } from "../core/model";
import { cloneSessionCheckpoint } from "../core/session-restore";

export type ArchiveReason = "startup" | "manual";

export interface SessionArchiveSummary {
  id: string;
  reason: ArchiveReason;
  archivedAt: number;
  leafCount: number;
}

interface ArchivedSessionCheckpoint {
  format: 1;
  status: "unreviewed";
  reason: ArchiveReason;
  archivedAt: number;
  fingerprint: string;
  checkpointSha256: string;
  checkpoint: BrowserSessionCheckpoint;
}

const ARCHIVE_NAME = /^checkpoint-(startup|manual)-([a-f0-9]{64})\.json$/;
const MAX_CHECKPOINT_BYTES = 16 * 1024 * 1024;

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** URLs and navigation are identity-bearing; titles and timestamps are not. */
export function semanticSessionFingerprint(checkpoint: BrowserSessionCheckpoint): string {
  return sha256(JSON.stringify(checkpoint.leaves.map((leaf) => ({
    sourceLifecycleId: leaf.sourceLifecycleId,
    url: leaf.url,
    containerId: leaf.containerId,
    pinned: leaf.pinned,
    manualRetention: leaf.manualRetention,
    internalSurface: leaf.internalSurface,
    transientIndex: leaf.transientIndex,
    transientHistory: leaf.transientHistory?.map((entry) =>
      entry.kind === "web"
        ? { kind: entry.kind, url: entry.url, webIndex: entry.webIndex }
        : { kind: entry.kind, url: entry.url, surface: entry.surface }),
    siteAssignmentBypassOrigin: leaf.siteAssignmentBypassOrigin,
    siteAssignmentBypassReason: leaf.siteAssignmentBypassReason,
  }))));
}

function parseArchive(raw: string, filename: string): ArchivedSessionCheckpoint | null {
  const name = ARCHIVE_NAME.exec(filename);
  if (!name || Buffer.byteLength(raw, "utf8") > MAX_CHECKPOINT_BYTES) return null;
  try {
    const value = JSON.parse(raw) as Partial<ArchivedSessionCheckpoint>;
    if (value.format !== 1 || value.status !== "unreviewed"
      || value.reason !== name[1] || value.fingerprint !== name[2]
      || typeof value.archivedAt !== "number"
      || !Number.isFinite(value.archivedAt)
      || !value.checkpoint || !Array.isArray(value.checkpoint.leaves)
      || typeof value.checkpoint.capturedAt !== "number"
      || typeof value.checkpointSha256 !== "string") {
      return null;
    }
    for (const leaf of value.checkpoint.leaves) {
      if (!leaf || typeof leaf.sourceLifecycleId !== "string"
        || typeof leaf.url !== "string" || typeof leaf.containerId !== "string") return null;
    }
    if (sha256(JSON.stringify(value.checkpoint)) !== value.checkpointSha256) return null;
    if (semanticSessionFingerprint(value.checkpoint) !== value.fingerprint) return null;
    return value as ArchivedSessionCheckpoint;
  } catch {
    return null;
  }
}

/**
 * Write-once, content-addressed recovery records. No generation is silently
 * elevated to last-known-good. An app restart cannot erase an older record.
 * This store is never used to mutate the host Obsidian workspace.
 */
export class SessionRecoveryArchive {
  constructor(private readonly root: string) {}

  async archive(checkpoint: BrowserSessionCheckpoint, reason: ArchiveReason): Promise<{
    summary: SessionArchiveSummary;
    created: boolean;
  }> {
    const immutable = cloneSessionCheckpoint(checkpoint);
    const fingerprint = semanticSessionFingerprint(immutable);
    const filename = `checkpoint-${reason}-${fingerprint}.json`;
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const existing = await this.read(filename);
    if (existing) return { summary: this.summary(existing), created: false };

    const entry: ArchivedSessionCheckpoint = {
      format: 1,
      status: "unreviewed",
      reason,
      archivedAt: Date.now(),
      fingerprint,
      checkpointSha256: sha256(JSON.stringify(immutable)),
      checkpoint: immutable,
    };
    const encoded = JSON.stringify(entry) + "\n";
    if (Buffer.byteLength(encoded, "utf8") > MAX_CHECKPOINT_BYTES) {
      throw new Error("Browser checkpoint exceeds archive size limit");
    }

    // Write a private staging file and sync it before linking it into place.
    // A same-volume hard link is atomic and fails if the destination already
    // exists. Concurrent writers cannot see a partial published generation.
    const target = join(this.root, filename);
    const staging = join(this.root, `.pending-${randomUUID()}.tmp`);
    let created = false;
    try {
      const file = await open(staging, "wx", 0o600);
      try {
        await file.writeFile(encoded, { encoding: "utf8" });
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        await link(staging, target);
        created = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    } finally {
      await unlink(staging).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    const verified = await this.read(filename);
    if (!verified) throw new Error("Browser checkpoint archive verification failed");
    return { summary: this.summary(verified), created };
  }

  /** Full checkpoint data is returned only on explicit, validated selection. */
  async load(id: string, reason: ArchiveReason): Promise<BrowserSessionCheckpoint | null> {
    if (!/^[a-f0-9]{64}$/.test(id)) return null;
    const record = await this.read(`checkpoint-${reason}-${id}.json`);
    return record ? cloneSessionCheckpoint(record.checkpoint) : null;
  }

  async list(): Promise<SessionArchiveSummary[]> {
    let filenames: string[];
    try {
      filenames = await readdir(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const summaries: SessionArchiveSummary[] = [];
    for (const filename of filenames) {
      if (!ARCHIVE_NAME.test(filename)) continue;
      const valid = await this.read(filename);
      if (valid) summaries.push(this.summary(valid));
    }
    return summaries.sort((a, b) => b.archivedAt - a.archivedAt);
  }

  private async read(filename: string): Promise<ArchivedSessionCheckpoint | null> {
    if (!ARCHIVE_NAME.test(filename)) return null;
    try {
      const path = join(this.root, filename);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_CHECKPOINT_BYTES) {
        return null;
      }
      const bytes = await readFile(path);
      if (bytes.length > MAX_CHECKPOINT_BYTES || bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
        return null;
      }
      return parseArchive(bytes.toString("utf8"), filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private summary(record: ArchivedSessionCheckpoint): SessionArchiveSummary {
    return {
      id: record.fingerprint,
      reason: record.reason,
      archivedAt: record.archivedAt,
      leafCount: record.checkpoint.leaves.length,
    };
  }
}
