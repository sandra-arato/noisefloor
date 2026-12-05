import { describe, expect, it } from "vitest";
import { compare, MAX_RUNS_PER_ARM, summarize } from "../src/stats.js";

// Hand-checked fixtures. Both have n = 4 and sample sd exactly 2:
//   A = [13, 9, 9, 9]   mean 10, deviations 3, -1, -1, -1, sum of squares 12, var 12/3 = 4
//   B = [9, 13, 13, 13] mean 12, deviations -3, 1, 1, 1, same spread
// so se = 2 / sqrt(4) = 1 each, diff = 2, seDiff = sqrt(2), band at k = 2 is +-2.828.
const A = [13, 9, 9, 9];
const B = [9, 13, 13, 13];

describe("summarize", () => {
  it("returns n, mean, sample sd (n - 1) and se for a known example", () => {
    expect(summarize(A)).toEqual({ n: 4, mean: 10, sd: 2, se: 1 });
    // [2, 4, 6, 8, 10]: mean 6, sum of squares 40, var 40/4 = 10
    const s = summarize([2, 4, 6, 8, 10]);
    expect(s.mean).toBe(6);
    expect(s.sd).toBeCloseTo(Math.sqrt(10), 12);
    expect(s.se).toBeCloseTo(Math.sqrt(10) / Math.sqrt(5), 12);
  });

  it("gives sd 0 and se 0 for constant scores, never NaN", () => {
    expect(summarize([0.1, 0.1, 0.1])).toEqual({ n: 3, mean: 0.1, sd: 0, se: 0 });
  });

  it("throws a clear error for fewer than 2 scores", () => {
    expect(() => summarize([])).toThrow(/at least 2 scores, got 0/);
    expect(() => summarize([1])).toThrow(/at least 2 scores, got 1/);
  });

  it("throws for NaN or Infinity", () => {
    expect(() => summarize([1, Number.NaN])).toThrow(/finite/);
    expect(() => summarize([1, Infinity])).toThrow(/finite/);
    expect(() => summarize([-Infinity, 1])).toThrow(/finite/);
  });

  it("throws instead of returning NaN when the sum overflows", () => {
    expect(() => summarize([Number.MAX_VALUE, -Number.MAX_VALUE, Number.MAX_VALUE])).toThrow(
      /overflowed/,
    );
  });
});

describe("compare", () => {
  it("reports the noise band for a known example", () => {
    const c = compare(A, B, { k: 2 });
    expect(c.diff).toBe(2);
    expect(c.seDiff).toBeCloseTo(Math.SQRT2, 12);
    expect(c.band.high).toBeCloseTo(2 * Math.SQRT2, 12);
    expect(c.band.low).toBeCloseTo(-2 * Math.SQRT2, 12);
    expect(c.k).toBe(2);
    expect(c.baseline.mean).toBe(10);
    expect(c.candidate.mean).toBe(12);
  });

  it("defaults to k = 2 and higherIsBetter = true", () => {
    const c = compare(A, B);
    expect(c.k).toBe(2);
    expect(c.higherIsBetter).toBe(true);
  });

  it("changes the outcome with k near the boundary", () => {
    // diff 2 vs band +-1.414 (k = 1) or +-2.828 (k = 2)
    expect(compare(A, B, { k: 1 }).verdict).toBe("real");
    expect(compare(A, B, { k: 2 }).verdict).toBe("noise");
  });

  it("calls identical arrays noise, and stops because there is nothing to chase", () => {
    const c = compare(A, A);
    expect(c.diff).toBe(0);
    expect(c.verdict).toBe("noise");
    expect(c.next.action).toBe("stop");
  });

  it("calls identical constant arrays noise (band 0, diff 0)", () => {
    const c = compare([3, 3, 3], [3, 3, 3]);
    expect(c.band).toEqual({ low: -0, high: 0 });
    expect(c.verdict).toBe("noise");
  });

  it("gives real or worse for sd 0 on both arms with a non-zero diff, no divide-by-zero", () => {
    const up = compare([1, 1, 1], [2, 2, 2]);
    expect(up.seDiff).toBe(0);
    expect(up.verdict).toBe("real");
    expect(up.next.action).toBe("record");

    const down = compare([2, 2, 2], [1, 1, 1]);
    expect(down.verdict).toBe("worse");
    expect(down.next.action).toBe("revert");
    for (const v of [up.diff, up.seDiff, up.band.low, up.band.high]) {
      expect(Number.isNaN(v)).toBe(false);
    }
  });

  it("counts a diff exactly on the band edge as noise", () => {
    // baseline constant 5 (se 0), candidate [13, 9, 9, 9] (mean 10, se 1): diff 5, seDiff 1.
    const base = [5, 5, 5];
    expect(compare(base, A, { k: 5 }).verdict).toBe("noise"); // 5 is not > 5
    expect(compare(base, A, { k: 4.99 }).verdict).toBe("real");
    // and on the other side
    expect(compare(A, base, { k: 5 }).verdict).toBe("noise");
    expect(compare(A, base, { k: 4.99 }).verdict).toBe("worse");
  });

  it("calls a drop worse", () => {
    const c = compare([20, 21, 19, 20], [10, 11, 9, 10]);
    expect(c.verdict).toBe("worse");
    expect(c.next.action).toBe("revert");
  });

  it("flips direction for higherIsBetter: false (cost, latency)", () => {
    const low = [100, 102, 98, 100];
    const high = [200, 202, 198, 200];
    const c = compare(high, low, { higherIsBetter: false });
    expect(c.diff).toBeLessThan(0);
    expect(c.verdict).toBe("real");
    expect(compare(low, high, { higherIsBetter: false }).verdict).toBe("worse");
    // the band itself does not depend on direction
    expect(c.band.high).toBe(-c.band.low);
  });

  it("rejects an invalid k", () => {
    expect(() => compare(A, B, { k: -1 })).toThrow(/k must be/);
    expect(() => compare(A, B, { k: Number.NaN })).toThrow(/k must be/);
  });

  it("propagates the summarize errors", () => {
    expect(() => compare([1], A)).toThrow(/at least 2 scores/);
    expect(() => compare(A, [1, Number.NaN])).toThrow(/finite/);
  });
});

