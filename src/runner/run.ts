// Runner core: call the model once per case per repeat, score it, enforce the max_usd cap,
// and return a validated RunRecord. Network, clock and IDs are injected, so this file is pure
// apart from what its dependencies do. Real callers live in callers/.

import {
  casesId,
  configGateway,
  configId,
  parseRunRecord,
  SCHEMA_VERSION,
  type Case,
  type Config,
  type Gateway,
  type Params,
  type Pricing,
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
  /**
   * What the gateway says this call cost. Omit it when the caller cannot tell (token-only
   * gateways): the config's pricing must then price the call. Never report 0 for "unknown".
   */
  costUsd?: number;
  latencyMs: number;
  /** Token counts when the provider reports them. Needed when the config sets pricing. */
  usage?: { inputTokens: number; outputTokens: number };
}

export type ModelCaller = ((req: ModelRequest) => Promise<ModelResponse>) & {
  /**
   * True when every response carries the gateway's own cost (`costUsd`). Absent or false means
   * the caller reports tokens only, so the run needs `config.pricing` and does not start
   * without it. Absent is the safe default: a caller never counts as reporting cost by silence.
   */
  reportsCost?: boolean;
};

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

/**
 * The run did not start: the config has no `pricing` and the caller cannot report a cost, so
 * the max_usd cap could not be enforced. No call was made. The message is written for the
 * calling agent (the CLI prints it as is); `gateway` and `model` are there for the MCP server.
 */
export class PricingNeededError extends RunnerError {
  override name = "PricingNeededError";
  constructor(
    readonly gateway: Gateway,
    readonly model: string,
  ) {
    super(
      `Pricing needed: the "${gateway}" gateway does not report what a call costs, so Noisefloor cannot enforce max_usd for model "${model}". ` +
        `No call was made. Add the price in USD per million tokens to the config: ` +
        `"pricing": { "inputPerMTok": <USD per 1M input tokens>, "outputPerMTok": <USD per 1M output tokens> }. ` +
        `Get both prices from the user, or look them up online and confirm them with the user, before running again.`,
    );
  }
}

/**
 * Thrown by a caller when the model answered, so the call was billed, but what it cost is
 * unknown. runCases aborts on it, because the cap cannot be enforced without the cost.
 * Any other error from a caller means the call failed.
 */
export class CostUnknownError extends Error {
  override name = "CostUnknownError";
}

/** This many failed calls in a row abort the run: likely rate limiting or an outage. */
const MAX_FAILURES_IN_A_ROW = 3;

export async function runCases(options: RunOptions, deps: RunDeps): Promise<RunRecord> {
  const { config, cases, repeats, maxUsd } = options;
  validate(options);
  // Decide before any call: without pricing, only a caller that reports cost can run.
  const { pricing } = config;
  if (pricing === undefined && deps.caller.reportsCost !== true) {
    throw new PricingNeededError(configGateway(config), config.model);
  }

  const startedAt = deps.now();
  const results: RunResult[] = [];
  let spent = 0;
  // The most expensive call so far: what the next call might cost. Zero before the first call.
  let reserve = 0;
  let stoppedEarly = false;
  let calls = 0;
  let failuresInARow = 0;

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
      let cost: number;
      try {
        res = await deps.caller({
          model: config.model,
          system: config.system,
          input: c.input,
          params: config.params ?? {},
        });
        cost = resolveCost(res, pricing);
      } catch (e) {
        // The answer came back but its price is unknown: it was billed, so the cap cannot be
        // enforced from here on. Abort at any call, never score it and carry on.
        if (e instanceof CostUnknownError) {
          throw new RunnerError(`Run aborted: a call may have been billed but its cost is unknown, so the cap cannot be enforced: ${messageOf(e)}`);
        }
        // Fail fast: a broken setup would otherwise burn budget on 0 scores.
        if (calls === 1) throw new RunnerError(`The first call failed, so the run was aborted: ${messageOf(e)}`);
        // With no retries, a burst of 429s or an outage would fill an arm with 0 scores and
        // fake a "worse" verdict, so a streak of failures aborts instead.
        if (++failuresInARow >= MAX_FAILURES_IN_A_ROW) {
          throw new RunnerError(
            `${failuresInARow} calls failed in a row (last error: ${messageOf(e)}): likely rate limiting or an outage. Re-run later.`,
          );
        }
        // A failed call may still have been billed and reports no cost, so count the current
        // reserve (the most expensive call so far) as spent: a cautious estimate, so costUsd
        // can include estimated spend. It adds no new reserve, and since the check above
        // kept spent + reserve within the cap, spent stays within it too.
        spent += reserve;
        thisRepeat.push({ caseId: c.id, repeat, score: 0, error: messageOf(e) });
        continue;
      }
      failuresInARow = 0;

      spent += cost;
      reserve = Math.max(reserve, cost);
      thisRepeat.push({
        caseId: c.id,
        repeat,
        // A scorer that throws is a bug, not a failed call: let it abort the run.
        score: deps.scorer(res.text, c),
        costUsd: cost,
        ...(validUsage(res.usage) ? { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens } : {}),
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
    costSource: pricing === undefined ? "gateway" : "config",
    stoppedEarly,
    results,
  });
}

/**
 * One call's cost, in the agreed order: config pricing (tokens times price) always wins, else
 * the cost the gateway reported. Throws CostUnknownError when neither is usable: never 0.
 */
function resolveCost(res: ModelResponse, pricing: Pricing | undefined): number {
  let cost: number | undefined;
  if (pricing !== undefined) {
    if (!validUsage(res.usage)) {
      throw new CostUnknownError("the response has no usable token counts, so the config pricing cannot be applied");
    }
    cost = (res.usage.inputTokens * pricing.inputPerMTok + res.usage.outputTokens * pricing.outputPerMTok) / 1_000_000;
  } else {
    cost = res.costUsd;
  }
  if (cost === undefined || !Number.isFinite(cost) || cost < 0) {
    throw new CostUnknownError(`the model caller reported an invalid cost (${String(cost)})`);
  }
  return cost;
}

/** Token counts the run record accepts: non-negative integers. */
function validUsage(usage: ModelResponse["usage"]): usage is { inputTokens: number; outputTokens: number } {
  return (
    usage !== undefined &&
    Number.isInteger(usage.inputTokens) &&
    usage.inputTokens >= 0 &&
    Number.isInteger(usage.outputTokens) &&
    usage.outputTokens >= 0
  );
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
