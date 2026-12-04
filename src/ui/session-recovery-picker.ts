import { FuzzySuggestModal, type App } from "obsidian";
import { t } from "../i18n";
export interface SessionRecoveryPointSummary {
  reason: "manual" | "startup" | "automatic";
  archivedAt: number;
  leafCount: number;
}

/**
 * Present validated snapshots without leaking stored URLs or note titles.
 * Selecting a version never mutates the user's workspace.
 */
export function chooseSessionRecoveryPoint<T extends SessionRecoveryPointSummary>(
  app: App,
  entries: T[],
): Promise<T | undefined> {
  if (entries.length === 0) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const modal = new SessionRecoveryPointPicker(app, entries, resolve);
    modal.open();
  });
}

class SessionRecoveryPointPicker<T extends SessionRecoveryPointSummary> extends FuzzySuggestModal<T> {
  private settled = false;

  constructor(
    app: App,
    private readonly entries: T[],
    private readonly resolveChoice: (point: T | undefined) => void,
  ) {
    super(app);
    this.setPlaceholder(t("Select a saved browser session"));
    this.emptyStateText = t("No saved browser sessions");
  }

  getItems(): T[] {
    return this.entries;
  }

  getItemText(point: T): string {
    const source = point.reason === "manual" ? t("Manually saved") : point.reason === "automatic" ? t("Automatic") : t("Startup");
    return `${new Date(point.archivedAt).toLocaleString()} · ${t("{count} tabs", { count: point.leafCount })} · ${source}`;
  }

  onChooseItem(point: T): void {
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
