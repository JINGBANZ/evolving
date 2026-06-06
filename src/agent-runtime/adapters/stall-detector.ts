/**
 * Event-stream stall detector for the `claude-code` adapter. The CLI emits a
 * JSONL event stream on stdout; if that stream goes silent for longer than a
 * threshold the agent has wedged and the run must be aborted. This is the one
 * piece of correctness-critical machinery the shared {@link AbortTimeoutGuard}
 * deliberately does *not* cover (its abort path is entangled with this idle
 * watchdog), so encapsulating it here removes the last bespoke timer wiring
 * from `runOnce`.
 *
 * Construct it just before the guarded subprocess starts, call {@link bump} on
 * every proof-of-life line, call {@link stop} once the child closes, then read
 * {@link isStalled} to learn whether the threshold was breached.
 */
export class StallDetector {
  private lastEventAt = Date.now();
  private stalled = false;
  /** Short-circuits a queued poll callback after {@link stop}, so a tick that
   * fired just before teardown cannot flag a stall on an already-closed run. */
  private completed = false;
  private readonly interval: ReturnType<typeof setInterval>;

  /**
   * @param thresholdMs Inactivity window after which the stream is considered
   *   stalled.
   * @param onStall Invoked once when the window is first exceeded — the
   *   `claude-code` adapter wires this to its `AbortController.abort()`.
   */
  constructor(thresholdMs: number, onStall: () => void) {
    // Poll at half the threshold so a real stall is caught within
    // `thresholdMs * 1.5` worst-case. Resets implicitly on every `bump`.
    this.interval = setInterval(
      () => {
        if (this.completed) return;
        if (Date.now() - this.lastEventAt > thresholdMs) {
          this.stalled = true;
          onStall();
        }
      },
      Math.max(1, Math.floor(thresholdMs / 2)),
    );
  }

  /** Record proof of life, resetting the inactivity window. */
  bump(): void {
    this.lastEventAt = Date.now();
  }

  /** Stop the poll timer. Idempotent and safe on the error path. */
  stop(): void {
    this.completed = true;
    clearInterval(this.interval);
  }

  /** True once the inactivity threshold was breached before {@link stop}. */
  get isStalled(): boolean {
    return this.stalled;
  }
}
