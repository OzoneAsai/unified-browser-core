import { FuzzySuggestModal, type App } from "obsidian";
import { t } from "../i18n";
import type { SessionArchiveSummary } from "../persistence/session-recovery-archive";

/**
 * Present validated snapshots without leaking stored URLs or note titles.
 * Selecting a version never mutates the user's workspace.
 */
export function chooseSessionRecoveryPoint(
  app: App,
  entries: SessionArchiveSummary[],
): Promise<SessionArchiveSummary | undefined> {
  if (entries.length === 0) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const modal = new SessionRecoveryPointPicker(app, entries, resolve);
    modal.open();
  });
}

class SessionRecoveryPointPicker extends FuzzySuggestModal<SessionArchiveSummary> {
  private settled = false;

  constructor(
    app: App,
    private readonly entries: SessionArchiveSummary[],
    private readonly resolveChoice: (point: SessionArchiveSummary | undefined) => void,
  ) {
    super(app);
    this.setPlaceholder(t("Select a saved browser session"));
    this.emptyStateText = t("No saved browser sessions");
  }

  getItems(): SessionArchiveSummary[] {
    return this.entries;
  }

  getItemText(point: SessionArchiveSummary): string {
    const source = point.reason === "manual" ? t("Manually saved") : t("Startup");
    return `${new Date(point.archivedAt).toLocaleString()} · ${t("{count} tabs", { count: point.leafCount })} · ${source}`;
  }

  onChooseItem(point: SessionArchiveSummary): void {
    if (this.settled) return;
    this.settled = true;
    this.resolveChoice(point);
  }

  onClose(): void {
    super.onClose();
    if (this.settled) return;
    this.settled = true;
    this.resolveChoice(undefined);
  }
}
