import { describe, expect, test } from "bun:test";
import {
  createAiSdkRuntime,
  providerEnvVarFor,
  resolveModel,
  UnknownProviderError,
} from "../../../src/agent-runtime/runtime.js";

describe("resolveModel", () => {
  test("returns a LanguageModel for a wired provider prefix", () => {
    // We don't introspect the SDK's model object — its shape is opaque —
    // but resolution must succeed for the registered preset.
    const m = resolveModel("deepseek/deepseek-v4");
    expect(m).toBeDefined();
  });

  test("throws UnknownProviderError on an unwired provider prefix", () => {
    expect(() => resolveModel("nonesuch/some-model")).toThrow(UnknownProviderError);
    try {
      resolveModel("nonesuch/some-model");
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(UnknownProviderError);
      expect((err as Error).message).toContain("nonesuch/some-model");
      expect((err as Error).message).toContain("deepseek");
    }
  });

  test.each([
    "",
    "no-slash",
    "/leading-slash",
    "trailing-slash/",
  ])("throws UnknownProviderError for malformed model id %p", (bad) => {
    expect(() => resolveModel(bad)).toThrow(UnknownProviderError);
  });

  test("createAiSdkRuntime fails fast at construction for an unwired provider", () => {
    expect(() => createAiSdkRuntime({ model: "nonesuch/x" })).toThrow(UnknownProviderError);
  });
});

describe("providerEnvVarFor", () => {
  test("returns the env var for a wired provider", () => {
    expect(providerEnvVarFor("deepseek/deepseek-v4")).toBe("DEEPSEEK_API_KEY");
  });

  test("returns null for an unwired provider", () => {
    expect(providerEnvVarFor("nonesuch/x")).toBeNull();
  });

  test("returns null when no provider prefix is present", () => {
    expect(providerEnvVarFor("no-slash")).toBeNull();
    expect(providerEnvVarFor("/leading")).toBeNull();
  });
});
