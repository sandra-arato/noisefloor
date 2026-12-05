import { describe, expect, it } from "vitest";
import { exactMatch } from "../../src/runner/index.js";

describe("exactMatch", () => {
  const c = (expected: string) => ({ id: "a", input: "q", expected });

  it("is 1 when the trimmed answers match, ignoring case", () => {
    expect(exactMatch("Paris", c("paris"))).toBe(1);
    expect(exactMatch("  PARIS \n", c(" Paris "))).toBe(1);
  });

  it("is 0 for anything else, including extra words and inner whitespace changes", () => {
    expect(exactMatch("Paris, France", c("Paris"))).toBe(0);
    expect(exactMatch("New  York", c("New York"))).toBe(0);
    expect(exactMatch("", c("Paris"))).toBe(0);
  });

  it("throws, naming the case, when there is no expected value", () => {
    expect(() => exactMatch("x", { id: "no-exp", input: "q" })).toThrow(/"no-exp".*no "expected"/);
  });
});
