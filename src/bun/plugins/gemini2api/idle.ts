/**
 * Counts down while a managed gateway sits unused and shuts it down, then lets
 * the next run start it again.
 *
 * Nothing here talks to the user: the process is either up or it is not, and
 * the only trace is a line in the plugin's log. The countdown is restarted by
 * `touch()`, which the host calls around every run that reaches this provider.
 */

export interface IdleTimer {
  cancel(): void;
}

export interface IdleGuardOptions {
  /** How long to wait before pausing, or null when the user turned pausing off. */
  delayMs(): number | null;
  /** True while a run is in flight, so the process has to stay up. */
  busy(): boolean;
  /** True while the managed process is actually running. */
  running(): boolean;
  pause(): Promise<void>;
  log(line: string): void;
  /** `setTimeout` in production; injected so tests never wait on a clock. */
  schedule?: (run: () => void, ms: number) => IdleTimer;
  /** Clock; injected for tests. */
  now?: () => number;
  /** Called when the countdown is re-armed, cancelled, or fires. */
  onChange?: () => void;
}

export interface IdleSnapshot {
  /** Epoch ms when the countdown will pause the process, or null when none is armed. */
  pausesAt: number | null;
  /** Epoch ms when the countdown last paused the process; cleared by `cancel()`. */
  pausedAt: number | null;
  /** The configured delay, or null when pausing is off. */
  delayMs: number | null;
}

const defaultSchedule = (run: () => void, ms: number): IdleTimer => {
  const timer = setTimeout(run, ms);
  // The app's lifetime is not this timer's business.
  (timer as { unref?: () => void }).unref?.();
  return { cancel: () => clearTimeout(timer) };
};

export class IdleGuard {
  private timer: IdleTimer | null = null;
  private pausesAt: number | null = null;
  private pausedAt: number | null = null;

  constructor(private readonly options: IdleGuardOptions) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  snapshot(): IdleSnapshot {
    return {
      pausesAt: this.pausesAt,
      pausedAt: this.pausedAt,
      delayMs: this.options.delayMs(),
    };
  }

  /**
   * Restarts the countdown. Called after a run, after a start, and when the
   * plugin's settings change, because any of those resets what "idle" means.
   */
  touch(): void {
    this.clearTimer();
    const delay = this.options.delayMs();
    if (delay !== null) {
      const schedule = this.options.schedule ?? defaultSchedule;
      this.pausesAt = this.now() + delay;
      this.timer = schedule(() => {
        void this.fire(delay);
      }, delay);
    }
    this.options.onChange?.();
  }

  /** Stops the countdown and forgets an earlier pause (a manual stop or start). */
  cancel(): void {
    this.clearTimer();
    this.pausedAt = null;
    this.options.onChange?.();
  }

  private clearTimer(): void {
    this.timer?.cancel();
    this.timer = null;
    this.pausesAt = null;
  }

  private async fire(delay: number): Promise<void> {
    this.timer = null;
    this.pausesAt = null;
    // A run that began inside the window owns the process; wait out another one.
    if (this.options.busy()) {
      this.touch();
      return;
    }
    if (!this.options.running()) {
      this.options.onChange?.();
      return;
    }
    await this.options.pause();
    this.pausedAt = this.now();
    this.options.log(`paused after ${formatDelay(delay)} without a run`);
    this.options.onChange?.();
  }
}

/** `120` minutes reads better as `2h` in the log than as a number of minutes. */
export function formatDelay(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = minutes / 60;
  return Number.isInteger(hours) ? `${hours}h` : `${hours.toFixed(1)}h`;
}
