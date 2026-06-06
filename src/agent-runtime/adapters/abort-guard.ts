/**
 * Shared abort + timeout guard for the `codex` and `ai-sdk` adapters. Both
 * wrap a single in-flight operation (a subprocess, an in-process
 * `generateText` call) that must be cancelled when either the caller's
 * external {@link AbortSignal} fires or a per-run timeout elapses, and both
 * need the *same* TOCTOU-safe setup. Encapsulating it here removes the
 * drift-prone duplication of that correctness-critical ~15-line block.
 *
 * The `claude-code` adapter deliberately does **not** use this guard: its
 * abort path is entangled with stall detection (an extra `abort()` driven by
 * an idle-output watchdog), so it keeps its own bespoke wiring.
 */

/**
 * Precedence-resolved outcome of a settled guard. External abort wins over
 * timeout when both fired in a tight race — the caller-driven cancel is the
 * more-specific cause. `null` means the work finished without either firing.
 */
export type GuardOutcome = "aborted" | "timeout" | null;

/**
 * Wires an {@link AbortController} to an external signal and a timeout timer.
 *
 * Construct it just before starting the guarded operation, thread
 * {@link abortSignal} into that operation, then call {@link settle} once the
 * operation resolves (or throws) to stop the timer, detach the listener, and
 * read the outcome.
 */
export class AbortTimeoutGuard {
  private readonly controller = new AbortController();
  /**
   * True when the external signal was *already* aborted at construction.
   * The caller should short-circuit with an `aborted` result and must not
   * start the guarded operation — no timer is armed in this case.
   */
  readonly preAborted: boolean;

  private completed = false;
  private timedOut = false;
  private aborted = false;
  private readonly timer: ReturnType<typeof setTimeout> | null;
  private readonly signal: AbortSignal | undefined;

  private readonly onExternalAbort = (): void => {
    if (this.completed) return;
    this.aborted = true;
    this.controller.abort();
  };

  constructor(signal: AbortSignal | undefined, timeoutMs: number) {
    this.signal = signal;
    // Register the external-abort listener FIRST, then re-check
    // `signal.aborted`. This closes the TOCTOU window where an abort fired
    // between the check and the listener install would be lost — the listener
    // would never run, the operation would complete against an unwatched
    // signal, and the status would be reported as `ok` / `timeout` instead of
    // `aborted`.
    signal?.addEventListener("abort", this.onExternalAbort);
    if (signal?.aborted) {
      signal.removeEventListener("abort", this.onExternalAbort);
      this.preAborted = true;
      this.timer = null;
      return;
    }
    this.preAborted = false;
    this.timer = setTimeout(() => {
      if (this.completed) return;
      this.timedOut = true;
      this.controller.abort();
    }, timeoutMs);
  }

  /** Signal to thread into the guarded subprocess / `generateText` call. */
  get abortSignal(): AbortSignal {
    return this.controller.signal;
  }

  /**
   * Freeze state, clear the timer, and detach the external-abort listener.
   * Idempotent and safe to call on the error path too. Returns the
   * precedence-resolved {@link GuardOutcome}.
   */
  settle(): GuardOutcome {
    this.completed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.signal?.removeEventListener("abort", this.onExternalAbort);
    if (this.aborted) return "aborted";
    if (this.timedOut) return "timeout";
    return null;
  }
}
