import type { LedgerEntry } from "../src/formats/index.js";

/** A valid ledger entry (ship after a "record" verdict), with fields overridable. */
export const entry = (over: Record<string, unknown> = {}): LedgerEntry =>
  ({
    schemaVersion: 1,
    decisionId: "dec_abc123",
    decidedAt: "2026-12-06T01:00:00.000Z",
    baseline: { runId: "run-a", configId: "cfg_0123456789ab", record: ".noisefloor/runs/a.json" },
    candidate: { runId: "run-b", configId: "cfg_ba9876543210", record: "./b.json" },
    casesId: "cases_0123456789ab",
    verdict: "real",
    diff: 0.12,
    band: { low: -0.05, high: 0.05 },
    k: 2,
    next: { action: "record", text: "Record the change." },
    decision: "ship",
    decidedBy: "agent",
    ...over,
  }) as LedgerEntry;
