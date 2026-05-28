import { describe, expect, it } from "bun:test";
import { parseJsonl } from "../../../src/util/jsonl.js";

const acceptObject = (parsed: unknown): Record<string, unknown> | null =>
  typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;

describe("parseJsonl", () => {
  it("parses one JSON value per line", () => {
    const raw = '{"a":1}\n{"a":2}\n';
    const { records, malformedSkipped } = parseJsonl(raw, acceptObject);
    expect(records).toEqual([{ a: 1 }, { a: 2 }]);
    expect(malformedSkipped).toBe(0);
  });

  it("ignores blank and whitespace-only lines without counting them", () => {
    const raw = '\n  \n{"a":1}\n\t\n';
    const { records, malformedSkipped } = parseJsonl(raw, acceptObject);
    expect(records).toEqual([{ a: 1 }]);
    expect(malformedSkipped).toBe(0);
  });

  it("counts unparseable lines as malformed and continues", () => {
    const raw = '{"a":1}\nnot json\n{"a":2}\n';
    const { records, malformedSkipped } = parseJsonl(raw, acceptObject);
    expect(records).toEqual([{ a: 1 }, { a: 2 }]);
    expect(malformedSkipped).toBe(1);
  });

  it("counts values rejected by validate as malformed", () => {
    const raw = "1\n[1,2]\nnull\n";
    const { records, malformedSkipped } = parseJsonl(raw, acceptObject);
    expect(records).toEqual([]);
    expect(malformedSkipped).toBe(3);
  });

  it("trims surrounding whitespace before parsing", () => {
    const raw = '   {"a":1}   ';
    const { records, malformedSkipped } = parseJsonl(raw, acceptObject);
    expect(records).toEqual([{ a: 1 }]);
    expect(malformedSkipped).toBe(0);
  });

  it("returns empty results for an empty string", () => {
    const { records, malformedSkipped } = parseJsonl("", acceptObject);
    expect(records).toEqual([]);
    expect(malformedSkipped).toBe(0);
  });

  it("passes the decoded value to validate and uses its mapped result", () => {
    const raw = '{"v":1}\n{"v":2}\n';
    const { records } = parseJsonl(raw, (parsed) => {
      const obj = acceptObject(parsed);
      return obj && typeof obj.v === "number" ? obj.v * 10 : null;
    });
    expect(records).toEqual([10, 20]);
  });
});
