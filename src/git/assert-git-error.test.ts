import { describe, expect, it } from "bun:test";
import { assertGitError } from "./assert-git-error.js";
import { GitError } from "./run-git.js";

describe("assertGitError", () => {
  it("does not throw when the value is a GitError", () => {
    const err = new GitError("boom", ["status"], 1);
    expect(() => assertGitError(err)).not.toThrow();
  });

  it("narrows the value to GitError after the assertion", () => {
    const err: unknown = new GitError("boom", ["status"], 128);
    assertGitError(err);
    // After the assertion, `err` is typed as GitError — access a field.
    expect(err.exitCode).toBe(128);
  });

  it("rethrows the original value when it is not a GitError", () => {
    const other = new Error("nope");
    expect(() => assertGitError(other)).toThrow(other);
  });

  it("rethrows non-error values unchanged", () => {
    expect(() => assertGitError("plain string")).toThrow();
  });
});
