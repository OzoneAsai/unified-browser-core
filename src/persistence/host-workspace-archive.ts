import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserSessionCheckpoint } from "../core/model";
import { cloneSessionCheckpoint } from "../core/session-restore";
import { semanticSessionFingerprint } from "./session-recovery-archive";
import { projectHostWorkspace } from "../core/host-layout-projection";

export type HostWorkspaceSource = "startup" | "manual" | "automatic";
export interface HostWorkspaceArchiveSummary {
  id: string;
  reason: HostWorkspaceSource;
  archivedAt: number;
  leafCount: number;
  browserLeafCount: number;
  floatingLeafCount: number;
  windowContainerCount: number;
  /** Never interpreted as a user-approved 'known-good' snapshot. */
  status: "unreviewed";
}

export interface HostWorkspaceArchiveData {
  layout: Record<string, unknown>;
  checkpoint: BrowserSessionCheckpoint;
}

interface PersistedHostWorkspace extends HostWorkspaceArchiveData {
  format: 1;
  reason: HostWorkspaceSource;
  status: "unreviewed";
  archivedAt: number;
  id: string;
  contentSha256: string;
}

const FILE_RE = /^workspace-(startup|manual|automatic)-([a-f0-9]{64})\.json$/;
const MAX_BYTES = 32 * 1024 * 1024;
function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Couples a host-observed full Obsidian layout and a UBC browser checkpoint,
 * without pretending their independently scheduled persistence is atomic.
 * Everything remains unreviewed; restoring a full layout is a separate,
 * explicit operation and is deliberately not implemented here.
 */
export class HostWorkspaceArchive {
  constructor(private readonly root: string) {}

  static semanticId(layout: Record<string, unknown>, checkpoint: BrowserSessionCheckpoint): string {
    return hash(projectHostWorkspace(layout).structureHash + ":" + semanticSessionFingerprint(checkpoint));
  }

