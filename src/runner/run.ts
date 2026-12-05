// Runner core: call the model once per case per repeat, score it, enforce the max_usd cap,
// and return a validated RunRecord. Network, clock and IDs are injected, so this file is pure
// apart from what its dependencies do. Real callers live in callers/.

import {
  casesId,
  configId,
  parseRunRecord,
  SCHEMA_VERSION,
  type Case,
  type Config,
  type Params,
  type RunRecord,
  type RunResult,
} from "../formats/index.js";
import type { Scorer } from "./scorers.js";

export interface ModelRequest {
  model: string;
  system: string;
  input: string;
  params: Params;
}

export interface ModelResponse {
  text: string;
  /** What this call cost. A caller that cannot tell must throw, never report 0. */
  costUsd: number;
  latencyMs: number;
  /** Token counts when the provider reports them. Callers that price by tokens need them. */
  usage?: { inputTokens: number; outputTokens: number };
}

export type ModelCaller = (req: ModelRequest) => Promise<ModelResponse>;

export interface RunOptions {
  config: Config;
  cases: readonly Case[];
  /** Integer, at least 2: compare() needs a spread of repeats. */
  repeats: number;
  /** Hard spend cap in USD. Required, no default. */
  maxUsd: number;
}

export interface RunDeps {
  caller: ModelCaller;
  scorer: Scorer;
  now: () => Date;
  newId: () => string;
}

/** The run could not start or had to be aborted. The message says why and never holds a key. */
export class RunnerError extends Error {
  override name = "RunnerError";
}

export async function runCases(options: RunOptions, deps: RunDeps): Promise<RunRecord> {
  const { config, cases, repeats, maxUsd } = options;
  validate(options);

  const startedAt = deps.now();
  const results: RunResult[] = [];
  let spent = 0;
  // The most expensive call so far: what the next call might cost. Zero before the first call.
  let reserve = 0;
  let stoppedEarly = false;
  let calls = 0;

  // Repeat-major: all cases for repeat 0, then repeat 1, and so on, one call at a time.
  outer: for (let repeat = 0; repeat < repeats; repeat++) {
    const thisRepeat: RunResult[] = [];
    for (const c of cases) {
      // Stop before a call that could push spend past the cap. Floats may stop one call
      // early (0.1 + 0.2 > 0.3), never one late.
      if (spent + reserve > maxUsd) {
        stoppedEarly = true;
        break outer;
      }

      calls++;
      let res: ModelResponse;
      try {
        res = await deps.caller({
          model: config.model,
          system: config.system,
          input: c.input,
          params: config.params ?? {},
        });
        if (!Number.isFinite(res.costUsd) || res.costUsd < 0) {
          throw new Error(`the model caller reported an invalid cost (${String(res.costUsd)}), so the cap cannot be enforced`);
        }
      } catch (e) {
        // Fail fast: a broken setup would otherwise burn budget on 0 scores.
        if (calls === 1) throw new RunnerError(`The first call failed, so the run was aborted: ${messageOf(e)}`);
        // A failed call reports no cost: it counts as 0 spend and adds no new reserve.
        thisRepeat.push({ caseId: c.id, repeat, score: 0, error: messageOf(e) });
        continue;
      }

      spent += res.costUsd;
      reserve = Math.max(reserve, res.costUsd);
      thisRepeat.push({
        caseId: c.id,
        repeat,
        // A scorer that throws is a bug, not a failed call: let it abort the run.
        score: deps.scorer(res.text, c),
        costUsd: res.costUsd,
        latencyMs: res.latencyMs,
      });
    }
    // Only a finished repeat is kept. A repeat cut short by the cap would skew its mean and
    // make repeatScores() throw, so its results are dropped. Its cost stays in spent.
    results.push(...thisRepeat);
  }

  return parseRunRecord({
    schemaVersion: SCHEMA_VERSION,
    runId: deps.newId(),
    configId: configId(config),
    casesId: casesId(cases),
    startedAt: startedAt.toISOString(),
    finishedAt: deps.now().toISOString(),
    maxUsd,
    costUsd: spent,
    stoppedEarly,
    results,
  });
}

function validate({ cases, repeats, maxUsd }: RunOptions): void {
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) {
    throw new RunnerError(`maxUsd is required and must be a number above 0 (got ${String(maxUsd)})`);
  }
  if (!Number.isInteger(repeats) || repeats < 2) {
    throw new RunnerError(`repeats must be an integer of at least 2 (got ${String(repeats)})`);
  }
  if (cases.length === 0) throw new RunnerError("there are no cases to run");

  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const c of cases) (seen.has(c.id) ? duplicates : seen).add(c.id);
  if (duplicates.size > 0) {
    throw new RunnerError(`duplicate case IDs: ${[...duplicates].map((id) => JSON.stringify(id)).join(", ")}`);
  }

  const missing = cases.filter((c) => c.expected === undefined).map((c) => JSON.stringify(c.id));
  if (missing.length > 0) {
    throw new RunnerError(
      `these cases have no "expected" value, and the exact-match scorer needs one: ${missing.join(", ")}. No call was made.`,
    );
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
