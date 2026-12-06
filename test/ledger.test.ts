import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FormatError, type LedgerEntry } from "../src/formats/index.js";
import { getHistory, LEDGER_FILENAME, recordDecision, type DecisionInput, type LedgerDeps } from "../src/ledger/index.js";
import { entry } from "./ledgerFixture.js";

let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "noisefloor-ledger-"));
  dir = join(root, ".noisefloor");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const file = () => join(dir, LEDGER_FILENAME);

/** A valid input without the three fields the ledger adds. */
const input = (over: Record<string, unknown> = {}): DecisionInput => {
  const rest: Partial<LedgerEntry> = entry(over);
  delete rest.schemaVersion;
  delete rest.decisionId;
  delete rest.decidedAt;
  return rest as DecisionInput;
};

/** Clock that moves one minute per call, and IDs that count up. */
const makeDeps = (startIso = "2026-12-06T01:00:00.000Z"): LedgerDeps => {
  let t = Date.parse(startIso);
  let n = 0;
  return {
    now: () => {
      const d = new Date(t);
      t += 60_000;
      return d;
    },
    newId: () => `dec_${String(++n).padStart(4, "0")}`,
  };
};

describe("recordDecision", () => {
  it("returns the full entry and a round trip through getHistory gives it back", async () => {
    const written = await recordDecision(dir, input({ note: "hello" }), makeDeps());
    expect(written).toMatchObject({ schemaVersion: 1, decisionId: "dec_0001", decidedAt: "2026-12-06T01:00:00.000Z", note: "hello" });
    const { entries, skippedPartialLine } = await getHistory(dir);
    expect(entries).toEqual([written]);
    expect(skippedPartialLine).toBe(false);
  });

  it("creates the folder and file, and writes one line per entry", async () => {
    const deps = makeDeps();
    await recordDecision(dir, input(), deps);
    await recordDecision(dir, input(), deps);
    const text = await readFile(file(), "utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(text.split("\n")).toHaveLength(3);
  });

  it("rejects an override without a note and writes nothing", async () => {
    await expect(recordDecision(dir, input({ decision: "ship", next: { action: "stop", text: "Stop." } }), makeDeps())).rejects.toThrow(
      /note is required/,
    );
    expect(existsSync(dir)).toBe(false);

    await recordDecision(dir, input(), makeDeps());
    const before = await readFile(file(), "utf8");
    await expect(recordDecision(dir, input({ decision: "more_runs" }), makeDeps())).rejects.toThrow(FormatError);
    expect(await readFile(file(), "utf8")).toBe(before);
  });

  it("accepts an override with a note", async () => {
    const e = await recordDecision(dir, input({ decision: "keep_baseline", note: "Too pricey." }), makeDeps());
    expect(e.decision).toBe("keep_baseline");
    expect((await getHistory(dir)).entries).toHaveLength(1);
  });

  it("needs no note when it follows the recommendation", async () => {
    const e = await recordDecision(dir, input({ next: { action: "revert", text: "Revert." }, verdict: "worse", decision: "keep_baseline" }), makeDeps());
    expect(e.note).toBeUndefined();
  });

  it("rejects a bad ID or time from the injected deps", async () => {
    await expect(recordDecision(dir, input(), { ...makeDeps(), newId: () => "nope" })).rejects.toThrow(/decisionId/);
    await expect(recordDecision(dir, input(), { ...makeDeps(), now: () => new Date(NaN) })).rejects.toThrow();
    expect(existsSync(dir)).toBe(false);
  });

  it("keeps the earlier lines byte for byte", async () => {
    const deps = makeDeps();
    await recordDecision(dir, input(), deps);
    await recordDecision(dir, input({ decision: "keep_baseline", note: "n" }), deps);
    const before = await readFile(file());
    await recordDecision(dir, input(), deps);
    const after = await readFile(file());
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
    expect(after.length).toBeGreaterThan(before.length);
  });

  it("does not interleave concurrent appends", async () => {
    const deps = makeDeps();
    await Promise.all(Array.from({ length: 25 }, () => recordDecision(dir, input({ note: "x".repeat(5000) }), deps)));
    const { entries } = await getHistory(dir);
    expect(entries).toHaveLength(25);
    expect(new Set(entries.map((e) => e.decisionId)).size).toBe(25);
  });

  it("starts a fresh line after a cut-off last line, leaving that line as it was", async () => {
    const deps = makeDeps();
    await recordDecision(dir, input(), deps);
    await appendFile(file(), '{"schemaVersion":1,"decisi', "utf8");
    const before = await readFile(file(), "utf8");
    await recordDecision(dir, input(), deps);
    const after = await readFile(file(), "utf8");
    expect(after.startsWith(before)).toBe(true);
    // The cut-off line is now in the middle, so reading fails loudly at its line number.
    await expect(getHistory(dir)).rejects.toThrow(/line 2/);
    // The new entry is still a whole line on its own.
    const lines = after.trimEnd().split("\n");
    expect(() => JSON.parse(lines[2] ?? "")).not.toThrow();
  });
});

describe("getHistory", () => {
  it("returns an empty history when there is no ledger file", async () => {
    expect(await getHistory(dir)).toEqual({ entries: [], skippedPartialLine: false });
  });

  it("returns newest first", async () => {
    const deps = makeDeps();
    const a = await recordDecision(dir, input(), deps);
    const b = await recordDecision(dir, input(), deps);
    const c = await recordDecision(dir, input(), deps);
    expect((await getHistory(dir)).entries.map((e) => e.decisionId)).toEqual([c.decisionId, b.decisionId, a.decisionId]);
  });

  it("puts the later line first when two entries share a time", async () => {
    const deps = { ...makeDeps(), now: () => new Date("2026-12-06T01:00:00.000Z") };
    const a = await recordDecision(dir, input(), deps);
    const b = await recordDecision(dir, input(), deps);
    expect((await getHistory(dir)).entries.map((e) => e.decisionId)).toEqual([b.decisionId, a.decisionId]);
  });

  it("filters by configId on the baseline or the candidate", async () => {
    const deps = makeDeps();
    const base = { runId: "r", record: "r.json" };
    const x = await recordDecision(dir, input({ baseline: { ...base, configId: "cfg_aaaaaaaaaaaa" }, candidate: { ...base, configId: "cfg_bbbbbbbbbbbb" } }), deps);
    const y = await recordDecision(dir, input({ baseline: { ...base, configId: "cfg_cccccccccccc" }, candidate: { ...base, configId: "cfg_aaaaaaaaaaaa" } }), deps);
    await recordDecision(dir, input({ baseline: { ...base, configId: "cfg_cccccccccccc" }, candidate: { ...base, configId: "cfg_dddddddddddd" } }), deps);
    const ids = (await getHistory(dir, { configId: "cfg_aaaaaaaaaaaa" })).entries.map((e) => e.decisionId);
    expect(ids).toEqual([y.decisionId, x.decisionId]);
    expect((await getHistory(dir, { configId: "cfg_eeeeeeeeeeee" })).entries).toEqual([]);
  });

  it("filters by casesId", async () => {
    const deps = makeDeps();
    await recordDecision(dir, input({ casesId: "cases_aaaaaaaaaaaa" }), deps);
    const b = await recordDecision(dir, input({ casesId: "cases_bbbbbbbbbbbb" }), deps);
    expect((await getHistory(dir, { casesId: "cases_bbbbbbbbbbbb" })).entries).toEqual([b]);
  });

  it("limits to the newest N, after the other filters", async () => {
    const deps = makeDeps();
    await recordDecision(dir, input({ casesId: "cases_aaaaaaaaaaaa" }), deps);
    const b = await recordDecision(dir, input({ casesId: "cases_aaaaaaaaaaaa" }), deps);
    const c = await recordDecision(dir, input({ casesId: "cases_aaaaaaaaaaaa" }), deps);
    await recordDecision(dir, input({ casesId: "cases_bbbbbbbbbbbb" }), deps);
    const { entries } = await getHistory(dir, { casesId: "cases_aaaaaaaaaaaa", limit: 2 });
    expect(entries.map((e) => e.decisionId)).toEqual([c.decisionId, b.decisionId]);
    await expect(getHistory(dir, { limit: 0 })).rejects.toThrow(RangeError);
  });

  it("throws a FormatError naming the line number for a bad middle line", async () => {
    const deps = makeDeps();
    await recordDecision(dir, input(), deps);
    await appendFile(file(), "this is not json\n", "utf8");
    await recordDecision(dir, input(), deps);
    const err = await getHistory(dir).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FormatError);
    expect((err as Error).message).toMatch(/line 2/);
  });

  it("names the line for a schema error too, not only for bad JSON", async () => {
    await recordDecision(dir, input(), makeDeps());
    await appendFile(file(), `${JSON.stringify(entry({ decision: "more_runs" }))}\n`, "utf8");
    await expect(getHistory(dir)).rejects.toThrow(/line 2[\s\S]*note is required/);
  });

  it("skips a cut-off last line, returns the rest and flags it", async () => {
    const deps = makeDeps();
    const a = await recordDecision(dir, input(), deps);
    const b = await recordDecision(dir, input(), deps);
    await appendFile(file(), '{"schemaVersion":1,"decisionId":"dec_00', "utf8");
    const result = await getHistory(dir);
    expect(result.skippedPartialLine).toBe(true);
    expect(result.entries.map((e) => e.decisionId)).toEqual([b.decisionId, a.decisionId]);
  });

  it("reads a complete last line that only lacks its newline", async () => {
    const e = await recordDecision(dir, input(), makeDeps());
    await writeFile(file(), JSON.stringify(e), "utf8");
    expect(await getHistory(dir)).toEqual({ entries: [e], skippedPartialLine: false });
  });

  it("throws for a bad last line that does have its newline", async () => {
    await recordDecision(dir, input(), makeDeps());
    await appendFile(file(), '{"schemaVersion":1,\n', "utf8");
    await expect(getHistory(dir)).rejects.toThrow(/line 2/);
  });

  it("rejects a future schemaVersion instead of half-reading it", async () => {
    await recordDecision(dir, input(), makeDeps());
    await appendFile(file(), `${JSON.stringify(entry({ schemaVersion: 2 }))}\n`, "utf8");
    await expect(getHistory(dir)).rejects.toThrow(/line 2[\s\S]*unsupported schemaVersion 2/);
  });

  it("rejects a future schemaVersion on an unterminated last line too", async () => {
    await recordDecision(dir, input(), makeDeps());
    await appendFile(file(), JSON.stringify(entry({ schemaVersion: 2 })), "utf8");
    await expect(getHistory(dir)).rejects.toThrow(/unsupported schemaVersion 2/);
  });

  it("ignores blank lines but keeps line numbers right", async () => {
    await recordDecision(dir, input(), makeDeps());
    await appendFile(file(), "\n\nnot json\n", "utf8");
    await expect(getHistory(dir)).rejects.toThrow(/line 4/);
  });
});
