import { describe, expect, it } from "vitest";
import {
  FormatError,
  ledgerEntrySchema,
  parseLedgerEntry,
  recommendedDecision,
} from "../../src/formats/index.js";
import { entry } from "../ledgerFixture.js";

describe("ledger entry format", () => {
  it("accepts a full entry and round-trips through JSON text", () => {
    const e = entry({ note: "ok", next: { action: "more_runs", text: "Run more.", runsPerArm: 12 }, decision: "more_runs" });
    expect(parseLedgerEntry(JSON.stringify(e))).toEqual(e);
  });

  it("maps each next action to its recommended decision", () => {
    expect(recommendedDecision("record")).toBe("ship");
    expect(recommendedDecision("revert")).toBe("keep_baseline");
    expect(recommendedDecision("stop")).toBe("keep_baseline");
    expect(recommendedDecision("more_runs")).toBe("more_runs");
  });

  it("needs no note when the decision follows the recommendation", () => {
    for (const [action, decision] of [
      ["record", "ship"],
      ["revert", "keep_baseline"],
      ["stop", "keep_baseline"],
      ["more_runs", "more_runs"],
    ] as const) {
      expect(() => parseLedgerEntry(entry({ next: { action, text: "x" }, decision }))).not.toThrow();
    }
  });

  it("rejects an override without a note, and says a note is required", () => {
    const bad = entry({ next: { action: "stop", text: "Stop." }, decision: "ship" });
    expect(() => parseLedgerEntry(bad)).toThrow(FormatError);
    expect(() => parseLedgerEntry(bad)).toThrow(/note is required/);
    expect(() => parseLedgerEntry(bad)).toThrow(/note:/);
  });

  it("rejects an override whose note is blank", () => {
    expect(() => parseLedgerEntry(entry({ decision: "keep_baseline", note: "   " }))).toThrow(/note is required/);
  });

  it("accepts an override with a note", () => {
    expect(parseLedgerEntry(entry({ decision: "keep_baseline", note: "Cost too high to ship." })).note).toBe(
      "Cost too high to ship.",
    );
  });

  it("applies the override rule to a hand-edited line too", () => {
    const line = JSON.stringify(entry({ decision: "more_runs" }));
    expect(() => parseLedgerEntry(line)).toThrow(/note is required/);
  });

  it("rejects a future schemaVersion, naming it", () => {
    expect(() => parseLedgerEntry(entry({ schemaVersion: 2 }))).toThrow(/unsupported schemaVersion 2/);
  });

  it("holds one casesId for both arms: an arm cannot carry its own", () => {
    const bad = entry({ baseline: { runId: "a", configId: "cfg_0123456789ab", record: "a.json", casesId: "cases_ffffffffffff" } });
    expect(ledgerEntrySchema.safeParse(bad).success).toBe(false);
    expect(() => parseLedgerEntry(bad)).toThrow(/casesId/);
  });

  it("rejects unknown fields, bad IDs, a non-ISO time and an unknown verdict", () => {
    expect(() => parseLedgerEntry(entry({ extra: 1 }))).toThrow(FormatError);
    expect(() => parseLedgerEntry(entry({ decisionId: "abc" }))).toThrow(/decisionId/);
    expect(() => parseLedgerEntry(entry({ casesId: "cases_xyz" }))).toThrow(/casesId/);
    expect(() => parseLedgerEntry(entry({ decidedAt: "yesterday" }))).toThrow(/decidedAt/);
    expect(() => parseLedgerEntry(entry({ verdict: "maybe" }))).toThrow(/verdict/);
    expect(() => parseLedgerEntry(entry({ decidedBy: "robot" }))).toThrow(/decidedBy/);
  });

  it("rejects text that is not JSON", () => {
    expect(() => parseLedgerEntry("{nope")).toThrow(FormatError);
  });
});
