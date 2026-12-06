// Ledger entry: what was decided after a comparison. One JSON object per line of ledger.jsonl.
// It snapshots the numbers compare() gave and points at the run records by path, so the history
// still reads when the run files are gone. The ledger functions live in src/ledger/.

import { z } from "zod";
import type { NextAction, Verdict } from "../stats.js";
import { describeIssues, FormatError, parseJsonObjectText, schemaVersionField } from "./common.js";

// `satisfies` makes the build fail if stats.ts adds or renames a value and these fall behind.
const verdictSchema = z.enum(["real", "noise", "worse"] satisfies Verdict[]);
const nextActionSchema = z.enum(["record", "revert", "more_runs", "stop"] satisfies NextAction[]);
const decisionSchema = z.enum(["ship", "keep_baseline", "more_runs"]);

export type Decision = z.infer<typeof decisionSchema>;

/** What the verdict's next step says to do. Anything else is an override and needs a note. */
export function recommendedDecision(action: NextAction): Decision {
  switch (action) {
    case "record":
      return "ship";
    case "revert":
    case "stop":
      return "keep_baseline";
    case "more_runs":
      return "more_runs";
  }
}

const isoTime = z.iso.datetime({ offset: true });

/** One side of the comparison: which run, which config, and where its run record was. */
const armSchema = z.strictObject({
  runId: z.string().min(1),
  /** From configId(config). */
  configId: z.string().regex(/^cfg_[0-9a-f]{12}$/, 'expected an ID like "cfg_0123456789ab"'),
  /** The run record's path, as the user gave it. Never resolved or read by the ledger. */
  record: z.string().min(1),
});

export const ledgerEntrySchema = z
  .strictObject({
    schemaVersion: schemaVersionField,
    decisionId: z.string().regex(/^dec_[A-Za-z0-9_-]+$/, 'expected an ID like "dec_k3j9x2"'),
    decidedAt: isoTime,
    baseline: armSchema,
    candidate: armSchema,
    /** From casesId(cases). One field, so both arms ran the same cases by construction. */
    casesId: z.string().regex(/^cases_[0-9a-f]{12}$/, 'expected an ID like "cases_0123456789ab"'),
    // The comparison as compare() returned it.
    verdict: verdictSchema,
    diff: z.number(),
    band: z.strictObject({ low: z.number(), high: z.number() }),
    k: z.number().positive(),
    next: z.strictObject({
      action: nextActionSchema,
      text: z.string(),
      runsPerArm: z.number().int().positive().optional(),
    }),
    /** What was actually done. */
    decision: decisionSchema,
    decidedBy: z.enum(["agent", "human"]),
    /** Required when `decision` is not what `next.action` recommended. */
    note: z.string().optional(),
  })
  .superRefine((entry, ctx) => {
    const recommended = recommendedDecision(entry.next.action);
    if (entry.decision !== recommended && (entry.note ?? "").trim() === "") {
      ctx.addIssue({
        code: "custom",
        path: ["note"],
        message: `note is required when the decision overrides the recommendation: next.action "${entry.next.action}" recommends "${recommended}", but the decision is "${entry.decision}". Say why.`,
      });
    }
  });

export type LedgerEntry = z.infer<typeof ledgerEntrySchema>;

/** Parse one ledger entry from JSON text or an already-parsed object. Throws FormatError. */
export function parseLedgerEntry(input: unknown): LedgerEntry {
  const value = typeof input === "string" ? parseJsonObjectText(input, "ledger entry") : input;
  const result = ledgerEntrySchema.safeParse(value);
  if (!result.success) {
    throw new FormatError(`Invalid ledger entry:\n${describeIssues(result.error.issues).map((l) => `  ${l}`).join("\n")}`);
  }
  return result.data;
}
