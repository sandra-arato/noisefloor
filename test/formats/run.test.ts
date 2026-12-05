import { describe, expect, it } from "vitest";
import { compare } from "../../src/stats.js";
import { parseRunRecord, repeatScores, type RunRecord, type RunResult } from "../../src/formats/index.js";

const record = (results: RunResult[], over: Partial<RunRecord> = {}): RunRecord => ({
  schemaVersion: 1,
  runId: "run-1",
  configId: "cfg_0123456789ab",
  casesId: "cases_0123456789ab",
  startedAt: "2026-12-05T01:00:00.000Z",
  finishedAt: "2026-12-05T01:02:00.000Z",
  maxUsd: 1,
  costUsd: 0.25,
  stoppedEarly: false,
  results,
  ...over,
});

const r = (caseId: string, repeat: number, score: number, extra: Partial<RunResult> = {}): RunResult => ({
  caseId,
  repeat,
  score,
  ...extra,
});

describe("parseRunRecord", () => {
  const full = record([r("a", 0, 1, { costUsd: 0.01, latencyMs: 120 }), r("a", 1, 0, { error: "timeout" })]);

  it("accepts an object or JSON text and keeps every field", () => {
    expect(parseRunRecord(full)).toEqual(full);
    expect(parseRunRecord(JSON.stringify(full))).toEqual(full);
  });

  it("names the version found when it is unknown or missing", () => {
    expect(() => parseRunRecord({ ...full, schemaVersion: 3 })).toThrow(/schemaVersion: unsupported schemaVersion 3/);
    expect(() => parseRunRecord({ ...full, schemaVersion: undefined })).toThrow(/schemaVersion: missing schemaVersion/);
  });

  it("rejects unknown keys at the top level and inside results, with the path", () => {
    expect(() => parseRunRecord({ ...full, cost: 1 })).toThrow(/Unrecognized key: "cost"/);
    const bad = { ...full, results: [{ ...full.results[0], scroe: 1 }] };
    expect(() => parseRunRecord(bad)).toThrow(/results\[0\]: .*Unrecognized key: "scroe"/);
  });

  it("validates timestamps, money, repeat and score", () => {
    expect(() => parseRunRecord({ ...full, startedAt: "yesterday" })).toThrow(/startedAt: /);
    expect(() => parseRunRecord({ ...full, finishedAt: "2026-12-05" })).toThrow(/finishedAt: /);
    expect(parseRunRecord({ ...full, startedAt: "2026-12-05T11:00:00+10:00" }).startedAt).toBe("2026-12-05T11:00:00+10:00");
    expect(() => parseRunRecord({ ...full, maxUsd: -1 })).toThrow(/maxUsd: /);
    expect(() => parseRunRecord({ ...full, costUsd: -0.01 })).toThrow(/costUsd: /);
    expect(() => parseRunRecord({ ...full, stoppedEarly: "yes" })).toThrow(/stoppedEarly: /);
    expect(() => parseRunRecord(record([r("a", -1, 1)]))).toThrow(/results\[0\]\.repeat: /);
    expect(() => parseRunRecord(record([r("a", 0.5, 1)]))).toThrow(/results\[0\]\.repeat: /);
    expect(() => parseRunRecord(record([r("a", 0, Number.NaN)]))).toThrow(/results\[0\]\.score: /);
    expect(() => parseRunRecord(record([r("a", 0, Infinity)]))).toThrow(/results\[0\]\.score: /);
  });

  it("still parses an old record with none of the token or costSource fields", () => {
    const old = JSON.stringify(record([r("a", 0, 1, { costUsd: 0.01 })]));
    const parsed = parseRunRecord(old);
    expect(parsed.costSource).toBeUndefined();
    expect(parsed.results[0]?.inputTokens).toBeUndefined();
    expect(parsed.results[0]?.outputTokens).toBeUndefined();
  });

  it("accepts token counts on results and keeps them", () => {
    const rec = record([r("a", 0, 1, { inputTokens: 1200, outputTokens: 0 })]);
    expect(parseRunRecord(rec)).toEqual(rec);
  });

  it("rejects negative or fractional token counts, with the path", () => {
    expect(() => parseRunRecord(record([r("a", 0, 1, { inputTokens: -1 })]))).toThrow(/results\[0\]\.inputTokens: /);
    expect(() => parseRunRecord(record([r("a", 0, 1, { outputTokens: -1 })]))).toThrow(/results\[0\]\.outputTokens: /);
    expect(() => parseRunRecord(record([r("a", 0, 1, { inputTokens: 1.5 })]))).toThrow(/results\[0\]\.inputTokens: /);
    expect(() => parseRunRecord(record([r("a", 0, 1, { outputTokens: 0.5 })]))).toThrow(/results\[0\]\.outputTokens: /);
    expect(() => parseRunRecord(record([r("a", 0, 1, { inputTokens: Infinity })]))).toThrow(/results\[0\]\.inputTokens: /);
  });

  it("accepts costSource config or gateway and rejects anything else", () => {
    expect(parseRunRecord(record([], { costSource: "config" })).costSource).toBe("config");
    expect(parseRunRecord(record([], { costSource: "gateway" })).costSource).toBe("gateway");
    expect(() => parseRunRecord({ ...record([]), costSource: "estimate" })).toThrow(/costSource: /);
  });

  it("checks the ID shapes", () => {
    expect(() => parseRunRecord({ ...full, configId: "abc" })).toThrow(/configId: /);
    expect(() => parseRunRecord({ ...full, casesId: "cfg_0123456789ab" })).toThrow(/casesId: /);
  });

  it("rejects two results for the same case and repeat", () => {
    expect(() => parseRunRecord(record([r("a", 0, 1), r("b", 0, 1), r("a", 0, 0)]))).toThrow(
      /results\[2\]: duplicate result for caseId "a" in repeat 0/,
    );
  });
});

