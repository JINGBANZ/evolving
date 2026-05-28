import { describe, expect, it } from "bun:test";
import { StallDetector } from "../../../../src/agent-runtime/adapters/stall-detector.js";

describe("StallDetector", () => {
  it("does not flag a stall and never calls onStall when bumped within the window", async () => {
    let calls = 0;
    const detector = new StallDetector(20, () => {
      calls++;
    });
    // Keep bumping faster than the threshold for longer than one poll cycle.
    for (let i = 0; i < 4; i++) {
      detector.bump();
      await new Promise((resolve) => setTimeout(resolve, 8));
    }
    detector.stop();
    expect(detector.isStalled).toBe(false);
    expect(calls).toBe(0);
  });

  it("flags a stall and invokes onStall once the inactivity window elapses", async () => {
    let calls = 0;
    const detector = new StallDetector(10, () => {
      calls++;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    detector.stop();
    expect(detector.isStalled).toBe(true);
    expect(calls).toBeGreaterThan(0);
  });

  it("does not flag a stall after stop, even if a poll tick was queued", async () => {
    let calls = 0;
    const detector = new StallDetector(10, () => {
      calls++;
    });
    detector.stop();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(detector.isStalled).toBe(false);
    expect(calls).toBe(0);
  });

  it("resets the window on bump so a near-miss does not trip the stall", async () => {
    let calls = 0;
    const detector = new StallDetector(30, () => {
      calls++;
    });
    // Bump just before the window would elapse, then settle quickly.
    await new Promise((resolve) => setTimeout(resolve, 20));
    detector.bump();
    detector.stop();
    expect(detector.isStalled).toBe(false);
    expect(calls).toBe(0);
  });
});
