import { Menu, Notice, Plugin, TFile, MarkdownView, getLanguage, type App, type WorkspaceLeaf } from "obsidian";
import { ElectronPermissionAdapter } from "./adapters/electron-permissions";
import { ElectronSessionDataAdapter } from "./adapters/electron-session-data";
import { ElectronWindowOpenAdapter } from "./adapters/electron-window-open";
import { ElectronContextMenuAdapter } from "./adapters/electron-context-menu";
import { ManagedWebviewBackend } from "./adapters/managed-webview-backend";
import { isExternalAppLink } from "./navigation/external-app-link";
import { ObsidianTabStripAdapter } from "./adapters/obsidian-tab-strip";
import { ObsidianSettingsAdapter } from "./adapters/obsidian-settings";
import { ObsidianHomeAdapter } from "./adapters/obsidian-home";
import { HomeIconPicker } from "./ui/home-icon-picker";
import { EmbeddedHomeSearch } from "./ui/home-search-embed";
import { addEmbeddedBrowser } from "./ui/embedded-browser";
import { ObsidianHoverPreview } from "./ui/obsidian-hover-preview";
import { UbcHtmlFileView, UBC_HTML_FILE_VIEW } from "./ui/html-file-view";
import { registerObsidianLinkBridge, type ObsidianBrowserLinkIntent } from "./integrations/obsidian-link-router";
import { ubcOwnsObsidianWebLinks } from "./integrations/obsidian-core-ownership";
import { registerObsidianCanvasBrowserActions } from "./integrations/obsidian-canvas";
import { formatBrowserTabsMarkdown } from "./integrations/obsidian-web-transfer";
import { ObsidianVaultBookmarkMirror } from "./integrations/obsidian-vault-bookmark-mirror";
import { ObsidianBrowserTreeView, BROWSER_TREE_VIEW_TYPE } from "./ui/obsidian-browser-tree-view";
import { registerObsidianSearchSurfaces } from "./integrations/obsidian-search-surfaces";
import { normalizeBrowserAddress } from "./navigation/address-normalizer";
import { ObsidianBookmarksAdapter } from "./adapters/obsidian-bookmarks";
import { WebViewerBookmarksAdapter } from "./adapters/webviewer-bookmarks";
import { SurfingMigrationAdapter, normalizeSurfingBookmarks, surfingFolderPaths, surfingSearchTemplate } from "./adapters/surfing-migration";
import { ObsidianCommandAdapter } from "./adapters/obsidian-commands";
import {
  BrowserPublicApi,
  type BrowserOpenDisposition,
  type BrowserCapabilitySnapshot,
  type BrowserBookmarkSnapshot,
  type BrowserHistoryEntrySnapshot,
  type BrowserOpenOptions,
  type BrowserTabSnapshot,
} from "./api/browser-api";
import { BrowserCore } from "./core/browser-core";
import { RICH_NAVIGATION_RESTORE_ENABLED } from "./core/experimental-features";
import { createId } from "./core/id";
import { t, setLanguage, setLocaleResolver } from "./i18n";
import type {
  BookmarkEntry,
  BrowserCoreState,
  BrowserLeafViewState,
  BrowserSessionCheckpoint,
  ContainerId,
  NavigationNode,
  HistoryGraphState,
  PermissionDecision,
} from "./core/model";
import { cloneSessionCheckpoint, planSessionReconciliation } from "./core/session-restore";
import { recoverMissingSessionTabs } from "./core/session-recovery-actions";
import { WorkspaceContinuityScheduler } from "./core/workspace-continuity-scheduler";
import { applyProvenAutomaticHostRecovery } from "./core/automatic-host-recovery-action";
import { resolveStartupContinuityIntent } from "./core/automatic-host-recovery-policy";
import { decideStartupBrowserRecovery } from "./core/startup-browser-recovery-policy";
import { projectHostWorkspace, compareHostWorkspaces, assessHostBrowserPair } from "./core/host-layout-projection";
import { HostWorkspaceArchive } from "./persistence/host-workspace-archive";
import { resolveTabLayoutPolicy } from "./tabs/tab-layout-policy";
import { BrowserSettingTab } from "./settings/settings-tab";
import { BROWSER_VIEW_TYPE, BrowserView } from "./ui/browser-view";
import { promptPermission } from "./ui/permission-prompt";
import { confirmAction } from "./ui/confirm-modal";
import { TabSearchModal } from "./ui/tab-search-modal";
import { HybridBrowserPersistence, type HistoryVersionSummary } from "./persistence/hybrid-persistence";
import { SessionRecoveryArchive, semanticSessionFingerprint } from "./persistence/session-recovery-archive";
import { chooseSessionRecoveryPoint } from "./ui/session-recovery-picker";
import type { WebviewElement } from "./ui/webview-types";
import { PasswordVault } from "./passwords/vault";
import { FileSystemAdapter } from "obsidian";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { readFile, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolveElectronRemote } from "./adapters/electron-compat";

export interface BrowserOpenRequest {
  url?: string;
  containerId?: ContainerId;
  restoredFromLeafId?: string;
  state?: Partial<BrowserLeafViewState>;
  reveal?: boolean;
  placement?: "tab" | "window";
}

export default class UnifiedBrowserCorePlugin extends Plugin {
  core!: BrowserCore;
  passwords!: PasswordVault;
  api!: BrowserPublicApi;
  readonly permissionAdapter = new ElectronPermissionAdapter();
  readonly sessionDataAdapter = new ElectronSessionDataAdapter();
  readonly windowOpenAdapter = new ElectronWindowOpenAdapter();
  readonly contextMenuAdapter = new ElectronContextMenuAdapter();
  readonly managedWebviewBackend = new ManagedWebviewBackend();
  readonly tabStripAdapter = new ObsidianTabStripAdapter();
  readonly settingsAdapter = new ObsidianSettingsAdapter();
  readonly commandAdapter = new ObsidianCommandAdapter();
  homeAdapter!: ObsidianHomeAdapter;
  bookmarksAdapter!: ObsidianBookmarksAdapter;
  vaultBookmarkMirror!: ObsidianVaultBookmarkMirror;
  surfingMigrationAdapter!: SurfingMigrationAdapter;
  webViewerBookmarksAdapter!: WebViewerBookmarksAdapter;
  private persistence!: HybridBrowserPersistence;
  private linkHoverPreview!: ObsidianHoverPreview;
  private unloading = false;
  private sessionCheckpointTimer: number | undefined;
  private initialSessionReconcileTimer: number | undefined;
  private sessionCheckpointArmed = false;
  private layoutInitializationInProgress = false;
  private homeTakeoverArmed = false;
  private replacingEmptyLeaf = false;
  private surfingMigrationRunning = false;
  private previousSessionCheckpoint: BrowserSessionCheckpoint = { capturedAt: 0, leaves: [] };
  private sessionRecoveryArchive!: SessionRecoveryArchive;
  private hostWorkspaceArchive!: HostWorkspaceArchive;
  private manualRecoveryInProgress = false;
  private continuityScheduler?: WorkspaceContinuityScheduler;
  private lastAutomaticWorkspaceKey?: string;
  private automaticGenerationsSincePrune = 0;
  private automaticArchiveMaintenanceStarted = false;
  private initialHostDiskLayout?: Record<string, unknown>;
  private initialHostDiskModifiedAt?: number;
  private automaticHostRecoveryAttempted = false;
  private continuityQuarantined = false;
  private startupHostFileModifiedAt?: number;
  private startupHostAutoReplaySucceeded = false;
  private startupBrowserAutoRestoreAllowed = false;
  private latestAutomaticStartupSnapshotPromise?: Promise<{
    id: string; archivedAt: number;
    layout: Record<string, unknown>; checkpoint: BrowserSessionCheckpoint;
  } | undefined>;

  getPublicApi(): BrowserPublicApi {
    return this.api;
  }

  isUnloading(): boolean {
    return this.unloading;
  }