describe("repeatScores", () => {
  it("returns the mean score across each repeat's cases, in repeat order", () => {
    // repeat 0: (1 + 0) / 2 = 0.5   repeat 1: (1 + 1) / 2 = 1   repeat 2: (0 + 0.5) / 2 = 0.25
    const rec = record([
      r("b", 2, 0.5),
      r("a", 1, 1),
      r("a", 0, 1),
      r("b", 0, 0),
      r("b", 1, 1),
      r("a", 2, 0),
    ]);
    expect(repeatScores(rec)).toEqual([0.5, 1, 0.25]);
  });

  it("counts errored results at the score the runner set, with no special case", () => {
    const rec = record([r("a", 0, 1), r("b", 0, 0, { error: "timeout" }), r("a", 1, 1), r("b", 1, 1)]);
    expect(repeatScores(rec)).toEqual([0.5, 1]);
  });

  it("returns an empty array for a record with no results", () => {
    expect(repeatScores(record([]))).toEqual([]);
  });

  it("throws when a repeat is missing a case", () => {
    const rec = record([r("a", 0, 1), r("b", 0, 1), r("a", 1, 1)], { stoppedEarly: true });
    expect(() => repeatScores(rec)).toThrow(/repeat 1 covers different cases than repeat 0 \(missing "b"\)/);
  });

  it("throws when a later repeat has a case the first one lacks", () => {
    const rec = record([r("a", 0, 1), r("a", 1, 1), r("c", 1, 1)]);
    expect(() => repeatScores(rec)).toThrow(/repeat 1 covers different cases than repeat 0 \(unexpected "c"\)/);
  });

  it("feeds compare(): two records give one verdict", () => {
    // Cases a and b, 4 repeats each. Per-repeat means:
    // Each repeat has a = m - 1 and b = m + 1, so its mean is m:
    //   baseline  [13, 9, 9, 9]     mean 10, sd 2
    //   candidate [9, 13, 13, 13]   mean 12, sd 2
    // same fixtures as test/stats.test.ts: diff 2, seDiff sqrt(2), band +-2.828, so noise.
    const arm = (means: number[]) =>
      record(means.flatMap((m, repeat) => [r("a", repeat, m - 1), r("b", repeat, m + 1)]));
    const baseline = repeatScores(arm([13, 9, 9, 9]));
    const candidate = repeatScores(arm([9, 13, 13, 13]));
    expect(baseline).toEqual([13, 9, 9, 9]);
    expect(candidate).toEqual([9, 13, 13, 13]);

    const c = compare(baseline, candidate);
    expect(c.diff).toBe(2);
    expect(c.band.high).toBeCloseTo(2 * Math.SQRT2, 12);
    expect(c.verdict).toBe("noise");
  });
});
