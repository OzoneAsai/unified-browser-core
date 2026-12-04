import { createHash } from "node:crypto";
import type { BrowserSessionCheckpoint } from "./model";
import { planSessionReconciliation, type LiveSessionRepresentation } from "./session-restore";

/** Non-mutating projection of Obsidian's workspace.getLayout() result.
 * All identity-bearing paths and URLs remain private; public summaries contain
 * only counts and hashes. Source ownership stays with the Obsidian workspace. */
export interface HostWorkspaceLeaf {
  /** Stable within one host layout. Do not expose to user-facing diagnostics. */
  key: string;
  identityConfidence: "lifecycle" | "content" | "host-leaf";
  region: "main" | "left" | "right" | "floating";
  position: string;
  viewType: string;
  contentHash: string;
}

export interface HostWorkspaceProjection {
  structureHash: string;
  activePosition: string | null;
  leafCount: number;
  browserLeafCount: number;
  floatingLeafCount: number;
  windowContainerCount: number;
  byRegion: Record<"main" | "left" | "right" | "floating", number>;
  leaves: HostWorkspaceLeaf[];
}

export interface HostWorkspaceDifference {
  structureChanged: boolean;
  activePositionChanged: boolean;
  missingLeaves: number;
  newLeaves: number;
  movedLeaves: number;
  changedBrowserLeaves: number;
  changedForeignLeaves: number;
  missingBrowserLeaves: number;
  missingForeignLeaves: number;
  ambiguousIdentities: number;
  popupLeafCountChanged: boolean;
  windowContainerCountChanged: boolean;
}

const REGIONS = ["main", "left", "right", "floating"] as const;
const GEO_FIELDS = [
  "direction", "width", "height", "collapsed", "currentTab",
  "x", "y", "w", "h", "maximized", "alwaysOnTop",
] as const;
type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Canonicalize object keys, not array order, before hashing host/plugin state. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

function sha(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(value)) ?? "null", "utf8").digest("hex");
}

function viewData(node: JsonRecord): { viewType: string; state: JsonRecord } {
  const view = isRecord(node.state) ? node.state : {};
  const state = isRecord(view.state) ? view.state : {};
  return { viewType: typeof view.type === "string" ? view.type : "", state };
}

function leafContent(viewType: string, state: JsonRecord): unknown {
  if (viewType === "unified-browser-core-view") {
    return {
      url: state.url, containerId: state.containerId,
      pinned: state.pinned, manualRetention: state.manualRetention,
      internalSurface: state.internalSurface,
      transientHistory: Array.isArray(state.transientHistory)
        ? state.transientHistory.map((item) => {
          const h = isRecord(item) ? item : {};
          return [h.kind, h.url, h.surface, h.webIndex];
        }) : undefined,
      transientIndex: state.transientIndex,
    };
  }
  // Other plugins own their state. Preserve the meaning of search queries,
  // editor mode, bookmarks and plugin-specific UI properties without trying
  // to interpret them. Only transient titles and icon caches are excluded.
  return Object.fromEntries(Object.entries(state)
    .filter(([key]) => key !== "title" && key !== "faviconDataUrl"));
}

function leafKey(node: JsonRecord, viewType: string, state: JsonRecord):
  { key: string; identityConfidence: HostWorkspaceLeaf["identityConfidence"] } {
  if (viewType === "unified-browser-core-view") {
    const id = state.sessionSourceLeafId ?? state.restoredFromLeafId ?? state.lifecycleId;
    if (typeof id === "string" && id) {
      return { key: "browser:" + sha(id), identityConfidence: "lifecycle" };
    }
  }
  if (typeof state.file === "string" && state.file) {
    return { key: "file:" + viewType + ":" + sha(state.file), identityConfidence: "content" };
  }
  if (typeof state.url === "string" && state.url) {
    return { key: "url:" + viewType + ":" + sha(state.url), identityConfidence: "content" };
  }
  // Host IDs may be reassigned after restart; treat them as weak evidence.
  return {
    key: "host:" + viewType + ":" + sha(node.id ?? ""),
    identityConfidence: "host-leaf",
  };
}

export function projectHostWorkspace(layout: Record<string, unknown>): HostWorkspaceProjection {
  const leaves: HostWorkspaceLeaf[] = [];
  const byRegion = { main: 0, left: 0, right: 0, floating: 0 };
  let windows = 0;
  const rawActive = typeof layout.active === "string" ? layout.active : null;
  let activePosition: string | null = null;

  function visit(node: unknown, region: HostWorkspaceLeaf["region"], position: string): unknown {
    if (Array.isArray(node)) {
      return node.map((child, i) => visit(child, region, position + "." + i));
    }
    if (!isRecord(node)) return null;
    if (node.type === "leaf") {
      const { viewType, state } = viewData(node);
      const { key, identityConfidence } = leafKey(node, viewType, state);
      const contentHash = sha(leafContent(viewType, state));
      const leaf: HostWorkspaceLeaf = {
        key, identityConfidence, region, position, viewType, contentHash,
      };
      leaves.push(leaf);
      byRegion[region]++;
      if (rawActive !== null && node.id === rawActive) activePosition = region + ":" + position;
      return { type: "leaf", viewType, contentHash };
    }
    if (node.type === "window") windows++;
    const geometry: JsonRecord = {};
    for (const key of GEO_FIELDS) {
      if (typeof node[key] === "string" || typeof node[key] === "boolean"
        || typeof node[key] === "number") geometry[key] = node[key];
    }
    return {
      type: typeof node.type === "string" ? node.type : "",
      geometry,
      children: visit(node.children, region, position),
    };
  }

  const structure: Record<string, unknown> = {};
  for (const region of REGIONS) structure[region] = visit(layout[region], region, "");
  // Obsidian serializes the ribbon separately from view leaves. Changes to
  // its visibility belong to the workspace, not just plugin settings.
  structure["left-ribbon"] = canonical(layout["left-ribbon"] ?? null);
  return {
    structureHash: sha({ structure, activePosition }),
    activePosition,
    leafCount: leaves.length,
    browserLeafCount: leaves.filter((leaf) => leaf.viewType === "unified-browser-core-view").length,
    floatingLeafCount: byRegion.floating,
    windowContainerCount: windows,
    byRegion,
    leaves,
  };
}

