/**
 * Always-on workspace continuity without modal prompts.
 *
 * Bursts of rapid tab/URL/layout changes are debounced, but a maximum-latency
 * ceiling prevents continuous interaction from starving persistence. A periodic
 * watchdog catches state changes (for example a search query) that do not emit
 * Obsidian layout-change events.
 */
export interface ContinuityClock {
  now(): number;
  setTimeout(fn: () => void, delayMs: number): number;
  clearTimeout(id: number): void;
  setInterval(fn: () => void, intervalMs: number): number;
  clearInterval(id: number): void;
}

export interface ContinuitySchedulePolicy {
  debounceMs: number;
  maximumDelayMs: number;
  watchdogMs: number;
  initialDelayMs: number;
}

export const DEFAULT_CONTINUITY_POLICY: ContinuitySchedulePolicy = {
  debounceMs: 8_000,
  maximumDelayMs: 30_000,
  watchdogMs: 45_000,
  initialDelayMs: 6_000,
};

export class WorkspaceContinuityScheduler {
  private active = false;
  private timer: number | undefined;
  private heartbeat: number | undefined;
  private firstDirtyAt: number | undefined;
  private dueAt: number | undefined;
  private capturing = false;
  private rerun = false;

  constructor(
    private readonly clock: ContinuityClock,
    private readonly capture: () => Promise<void>,
    private readonly policy: ContinuitySchedulePolicy = DEFAULT_CONTINUITY_POLICY,
    private readonly onFailure: (error: unknown) => void = () => {},
  ) {
    if (policy.debounceMs < 0 || policy.maximumDelayMs < policy.debounceMs
      || policy.watchdogMs <= 0 || policy.initialDelayMs < 0) {
      throw new Error("Invalid workspace continuity schedule policy");
    }
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.heartbeat = this.clock.setInterval(() => this.request(true), this.policy.watchdogMs);
    this.requestAt(this.clock.now() + this.policy.initialDelayMs);
  }

  /** Called for both UBC navigation and any host workspace layout event. */
  changed(): void {
    this.request(false);
  }

  /** Read-only heartbeat; catches changes without native events. */
  check(): void {
    this.request(true);
  }

  private request(isWatchdog: boolean): void {
    if (!this.active) return;
    const now = this.clock.now();
    if (isWatchdog) {
      // The watchdog cannot indefinitely defer a queued user change.
      this.requestAt(this.firstDirtyAt === undefined
        ? now : Math.min(now, this.dueAt ?? now));
      return;
    }
    if (this.firstDirtyAt === undefined) this.firstDirtyAt = now;
    this.requestAt(Math.min(now + this.policy.debounceMs,
      this.firstDirtyAt + this.policy.maximumDelayMs));
  }

  private requestAt(target: number): void {
    if (!this.active) return;
    if (this.capturing) {
      this.rerun = true;
      return;
    }
    this.dueAt = target;
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined;
      this.dueAt = undefined;
      this.firstDirtyAt = undefined;
      void this.execute();
    }, Math.max(0, target - this.clock.now()));
  }

  private async execute(): Promise<void> {
    if (!this.active) return;
    if (this.capturing) {
      this.rerun = true;
      return;
    }
    this.capturing = true;
    try {
      await this.capture();
    } catch (error) {
      this.onFailure(error);
    } finally {
      this.capturing = false;
      if (this.active && this.rerun) {
        this.rerun = false;
        this.requestAt(this.clock.now() + this.policy.debounceMs);
      }
    }
  }

  stop(): void {
    this.active = false;
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    if (this.heartbeat !== undefined) this.clock.clearInterval(this.heartbeat);
    this.timer = undefined;
    this.heartbeat = undefined;
    this.firstDirtyAt = undefined;
    this.dueAt = undefined;
    this.rerun = false;
  }

  get running(): boolean {
    return this.active;
  }
}