  runtimeDiagnostics(): {
    browserLeaves: number;
    liveGuests: number;
    auxiliaryWindows: number;
    permissionSessions: number;
  } {
    return {
      browserLeaves: this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE).length,
      liveGuests: this.managedWebviewBackend.activeGuestCount(),
      auxiliaryWindows: this.windowOpenAdapter.activeAuxiliaryWindowCount(),
      permissionSessions: this.permissionAdapter.boundSessionCount(),
    };
  }

  /**
   * Capture the current working environment without asking or interrupting
   * the user. Obsidian remains the only writer of workspace.json; this is an
   * independent, versioned continuity record and a normal save request.
   */
  private async saveCurrentWorkspaceAutomatically(): Promise<void> {
    if (!this.sessionCheckpointArmed || this.layoutInitializationInProgress
      || !this.app.workspace.layoutReady || this.unloading || this.continuityQuarantined) return;
    // A new process must also enforce retention even if this session creates
    // fewer than eight generations. Maintenance cannot block normal saving.
    if (!this.automaticArchiveMaintenanceStarted) {
      this.automaticArchiveMaintenanceStarted = true;
      void this.hostWorkspaceArchive.pruneAutomatic().catch((error) =>
        console.warn("Unified Browser Core: recovery archive maintenance failed", error));
    }
    const currentLayout = this.app.workspace.getLayout();
    this.captureSessionCheckpoint();
    const checkpoint = cloneSessionCheckpoint(this.core.state.sessionCheckpoint);
    const pair = assessHostBrowserPair(currentLayout, checkpoint);
    if (pair.missingInHost || pair.divergent || pair.unverified || pair.unrepresentedHost
      || pair.duplicateSourceCount || pair.invalidCheckpointCount) {
      // During deferred hydration or concurrent tab changes, wait for a
      // coherent observation. Never archive a misleading 'good' generation.
      return;
    }
    const candidateId = HostWorkspaceArchive.semanticId(currentLayout, checkpoint);
    if (this.lastAutomaticWorkspaceKey === candidateId) return;

    // UBC state is durable before the paired snapshot is published.
    // Request normal host persistence, never force the debounced writer.
    void this.app.workspace.requestSaveLayout();
    await this.core.flush();

    // A tab can navigate/close while flush is in flight. Revalidate the
    // snapshot instead of publishing an internally stale cross-app pair.
    if (this.unloading || HostWorkspaceArchive.semanticId(
      this.app.workspace.getLayout(), this.core.state.sessionCheckpoint,
    ) !== candidateId) {
      this.continuityScheduler?.changed();
      return;
    }
    const written = await this.hostWorkspaceArchive.archive(
      currentLayout, checkpoint, "automatic",
    );
    this.lastAutomaticWorkspaceKey = candidateId;
    if (written.created && ++this.automaticGenerationsSincePrune >= 8) {
      this.automaticGenerationsSincePrune = 0;
      // Retention is a maintenance operation, never a prerequisite for save.
      void this.hostWorkspaceArchive.pruneAutomatic().catch((error) =>
        console.warn("Unified Browser Core: recovery archive maintenance failed", error));
    }
  }

  scheduleSessionCheckpoint(delayMs = 250): void {
    if (this.unloading || !this.sessionCheckpointArmed) return;
    if (this.sessionCheckpointTimer !== undefined) {
      window.clearTimeout(this.sessionCheckpointTimer);
    }
    this.sessionCheckpointTimer = window.setTimeout(() => {
      this.sessionCheckpointTimer = undefined;
      if (this.unloading) return;
      this.captureSessionCheckpoint();
      this.continuityScheduler?.changed();
      // BrowserView mutates its own URL/title without calling setViewState.
      // Persist Obsidian's workspace representation alongside our checkpoint,
      // otherwise the reopened tab can have an older address than our history.
      void this.app.workspace.requestSaveLayout();
    }, delayMs);
  }

  async onload(): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) throw new Error("Password vault requires a local desktop vault");
    // Snapshots contain browser URLs, histories and other plugins' view
    // state. Keep both archives machine-local rather than under the synced
    // Vault. Electron userData is preferred; the home-dir fallback is local.
    const userDataDirectory = resolveElectronRemote()?.app?.getPath?.("userData")
      ?? join(homedir(), ".ubc-workspace-continuity");
    const vaultKey = createHash("sha256").update(adapter.getBasePath(), "utf8").digest("hex").slice(0, 24);
    this.sessionRecoveryArchive = new SessionRecoveryArchive(
      join(userDataDirectory, "ubc-browser-session-recovery", vaultKey),
    );
    this.hostWorkspaceArchive = new HostWorkspaceArchive(
      join(userDataDirectory, "ubc-host-workspace-recovery", vaultKey),
    );
    this.continuityScheduler = new WorkspaceContinuityScheduler({
      now: () => Date.now(),
      setTimeout: (fn, delay) => window.setTimeout(fn, delay),
      clearTimeout: (id) => window.clearTimeout(id),
      setInterval: (fn, delay) => window.setInterval(fn, delay),
      clearInterval: (id) => window.clearInterval(id),
    }, () => this.saveCurrentWorkspaceAutomatically(), undefined,
    (error) => console.warn("Unified Browser Core: automatic workspace continuity failed", error));
    this.passwords = new PasswordVault(join(adapter.getBasePath(), this.app.vault.configDir, "plugins", this.manifest.id, "password-vault.json"));
    await this.passwords.load();
    this.register(() => this.passwords.dispose());
    const power = resolveElectronRemote()?.powerMonitor;
    const lockPasswords = () => this.passwords.lock();
    for (const event of ["lock-screen", "suspend"]) {
      power?.on?.(event, lockPasswords);
      this.register(() => power?.removeListener?.(event, lockPasswords));
    }
    this.addCommand({ id: "open-passwords", name: t("Open password vault"), callback: () => this.openBrowser({ url: "browser://passwords" }) });
    this.addCommand({ id: "lock-passwords", name: t("Lock password vault"), callback: () => this.passwords.lock() });
    this.addCommand({
      id: "inspect-workspace-continuity",
      name: t("Inspect Obsidian workspace continuity"),
      callback: () => {
        if (!this.app.workspace.layoutReady) return;
        const layout = this.app.workspace.getLayout();
        const projected = projectHostWorkspace(layout);
        const pair = assessHostBrowserPair(layout, this.core.state.sessionCheckpoint);
        new Notice(t(
          "Workspace: {all} views, {browser} browser tabs, {floating} floating views, {windows} pop-out containers. UBC checkpoint: {matched} matched, {missing} missing, {divergent} divergent, {unknown} unverified.",
          {
            all: projected.leafCount, browser: projected.browserLeafCount,
            floating: projected.floatingLeafCount,
            windows: projected.windowContainerCount,
            matched: pair.matched, missing: pair.missingInHost,
            divergent: pair.divergent, unknown: pair.unverified + pair.unrepresentedHost,
          },
        ), 12000);
      },
    });
    this.addCommand({
      id: "save-full-workspace-recovery-point",
      name: t("Save complete Obsidian workspace recovery point"),
      callback: async () => {
        if (!this.app.workspace.layoutReady) return;
        try {
          this.captureSessionCheckpoint();
          await this.core.flush();
          const result = await this.hostWorkspaceArchive.archive(
            this.app.workspace.getLayout(), this.core.state.sessionCheckpoint, "manual",
          );
          new Notice(result.created
            ? t("Workspace recovery point preserved for later inspection.")
            : t("An equivalent workspace recovery point is already preserved."));
        } catch (error) {
          console.warn("Unified Browser Core: workspace snapshot failed", error);
          new Notice(t("Could not preserve this workspace layout."));
        }
      },
    });
    this.addCommand({
      id: "compare-full-workspace-recovery-points",
      name: t("Compare current workspace with a saved layout"),
      callback: async () => {
        if (!this.app.workspace.layoutReady) return;
        try {
          const points = await this.hostWorkspaceArchive.list();
          if (!points.length) {
            new Notice(t("No previous workspace layouts were found."));
            return;
          }
          const chosen = await chooseSessionRecoveryPoint(this.app, points);
          if (!chosen) return;
          const saved = await this.hostWorkspaceArchive.load(chosen.id, chosen.reason);
          if (!saved) {
            new Notice(t("The selected workspace layout is damaged."));
            return;
          }
          const previous = projectHostWorkspace(saved.layout);
          const current = projectHostWorkspace(this.app.workspace.getLayout());
          const difference = compareHostWorkspaces(previous, current);
          new Notice(t(
            "Saved layout: {missing} missing, {new} added, {moved} moved, {changed} changed views; {ambiguous} ambiguous matches.",
            {
              missing: difference.missingLeaves, new: difference.newLeaves,
              moved: difference.movedLeaves,
              changed: difference.changedBrowserLeaves + difference.changedForeignLeaves,
              ambiguous: difference.ambiguousIdentities,
            },
          ), 12000);
          // No call to changeLayout(), setViewState() or other mutations:
          // host geometry, foreign views and pop-outs remain host-owned.
        } catch (error) {
          console.warn("Unified Browser Core: layout comparison failed", error);
          new Notice(t("Saved workspace layouts could not be inspected."));
        }
      },
    });
    this.addCommand({
      id: "inspect-session-recovery",
      name: t("Inspect browser session recovery"),
      callback: () => {
        const plan = this.currentSessionReconciliationPlan();
        new Notice(t(
          "Browser session: {matched} matched, {missing} missing, {conflicting} conflicting, {unverified} unverified, {duplicates} duplicates.",
          {
            matched: plan.equivalent.length, missing: plan.missing.length,
            conflicting: plan.divergent.length, unverified: plan.unverified.length,
            duplicates: plan.duplicateCheckpointSourceIds.length + plan.duplicateLiveSourceIds.length,
          },
        ), 10000);
      },
    });
    this.addCommand({
      id: "save-session-recovery-point",
      name: t("Save a browser session recovery point"),
      callback: async () => {
        if (!this.app.workspace.layoutReady) return;
        this.captureSessionCheckpoint();
        try {
          await this.core.flush();
          const saved = await this.sessionRecoveryArchive.archive(
            this.core.state.sessionCheckpoint, "manual",
          );
          new Notice(saved.created
            ? t("Browser session recovery point saved.")
            : t("This browser session recovery point is already saved."));
        } catch (error) {
          console.warn("Unified Browser Core: failed to save recovery checkpoint", error);
          new Notice(t("Could not save browser session recovery point."));
        }
      },
    });
    this.addCommand({
      id: "list-session-recovery-points",
      name: t("List browser session recovery points"),
      callback: async () => {
        try {
          const saved = await this.sessionRecoveryArchive.list();
          new Notice(t("{count} browser session recovery point(s) preserved.", { count: saved.length }));
        } catch (error) {
          console.warn("Unified Browser Core: failed to list recovery checkpoints", error);
          new Notice(t("Could not read browser session recovery points."));
        }
      },
    });
    this.addCommand({
      id: "recover-missing-session-tabs",
      name: t("Recover missing tabs from a saved browser session"),
      callback: async () => {
        if (this.manualRecoveryInProgress) {
          new Notice(t("Browser session recovery is already running."));
          return;
        }
        this.manualRecoveryInProgress = true;
        try {
          if (!this.app.workspace.layoutReady) return;
          const summaries = await this.sessionRecoveryArchive.list();
          if (!summaries.length) {
            new Notice(t("No saved browser session recovery points are available."));
            return;
          }
          const chosen = await chooseSessionRecoveryPoint(this.app, summaries);
          if (!chosen) return;
          const checkpoint = await this.sessionRecoveryArchive.load(chosen.id, chosen.reason);
          if (!checkpoint) {
            new Notice(t("The selected browser session could not be verified."));
            return;
          }
          let plan = this.currentSessionReconciliationPlan(checkpoint);
          if (!plan.missing.length) {
            new Notice(t("No missing tabs to recover. Existing tabs will not be overwritten."));
            return;
          }
          // The command itself is an explicit recovery request. A second
          // confirmation would only interrupt the user; recovery is already
          // non-destructive and saves the current state before opening tabs.
          if (this.unloading) return;
          const result = await recoverMissingSessionTabs({
            checkpoint,
            observe: () => this.liveSessionRepresentations(),
            backup: async () => {
              // Both browser state and its host pane placement are preserved
              // automatically; no second confirmation or user action needed.
              this.captureSessionCheckpoint();
              await this.core.flush();
              const current = cloneSessionCheckpoint(this.core.state.sessionCheckpoint);
              await this.sessionRecoveryArchive.archive(current, "manual");
              await this.hostWorkspaceArchive.archive(
                this.app.workspace.getLayout(), current, "manual",
              );
            },
            open: async (saved) => {
              const leaf = await this.openBrowser({
                url: saved.url, containerId: saved.containerId,
                restoredFromLeafId: saved.sourceLifecycleId, reveal: false,
                state: {
                  title: saved.title, faviconDataUrl: saved.faviconDataUrl,
                  pinned: saved.pinned, manualRetention: saved.manualRetention,
                  siteAssignmentBypassOrigin: saved.siteAssignmentBypassOrigin,
                  siteAssignmentBypassReason: saved.siteAssignmentBypassReason,
                  internalSurface: saved.internalSurface,
                  transientHistory: saved.transientHistory, transientIndex: saved.transientIndex,
                },
              });
              leaf.setPinned(saved.pinned);
            },
            shouldStop: () => this.unloading,
          });
          if (!this.unloading && (result.restored || result.failed)) {
            this.captureSessionCheckpoint();
            this.app.workspace.requestSaveLayout();
            await this.core.flush();
          }
          if (result.failed) {
            console.warn("Unified Browser Core: some saved browser tabs could not be reopened",
              result.failed);
          }
          new Notice(t("Recovered {restored} browser tab(s); {failed} could not be opened.", {
            restored: result.restored, failed: result.failed,
          }));
        } catch (error) {
          console.warn("Unified Browser Core: browser session recovery failed", error);
          new Notice(t("Browser session recovery could not be completed."));
        } finally {
          this.manualRecoveryInProgress = false;
        }
      },
    });
    this.homeAdapter = new ObsidianHomeAdapter(this.app);
    this.registerMarkdownCodeBlockProcessor("ubc-search-bar", (source, el, ctx) => {
      ctx.addChild(new EmbeddedHomeSearch(el, this, source));
    });
    // Legacy Surfing names are a shared namespace. Claim them only when
    // Surfing itself is not loaded, rather than overriding a second plugin's
    // fenced-code renderer and obsidian://web-open handler on startup.
    const surfingLoaded = Boolean((this.app as App & {
      plugins?: { plugins?: Record<string, unknown> };
    }).plugins?.plugins?.surfing);
    if (!surfingLoaded) {
      this.registerMarkdownCodeBlockProcessor("surfing", (source, el, ctx) => {
        const browser = addEmbeddedBrowser(el, this, source);
        if (browser) ctx.addChild(browser);
      });
    }
    this.registerMarkdownCodeBlockProcessor("ubc-browser", (source, el, ctx) => {
      const browser = addEmbeddedBrowser(el, this, source);
      if (browser) ctx.addChild(browser);
    });
    this.bookmarksAdapter = new ObsidianBookmarksAdapter(this.app);
    this.webViewerBookmarksAdapter = new WebViewerBookmarksAdapter(this.app);
    this.surfingMigrationAdapter = new SurfingMigrationAdapter(this.app);
    this.registerDomEvent(window, "beforeunload", () => this.prepareForShutdown());
    this.register(() => this.prepareForShutdown());
    const persistenceScope = ((this.app as App & { appId?: string }).appId || this.app.vault.getName());
    this.persistence = new HybridBrowserPersistence(
      persistenceScope,
      {
        load: async () => (await this.loadData()) as Partial<BrowserCoreState> | null,
        save: async (value) => this.saveData(value),
      },
    );
    const raw = await this.persistence.load();
    const state = BrowserCore.normalize(raw);
    await this.persistence.archiveExistingHistoryVersions();
    await this.persistence.captureHistoryVersion(state.history);
    setLocaleResolver(getLanguage);
    setLanguage(state.settings.language);
    this.core = new BrowserCore(
      this.app,
      state,
      { save: async (next) => this.persistence.save(next) },
      persistenceScope,
    );
    this.vaultBookmarkMirror = new ObsidianVaultBookmarkMirror(this.app, this.core,
      () => this.refreshBrowserViews(), this);
    void this.vaultBookmarkMirror.initialize().catch(error =>
      console.warn("Unified Browser Core: Vault bookmark sync initialization failed", error));
    if ((raw?.version ?? 0) !== state.version) this.core.scheduleSave();
    this.previousSessionCheckpoint = cloneSessionCheckpoint(this.core.state.sessionCheckpoint);
    // Save the host's *previous disk layout* before initializeLayout() can
    // reconcile/open leaves or request a new host layout save. Capture is
    // intentionally not a claim that the two saved domains agreed.
    try {
      const workspacePath = join(adapter.getBasePath(), this.app.vault.configDir, "workspace.json");
      const fileInfo = await stat(workspacePath);
      if (fileInfo.size > 0 && fileInfo.size <= 32 * 1024 * 1024) {
        const diskLayout = JSON.parse(await readFile(workspacePath, "utf8")) as Record<string, unknown>;
        this.initialHostDiskLayout = diskLayout;
        this.initialHostDiskModifiedAt = fileInfo.mtimeMs;
        this.startupHostFileModifiedAt = fileInfo.mtimeMs;
        await this.hostWorkspaceArchive.archive(diskLayout, this.previousSessionCheckpoint, "startup");
      }
    } catch (error) {
      console.warn("Unified Browser Core: could not archive pre-startup host layout", error);
    }
    // Keep the previously persisted checkpoint independently before any
    // startup reconciliation can replace the single live checkpoint.
    if (this.previousSessionCheckpoint.leaves.length) {
      try {
        await this.sessionRecoveryArchive.archive(this.previousSessionCheckpoint, "startup");
      } catch (error) {
        console.warn("Unified Browser Core: startup checkpoint archive failed", error);
      }
    }
    this.api = new BrowserPublicApi(
      {
        open: (url, options) => this.openFromApi(url, options),
        search: (query, options) => this.openFromApi(this.core.searchUrl(query), options),
        tabs: () => this.browserTabSnapshots(),
        activateTab: (id) => this.activateBrowserTab(id),
        closeTab: (id) => this.closeBrowserTab(id),
        containers: () => this.core.containers.list().map((container) => ({
          id: container.id,
          name: container.name,
          color: container.color,
          icon: container.icon,
        })),
        capabilities: () => this.browserCapabilities(),
        bookmarks: (query) => this.browserBookmarkSnapshots(query),
        addBookmark: (input) => {
          const bookmark = this.core.bookmarks.addBookmark({
            title: input.title?.trim() || input.url,
            url: input.url,
            parentId: input.parentId,
            favorite: input.favorite,
            visualKind: input.visualKind,
            visualValue: input.visualValue,
            faviconUrl: input.faviconUrl,
          });
          this.core.scheduleSave();
          this.refreshBrowserViews();
          return toBookmarkSnapshot(bookmark);
        },
        history: (query) => {
          const needle = query?.toLowerCase().trim();
          return this.core.history.allNodes().flatMap((node) => {
            if (node.kind !== "navigation") return [];
            if (!needle || node.title.toLowerCase().includes(needle) || node.url.toLowerCase().includes(needle)) {
              return [toHistorySnapshot(node)];
            }
            return [];
          });
        },
        restoreHistoryEntry: async (id, options) => {
          const node = this.core.state.history.nodes[id];
          if (!node || node.kind !== "navigation") return false;
          await this.restoreHistoryNode(node, options);
          return true;
        },
      },
      this.core.events,
    );
    this.core.sweepRetention();
    this.registerInterval(window.setInterval(() => this.core.sweepRetention(), 300_000));
    this.registerInterval(window.setInterval(() => {
      if (!this.unloading) void this.managedWebviewBackend.flushPersistentSessions().catch(error =>
        console.warn("Unified Browser Core: failed periodic guest storage flush", error));
    }, 15_000));

    this.registerView(BROWSER_VIEW_TYPE, (leaf) => new BrowserView(leaf, this));
    this.registerView(BROWSER_TREE_VIEW_TYPE, (leaf) => new ObsidianBrowserTreeView(leaf, this));
    this.registerView(UBC_HTML_FILE_VIEW, leaf => new UbcHtmlFileView(leaf, this));
    this.linkHoverPreview = new ObsidianHoverPreview(this);
    this.register(() => this.linkHoverPreview.close());
    try {
      this.registerExtensions(["html", "htm"], UBC_HTML_FILE_VIEW);
    } catch {
      // Another plugin may own HTML. The explicit file-menu action remains available.
      console.info("Unified Browser Core: HTML extension is owned by another view; manual open remains available.");
    }
    registerObsidianLinkBridge({
      app: this.app,
      register: dispose => this.register(dispose),
      registerEvent: ref => this.registerEvent(ref),
      registerObsidianProtocolHandler: (name, handler) => this.registerObsidianProtocolHandler(name, handler),
      claimSurfingProtocol: !surfingLoaded,
      open: intent => this.openObsidianLink(intent),
      preview: (anchor, intent) => this.linkHoverPreview.enter(anchor, intent.url),
      leavePreview: anchor => this.linkHoverPreview.leave(anchor),
      closePreview: () => this.linkHoverPreview.close(),
      ownsNavigation: () => ubcOwnsObsidianWebLinks(this.app),
    });
    registerObsidianCanvasBrowserActions({
      app: this.app,
      register: dispose => this.register(dispose),
      registerEvent: ref => this.registerEvent(ref),
      openUrl: url => this.openObsidianLink({ url, source: "canvas", external: false }),
    });
    registerObsidianSearchSurfaces({
      app: this.app, core: this.core,
      openBrowser: request => this.openBrowser(request),
      registerEvent: ref => this.registerEvent(ref),
      register: callback => this.register(callback),
    });
    const refreshHomeData = () => this.refreshHomeViews();
    this.registerEvent(this.app.workspace.on("file-open", refreshHomeData));
    this.registerEvent(this.app.vault.on("rename", refreshHomeData));
    this.registerEvent(this.app.vault.on("delete", refreshHomeData));
    this.app.workspace.onLayoutReady(() => {
      const ref = this.homeAdapter.bookmarkChangeEvent(refreshHomeData);
      if (ref) this.registerEvent(ref);
    });
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (file instanceof TFile && ["html", "htm"].includes(file.extension)) {
        menu.addItem(item => item.setTitle(t("Open HTML in UBC")).setIcon("globe")
          .onClick(() => void this.openHtmlFileInBrowser(file)));
      }
    }));
    this.addSettingTab(new BrowserSettingTab(this.app, this));
    this.addRibbonIcon("globe", t("Open browser"), () => this.openBrowser());

    this.addCommand({
      id: "open-browser",
      name: t("Open browser"),
      callback: () => this.openBrowser(),
    });
    this.addCommand({
      id: "open-new-home-tab",
      name: t("Open new Home tab"),
      callback: () => void this.openBrowser({ url: "browser://home" }),
    });
    this.addCommand({
      id: "replace-current-with-home",
      name: t("Replace current tab with Home"),
      callback: () => void this.replaceCurrentWithHome(),
    });
    this.addCommand({
      id: "open-history",
      name: t("Open browser history"),
      callback: () => this.openBrowser({ url: "browser://history" }),
    });
    this.addCommand({
      id: "open-bookmarks",
      name: t("Open browser bookmarks"),
      callback: () => this.openBrowser({ url: "browser://bookmarks" }),
    });
    this.addCommand({
      id: "import-obsidian-bookmarks",
      name: t("Import web bookmarks from Obsidian Bookmarks"),
      callback: () => void this.importObsidianBookmarks(),
    });
    this.addCommand({
      id: "toggle-vault-bookmark-sync",
      name: t("Toggle two-way Vault bookmark sync"),
      callback: () => void this.vaultBookmarkMirror.setEnabled(!this.vaultBookmarkMirror.enabled)
        .then(() => new Notice(this.vaultBookmarkMirror.enabled
          ? t("Vault bookmark sync enabled · UBC Bookmarks")
          : t("Vault bookmark sync disabled")))
        .catch(error => { console.warn("Unified Browser Core: failed to toggle Vault sync", error); new Notice(t("Could not change Vault bookmark sync")); }),
    });
    this.addCommand({
      id: "import-webviewer-bookmarks",
      name: t("Import bookmarks from Web viewer Bookmarks"),
      callback: () => void this.importWebViewerBookmarks(),
    });
    this.addCommand({
      id: "migrate-from-surfing",
      name: t("Migrate browsing data from Surfing"),
      callback: () => void this.migrateFromSurfing(),
    });
    this.addCommand({
      id: "reopen-closed-tab",
      name: t("Reopen last closed browser tab"),
      callback: () => {
        const closed = this.core.history.recentlyClosed(1)[0];
        if (closed) void this.restoreLeaf(closed.id);
        else new Notice(t("No recently closed browser tab."));
      },
    });
    this.addCommand({
      id: "search-browser-tabs",
      name: t("Search browser tabs"),
      callback: () => this.openBrowserTabSearch(),
    });
    this.addCommand({
      id: "open-browser-tab-tree",
      name: t("Open browser tab tree sidebar"),
      callback: () => void this.openBrowserTabTree(),
    });
    this.addCommand({
      id: "search-in-markdown-header",
      name: t("Search web from current note header"),
      checkCallback: checking => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view) return false;
        if (!checking) this.showMarkdownHeaderSearch(view);
        return true;
      },
    });
    this.addCommand({
      id: "copy-browser-tabs-as-markdown",
      name: t("Copy browser tabs as Markdown links"),
      callback: () => {
        const text = formatBrowserTabsMarkdown(this.api.tabs());
        if (!text) { new Notice(t("No web tabs to copy")); return; }
        void navigator.clipboard.writeText(text).then(() => new Notice(t("Browser tab links copied")));
      },
    });
    for (const engine of [
      { id: "default", name: "default engine", template: "" },
      { id: "google", name: "Google", template: "https://www.google.com/search?q=" },
      { id: "duckduckgo", name: "DuckDuckGo", template: "https://duckduckgo.com/?q=" },
      { id: "bing", name: "Bing", template: "https://www.bing.com/search?q=" },
    ]) {
      this.addCommand({
        id: `search-editor-selection-${engine.id}`,
        name: t(`Search selected note text with ${engine.name}`),
        editorCheckCallback: (checking, editor) => {
          const selection = editor.getSelection().trim();
          if (!selection) return false;
          if (!checking) {
            const url = engine.template ? engine.template + encodeURIComponent(selection) : this.core.searchUrl(selection);
            void this.openBrowser({ url });
          }
          return true;
        },
      });
    }
    this.addCommand({
      id: "save-web-selection-as-note",
      name: t("Save browser selection as Markdown note"),
      checkCallback: checking => {
        const view = this.activeBrowserView();
        if (!view || !/^https?:\/\//i.test(view.currentUrl())) return false;
        if (!checking) void view.saveSelectionAsMarkdown();
        return true;
      },
    });
    this.addCommand({
      id: "copy-web-highlight-link",
      name: t("Copy browser selection as highlight link"),
      checkCallback: checking => {
        const view = this.activeBrowserView();
        if (!view || !/^https?:\/\//i.test(view.currentUrl())) return false;
        if (!checking) void view.copySelectionHighlightUrl();
        return true;
      },
    });
    this.addCommand({
      id: "insert-browser-video-timestamp",
      name: t("Insert browser video timestamp into note"),
      editorCallback: async editor => {
        const view = this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)
          .sort((a, b) => {
            const touched = (leaf: WorkspaceLeaf) => leaf.view instanceof BrowserView
              ? this.core.state.history.leaves[leaf.view.lifecycleIdentity()]?.lastActiveAt ?? 0 : 0;
            return touched(b) - touched(a);
          })
          .find(leaf => leaf.view instanceof BrowserView)?.view as BrowserView | undefined;
        const timestamp = await view?.currentVideoTimestampLink();
        if (!timestamp) { new Notice(t("No playable video position found in an open browser tab.")); return; }
        editor.replaceSelection(`[${timestamp.label}](<${timestamp.url}>)`);
      },
    });
    this.addCommand({
      id: "next-browser-tab",
      name: t("Next browser tab"),
      checkCallback: (checking) => {
        if (this.browserTabsInActiveGroup().length < 2) return false;
        if (!checking) this.cycleBrowserTab(1);
        return true;
      },
    });
    this.addCommand({
      id: "previous-browser-tab",
      name: t("Previous browser tab"),
      checkCallback: (checking) => {
        if (this.browserTabsInActiveGroup().length < 2) return false;
        if (!checking) this.cycleBrowserTab(-1);
        return true;
      },
    });
    this.addCommand({
      id: "close-browser-tab",
      name: t("Close current browser tab"),
      checkCallback: (checking) => {
        const leaf = this.app.workspace.activeLeaf;
        if (!(leaf?.view instanceof BrowserView)) return false;
        if (!checking) leaf.detach();
        return true;
      },
    });
    this.addCommand({
      id: "browser-zoom-in",
      name: t("Browser zoom in"),
      checkCallback: (checking) => {
        const view = this.activeBrowserView();
        if (!view) return false;
        if (!checking) view.zoomIn();
        return true;
      },
    });
    this.addCommand({
      id: "browser-zoom-out",
      name: t("Browser zoom out"),
      checkCallback: (checking) => {
        const view = this.activeBrowserView();
        if (!view) return false;
        if (!checking) view.zoomOut();
        return true;
      },
    });
    this.addCommand({
      id: "browser-zoom-reset",
      name: t("Reset browser zoom for site"),
      checkCallback: (checking) => {
        const view = this.activeBrowserView();
        if (!view) return false;
        if (!checking) view.resetZoom();
        return true;
      },
    });
    this.addCommand({
      id: "browser-focus-address",
      name: t("Focus browser address bar"),
      checkCallback: (checking) => {
        const view = this.activeBrowserView();
        if (!view) return false;
        if (!checking) view.focusAddressBar();
        return true;
      },
    });
    this.addCommand({
      id: "browser-find-in-page",
      name: t("Find in page"),
      checkCallback: (checking) => {
        const view = this.activeBrowserView();
        if (!view || view.currentUrl().startsWith("browser://")) return false;
        if (!checking) view.openFindInPage();
        return true;
      },
    });
    this.addCommand({
      id: "browser-back",
      name: t("Browser back"),
      checkCallback: (checking) => {
        const view = this.activeBrowserView();
        if (!view) return false;
        if (!checking) view.goBack();
        return true;
      },
    });
    this.addCommand({
      id: "browser-forward",
      name: t("Browser forward"),
      checkCallback: (checking) => {
        const view = this.activeBrowserView();
        if (!view) return false;
        if (!checking) view.goForward();
        return true;
      },
    });
    this.addCommand({
      id: "browser-reload",
      name: t("Reload browser page"),
      checkCallback: (checking) => {
        const view = this.activeBrowserView();
        if (!view) return false;
        if (!checking) view.reload();
        return true;
      },
    });
    this.addCommand({
      id: "browser-bookmark-page",
      name: t("Bookmark current browser page"),
      checkCallback: (checking) => {
        const view = this.activeBrowserView();
        if (!view) return false;
        if (!checking) view.bookmarkCurrentPage();
        return true;
      },
    });
    this.addCommand({
      id: "browser-container-picker",
      name: t("Open browser container picker"),
      checkCallback: (checking) => {
        const view = this.activeBrowserView();
        if (!view) return false;
        if (!checking) view.openContainerPicker();
        return true;
      },
    });
    this.addCommand({
      id: "browser-search-history",
      name: t("Search browser history"),
      checkCallback: (checking) => {
        const view = this.activeBrowserView();
        if (!view) return false;
        if (!checking) view.focusHistorySearch();
        return true;
      },
    });
    this.addCommand({
      id: "restore-browser-session",
      name: t("Restore previous browser session"),
      callback: () => void this.restorePreviousSession(true),
    });
    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        if (!this.sessionCheckpointArmed && this.app.workspace.layoutReady) {
          void this.initializeLayout();
        }
        if (this.ensureHomeTakeoverArmed()) void this.replaceMostRecentEmptyLeafWithHome();
        this.scheduleSessionCheckpoint();
        this.continuityScheduler?.changed();
        this.applyTabStyle();
      }),
    );
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf) this.tabStripAdapter.revealActiveTab(leaf);
        this.continuityScheduler?.changed();
        if (this.ensureHomeTakeoverArmed() && leaf?.view.getViewType() === "empty") {
          void this.replaceEmptyLeafWithHome(leaf);
          return;
        }
        if (!(leaf?.view instanceof BrowserView)) return;
        this.core.history.touchLeaf(leaf.view.lifecycleIdentity(), {});
        if (leaf.view.currentInternalSurface() === "home") leaf.view.focusHomeSearch();
        this.core.scheduleSave();
      }),
    );
    this.registerEvent(
      this.app.workspace.on("quit", (tasks) => {
        this.prepareForShutdown();
        tasks.addPromise(this.core.flush());
        // Obsidian owns layout persistence while quitting. Forcing the
        // debounced host layout writer here can discard pop-out windows.
        tasks.addPromise(this.managedWebviewBackend.prepareForShutdown());
      }),
    );
    this.tabStripAdapter.bind(
      this,
      (strip) => {
        if (!this.core.settings().tabStripIntegrationEnabled) return false;
        const view = this.activeBrowserView();
        return Boolean(view && strip.closest(".workspace-tabs")?.contains(view.contentEl));
      },
      (event) => this.showTabStripMenu(event),
    );

    this.applyTabStyle();
    this.applyAccessibilityClasses();
    if (this.app.workspace.layoutReady) {
      this.homeTakeoverArmed = true;
      void this.initializeLayout();
    } else {
      this.app.workspace.onLayoutReady(() => {
        this.homeTakeoverArmed = true;
        void this.initializeLayout();
      });
    }
  }

  /**
   * Seamlessly recover work only when the local automatic snapshot is known
   * to be newer than the disk layout, and the host has loaded an unchanged
   * subset. Legitimate newer user changes always win.
   *
   * No UI confirmation is needed for this narrow, proof-based case. We never
   * attempt automatic pop-out reconstruction on incompatible host versions.
   */
  /** One I/O pass per startup, shared by host and browser recovery policy. */
  private latestAutomaticStartupSnapshot() {
    if (!this.latestAutomaticStartupSnapshotPromise) {
      this.latestAutomaticStartupSnapshotPromise = (async () => {
        const newest = (await this.hostWorkspaceArchive.list())
          .find((point) => point.reason === "automatic");
        if (!newest) return undefined;
        const stored = await this.hostWorkspaceArchive.load(newest.id, "automatic");
        return stored ? {
          id: newest.id, archivedAt: newest.archivedAt,
          layout: stored.layout, checkpoint: stored.checkpoint,
        } : undefined;
      })();
    }
    return this.latestAutomaticStartupSnapshotPromise;
  }

  private async recoverProvenStaleHostWorkspace(): Promise<void> {
    if (this.automaticHostRecoveryAttempted) return;
    this.automaticHostRecoveryAttempted = true;
    const diskLayout = this.initialHostDiskLayout;
    const diskModifiedAt = this.initialHostDiskModifiedAt;
    this.initialHostDiskLayout = undefined;
    this.initialHostDiskModifiedAt = undefined;
    if (!diskLayout || diskModifiedAt === undefined || this.unloading) return;
    if (!resolveStartupContinuityIntent(this.core.settings()).automaticHostRestore) return;
    try {
      const saved = await this.latestAutomaticStartupSnapshot();
      if (!saved) return;
      const outcome = await applyProvenAutomaticHostRecovery({
        candidateLayout: saved.layout,
        candidateCheckpoint: saved.checkpoint,
        persistedBrowserCheckpoint: this.previousSessionCheckpoint,
        candidateCreatedAt: saved.archivedAt,
        diskLayout,
        diskModifiedAt,
        now: Date.now(),
        startupMode: "restore",
        readCurrentLayout: () => this.app.workspace.getLayout(),
        archiveCurrentLayout: async (current) => {
          await this.hostWorkspaceArchive.archive(current,
            this.core.state.sessionCheckpoint, "startup");
        },
        applyLayout: async (layout) => this.app.workspace.changeLayout(layout),
        shouldStop: () => this.unloading,
      });
      if (outcome.status === "rollback-failed") {
        // Do not compound an uncertain partial layout with a new snapshot or
        // automatic missing-tab restoration. Earlier generations stay intact.
        this.continuityQuarantined = true;
        console.warn("Unified Browser Core: automatic workspace rollback unverified",
          outcome.reason);
        return;
      }
      if (outcome.status !== "restored") return;
      this.previousSessionCheckpoint = cloneSessionCheckpoint(saved.checkpoint);
      this.core.setSessionCheckpoint(cloneSessionCheckpoint(saved.checkpoint));
      this.lastAutomaticWorkspaceKey = saved.id;
      this.startupHostAutoReplaySucceeded = true;
      void this.app.workspace.requestSaveLayout();
    } catch (error) {
      console.warn("Unified Browser Core: automatic continuity assessment failed", error);
    }
  }

  /**
   * Reconcile two independently saved timelines without resurrecting tabs
   * that a user deliberately closed in a newer host workspace.
   */
  private async decideAutomaticBrowserStartupRestore(): Promise<boolean> {
    const mode = resolveStartupContinuityIntent(this.core.settings()).automaticMissingTabs
      ? "restore" : "home";
    const fallback = () => decideStartupBrowserRecovery({
      startupMode: mode,
      checkpoint: this.previousSessionCheckpoint,
      hostSavedAt: this.startupHostFileModifiedAt ?? null,
      hostLayoutAlreadyReplayed: this.startupHostAutoReplaySucceeded,
    });
    try {
      const saved = await this.latestAutomaticStartupSnapshot();
      if (!saved) return fallback().allowMissingTabRecovery;
      const pair = assessHostBrowserPair(saved.layout, saved.checkpoint);
      const coherent = !(
        pair.missingInHost || pair.divergent || pair.unverified ||
        pair.unrepresentedHost || pair.duplicateSourceCount ||
        pair.invalidCheckpointCount ||
        pair.hostBrowserLeaves !== pair.checkpointLeaves
      );
      return decideStartupBrowserRecovery({
        startupMode: mode,
        checkpoint: this.previousSessionCheckpoint,
        hostSavedAt: this.startupHostFileModifiedAt ?? null,
        hostLayoutAlreadyReplayed: this.startupHostAutoReplaySucceeded,
        mostRecentAutomatic: {
          archivedAt: saved.archivedAt,
          checkpoint: saved.checkpoint,
          coherent,
        },
      }).allowMissingTabRecovery;
    } catch (error) {
      console.warn("Unified Browser Core: browser startup ordering check failed", error);
      return fallback().allowMissingTabRecovery;
    }
  }

  private async initializeLayout(): Promise<void> {
    if (this.sessionCheckpointArmed || this.layoutInitializationInProgress) return;
    this.layoutInitializationInProgress = true;
    try {
      // Only at the initial layout-ready boundary, before this plugin starts
      // reopening tabs or considering the newly loaded host state authoritative.
      await this.recoverProvenStaleHostWorkspace();
      if (this.continuityQuarantined) {
        // Leave the host in its current state instead of layering new tabs
        // over an unverified rollback. Recovery archives remain available.
        this.sessionCheckpointArmed = true;
        return;
      }
      this.startupBrowserAutoRestoreAllowed = await this.decideAutomaticBrowserStartupRestore();
      const typedBrowserLeaves = this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE);
      const usableBrowserLeaves = typedBrowserLeaves.filter((leaf) => leaf.view instanceof BrowserView);

      // Obsidian restores background tabs as deferred views. Waiting for all
      // of them to become BrowserView instances deadlocks checkpoint saving:
      // a deferred background tab may never activate in this app session.
      // Their saved lifecycle IDs still identify them for deduplication.

      const startup = this.core.settings().startupBehavior;
      // Obsidian may restore only some tabs from workspace.json. Restore the
      // missing checkpoint leaves even when one UBC view already exists.
      // pendingSessionLeaves prevents duplicating those already represented.
      if (startup === "restore" && this.previousSessionCheckpoint.leaves.length > 0
        && this.startupBrowserAutoRestoreAllowed) {
        await this.restorePreviousSession(false);
      } else if (usableBrowserLeaves.length === 0 && startup === "home") {
        await this.openBrowser({ url: "browser://home" });
      }
      await this.replaceMostRecentEmptyLeafWithHome();
      const homeStartupMode = this.core.settings().homeStartupMode;
      if (homeStartupMode !== "normal") {
        let homeLeaf = this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)
          .find((leaf) => leaf.view instanceof BrowserView && leaf.view.currentInternalSurface() === "home");
        if (!homeLeaf) homeLeaf = await this.openBrowser({ url: "browser://home" });
        await this.app.workspace.revealLeaf(homeLeaf);
        if (homeStartupMode === "home-only") {
          const keep = homeLeaf;
          const others: WorkspaceLeaf[] = [];
          this.app.workspace.iterateRootLeaves((leaf) => { if (leaf !== keep) others.push(leaf); });
          for (const leaf of others) leaf.detach();
        }
      }
      this.sessionCheckpointArmed = true;
      this.captureSessionCheckpoint();
      this.continuityScheduler?.start();
      void this.app.workspace.requestSaveLayout();
      if (startup === "restore" && this.previousSessionCheckpoint.leaves.length > 0
        && this.startupBrowserAutoRestoreAllowed) {
        // The host can still settle deferred workspace leaves after the first
        // layout-ready callback. Reconcile once more with the immutable startup
        // snapshot, preserving the identity of previously restored tabs.
        this.initialSessionReconcileTimer = window.setTimeout(() => {
          this.initialSessionReconcileTimer = undefined;
          if (this.unloading) return;
          void this.reconcileInitialSession().catch(error =>
            console.warn("Unified Browser Core: startup reconciliation failed", error));
        }, 1400);
      }
      this.revealActiveTab();
    } finally {
      this.layoutInitializationInProgress = false;
    }
  }

  private ensureHomeTakeoverArmed(): boolean {
    if (!this.homeTakeoverArmed && this.app.workspace.layoutReady) {
      this.homeTakeoverArmed = true;
    }
    return this.homeTakeoverArmed;
  }

  private prepareForShutdown(): void {
    if (this.unloading) return;
    this.unloading = true;
    this.continuityScheduler?.stop();
    if (this.initialSessionReconcileTimer !== undefined) {
      window.clearTimeout(this.initialSessionReconcileTimer);
      this.initialSessionReconcileTimer = undefined;
    }
    if (this.sessionCheckpointTimer !== undefined) {
      window.clearTimeout(this.sessionCheckpointTimer);
      this.sessionCheckpointTimer = undefined;
    }
    // Do not re-observe the host layout during shutdown. Obsidian may already
    // have detached pop-out windows or deferred leaves, which would turn a
    // complete working session into an apparently empty checkpoint.
    // Continuous event-driven snapshots are the durable source of truth;
    // the quit handler only flushes state captured while the app was active.
  }

  async replaceMostRecentEmptyLeafWithHome(): Promise<boolean> {
    if (!this.core.settings().replaceEmptyTabsWithHome || this.replacingEmptyLeaf) return false;
    const leaf = this.app.workspace.getMostRecentLeaf();
    return leaf ? this.replaceEmptyLeafWithHome(leaf) : false;
  }

  async replaceCurrentWithHome(): Promise<void> {
    const leaf = this.app.workspace.getMostRecentLeaf();
    if (!leaf) {
      await this.openBrowser({ url: "browser://home" });
      return;
    }
    if (leaf.view instanceof BrowserView) {
      leaf.view.showInternal("home");
      return;
    }
    await leaf.setViewState({
      type: BROWSER_VIEW_TYPE, active: true,
      state: { url: "browser://home", containerId: this.core.defaultContainerForNewTab() },
    });
    await this.app.workspace.revealLeaf(leaf);
  }

  chooseHomeBookmarkIcon(path: string, onSaved?: () => void): void {
    new HomeIconPicker(this.app, (icon) => {
      const icons = { ...this.core.settings().homeBookmarkIcons };
      if (icon) icons[path] = icon;
      else delete icons[path];
      this.core.updateSettings({ homeBookmarkIcons: icons });
      onSaved?.();
    }).open();
  }

  private async replaceEmptyLeafWithHome(leaf: WorkspaceLeaf): Promise<boolean> {
    if (
      !this.core.settings().replaceEmptyTabsWithHome ||
      this.replacingEmptyLeaf ||
      leaf.view.getViewType() !== "empty"
    ) return false;
    this.replacingEmptyLeaf = true;
    try {
      await leaf.setViewState({
        type: BROWSER_VIEW_TYPE,
        active: true,
        state: {
          url: "browser://home",
          containerId: this.core.settings().defaultContainerId,
        },
      });
      await this.app.workspace.revealLeaf(leaf);
      return true;
    } finally {
      this.replacingEmptyLeaf = false;
    }
  }

  async onunload(): Promise<void> {
    this.prepareForShutdown();
    await this.managedWebviewBackend.prepareForShutdown();
    await this.persistence.captureHistoryVersion(this.core.state.history);
    const liveBrowserLeaves = this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE);
    for (const leaf of liveBrowserLeaves) {
      if (!(leaf.view instanceof BrowserView)) continue;
      this.core.history.closeLeaf(leaf.view.lifecycleIdentity(), "shutdown");
    }
    this.core.sweepRetention();
    this.windowOpenAdapter.dispose();
    this.managedWebviewBackend.dispose();
    this.permissionAdapter.dispose();
    const remaining = this.runtimeDiagnostics();
    if (
      remaining.liveGuests !== 0 ||
      remaining.auxiliaryWindows !== 0 ||
      remaining.permissionSessions !== 0
    ) {
      console.warn("Unified Browser Core: runtime resources remained after disposal.", remaining);
    }
    this.core.events.clear();
    await this.core.flush();
  }

  async openBrowser(request: BrowserOpenRequest = {}): Promise<WorkspaceLeaf> {
    const {
      url = "browser://home",
      containerId,
      restoredFromLeafId,
      state: initialState = {},
      reveal = true,
      placement = "tab",
    } = request;
    const leaf = this.app.workspace.getLeaf(placement);
    const explicitContainerId =
      containerId && this.core.containers.find(containerId)
        ? containerId
        : undefined;
    const resolvedContainer = explicitContainerId
      ? this.core.normalizeContainer(explicitContainerId)
      : this.core.resolveContainerForNavigation(url, this.core.defaultContainerForNewTab());
    const bypassOrigin =
      initialState.siteAssignmentBypassOrigin ??
      (explicitContainerId
        ? this.core.containers.bypassOriginForExplicitContainer(url, resolvedContainer)
        : undefined);
    const bypassReason = bypassOrigin
      ? initialState.siteAssignmentBypassReason ?? "explicit"
      : undefined;
    await leaf.setViewState({
      type: BROWSER_VIEW_TYPE,
      active: reveal,
      state: {
        ...initialState,
        url,
        containerId: resolvedContainer,
        siteAssignmentBypassOrigin: bypassOrigin,
        siteAssignmentBypassReason: bypassReason,
        restoredFromLeafId,
        sessionSourceLeafId: initialState.sessionSourceLeafId ?? restoredFromLeafId,
      },
    });
    if (reveal) this.app.workspace.revealLeaf(leaf);
    return leaf;
  }

  async openBrowserTabTree(): Promise<void> {
    const present = this.app.workspace.getLeavesOfType(BROWSER_TREE_VIEW_TYPE)[0];
    if (present) { await this.app.workspace.revealLeaf(present); return; }
    const leaf = this.app.workspace.getRightLeaf(true) ?? this.app.workspace.getLeaf("split");
    await leaf.setViewState({ type: BROWSER_TREE_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  private showMarkdownHeaderSearch(view: MarkdownView): void {
    const header = view.containerEl.querySelector<HTMLElement>(".view-header");
    if (!header) { new Notice(t("Could not find the note header"));return; }
    const previous = header.querySelector<HTMLInputElement>(".ubc-markdown-header-search");
    if (previous) { previous.focus();previous.select();return; }
    const input = header.createEl("input", { cls: "ubc-markdown-header-search", attr: {
      type: "search", "aria-label": "Search web from note", placeholder: "Search web or URL",
    } });
    const remove = () => input.remove();
    input.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.preventDefault();remove();return; }
      if (event.key !== "Enter") return;
      event.preventDefault();
      const value = input.value.trim();
      if (!value) { remove();return; }
      const url = normalizeBrowserAddress(value, query => this.core.searchUrl(query));
      remove();void this.openBrowser({ url });
    });
    input.addEventListener("blur", remove, { once: true });
    input.focus();
  }

  async openFromOpener(
    url: string,
    containerId: ContainerId,
    disposition: BrowserOpenDisposition,
  ): Promise<void> {
    if (isExternalAppLink(url)) {
      window.open(url, "_external");
      return;
    }
    await this.openBrowser({
      url,
      containerId,
      state: { siteAssignmentBypassReason: "opener" },
      reveal: disposition !== "background",
      placement: "tab",
    });
  }

  private openObsidianLink(intent: ObsidianBrowserLinkIntent): void {
    if (intent.external) {
      window.open(intent.url, "_external");
      return;
    }
    void this.openBrowser({ url: intent.url }).catch(error => {
      console.warn("Unified Browser Core: failed to open Obsidian link", error);
      new Notice(t("Could not open web link"));
    });
  }

  private async openHtmlFileInBrowser(file: TFile): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return;
    await this.openBrowser({ url: pathToFileURL(join(adapter.getBasePath(), file.path)).href });
  }

  async restoreLeaf(
    oldLeafId: string,
    options: { containerId?: ContainerId; pinned?: boolean } = {},
  ): Promise<void> {
    const record = this.core.state.history.leaves[oldLeafId];
    if (!record?.lastUrl) {
      new Notice(t("This tab has no restorable URL."));
      return;
    }
    const pinned = options.pinned ?? record.pinned;
    const leaf = await this.openBrowser({
      url: record.lastUrl,
      containerId: options.containerId ?? record.containerId,
      restoredFromLeafId: oldLeafId,
      state: {
        pinned,
        manualRetention: record.manualRetention,
      },
    });
    leaf.setPinned(pinned);
  }

  async restoreHistoryNode(
    node: NavigationNode,
    options: { containerId?: ContainerId; pinned?: boolean } = {},
  ): Promise<void> {
    const pinned = options.pinned ?? false;
    const leaf = await this.openBrowser({
      url: node.url,
      containerId: options.containerId ?? node.containerId,
      restoredFromLeafId: node.leafId,
      state: {
        pinned,
        restoreTargetUrl: node.url,
        restoreTargetIndex: node.sessionEntryIndex,
      },
    });
    leaf.setPinned(pinned);
  }

  listSavedHistoryVersions(): Promise<HistoryVersionSummary[]> {
    return this.persistence.listHistoryVersions();
  }

  loadSavedHistoryVersion(id: string): Promise<HistoryGraphState | null> {
    return this.persistence.loadHistoryVersion(id);
  }

  async restoreSavedHistoryNode(
    versionId: string,
    nodeId: string,
    options: { containerId?: ContainerId; pinned?: boolean } = {},
  ): Promise<boolean> {
    const history = await this.persistence.loadHistoryVersion(versionId);
    const node = history?.nodes[nodeId];
    if (!node || node.kind !== "navigation") return false;
    await this.restoreHistoryNode(node, options);
    return true;
  }

  async restoreSavedHistoryLeaf(
    versionId: string,
    leafId: string,
    options: { containerId?: ContainerId; pinned?: boolean } = {},
  ): Promise<boolean> {
    const history = await this.persistence.loadHistoryVersion(versionId);
    if (!history) return false;
    const record = history.leaves[leafId];
    const currentId = history.currentByLeaf[leafId];
    const current = currentId ? history.nodes[currentId] : undefined;
    const latest = Object.values(history.nodes)
      .filter((node): node is NavigationNode => node.kind === "navigation" && node.leafId === leafId)
      .sort((a, b) => b.timestamp - a.timestamp)[0];
    const node = current?.kind === "navigation" ? current : latest;
    const url = node?.url ?? record?.lastUrl;
    if (!url) return false;
    const pinned = options.pinned ?? record?.pinned ?? false;
    const leaf = await this.openBrowser({
      url,
      containerId: options.containerId ?? node?.containerId ?? record?.containerId,
      state: {
        pinned,
        restoreTargetUrl: node?.url,
        restoreTargetIndex: node?.sessionEntryIndex,
      },
    });
    leaf.setPinned(pinned);
    return true;
  }

  async requestPermission(origin: string, permission: string): Promise<PermissionDecision> {
    return promptPermission(this.app, origin, permission);
  }

  bindPermissions(webview: WebviewElement, containerId: ContainerId): boolean {
    return this.permissionAdapter.bind(
      webview,
      containerId,
      this.core.permissions,
      (origin, permission) => this.requestPermission(origin, permission),
      () => this.core.scheduleSave(),
    );
  }

  async deleteContainer(containerId: ContainerId): Promise<boolean> {
    if (containerId === "default") return false;
    const container = this.core.containers.find(containerId);
    if (!container) return false;
    const hasLiveLeaf = this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE).some((leaf) => {
      return leaf.view instanceof BrowserView && leaf.view.getState().containerId === containerId;
    });
    if (hasLiveLeaf) {
      new Notice(t("Close or reopen tabs using this container before deleting it."));
      return false;
    }

    this.permissionAdapter.release(containerId);
    const cleared = await this.sessionDataAdapter.clearPartition(container.partition);
    if (!cleared) {
      new Notice(t("Could not clear this container's browsing data, so the container was not deleted."));
      return false;
    }
    this.core.permissions.resetContainer(containerId);
    this.core.formRecovery.clearContainer(containerId);
    const removed = this.core.containers.remove(containerId);
    if (removed) {
      this.core.scheduleSave();
      new Notice(t("Deleted container “{v0}” and cleared its browsing data.", { v0: container.name }));
    }
    return removed;
  }

  clearBrowserHistory(): { nodes: number; leaves: number; restoreCapsules: number } {
    const cleared = this.core.history.clearAll();
    const restoreCapsules = this.core.restore.clearAll();
    for (const leaf of this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)) {
      if (!(leaf.view instanceof BrowserView)) continue;
      const state = leaf.view.getState();
      this.core.history.beginLeaf({
        leafId: state.lifecycleId || leaf.view.lifecycleIdentity(),
        containerId: state.containerId || this.core.settings().defaultContainerId,
        pinned: state.pinned ?? false,
        manualRetention: state.manualRetention ?? "default",
        url: state.url || leaf.view.currentUrl(),
        title: leaf.view.getDisplayText(),
      });
      this.core.suppressRichRestoreForLeaf(state.lifecycleId || leaf.view.lifecycleIdentity());
    }
    this.captureSessionCheckpoint();
    this.core.scheduleSave();
    return { ...cleared, restoreCapsules };
  }

  clearRichRestoreData(): number {
    const count = this.core.restore.clearAll();
    for (const leaf of this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)) {
      if (!(leaf.view instanceof BrowserView)) continue;
      this.core.suppressRichRestoreForLeaf(leaf.view.lifecycleIdentity());
    }
    this.core.scheduleSave();
    return count;
  }

  clearFormRecoveryData(): number {
    const count = this.core.formRecovery.clearAll();
    for (const leaf of this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)) {
      if (leaf.view instanceof BrowserView) void leaf.view.resetFormRecoveryCaptureBaseline();
    }
    this.core.scheduleSave();
    return count;
  }

  clearPermissionDecisions(): number {
    const count = this.core.permissions.clearAll();
    this.core.scheduleSave();
    return count;
  }

  async clearContainerSession(containerId: ContainerId): Promise<boolean> {
    const container = this.core.containers.find(containerId);
    if (!container) return false;
    const cleared = await this.sessionDataAdapter.clearPartition(container.partition);
    if (!cleared) {
      new Notice(t("Could not clear browsing data for “{v0}”.", { v0: container.name }));
      return false;
    }
    this.core.permissions.resetContainer(containerId);
    this.core.scheduleSave();
    new Notice(t("Cleared browsing data and saved permissions for “{v0}”.", { v0: container.name }));
    return true;
  }

  captureSessionCheckpoint(): void {
    const leaves = this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE).flatMap((leaf) => {
      const state = leaf.view.getState() as BrowserLeafViewState;
      if (!(leaf.view instanceof BrowserView)) {
        const previous = this.core.state.sessionCheckpoint.leaves.find((saved) => saved.sourceLifecycleId === state.lifecycleId);
        if (!state.lifecycleId || !state.url) return previous ? [previous] : [];
        return [{ ...previous, ...state, sourceLifecycleId: state.lifecycleId, url: state.url,
          containerId: state.containerId || this.core.settings().defaultContainerId,
          pinned: state.pinned ?? false, manualRetention: state.manualRetention ?? "default" }];
      }
      return [{
        title: state.title,
        faviconDataUrl: state.faviconDataUrl,
        sourceLifecycleId: state.lifecycleId || leaf.view.lifecycleIdentity(),
        url: state.url || leaf.view.currentUrl(),
        containerId: state.containerId || this.core.settings().defaultContainerId,
        siteAssignmentBypassOrigin: state.siteAssignmentBypassOrigin,
        siteAssignmentBypassReason: state.siteAssignmentBypassReason,
        pinned: state.pinned ?? false,
        manualRetention: state.manualRetention ?? "default",
        internalSurface: state.internalSurface,
        transientHistory: state.transientHistory,
        transientIndex: state.transientIndex,
      }];
    });
    // The watchdog also calls this method. Avoid changing capturedAt and
    // forcing a plugin data write when only time or volatile page titles differ.
    // Closing all browser tabs is a real state transition and is persisted.
    const previous = this.core.state.sessionCheckpoint;
    const next = { capturedAt: Date.now(), leaves };
    if (semanticSessionFingerprint(previous) !== semanticSessionFingerprint(next)) {
      this.core.setSessionCheckpoint(next);
    }
  }

  async restorePreviousSession(notify: boolean): Promise<void> {
    const checkpoint = this.previousSessionCheckpoint;
    if (!checkpoint.leaves.length) {
      if (notify) new Notice(t("No previous browser session is available."));
      return;
    }
    const leavesToRestore = this.pendingPreviousSessionLeaves();
    if (!leavesToRestore.length) {
      if (notify) new Notice(t("The previous browser session is already restored."));
      return;
    }
    // Even a non-revealed new tab can become active in certain host versions.
    // Keep the previous active leaf as the visible workspace when restoring
    // silently in the background.
    const activeBefore = notify ? null : this.app.workspace.activeLeaf;
    try {
      for (const saved of leavesToRestore) {
        const leaf = await this.openBrowser({
        url: saved.url,
        containerId: saved.containerId,
        restoredFromLeafId: saved.sourceLifecycleId,
        // Background startup repair must not steal the user's active tab.
        reveal: notify,
        state: {
          title: saved.title,
          faviconDataUrl: saved.faviconDataUrl,
          pinned: saved.pinned,
          manualRetention: saved.manualRetention,
          siteAssignmentBypassOrigin: saved.siteAssignmentBypassOrigin,
          siteAssignmentBypassReason: saved.siteAssignmentBypassReason,
          internalSurface: saved.internalSurface,
          transientHistory: saved.transientHistory,
          transientIndex: saved.transientIndex,
        },
      });
        leaf.setPinned(saved.pinned);
      }
    } finally {
      if (!notify && activeBefore && this.app.workspace.activeLeaf !== activeBefore) {
        let stillPresent = false;
        this.app.workspace.iterateAllLeaves((leaf) => {
          if (leaf === activeBefore) stillPresent = true;
        });
        if (stillPresent) this.app.workspace.setActiveLeaf(activeBefore, { focus: false });
      }
    }
    if (notify) new Notice(t("Restored {v0} browser tab(s).", { v0: leavesToRestore.length }));
  }

  private async reconcileInitialSession(): Promise<void> {
    if (this.unloading) return;
    await this.restorePreviousSession(false);
    if (this.unloading) return;
    this.captureSessionCheckpoint();
    this.app.workspace.requestSaveLayout();
    await this.core.flush();
  }

  private liveSessionRepresentations() {
    return this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE).map((leaf) => {
      // A deferred view has not constructed a BrowserView: ask Obsidian for its saved state.
      const state = (leaf.view instanceof BrowserView
        ? leaf.view.getState()
        : leaf.getViewState().state) as BrowserLeafViewState | undefined;
      return {
        lifecycleId: state?.lifecycleId ?? "",
        restoredFromLeafId: state?.sessionSourceLeafId ?? state?.restoredFromLeafId,
        state,
      };
    });
  }

  private currentSessionReconciliationPlan(checkpoint = this.previousSessionCheckpoint) {
    return planSessionReconciliation(checkpoint, this.liveSessionRepresentations());
  }

  private pendingPreviousSessionLeaves() {
    return this.currentSessionReconciliationPlan().missing;
  }

  applyTabStyle(): void {
    const settings = this.core.settings();
    const policy = resolveTabLayoutPolicy(settings.tabStyle);
    for (const leaf of this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)) {
      const state = leaf.view.getState() as BrowserLeafViewState;
      if (!(leaf.view instanceof BrowserView)) {
        const saved = this.core.state.history.leaves[state.lifecycleId ?? state.restoredFromLeafId ?? ""];
        const savedEntry = state.transientHistory?.[state.transientIndex ?? state.transientHistory.length - 1];
        const title = state.title || (savedEntry?.kind === "web" ? savedEntry.title : undefined) || saved?.lastTitle || state.url || t("Browser");
        this.tabStripAdapter.refreshLeafHeader(leaf, false, title);
        const favicon = typeof state.faviconDataUrl === "string" && state.faviconDataUrl.length < 350000 && /^data:image\/(?:png|jpeg|webp|gif);base64,[a-zA-Z0-9+/=]+$/.test(state.faviconDataUrl) ? state.faviconDataUrl : undefined;
        this.tabStripAdapter.applyLeafFavicon(leaf, favicon);
        (leaf as typeof leaf & { tabHeaderEl?: HTMLElement }).tabHeaderEl?.addClass("ubc-browser-tab-pending");
      }
      const container = settings.containerMode !== "off" && state.containerId
        ? this.core.containers.find(state.containerId)
        : undefined;
      this.tabStripAdapter.applyLeafStyle(
        leaf,
        policy,
        settings.tabStripIntegrationEnabled,
        Boolean(state.pinned),
        container?.color,
      );
    }
    // Clean stale classes left by older releases from every pane, including
    // native sidebars and panes that no longer contain a browser view.
    this.tabStripAdapter.refreshAllStrips(this.app.workspace);
    this.revealActiveTab();
  }

  private revealActiveTab(): void {
    const leaf = this.app.workspace.activeLeaf;
    if (leaf) this.tabStripAdapter.revealActiveTab(leaf);
  }

  refreshLoadingShields(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)) {
      if (leaf.view instanceof BrowserView) leaf.view.refreshLoadingShield();
    }
  }

  applyAccessibilityClasses(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)) {
      if (leaf.view instanceof BrowserView) leaf.view.applyAccessibility();
    }
  }

  refreshBrowserViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)) {
      const view = leaf.view;
      if (view instanceof BrowserView) {
        view.renderFavoritesBar();
        view.refreshRecoveryNotification();
        view.refreshHomeData();
      }
    }
  }

  private refreshHomeViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)) {
      if (leaf.view instanceof BrowserView) leaf.view.refreshHomeData();
    }
  }

  refreshBrowserZoom(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)) {
      if (leaf.view instanceof BrowserView) leaf.view.refreshZoom();
    }
  }

  refreshContainerPresentation(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)) {
      if (leaf.view instanceof BrowserView) leaf.view.refreshContainerPresentation();
    }
  }

  refreshFormRecoveryInstrumentation(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)) {
      if (leaf.view instanceof BrowserView) void leaf.view.syncFormRecoveryInstrumentation();
    }
  }

  openSettings(): void {
    if (!this.settingsAdapter.openPluginSettings(this.app, this.manifest.id)) {
      new Notice(t("Open Obsidian Settings → Community plugins → Unified Browser Core."));
    }
  }

  async importObsidianBookmarks(notify = true): Promise<{
    available: boolean;
    added: number;
    reused: number;
    foldersCreated: number;
    skippedNonWeb: number;
  }> {
    const snapshot = await this.bookmarksAdapter.scan();
    if (!snapshot.available) {
      if (notify) new Notice(t("Obsidian Bookmarks is unavailable or has no readable bookmark data."));
      return { available: false, added: 0, reused: 0, foldersCreated: 0, skippedNonWeb: 0 };
    }

    const imported = this.core.bookmarks.importWebBookmarks(snapshot.entries);
    if (imported.added || imported.foldersCreated) {
      this.core.scheduleSave();
      this.refreshBrowserViews();
    }
    if (notify) {
      const parts = [
        imported.added ? `Imported ${imported.added} web bookmark${imported.added === 1 ? "" : "s"}` : "No new web bookmarks",
        imported.reused ? `${imported.reused} already present` : "",
        imported.foldersCreated ? `${imported.foldersCreated} folder${imported.foldersCreated === 1 ? "" : "s"} created` : "",
        snapshot.skippedNonWeb ? `${snapshot.skippedNonWeb} non-web item${snapshot.skippedNonWeb === 1 ? "" : "s"} left in Obsidian Bookmarks` : "",
      ].filter(Boolean);
      new Notice(parts.join(" · "));
    }
    return { available: true, ...imported, skippedNonWeb: snapshot.skippedNonWeb };
  }

  refreshLanguage(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE)) {
      if (leaf.view instanceof BrowserView) leaf.view.refreshLanguage();
    }
  }

  async importWebViewerBookmarks(notify = true): Promise<{
    available: boolean;
    added: number;
    reused: number;
    skippedInvalid: number;
  }> {
    const snapshot = await this.webViewerBookmarksAdapter.scan();
    if (!snapshot.available) {
      if (notify) new Notice(t("Web viewer Bookmarks has no readable data in this vault."));
      return { available: false, added: 0, reused: 0, skippedInvalid: 0 };
    }

    const imported = this.core.bookmarks.importWebBookmarks(snapshot.entries);
    if (imported.added) {
      this.core.scheduleSave();
      this.refreshBrowserViews();
    }
    if (notify) {
      const parts = [
        imported.added ? `Imported ${imported.added} bookmark${imported.added === 1 ? "" : "s"}` : "No new bookmarks",
        imported.reused ? `${imported.reused} already present` : "",
        snapshot.skippedInvalid ? `${snapshot.skippedInvalid} invalid item${snapshot.skippedInvalid === 1 ? "" : "s"} skipped` : "",
      ].filter(Boolean);
      new Notice(parts.join(" · "));
    }
    return { available: true, added: imported.added, reused: imported.reused, skippedInvalid: snapshot.skippedInvalid };
  }

  async migrateFromSurfing(): Promise<void> {
    if (this.surfingMigrationRunning) return;
    this.surfingMigrationRunning = true;
    try {
      const previous = this.core.state.surfingMigration;
      if (previous?.completedAt) {
        new Notice(t("Surfing migration already completed. Backup: {v0}", { v0: previous.backupPath }));
        return;
      }
      const snapshot = previous ? null : await this.surfingMigrationAdapter.scan();
      if (snapshot && !snapshot.settingsFound && !snapshot.bookmarksFound && snapshot.tabs.length === 0) {
        new Notice(t("No Surfing data was found in this vault. Run migration before uninstalling Surfing."));
        return;
      }
      if (snapshot && (snapshot.settingsFound && !snapshot.settings || snapshot.bookmarksFound && !snapshot.bookmarksValid)) {
        new Notice(t("Surfing data could not be read safely. No changes were made."));
        return;
      }
      const tabs = previous?.tabs ?? snapshot?.tabs ?? [];
      const message = previous
        ? `Resume the interrupted Surfing migration? ${tabs.length - previous.completedTabKeys.length} tab(s) remain.`
        : `Adopt Surfing's persistent browsing profile, import ${snapshot!.bookmarks.length} bookmark(s), ` +
          `apply compatible settings and open ${tabs.length} saved tab(s)? Browser Core will save a backup first. ` +
          `Surfing data will remain untouched.${snapshot!.warnings.length ? ` Warnings: ${snapshot!.warnings.join(" ")}` : ""}`;
      const confirmed = await confirmAction(this.app, t("Migrate from Surfing"), message, t("Migrate"));
      if (!confirmed) return;

      let record = previous;
      if (!record && snapshot) {
        const vault = this.app.vault as typeof this.app.vault & { configDir?: string };
        const configDir = vault.configDir || ".obsidian";
        const backupPath = `${configDir}/plugins/${this.manifest.id}/surfing-migration-backup-${Date.now()}.json`;
        await this.app.vault.adapter.write(backupPath, JSON.stringify({
          format: "ubc-surfing-migration-backup-v1",
          savedAt: Date.now(),
          ubcBeforeMigration: this.core.state,
          surfingSettings: snapshot.settings,
          surfingBookmarks: snapshot.bookmarksRaw,
          surfingTabs: snapshot.tabs,
          sourcePartition: snapshot.sourcePartition,
        }, null, 2));

        const container = this.core.containers.list().find((candidate) => candidate.partition === snapshot.sourcePartition)
          ?? this.core.containers.create("Surfing profile", "#8a75d6", "globe");
        container.partition = snapshot.sourcePartition;
        const previousDefaultContainerId = this.core.settings().defaultContainerId;
        record = {
          sourcePartition: snapshot.sourcePartition,
          surfingContainerId: container.id,
          previousDefaultContainerId,
          backupPath,
          startedAt: Date.now(),
          tabs,
          completedTabKeys: [],
          historyLeafIds: {},
          initialImportComplete: false,
          bookmarksAdded: 0,
          bookmarksReused: 0,
          settingsImported: false,
        };
        this.core.state.surfingMigration = record;
        await this.core.flush();
      }
      if (!record) throw new Error("Migration state was not initialized.");

      if (!record.initialImportComplete) {
        let settings = snapshot?.settings ?? null;
        let bookmarks = snapshot?.bookmarks ?? [];
        let folderPaths = snapshot?.folderPaths ?? [];
        if (!snapshot) {
          const backup = JSON.parse(await this.app.vault.adapter.read(record.backupPath)) as {
            surfingSettings: Record<string, unknown> | null;
            surfingBookmarks: unknown;
          };
          settings = backup.surfingSettings;
          const parsed = normalizeSurfingBookmarks(backup.surfingBookmarks);
          if (backup.surfingBookmarks != null && !parsed.valid) {
            throw new Error("The Surfing bookmark backup could not be read safely.");
          }
          bookmarks = parsed.entries;
          folderPaths = surfingFolderPaths(backup.surfingBookmarks);
        }
        const searchUrlTemplate = surfingSearchTemplate(settings);
        const bookmarkManager = settings?.bookmarkManager;
        this.core.updateSettings({
          defaultContainerId: record.surfingContainerId,
          homeSearchMode: "web",
          ...(searchUrlTemplate ? { searchUrlTemplate } : {}),
          ...(bookmarkManager && typeof bookmarkManager === "object" && "openBookMark" in bookmarkManager &&
            typeof bookmarkManager.openBookMark === "boolean"
            ? { showFavoritesBar: bookmarkManager.openBookMark } : {}),
        });
        for (const path of folderPaths) this.core.bookmarks.ensureFolderPath(path);
        const imported = this.core.bookmarks.importWebBookmarks(bookmarks);
        record.bookmarksAdded = imported.added;
        record.bookmarksReused = imported.reused;
        record.settingsImported = Boolean(settings);
        record.initialImportComplete = true;
        await this.core.flush();
      }

      for (const tab of record.tabs) {
        if (record.completedTabKeys.includes(tab.sourceKey)) continue;
        let historyLeafId = record.historyLeafIds[tab.sourceKey];
        if (!historyLeafId) {
          historyLeafId = createId("surfing-history");
          this.core.history.beginLeaf({
            leafId: historyLeafId,
            containerId: record.surfingContainerId,
            url: tab.history[0]?.url ?? tab.url,
            title: tab.title,
          });
          const importedNodes: string[] = [];
          for (const entry of tab.history) {
            if (entry.kind !== "web") continue;
            const node = this.core.history.addNavigation({
              leafId: historyLeafId,
              containerId: record.surfingContainerId,
              url: entry.url,
              title: entry.title,
            });
            importedNodes.push(node.id);
          }
          const activeNodeId = importedNodes[tab.historyIndex];
          if (activeNodeId) {
            this.core.state.history.currentByLeaf[historyLeafId] = activeNodeId;
            this.core.history.touchLeaf(historyLeafId, { lastUrl: tab.url, lastTitle: tab.title });
          }
          this.core.history.closeLeaf(historyLeafId, "replaced");
          record.historyLeafIds[tab.sourceKey] = historyLeafId;
          await this.core.flush();
        }
        const alreadyOpen = this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE).some((candidate) => {
          const state = candidate.getViewState().state as BrowserLeafViewState | undefined;
          return state?.restoredFromLeafId === historyLeafId && state.url === tab.url;
        });
        if (alreadyOpen) {
          record.completedTabKeys.push(tab.sourceKey);
          await this.core.flush();
          continue;
        }
        const leaf = await this.openBrowser({
          url: tab.url,
          containerId: record.surfingContainerId,
          restoredFromLeafId: historyLeafId,
          reveal: tab.active,
          state: { pinned: tab.pinned, transientHistory: tab.history, transientIndex: tab.historyIndex },
        });
        leaf.setPinned(tab.pinned);
        record.completedTabKeys.push(tab.sourceKey);
        await this.core.flush();
      }
      record.completedAt = Date.now();
      this.refreshBrowserViews();
      this.refreshContainerPresentation();
      if (this.sessionCheckpointArmed) this.captureSessionCheckpoint();
      await this.core.flush();
      new Notice(`Surfing migration complete: ${record.bookmarksAdded} bookmark(s) added, ` +
        `${record.tabs.length} tab(s) opened. Backup: ${record.backupPath}`, 12000);
    } catch (error) {
      console.error("Unified Browser Core: Surfing migration failed.", error);
      new Notice(t("Surfing migration stopped. Source data was not deleted; run the command again to resume."), 12000);
    } finally {
      this.surfingMigrationRunning = false;
    }
  }

  private async openFromApi(url: string, options: BrowserOpenOptions = {}): Promise<void> {
    const disposition = options.disposition ?? "new-tab";
    if (disposition === "current") {
      const current = this.activeBrowserView();
      if (current && (!options.containerId || current.getState().containerId === options.containerId)) {
        current.navigate(url);
        return;
      }
    }
    await this.openBrowser({
      url,
      containerId: options.containerId,
      reveal: disposition !== "background",
      placement: disposition === "new-window" ? "window" : "tab",
    });
  }

  private browserTabSnapshots(): BrowserTabSnapshot[] {
    const activeLeaf = this.app.workspace.activeLeaf;
    return this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE).flatMap((leaf) => {
      if (!(leaf.view instanceof BrowserView)) return [];
      const state = leaf.view.getState();
      const id = state.lifecycleId || leaf.view.lifecycleIdentity();
      return [{
        id,
        lifecycleId: id,
        title: leaf.view.getDisplayText(),
        url: leaf.view.currentUrl(),
        containerId: state.containerId || this.core.settings().defaultContainerId,
        pinned: state.pinned ?? false,
        active: leaf === activeLeaf,
      }];
    });
  }

  private browserBookmarkSnapshots(query?: string): BrowserBookmarkSnapshot[] {
    const entries = query ? this.core.bookmarks.search(query) : this.core.bookmarks.allBookmarks();
    return entries.map(toBookmarkSnapshot);
  }

  private async activateBrowserTab(id: string): Promise<boolean> {
    const leaf = this.browserLeafByLifecycleId(id);
    if (!leaf) return false;
    await this.app.workspace.revealLeaf(leaf);
    return true;
  }

  private closeBrowserTab(id: string): boolean {
    const leaf = this.browserLeafByLifecycleId(id);
    if (!leaf) return false;
    leaf.detach();
    return true;
  }

  private browserLeafByLifecycleId(id: string): WorkspaceLeaf | undefined {
    return this.app.workspace.getLeavesOfType(BROWSER_VIEW_TYPE).find((leaf) => {
      return leaf.view instanceof BrowserView && leaf.view.lifecycleIdentity() === id;
    });
  }

  private browserCapabilities(): BrowserCapabilitySnapshot {
    return {
      apiVersion: 5,
      runtime: "managed-webview",
      isolatedContainers: true,
      siteContainerAssignments: true,
      graphHistory: true,
      richRestore: RICH_NAVIGATION_RESTORE_ENABLED ? "best-effort" : "disabled",
      formRecovery: true,
      permissions: "best-effort",
      internalSurfaces: true,
      bookmarkVisuals: true,
      favorites: true,
    };
  }

  private cycleBrowserTab(delta: -1 | 1): void {
    const active = this.app.workspace.activeLeaf;
    const leaves = this.browserTabsInActiveGroup();
    if (leaves.length < 2) return;
    const index = active ? leaves.indexOf(active) : -1;
    if (index < 0) return;
    const target = leaves[(index + delta + leaves.length) % leaves.length];
    if (target) this.app.workspace.revealLeaf(target);
  }

  private browserTabsInActiveGroup(): WorkspaceLeaf[] {
    const active = this.app.workspace.activeLeaf;
    if (!(active?.view instanceof BrowserView)) return [];
    return this.tabStripAdapter
      .leavesInSameGroup(active)
      .filter((leaf) => leaf.view instanceof BrowserView);
  }

  openBrowserTabSearch(): void {
    new TabSearchModal(this.app, this).open();
  }

  openQuickSwitcher(): void {
    if (!this.commandAdapter.openQuickSwitcher(this.app)) {
      new Notice(t("Obsidian Quick Switcher is not available."));
    }
  }

  private showTabStripMenu(event: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((item) => item.setTitle(t("New browser tab")).setIcon("plus").onClick(() => void this.openBrowser()));
    for (const container of this.core.containers.list()) {
      menu.addItem((item) =>
        item
          .setTitle("New tab in " + container.name)
          .setIcon("box")
          .onClick(() => void this.openBrowser({ url: "browser://home", containerId: container.id })),
      );
    }
    const closed = this.core.history.recentlyClosed(1)[0];
    menu.addItem((item) =>
      item
        .setTitle(t("Reopen closed tab"))
        .setIcon("rotate-ccw")
        .setDisabled(!closed)
        .onClick(() => { if (closed) void this.restoreLeaf(closed.id); }),
    );
    menu.addItem((item) => item.setTitle(t("Search browser tabs")).setIcon("search").onClick(() => this.openBrowserTabSearch()));
    menu.addItem((item) => item.setTitle(t("Open Quick Switcher")).setIcon("file-search-2").onClick(() => this.openQuickSwitcher()));
    const active = this.activeBrowserView();
    menu.addItem((item) =>
      item
        .setTitle(t("Bookmark all open browser tabs"))
        .setIcon("book-marked")
        .setDisabled(!active)
        .onClick(() => active?.bookmarkAllOpenTabs()),
    );
    menu.addItem((item) =>
      item
        .setTitle(t("Restore previous browser session"))
        .setDisabled(this.pendingPreviousSessionLeaves().length === 0)
        .onClick(() => void this.restorePreviousSession(true)),
    );
    menu.addSeparator();
    for (const style of ["firefox", "chrome"] as const) {
      menu.addItem((item) =>
        item
          .setTitle("Tab style: " + (style === "firefox" ? "Firefox" : "Chrome"))
          .setChecked(this.core.settings().tabStyle === style)
          .onClick(() => {
            this.core.updateSettings({ tabStyle: style });
            this.applyTabStyle();
          }),
      );
    }
    menu.showAtMouseEvent(event);
  }

  private activeBrowserView(): BrowserView | undefined {
    const leaf = this.app.workspace.activeLeaf;
    return leaf?.view instanceof BrowserView ? leaf.view : undefined;
  }
}

function toBookmarkSnapshot(bookmark: BookmarkEntry): BrowserBookmarkSnapshot {
  return {
    id: bookmark.id,
    parentId: bookmark.parentId,
    title: bookmark.title,
    url: bookmark.url,
    favorite: bookmark.favorite,
    visualKind: bookmark.visualKind,
    visualValue: bookmark.visualValue,
    faviconUrl: bookmark.faviconUrl,
  };
}

function toHistorySnapshot(node: NavigationNode): BrowserHistoryEntrySnapshot {
  return {
    id: node.id,
    tabId: node.leafId,
    containerId: node.containerId,
    timestamp: node.timestamp,
    title: node.title,
    url: node.url,
  };
}
