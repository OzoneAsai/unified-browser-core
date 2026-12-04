import type { BrowserSessionCheckpoint, BrowserSessionLeaf, BrowserTransientHistoryEntry } from "./model";

/** The host may retain deferred views whose BrowserView has not been created. */
export interface LiveSessionRepresentation {
  lifecycleId: string;
  restoredFromLeafId?: string;
  /** Partial because a deferred host view may have an incomplete view state. */
  state?: Partial<BrowserSessionLeaf>;
}

export type RestorableSessionField =
  | "url"
  | "containerId"
  | "pinned"
  | "manualRetention"
  | "internalSurface"
  | "transientHistory"
  | "transientIndex"
  | "siteAssignmentBypassOrigin"
  | "siteAssignmentBypassReason";

/** Immutable reconciliation result. In particular, conflict is NOT permission to replace a live tab. */
export interface SessionReconciliationPlan {
  /** Sources not represented in the host and therefore eligible for normal missing-tab restoration. */
  missing: BrowserSessionLeaf[];
  /** Already represented sources whose known restorable fields disagree with the checkpoint. */
  divergent: Array<{ sourceLifecycleId: string; fields: RestorableSessionField[] }>;
  /** Represented sources with insufficient host evidence to verify URL and container. */
  unverified: string[];
  /** Sources represented with matching browser state (ignores volatile titles/favicons). */
  equivalent: string[];
  /** Multiple live host leaves claim the same source lineage. */
  duplicateLiveSourceIds: string[];
  /** Multiple checkpoint entries claim the same source ID; first occurrence wins. */
  duplicateCheckpointSourceIds: string[];
  /** Entries without source identity or a usable URL are not auto-restored. */
  invalidCheckpointCount: number;
  /** Unidentified deferred leaves prevent confidently reopening unmatched sources. */
  unidentifiedLiveCount: number;
}

export function cloneSessionCheckpoint(checkpoint: BrowserSessionCheckpoint): BrowserSessionCheckpoint {
  return {
    capturedAt: checkpoint.capturedAt,
    leaves: checkpoint.leaves.map((leaf) => ({
      ...leaf,
      transientHistory: leaf.transientHistory?.map((entry) => ({ ...entry })),
    })),
  };
}

function navigationFingerprint(
  entries: BrowserTransientHistoryEntry[] | undefined,
): string | undefined {
  if (!entries) return undefined;
  return JSON.stringify(entries.map((entry) => entry.kind === "web"
    ? ["web", entry.url, entry.webIndex ?? null]
    : ["internal", entry.url, entry.surface]));
}

/**
 * Do not infer a field disagreement from an absent host field: a deferred
 * Obsidian view may not have materialized that value yet.
 */
export function differingSessionFields(
  checkpointLeaf: BrowserSessionLeaf,
  liveState: Partial<BrowserSessionLeaf>,
): RestorableSessionField[] {
  const difference: RestorableSessionField[] = [];
  const direct: Array<Exclude<RestorableSessionField, "transientHistory">> = [
    "url", "containerId", "pinned", "manualRetention", "internalSurface",
    "transientIndex", "siteAssignmentBypassOrigin", "siteAssignmentBypassReason",
  ];
  for (const field of direct) {
    if (liveState[field] !== undefined && checkpointLeaf[field] !== liveState[field]) {
      difference.push(field);
    }
  }
  if (liveState.transientHistory !== undefined
    && navigationFingerprint(checkpointLeaf.transientHistory)
      !== navigationFingerprint(liveState.transientHistory)) {
    difference.push("transientHistory");
  }
  return difference;
}

/**
 * Partition stored checkpoint entries by what the host actually represents.
 * This is an observation model only: never overwrite a present host leaf or
 * automatically promote a divergent startup to a new accepted checkpoint.
 */
export function planSessionReconciliation(
  checkpoint: BrowserSessionCheckpoint,
  live: LiveSessionRepresentation[],
): SessionReconciliationPlan {
  const bySource = new Map<string, LiveSessionRepresentation[]>();
  let unidentifiedLiveCount = 0;
  for (const representation of live) {
    const sources = new Set(
      [representation.lifecycleId, representation.restoredFromLeafId]
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    );
    if (!sources.size) unidentifiedLiveCount++;
    for (const source of sources) {
      const instances = bySource.get(source) ?? [];
      instances.push(representation);
      bySource.set(source, instances);
    }
  }

  const result: SessionReconciliationPlan = {
    missing: [],
    divergent: [],
    unverified: [],
    equivalent: [],
    duplicateLiveSourceIds: [],
    duplicateCheckpointSourceIds: [],
    invalidCheckpointCount: 0,
    unidentifiedLiveCount,
  };
  const seen = new Set<string>();
  for (const leaf of checkpoint.leaves) {
    const id = leaf.sourceLifecycleId;
    if (!id || !leaf.url || typeof leaf.url !== "string") {
      result.invalidCheckpointCount++;
      continue;
    }
    if (seen.has(id)) {
      result.duplicateCheckpointSourceIds.push(id);
      continue;
    }
    seen.add(id);

    const instances = bySource.get(id) ?? [];
    if (!instances.length) {
      if (unidentifiedLiveCount > 0) result.unverified.push(id);
      else result.missing.push(leaf);
      continue;
    }
    if (instances.length !== 1) {
      result.duplicateLiveSourceIds.push(id);
      continue;
    }
    const observation = instances[0]!;
    const state = observation.state;
    if (!state || !state.url || !state.containerId) {
      result.unverified.push(id);
      continue;
    }
    const differences = differingSessionFields(leaf, state);
    if (differences.length) {
      result.divergent.push({ sourceLifecycleId: id, fields: differences });
    } else {
      result.equivalent.push(id);
    }
  }
  return result;
}

/** Backwards-compatible missing-tab selection; derived from the same model. */
export function pendingSessionLeaves(
  checkpoint: BrowserSessionCheckpoint,
  live: LiveSessionRepresentation[],
): BrowserSessionLeaf[] {
  return planSessionReconciliation(checkpoint, live).missing;
}
