import type { BrowserSessionCheckpoint, BrowserSessionLeaf } from "./model";
import { planSessionReconciliation, type LiveSessionRepresentation } from "./session-restore";

export interface ManualSessionRecoveryResult {
  requested: number;
  restored: number;
  skipped: number;
  failed: number;
  interrupted: boolean;
}

export interface ManualSessionRecoveryOptions {
  checkpoint: BrowserSessionCheckpoint;
  /** Must read fresh host state; the user can interact while restoration runs. */
  observe: () => LiveSessionRepresentation[] | Promise<LiveSessionRepresentation[]>;
  /** Must durably protect the current state before opening the first tab. */
  backup: () => Promise<void>;
  open: (leaf: BrowserSessionLeaf) => Promise<void>;
  shouldStop?: () => boolean;
}

/**
 * A non-destructive, idempotent recovery transaction.
 * No present tab is ever navigated/closed, and every missing source is checked
 * against the host again immediately before an open. Failure to archive first
 * blocks *all* writes.
 */
export async function recoverMissingSessionTabs(
  options: ManualSessionRecoveryOptions,
): Promise<ManualSessionRecoveryResult> {
  const initial = planSessionReconciliation(options.checkpoint, await options.observe());
  const outcome: ManualSessionRecoveryResult = {
    requested: initial.missing.length,
    restored: 0,
    skipped: 0,
    failed: 0,
    interrupted: false,
  };
  if (!initial.missing.length || options.shouldStop?.()) {
    outcome.interrupted = Boolean(options.shouldStop?.());
    return outcome;
  }
  await options.backup();

  for (const saved of initial.missing) {
    if (options.shouldStop?.()) {
      outcome.interrupted = true;
      break;
    }
    // Check host state on each transition. We do not assume that a confirm
    // dialog or a previous open left the browser workspace unchanged.
    const latest = planSessionReconciliation(options.checkpoint, await options.observe());
    if (!latest.missing.some((leaf) => leaf.sourceLifecycleId === saved.sourceLifecycleId)) {
      outcome.skipped++;
      continue;
    }
    try {
      await options.open(saved);
      outcome.restored++;
    } catch {
      // A single unavailable page must not prevent recovering other tabs.
      outcome.failed++;
    }
  }
  return outcome;
}
