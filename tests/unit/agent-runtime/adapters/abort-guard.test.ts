import { describe, expect, it } from "bun:test";
import { AbortTimeoutGuard } from "../../../../src/agent-runtime/adapters/abort-guard.js";

describe("AbortTimeoutGuard", () => {
  it("reports preAborted and arms no timer when the signal is already aborted", () => {
    const guard = new AbortTimeoutGuard(AbortSignal.abort(), 1000);
    expect(guard.preAborted).toBe(true);
    // No timer was armed, so settling sees neither abort nor timeout.
    expect(guard.settle()).toBeNull();
  });

  it("is not preAborted for a fresh signal and exposes a live abortSignal", () => {
    const controller = new AbortController();
    const guard = new AbortTimeoutGuard(controller.signal, 1000);
    expect(guard.preAborted).toBe(false);
    expect(guard.abortSignal.aborted).toBe(false);
    expect(guard.settle()).toBeNull();
  });

  it("works with no external signal", () => {
    const guard = new AbortTimeoutGuard(undefined, 1000);
    expect(guard.preAborted).toBe(false);
    expect(guard.settle()).toBeNull();
  });

  it("settles as 'aborted' when the external signal fires mid-flight", () => {
    const controller = new AbortController();
    const guard = new AbortTimeoutGuard(controller.signal, 1000);
    controller.abort();
    expect(guard.abortSignal.aborted).toBe(true);
    expect(guard.settle()).toBe("aborted");
  });

  it("settles as 'timeout' when the timer fires before completion", async () => {
    const guard = new AbortTimeoutGuard(undefined, 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(guard.abortSignal.aborted).toBe(true);
    expect(guard.settle()).toBe("timeout");
  });

  it("ignores a timer that fires after settle (no status flip on a real result)", async () => {
    const guard = new AbortTimeoutGuard(undefined, 1);
    expect(guard.settle()).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The timer callback short-circuits on `completed`, leaving the signal unaborted.
    expect(guard.abortSignal.aborted).toBe(false);
  });

  it("ignores an external abort that fires after settle", () => {
    const controller = new AbortController();
    const guard = new AbortTimeoutGuard(controller.signal, 1000);
    expect(guard.settle()).toBeNull();
    controller.abort();
    expect(guard.abortSignal.aborted).toBe(false);
  });

  it("prefers 'aborted' over 'timeout' when both fired", async () => {
    const controller = new AbortController();
    const guard = new AbortTimeoutGuard(controller.signal, 1);
    // Let the timer fire first (sets the timeout flag), then land an external
    // abort before settling — the caller-driven cancel must win the race.
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    expect(guard.settle()).toBe("aborted");
  });
});
