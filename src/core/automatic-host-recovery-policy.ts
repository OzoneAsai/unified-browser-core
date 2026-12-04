import type { BrowserSessionCheckpoint } from "./model";
import { assessHostBrowserPair, compareHostWorkspaces, projectHostWorkspace } from "./host-layout-projection";
import { semanticSessionFingerprint } from "../persistence/session-recovery-archive";

/** User startup preferences are stronger than our autonomous recovery. */
export function resolveStartupContinuityIntent(settings: {
  startupBehavior: "restore" | "home" | "none";
  homeStartupMode: "normal" | "focus-or-open" | "home-only";
}) {
  return {
    automaticHostRestore: settings.startupBehavior === "restore"
      && settings.homeStartupMode === "normal",
    automaticMissingTabs: settings.startupBehavior === "restore"
      && settings.homeStartupMode !== "home-only",
  };
}

export type AutomaticHostRecoveryDecision =
  | { restore: true; reason: "newer-coherent-snapshot"; missingViews: number }
  | { restore: false; reason:
      "host-newer-or-concurrent" | "no-persisted-host-timestamp" |
      "not-a-subset" | "no-confirmed-loss" | "incoherent-snapshot" |
      "host-changed-since-read" | "checkpoint-newer-or-divergent" | "popout-host-compatibility" |
      "stale-snapshot" | "unsupported-startup-mode";
    };

/**
 * Prove that a saved, independently validated *newer* automatic snapshot
 * represents work that the host's older workspace.json did not persist.
 *
 * Never undo a host state saved AFTER the recovery generation: it may contain
 * deliberate user closures. Never automatically rewrite an ambiguous or
 * modified layout, even if it contains fewer leaves.
 */
export function decideAutomaticHostRecovery(input: {
  candidateLayout: Record<string, unknown>;
  candidateCheckpoint: BrowserSessionCheckpoint;
  persistedBrowserCheckpoint: BrowserSessionCheckpoint;
  candidateCreatedAt: number;
  diskLayout: Record<string, unknown>;
  diskModifiedAt: number | null;
  currentLayout: Record<string, unknown>;
  now: number;
  startupMode: string;
}): AutomaticHostRecoveryDecision {
  const {
    candidateLayout, candidateCheckpoint, persistedBrowserCheckpoint, candidateCreatedAt,
    diskLayout, diskModifiedAt, currentLayout, now, startupMode,
  } = input;
  if (startupMode !== "restore") {
    return { restore: false, reason: "unsupported-startup-mode" };
  }
  if (diskModifiedAt === null || !Number.isFinite(diskModifiedAt)) {
    return { restore: false, reason: "no-persisted-host-timestamp" };
  }
  if (!Number.isFinite(candidateCreatedAt) || candidateCreatedAt > now + 60_000
    || candidateCreatedAt < now - 90 * 24 * 60 * 60_000) {
    return { restore: false, reason: "stale-snapshot" };
  }
  // A 3-second gap rejects a same-save race and insignificant clock skew.
  if (candidateCreatedAt - diskModifiedAt < 3_000) {
    return { restore: false, reason: "host-newer-or-concurrent" };
  }
  // The independently persisted UBC checkpoint might contain navigation or
  // closures newer than the latest paired layout. Never silently roll it back.
  if (semanticSessionFingerprint(candidateCheckpoint)
    !== semanticSessionFingerprint(persistedBrowserCheckpoint)) {
    return { restore: false, reason: "checkpoint-newer-or-divergent" };
  }
  const candidate = projectHostWorkspace(candidateLayout);
  const actual = projectHostWorkspace(currentLayout);
  const disk = projectHostWorkspace(diskLayout);
  // Obsidian 1.15.x can mishandle pop-out rehydration. Never silently
  // reconstruct pop-outs before host-version-specific interactive testing.
  if (candidate.windowContainerCount > 0 || candidate.floatingLeafCount > 0) {
    return { restore: false, reason: "popout-host-compatibility" };
  }
  const pair = assessHostBrowserPair(candidateLayout, candidateCheckpoint);
  if (pair.missingInHost || pair.divergent || pair.unverified || pair.unrepresentedHost
    || pair.duplicateSourceCount || pair.invalidCheckpointCount
    || pair.hostBrowserLeaves !== pair.checkpointLeaves) {
    return { restore: false, reason: "incoherent-snapshot" };
  }
  const diskVsLive = compareHostWorkspaces(disk, actual);
  if (diskVsLive.missingLeaves || diskVsLive.newLeaves || diskVsLive.movedLeaves
    || diskVsLive.changedBrowserLeaves || diskVsLive.changedForeignLeaves || diskVsLive.ambiguousIdentities
    || diskVsLive.activePositionChanged || diskVsLive.windowContainerCountChanged) {
    return { restore: false, reason: "host-changed-since-read" };
  }
  const missing = compareHostWorkspaces(candidate, disk);
  if (missing.missingLeaves === 0) {
    return { restore: false, reason: "no-confirmed-loss" };
  }
  // The currently saved host must be an unmodified subset. New or changed
  // leaves might reflect an intentional edit and must never be overwritten.
  if (missing.newLeaves || missing.changedBrowserLeaves || missing.changedForeignLeaves
    || missing.ambiguousIdentities || missing.windowContainerCountChanged) {
    return { restore: false, reason: "not-a-subset" };
  }
  return { restore: true, reason: "newer-coherent-snapshot", missingViews: missing.missingLeaves };
}
