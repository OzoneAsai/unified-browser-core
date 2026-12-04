import type { BrowserSessionCheckpoint } from "./model";
import { semanticSessionFingerprint } from "../persistence/session-recovery-archive";

export interface StartupBrowserRecoveryEvidence {
  startupMode: string;
  checkpoint: BrowserSessionCheckpoint;
  hostSavedAt: number | null;
  mostRecentAutomatic?: {
    archivedAt: number;
    checkpoint: BrowserSessionCheckpoint;
    coherent: boolean;
  };
  hostLayoutAlreadyReplayed?: boolean;
}

export type StartupBrowserRecoveryDecision = {
  allowMissingTabRecovery: boolean;
  reason: "restore-not-enabled" | "no-saved-tabs" | "replayed-coherent-layout"
    | "newer-checkpoint" | "newer-automatic-generation"
    | "newer-host-layout" | "ambiguous-save-order";
};

/**
 * Persistence order is evidence of intent; a more recent host workspace
 * may represent deliberately closed tabs. Never let an old checkpoint
 * silently resurrect them just because IDs are now missing.
 */
export function decideStartupBrowserRecovery(
  evidence: StartupBrowserRecoveryEvidence,
): StartupBrowserRecoveryDecision {
  const { checkpoint, hostSavedAt, startupMode } = evidence;
  if (startupMode !== "restore") {
    return { allowMissingTabRecovery: false, reason: "restore-not-enabled" };
  }
  if (!checkpoint.leaves.length) {
    return { allowMissingTabRecovery: false, reason: "no-saved-tabs" };
  }
  if (evidence.hostLayoutAlreadyReplayed) {
    return { allowMissingTabRecovery: true, reason: "replayed-coherent-layout" };
  }

  const automatic = evidence.mostRecentAutomatic;
  const latestAutomaticIsSameSession = automatic?.coherent
    && semanticSessionFingerprint(automatic.checkpoint)
      === semanticSessionFingerprint(checkpoint);
  if (hostSavedAt !== null && Number.isFinite(hostSavedAt)) {
    if (checkpoint.capturedAt > hostSavedAt + 1_000) {
      return { allowMissingTabRecovery: true, reason: "newer-checkpoint" };
    }
    if (latestAutomaticIsSameSession && automatic!.archivedAt > hostSavedAt + 3_000) {
      return { allowMissingTabRecovery: true, reason: "newer-automatic-generation" };
    }
    if (hostSavedAt >= checkpoint.capturedAt + 1_000) {
      return { allowMissingTabRecovery: false, reason: "newer-host-layout" };
    }
  }
  return { allowMissingTabRecovery: false, reason: "ambiguous-save-order" };
}