/**
 * A conservative comparison: nonunique content identities are ambiguous and
 * must never authorize automatic restoration. Missing/moved are observations,
 * not a request to mutate the host workspace.
 */
export function compareHostWorkspaces(
  previous: HostWorkspaceProjection,
  current: HostWorkspaceProjection,
): HostWorkspaceDifference {
  const index = (leaves: HostWorkspaceLeaf[]) => {
    const table = new Map<string, HostWorkspaceLeaf[]>();
    for (const leaf of leaves) {
      const matches = table.get(leaf.key) ?? [];
      matches.push(leaf);
      table.set(leaf.key, matches);
    }
    return table;
  };
  const old = index(previous.leaves);
  const now = index(current.leaves);
  let missingLeaves = 0;
  let newLeaves = 0;
  let movedLeaves = 0;
  let changedBrowserLeaves = 0;
  let changedForeignLeaves = 0;
  let missingBrowserLeaves = 0;
  let missingForeignLeaves = 0;
  let ambiguousIdentities = 0;
  for (const key of new Set([...old.keys(), ...now.keys()])) {
    const before = old.get(key) ?? [];
    const after = now.get(key) ?? [];
    if (before.length > 1 || after.length > 1) {
      ambiguousIdentities++;
      continue;
    }
    if (before.length === 1 && !after.length) {
      missingLeaves++;
      if (before[0]!.viewType === "unified-browser-core-view") missingBrowserLeaves++;
      else missingForeignLeaves++;
    } else if (!before.length && after.length === 1) {
      newLeaves++;
    } else if (before.length === 1 && after.length === 1) {
      if (before[0]!.position !== after[0]!.position
        || before[0]!.region !== after[0]!.region) movedLeaves++;
      if (before[0]!.contentHash !== after[0]!.contentHash) {
        if (before[0]!.viewType === "unified-browser-core-view") changedBrowserLeaves++;
        else changedForeignLeaves++;
      }
    }
  }
  return {
    structureChanged: previous.structureHash !== current.structureHash,
    activePositionChanged: previous.activePosition !== current.activePosition,
    missingLeaves, newLeaves, movedLeaves, changedBrowserLeaves, changedForeignLeaves,
    missingBrowserLeaves, missingForeignLeaves, ambiguousIdentities,
    popupLeafCountChanged: previous.floatingLeafCount !== current.floatingLeafCount,
    windowContainerCountChanged: previous.windowContainerCount !== current.windowContainerCount,
  };
}

export interface HostBrowserPairAssessment {
  hostBrowserLeaves: number;
  checkpointLeaves: number;
  matched: number;
  missingInHost: number;
  divergent: number;
  unverified: number;
  unrepresentedHost: number;
  duplicateSourceCount: number;
  invalidCheckpointCount: number;
}

/**
 * Cross-check the two independently saved state domains without claiming that
 * matching identities alone prove the session was what the user wanted.
 */
export function assessHostBrowserPair(
  layout: Record<string, unknown>,
  checkpoint: BrowserSessionCheckpoint,
): HostBrowserPairAssessment {
  const live: LiveSessionRepresentation[] = [];
  function walk(node: unknown): void {
    if (Array.isArray(node)) {
      for (const part of node) walk(part);
      return;
    }
    if (!isRecord(node)) return;
    if (node.type === "leaf") {
      const { viewType, state } = viewData(node);
      if (viewType !== "unified-browser-core-view") return;
      live.push({
        lifecycleId: typeof state.lifecycleId === "string" ? state.lifecycleId : "",
        restoredFromLeafId: typeof state.sessionSourceLeafId === "string"
          ? state.sessionSourceLeafId
          : typeof state.restoredFromLeafId === "string" ? state.restoredFromLeafId : undefined,
        state: state as LiveSessionRepresentation["state"],
      });
      return;
    }
    walk(node.children);
  }
  for (const region of REGIONS) walk(layout[region]);
  const plan = planSessionReconciliation(checkpoint, live);
  const checkpointIDs = new Set(checkpoint.leaves.map((leaf) => leaf.sourceLifecycleId));
  const unrepresentedHost = live.filter((leaf) => {
    if (!leaf.lifecycleId && !leaf.restoredFromLeafId) return false;
    return !checkpointIDs.has(leaf.lifecycleId) && !checkpointIDs.has(leaf.restoredFromLeafId ?? "");
  }).length;
  return {
    hostBrowserLeaves: live.length,
    checkpointLeaves: checkpoint.leaves.length,
    matched: plan.equivalent.length,
    missingInHost: plan.missing.length,
    divergent: plan.divergent.length,
    unverified: plan.unverified.length + plan.unidentifiedLiveCount,
    unrepresentedHost,
    duplicateSourceCount: plan.duplicateCheckpointSourceIds.length + plan.duplicateLiveSourceIds.length,
    invalidCheckpointCount: plan.invalidCheckpointCount,
  };
}