describe("next step for noise", () => {
  it("estimates runs per arm: n > k^2 (sd_b^2 + sd_c^2) / diff^2", () => {
    // 2^2 * (4 + 4) / 2^2 = 8, strictly beyond means 9 runs per arm.
    // Check: n = 9 gives seDiff = sqrt(8/9), k * seDiff = 1.89 < 2; n = 8 gives exactly 2 (noise).
    const c = compare(A, B, { k: 2 });
    expect(c.next.action).toBe("more_runs");
    expect(c.next.runsPerArm).toBe(9);
    expect(c.next.text).toContain("9");
  });

  it("asks for more runs than the arms already have", () => {
    const big = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? 10 : 11));
    const near = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? 10.3 : 11.3));
    const c = compare(big, near);
    expect(c.verdict).toBe("noise");
    expect(c.next.runsPerArm).toBeGreaterThan(12);
  });

  it("says stop and keep the baseline when noise leans worse (higherIsBetter: true)", () => {
    const c = compare(B, A);
    expect(c.verdict).toBe("noise");
    expect(c.diff).toBeLessThan(0);
    expect(c.next.action).toBe("stop");
    expect(c.next.runsPerArm).toBeUndefined();
    expect(c.next.text).toContain("keep the baseline");
  });

  it("says stop when noise leans worse for cost or latency (higherIsBetter: false)", () => {
    // Candidate is slightly more expensive: raw diff > 0 but gain < 0.
    const c = compare(A, B, { higherIsBetter: false });
    expect(c.verdict).toBe("noise");
    expect(c.diff).toBeGreaterThan(0);
    expect(c.next.action).toBe("stop");
    expect(c.next.runsPerArm).toBeUndefined();
  });

  it("keeps asking for more runs when noise leans better for cost or latency (higherIsBetter: false)", () => {
    // Candidate is slightly cheaper: raw diff < 0 but gain > 0.
    const c = compare(B, A, { higherIsBetter: false });
    expect(c.verdict).toBe("noise");
    expect(c.diff).toBeLessThan(0);
    expect(c.next.action).toBe("more_runs");
    expect(c.next.runsPerArm).toBe(9);
  });

  it("says stop when the estimate is above the cap", () => {
    const c = compare([0, 1, 0, 1], [0.01, 1.01, 0.01, 1.01]);
    expect(c.verdict).toBe("noise");
    expect(c.next.action).toBe("stop");
    expect(c.next.runsPerArm).toBeUndefined();
    expect(c.next.text).toContain(String(MAX_RUNS_PER_ARM));
  });

  it("keeps real and worse next steps free of runsPerArm", () => {
    expect(compare([1, 1, 1], [2, 2, 2]).next.runsPerArm).toBeUndefined();
    expect(compare([2, 2, 2], [1, 1, 1]).next.runsPerArm).toBeUndefined();
  });
});
