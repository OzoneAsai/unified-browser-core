import type { BrowserSessionCheckpoint } from "./model";
import { compareHostWorkspaces, projectHostWorkspace } from "./host-layout-projection";
import { decideAutomaticHostRecovery, type AutomaticHostRecoveryDecision } from "./automatic-host-recovery-policy";

export type AutomaticHostRecoveryOutcome =
  | { status: "skipped"; reason: string }
  | { status: "restored"; missingViews: number }
  | { status: "rolled-back"; reason: string }
  | { status: "rollback-failed"; reason: string };

export interface AutomaticHostRecoveryAction {
  candidateLayout: Record<string, unknown>;
  candidateCheckpoint: BrowserSessionCheckpoint;
  persistedBrowserCheckpoint: BrowserSessionCheckpoint;
  candidateCreatedAt: number;
  diskLayout: Record<string, unknown>;
  diskModifiedAt: number | null;
  now: number;
  startupMode: string;
  readCurrentLayout(): Record<string, unknown>;
  archiveCurrentLayout(layout: Record<string, unknown>): Promise<void>;
  applyLayout(layout: Record<string, unknown>): Promise<void>;
  shouldStop(): boolean;
}

/**
 * Never asks for confirmation, never auto-reopens an intentional closure on a
 * newer host layout, and never discards the currently loaded layout without
 * completing a separate backup. A partially applied layout is rolled back.
 *
 * The caller must halt all other startup reconciliation if rollback fails.
 */
export async function applyProvenAutomaticHostRecovery(
  input: AutomaticHostRecoveryAction,
): Promise<AutomaticHostRecoveryOutcome> {
  if (input.shouldStop()) return { status: "skipped", reason: "shutdown" };
  const before = input.readCurrentLayout();
  const decision: AutomaticHostRecoveryDecision = decideAutomaticHostRecovery({
    candidateLayout: input.candidateLayout,
    candidateCheckpoint: input.candidateCheckpoint,
    persistedBrowserCheckpoint: input.persistedBrowserCheckpoint,
    candidateCreatedAt: input.candidateCreatedAt,
    diskLayout: input.diskLayout,
    diskModifiedAt: input.diskModifiedAt,
    currentLayout: before,
    now: input.now,
    startupMode: input.startupMode,
  });
  if (!decision.restore) return { status: "skipped", reason: decision.reason };

  // If this fails, throw: no host state has been changed.
  await input.archiveCurrentLayout(before);
  if (input.shouldStop()) return { status: "skipped", reason: "shutdown" };

  const latest = input.readCurrentLayout();
  if (compareHostWorkspaces(
    projectHostWorkspace(before), projectHostWorkspace(latest),
  ).structureChanged) {
    return { status: "skipped", reason: "host-changed-while-backing-up" };
  }

  let failed: unknown;
  try {
    await input.applyLayout(input.candidateLayout);
    if (projectHostWorkspace(input.readCurrentLayout()).structureHash
      === projectHostWorkspace(input.candidateLayout).structureHash) {
      return { status: "restored", missingViews: decision.missingViews };
    }
    failed = "post-restore-layout-differs";
  } catch (error) {
    failed = error;
  }

  // State may have been partially mutated before applyLayout rejected.
  try {
    await input.applyLayout(before);
    if (projectHostWorkspace(input.readCurrentLayout()).structureHash
      !== projectHostWorkspace(before).structureHash) {
      return { status: "rollback-failed", reason: "host-refused-original-layout" };
    }
    return { status: "rolled-back", reason: "restore-not-verified" };
  } catch {
    return {
      status: "rollback-failed",
      reason: typeof failed === "string" ? failed : "host-rollback-error",
    };
  }
}
