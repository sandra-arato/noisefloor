// Run record: what one baseline or candidate run produced. One JSON object per file.
// The runner (NF-5) writes it; repeatScores turns it into the array compare() takes.

import { z } from "zod";
import { describeIssues, FormatError, parseJsonObjectText, schemaVersionField } from "./common.js";

const usd = z.number().min(0);
const tokenCount = z.number().int().min(0);
const isoTime = z.iso.datetime({ offset: true });

export const runResultSchema = z.strictObject({
  caseId: z.string().min(1),
  /** Which repeat of the whole cases file this result belongs to, from 0. */
  repeat: z.number().int().min(0),
  score: z.number(),
  costUsd: usd.optional(),
  /** Token counts as the gateway reported them, so cost can be recomputed and audited. */
  inputTokens: tokenCount.optional(),
  outputTokens: tokenCount.optional(),
  latencyMs: z.number().min(0).optional(),
  /** Set by the runner when the call failed. The score is whatever the runner assigned. */
  error: z.string().optional(),
});

export const runRecordSchema = z
  .strictObject({
    schemaVersion: schemaVersionField,
    runId: z.string().min(1),
    /** From configId(config). */
    configId: z.string().regex(/^cfg_[0-9a-f]{12}$/, 'expected an ID like "cfg_0123456789ab"'),
    /** From casesId(cases). */
    casesId: z.string().regex(/^cases_[0-9a-f]{12}$/, 'expected an ID like "cases_0123456789ab"'),
    startedAt: isoTime,
    finishedAt: isoTime,
    /** The cost cap this run was given. */
    maxUsd: usd,
    costUsd: usd,
    /** Where the costs came from: the config's pricing override, or what the gateway reported. */
    costSource: z.enum(["config", "gateway"]).optional(),
    /** True when the maxUsd cap cut the run short. */
    stoppedEarly: z.boolean(),
    results: z.array(runResultSchema),
  })
  .superRefine((record, ctx) => {
    // Two results for one (case, repeat) would silently double-weight it in repeatScores.
    const seen = new Set<string>();
    record.results.forEach((r, i) => {
      const key = `${r.repeat}\u0000${r.caseId}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["results", i],
          message: `duplicate result for caseId ${JSON.stringify(r.caseId)} in repeat ${r.repeat}`,
        });
      }
      seen.add(key);
    });
  });

export type RunResult = z.infer<typeof runResultSchema>;
export type RunRecord = z.infer<typeof runRecordSchema>;

/** Parse a run record from JSON text or an already-parsed object. Throws FormatError. */
export function parseRunRecord(input: unknown): RunRecord {
  const value = typeof input === "string" ? parseJsonObjectText(input, "run record") : input;
  const result = runRecordSchema.safeParse(value);
  if (!result.success) {
    throw new FormatError(`Invalid run record:\n${describeIssues(result.error.issues).map((l) => `  ${l}`).join("\n")}`);
  }
  return result.data;
}

/**
 * One number per repeat (ascending repeat order): the mean score across that repeat's cases.
 * This is the array `compare()` takes for one arm.
 *
 * Results with an `error` are not special-cased: their `score` is whatever the runner
 * already set (for example 0), and it counts like any other score.
 *
 * Throws if the repeats do not all cover the same cases, because a partial repeat would
 * skew its mean. A run cut short by maxUsd usually ends in a partial repeat, so the runner
 * has to drop or finish it before calling this.
 */
export function repeatScores(record: RunRecord): number[] {
  const byRepeat = new Map<number, RunResult[]>();
  for (const r of record.results) {
    const list = byRepeat.get(r.repeat);
    if (list) list.push(r);
    else byRepeat.set(r.repeat, [r]);
  }

  const repeats = [...byRepeat.keys()].sort((a, b) => a - b);
  const [firstRepeat] = repeats;
  if (firstRepeat === undefined) return [];

  const expected = new Set(byRepeat.get(firstRepeat)?.map((r) => r.caseId));
  for (const repeat of repeats) {
    const ids = new Set(byRepeat.get(repeat)?.map((r) => r.caseId));
    const missing = [...expected].filter((id) => !ids.has(id));
    const extra = [...ids].filter((id) => !expected.has(id));
    if (missing.length > 0 || extra.length > 0) {
      const parts = [
        missing.length > 0 ? `missing ${missing.map((m) => JSON.stringify(m)).join(", ")}` : "",
        extra.length > 0 ? `unexpected ${extra.map((x) => JSON.stringify(x)).join(", ")}` : "",
      ].filter(Boolean);
      throw new Error(
        `repeat ${repeat} covers different cases than repeat ${firstRepeat} (${parts.join("; ")}), so its mean would not be comparable`,
      );
    }
  }

  return repeats.map((repeat) => {
    const results = byRepeat.get(repeat) ?? [];
    return results.reduce((sum, r) => sum + r.score, 0) / results.length;
  });
}