  async archive(layout: Record<string, unknown>, checkpoint: BrowserSessionCheckpoint,
    reason: HostWorkspaceSource): Promise<{ created: boolean; summary: HostWorkspaceArchiveSummary }> {
    if (!layout || !["main", "left", "right"].every((key) => key in layout)) {
      throw new Error("Incomplete host workspace layout");
    }
    const immutableLayout = JSON.parse(JSON.stringify(layout)) as Record<string, unknown>;
    const immutableCheckpoint = cloneSessionCheckpoint(checkpoint);
    const id = HostWorkspaceArchive.semanticId(immutableLayout, immutableCheckpoint);
    const filename = `workspace-${reason}-${id}.json`;
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const existing = await this.read(filename);
    if (existing) return { created: false, summary: HostWorkspaceArchive.summary(existing) };

    const payload: HostWorkspaceArchiveData = {
      layout: immutableLayout,
      checkpoint: immutableCheckpoint,
    };
    const record: PersistedHostWorkspace = {
      ...payload, format: 1, reason, status: "unreviewed", archivedAt: Date.now(), id,
      contentSha256: hash(JSON.stringify(payload)),
    };
    const encoded = JSON.stringify(record) + "\n";
    if (Buffer.byteLength(encoded, "utf8") > MAX_BYTES) {
      throw new Error("Workspace snapshot is too large");
    }

    const staging = join(this.root, `.pending-${randomUUID()}.tmp`);
    let created = false;
    try {
      const file = await open(staging, "wx", 0o600);
      try {
        await file.writeFile(encoded, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        await link(staging, join(this.root, filename));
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
    if (!verified) throw new Error("Workspace snapshot verification failed");
    return { created, summary: HostWorkspaceArchive.summary(verified) };
  }

  async list(): Promise<HostWorkspaceArchiveSummary[]> {
    let files: string[];
    try {
      files = await readdir(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const summaries: HostWorkspaceArchiveSummary[] = [];
    for (const name of files) {
      if (!FILE_RE.test(name)) continue;
      const entry = await this.read(name);
      if (entry) summaries.push(HostWorkspaceArchive.summary(entry));
    }
    return summaries.sort((a, b) => b.archivedAt - a.archivedAt);
  }

  /**
   * Limit only automatic generations. Startup/manual recovery points and
   * invalid/unrecognised files are never removed here. Keep recent generations
   * densely, and progressively thinner hourly/daily history.
   */
  async pruneAutomatic(maximum = 64): Promise<number> {
    if (!Number.isInteger(maximum) || maximum < 4) throw new Error("Invalid archive retention limit");
    const candidates = (await this.list()).filter((item) => item.reason === "automatic");
    if (candidates.length <= maximum) return 0;
    const now = Date.now();
    const keep = new Set<string>();
    const buckets = new Set<string>();
    for (const point of candidates) {
      if (keep.size >= maximum) break;
      const age = Math.max(0, now - point.archivedAt);
      if (keep.size < 8) {
        keep.add(point.id);
        continue;
      }
      let bucket: string;
      if (age <= 2 * 60 * 60_000) bucket = "recent:" + Math.floor(point.archivedAt / (5 * 60_000));
      else if (age <= 2 * 24 * 60 * 60_000) bucket = "hourly:" + Math.floor(point.archivedAt / (60 * 60_000));
      else bucket = "daily:" + Math.floor(point.archivedAt / (24 * 60 * 60_000));
      if (!buckets.has(bucket)) {
        keep.add(point.id);
        buckets.add(bucket);
      }
    }
    let removed = 0;
    for (const point of candidates) {
      if (keep.has(point.id)) continue;
      // Revalidation prevents deleting an unrelated file renamed into the
      // expected location between enumeration and pruning.
      const file = `workspace-automatic-${point.id}.json`;
      if (!(await this.read(file))) continue;
      try {
        await unlink(join(this.root, file));
        removed++;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return removed;
  }

  async load(id: string, reason: HostWorkspaceSource): Promise<HostWorkspaceArchiveData | null> {
    if (!/^[a-f0-9]{64}$/.test(id)) return null;
    const entry = await this.read(`workspace-${reason}-${id}.json`);
    if (!entry) return null;
    // Return independent copies: callers cannot mutate a loaded canonical record.
    return {
      layout: JSON.parse(JSON.stringify(entry.layout)) as Record<string, unknown>,
      checkpoint: cloneSessionCheckpoint(entry.checkpoint),
    };
  }

  private static summary(record: PersistedHostWorkspace): HostWorkspaceArchiveSummary {
    const p = projectHostWorkspace(record.layout);
    return {
      id: record.id,
      reason: record.reason,
      archivedAt: record.archivedAt,
      leafCount: p.leafCount,
      browserLeafCount: p.browserLeafCount,
      floatingLeafCount: p.floatingLeafCount,
      windowContainerCount: p.windowContainerCount,
      status: "unreviewed",
    };
  }

  private async read(filename: string): Promise<PersistedHostWorkspace | null> {
    const match = FILE_RE.exec(filename);
    if (!match) return null;
    try {
      const path = join(this.root, filename);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) return null;
      const bytes = await readFile(path);
      if (!bytes.length || bytes.length > MAX_BYTES
        || (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)) return null;
      const raw = JSON.parse(bytes.toString("utf8")) as Partial<PersistedHostWorkspace>;
      if (raw.format !== 1 || raw.status !== "unreviewed" || raw.reason !== match[1]
        || raw.id !== match[2] || !Number.isFinite(raw.archivedAt)
        || !raw.layout || !Array.isArray(raw.checkpoint?.leaves)) return null;
      if (!["main", "left", "right"].every((key) => key in raw.layout!)) return null;
      const payload: HostWorkspaceArchiveData = {
        layout: raw.layout,
        checkpoint: raw.checkpoint,
      };
      if (raw.contentSha256 !== hash(JSON.stringify(payload))) return null;
      if (HostWorkspaceArchive.semanticId(payload.layout, payload.checkpoint) !== raw.id) return null;
      return raw as PersistedHostWorkspace;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      if (error instanceof SyntaxError || error instanceof TypeError) return null;
      throw error;
    }
  }
}
