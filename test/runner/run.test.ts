import { describe, expect, it } from "vitest";
import { casesId, configId, repeatScores, runRecordSchema, type Case, type Config } from "../../src/formats/index.js";
import {
  CostUnknownError,
  createVercelCaller,
  exactMatch,
  PricingNeededError,
  runCases,
  RunnerError,
  type ModelCaller,
  type ModelRequest,
} from "../../src/runner/index.js";

const config: Config = { schemaVersion: 1, model: "test/model", system: "Answer briefly.", params: { temperature: 0, seed: 7 } };
const mkCases = (n: number): Case[] => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, input: `q${i}`, expected: `a${i}` }));

/** A fake caller that answers every case correctly and records what it was asked. */
function fake(cost: number | ((call: number) => number) = 0.25, fail: (call: number) => string | Error | undefined = () => undefined) {
  const requests: ModelRequest[] = [];
  const caller: ModelCaller = Object.assign(async (req: ModelRequest) => {
    requests.push(req);
    const n = requests.length;
    const failure = fail(n);
    if (failure) throw typeof failure === "string" ? new Error(failure) : failure;
    return { text: ` A${req.input.slice(1)} `, costUsd: typeof cost === "function" ? cost(n) : cost, latencyMs: 10 + n };
  }, { reportsCost: true });
  return { caller, requests };
}

const times = ["2026-12-06T01:00:00.000Z", "2026-12-06T01:00:05.000Z"];
const deps = (caller: ModelCaller) => {
  let t = 0;
  return { caller, scorer: exactMatch, now: () => new Date(times[Math.min(t++, 1)] as string), newId: () => "run-fixed" };
};

describe("runCases: a complete run", () => {
  it("calls repeat-major, scores, records ids, times and total cost", async () => {
    const { caller, requests } = fake(0.25);
    const cases = mkCases(2);
    const rec = await runCases({ config, cases, repeats: 3, maxUsd: 10 }, deps(caller));

    expect(requests.map((r) => r.input)).toEqual(["q0", "q1", "q0", "q1", "q0", "q1"]);
    expect(requests[0]).toEqual({ model: "test/model", system: "Answer briefly.", input: "q0", params: { temperature: 0, seed: 7 } });
    expect(rec).toMatchObject({
      schemaVersion: 1,
      runId: "run-fixed",
      configId: configId(config),
      casesId: casesId(cases),
      startedAt: times[0],
      finishedAt: times[1],
      maxUsd: 10,
      costUsd: 1.5,
      stoppedEarly: false,
    });
    expect(rec.results).toHaveLength(6);
    expect(rec.costSource).toBe("gateway");
    expect(rec.results[0]).toEqual({ caseId: "c0", repeat: 0, score: 1, costUsd: 0.25, latencyMs: 11 });
    expect(runRecordSchema.safeParse(rec).success).toBe(true);
    expect(repeatScores(rec)).toEqual([1, 1, 1]);
  });

  it("passes empty params when the config has none", async () => {
    const { caller, requests } = fake();
    const bare: Config = { schemaVersion: 1, model: "test/model", system: "s" };
    await runCases({ config: bare, cases: mkCases(1), repeats: 2, maxUsd: 10 }, deps(caller));
    expect(requests[0]?.params).toEqual({});
  });

  it("scores wrong answers 0", async () => {
    const caller: ModelCaller = Object.assign(async () => ({ text: "nope", costUsd: 0.1, latencyMs: 1 }), { reportsCost: true });
    const rec = await runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller));
    expect(repeatScores(rec)).toEqual([0, 0]);
  });
});

describe("runCases: the max_usd cap", () => {
  // Costs are binary-exact (0.25, 0.125), so the sums below have no float error.
  it("stops at the right call: with 0.25 per call and maxUsd 1 it makes 4 calls, spends 1, and stops", async () => {
    const { caller, requests } = fake(0.25);
    const rec = await runCases({ config, cases: mkCases(2), repeats: 3, maxUsd: 1 }, deps(caller));
    expect(requests).toHaveLength(4);
    expect(rec.costUsd).toBe(1);
    expect(rec.stoppedEarly).toBe(true);
    expect(rec.results).toHaveLength(4);
  });

  it("does not stop when there is exactly enough budget for every call", async () => {
    const { caller, requests } = fake(0.25);
    const rec = await runCases({ config, cases: mkCases(2), repeats: 3, maxUsd: 1.5 }, deps(caller));
    expect(requests).toHaveLength(6);
    expect(rec.costUsd).toBe(1.5);
    expect(rec.stoppedEarly).toBe(false);
  });

  it("never spends more than maxUsd, and makes as many calls as fit, across costs and caps", async () => {
    for (const cost of [0.125, 0.25, 0.5]) {
      for (const maxUsd of [0.1, 0.3, 0.75, 1, 2.6, 100]) {
        const { caller, requests } = fake(cost);
        const rec = await runCases({ config, cases: mkCases(3), repeats: 4, maxUsd }, deps(caller));
        const fits = Math.floor(maxUsd / cost);
        if (fits < 1) continue; // not even one call fits: the first call still runs (see next test)
        expect(rec.costUsd).toBeLessThanOrEqual(maxUsd);
        expect(requests).toHaveLength(Math.min(12, fits));
        expect(rec.stoppedEarly).toBe(fits < 12);
      }
    }
  });

  it("always makes the first call, since nothing is known yet to reserve", async () => {
    const { caller, requests } = fake(0.5);
    const rec = await runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 0.1 }, deps(caller));
    expect(requests).toHaveLength(1);
    expect(rec.stoppedEarly).toBe(true);
    expect(rec.costUsd).toBe(0.5); // the one call that could not be known in advance
  });

  it("reserves the most expensive call seen so far, not the latest", async () => {
    // Costs 0.125, 0.5, then cheap. After two calls: spent 0.625, reserve 0.5 -> 1.125 > 1.
    const { caller, requests } = fake((n) => (n === 1 ? 0.125 : n === 2 ? 0.5 : 0.125));
    const rec = await runCases({ config, cases: mkCases(2), repeats: 3, maxUsd: 1 }, deps(caller));
    expect(requests).toHaveLength(2);
    expect(rec.costUsd).toBe(0.625);
    expect(rec.stoppedEarly).toBe(true);
  });

  it("drops a partial repeat but still counts its cost, so repeatScores never throws", async () => {
    // 3 cases, 0.25 each, maxUsd 1.25: repeat 0 done (0.75), repeat 1 gets 2 calls, then stops.
    const { caller, requests } = fake(0.25);
    const rec = await runCases({ config, cases: mkCases(3), repeats: 3, maxUsd: 1.25 }, deps(caller));
    expect(requests).toHaveLength(5);
    expect(rec.costUsd).toBe(1.25);
    expect(rec.stoppedEarly).toBe(true);
    expect(rec.results.map((r) => r.repeat)).toEqual([0, 0, 0]);
    expect(repeatScores(rec)).toEqual([1]);
  });

  it("still returns a record when no repeat completes", async () => {
    const { caller } = fake(0.25);
    const rec = await runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 0.25 }, deps(caller));
    expect(rec.stoppedEarly).toBe(true);
    expect(rec.results).toEqual([]);
    expect(rec.costUsd).toBe(0.25);
    expect(repeatScores(rec)).toEqual([]);
  });
});

describe("runCases: errors", () => {
  it("aborts when the first call fails, with the reason, after one call", async () => {
    const { caller, requests } = fake(0.25, () => "401 unauthorized");
    await expect(runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller))).rejects.toThrow(
      /first call failed.*401 unauthorized/,
    );
    expect(requests).toHaveLength(1);
  });

  it("aborts when the first call reports an invalid cost", async () => {
    const { caller } = fake(Number.NaN);
    await expect(runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller))).rejects.toThrow(
      /cost is unknown.*invalid cost/,
    );
  });

  it("aborts on a later call whose cost is unknown, since that call was billed", async () => {
    const { caller, requests } = fake(0.25, (n) => (n === 3 ? new CostUnknownError("no generation ID") : undefined));
    const run = runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller));
    await expect(run).rejects.toThrow(/billed but its cost is unknown.*no generation ID/);
    await expect(run).rejects.toBeInstanceOf(RunnerError);
    expect(requests).toHaveLength(3);
  });

  it("aborts on a later call that reports an invalid cost", async () => {
    const { caller } = fake((n) => (n === 2 ? -1 : 0.25));
    await expect(runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller))).rejects.toThrow(
      /cost is unknown.*invalid cost \(-1\)/,
    );
  });

  it("records an isolated later failure as an error result with score 0 and carries on", async () => {
    const { caller, requests } = fake(0.25, (n) => (n === 3 ? "rate limited" : undefined));
    const rec = await runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller));
    expect(requests).toHaveLength(4);
    expect(rec.results[2]).toEqual({ caseId: "c0", repeat: 1, score: 0, error: "rate limited" });
    expect(rec.costUsd).toBe(1); // 3 reported calls (0.75) plus 0.25 estimated for the failed one
    expect(repeatScores(rec)).toEqual([1, 0.5]);
  });

  it("counts a failed call's estimated cost (the current reserve) toward the cap, so the run stops earlier than at $0", async () => {
    // 0.25 per call, maxUsd 0.75, call 2 fails. At $0 the run would make all 4 calls (the
    // 4th checks 0.5 + 0.25 <= 0.75). With 0.25 estimated for call 2, call 4 would pass 0.75.
    const { caller, requests } = fake(0.25, (n) => (n === 2 ? "boom" : undefined));
    const rec = await runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 0.75 }, deps(caller));
    expect(requests).toHaveLength(3);
    expect(rec.costUsd).toBe(0.75);
    expect(rec.costUsd).toBeLessThanOrEqual(0.75);
    expect(rec.stoppedEarly).toBe(true);
    expect(rec.results).toHaveLength(2); // repeat 0 only: the partial repeat 1 is dropped
    expect(rec.results[1]).toEqual({ caseId: "c1", repeat: 0, score: 0, error: "boom" });
  });

  it("aborts after 3 failed calls in a row, naming the last error", async () => {
    const { caller, requests } = fake(0.25, (n) => (n >= 2 ? `429 try later #${n}` : undefined));
    const run = runCases({ config, cases: mkCases(3), repeats: 3, maxUsd: 10 }, deps(caller));
    await expect(run).rejects.toThrow(
      /3 calls failed in a row \(last error: 429 try later #4\): likely rate limiting or an outage\. Re-run later\./,
    );
    await expect(run).rejects.toBeInstanceOf(RunnerError);
    expect(requests).toHaveLength(4);
  });

  it("does not abort on 2 failures then a success, and the streak resets", async () => {
    // Failures at calls 2, 3, 5 and 6: four in all, but never three in a row.
    const failing = new Set([2, 3, 5, 6]);
    const { caller, requests } = fake(0.25, (n) => (failing.has(n) ? `fail ${n}` : undefined));
    const rec = await runCases({ config, cases: mkCases(3), repeats: 3, maxUsd: 100 }, deps(caller));
    expect(requests).toHaveLength(9);
    expect(rec.results.filter((r) => r.error !== undefined)).toHaveLength(4);
    expect(rec.stoppedEarly).toBe(false);
  });
});

describe("runCases: validation, before any call", () => {
  const bad = async (over: Partial<Parameters<typeof runCases>[0]>, message: RegExp) => {
    const { caller, requests } = fake();
    const promise = runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 1, ...over }, deps(caller));
    await expect(promise).rejects.toThrow(message);
    await expect(promise).rejects.toBeInstanceOf(RunnerError);
    expect(requests).toHaveLength(0);
  };

  it("requires maxUsd above 0, with no default", async () => {
    await bad({ maxUsd: 0 }, /maxUsd is required and must be a number above 0/);
    await bad({ maxUsd: -1 }, /maxUsd/);
    await bad({ maxUsd: Number.NaN }, /maxUsd/);
    await bad({ maxUsd: Infinity }, /maxUsd/);
    await bad({ maxUsd: undefined as unknown as number }, /maxUsd/);
  });

  it("requires repeats to be an integer of at least 2", async () => {
    await bad({ repeats: 1 }, /repeats must be an integer of at least 2 \(got 1\)/);
    await bad({ repeats: 2.5 }, /repeats/);
  });

  it("lists every case with no expected value", async () => {
    const cases = [...mkCases(1), { id: "x", input: "q" }, { id: "y", input: "q" }];
    await bad({ cases }, /"x", "y".*No call was made/);
  });

  it("rejects duplicate case IDs and empty cases", async () => {
    await bad({ cases: [...mkCases(1), ...mkCases(1)] }, /duplicate case IDs: "c0"/);
    await bad({ cases: [] }, /no cases/);
  });
});

/** A token-only caller: no gateway cost, just usage. `reportsCost` says nothing, like Vertex or Bedrock. */
function tokenOnly(usage: (call: number) => { inputTokens: number; outputTokens: number } | undefined, extra: Partial<ModelCaller> = {}) {
  const requests: ModelRequest[] = [];
  const caller: ModelCaller = Object.assign(
    async (req: ModelRequest) => {
      requests.push(req);
      const u = usage(requests.length);
      return { text: ` A${req.input.slice(1)} `, latencyMs: 5, ...(u ? { usage: u } : {}) };
    },
    extra,
  );
  return { caller, requests };
}

// Hand-checked: 125000 in x $1/M = 0.125, 125000 out x $2/M = 0.25, so 0.375 per call (binary-exact).
const priced: Config = { ...config, pricing: { inputPerMTok: 1, outputPerMTok: 2 } };
const usage = { inputTokens: 125_000, outputTokens: 125_000 };

describe("runCases: cost resolution (config pricing > gateway cost > pricing needed)", () => {
  it("with pricing, costs a call from its tokens, writes token counts and costSource config", async () => {
    const { caller } = tokenOnly(() => usage);
    const rec = await runCases({ config: priced, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller));
    expect(rec.costSource).toBe("config");
    expect(rec.costUsd).toBe(1.5); // 4 calls x 0.375
    expect(rec.results[0]).toEqual({ caseId: "c0", repeat: 0, score: 1, costUsd: 0.375, inputTokens: 125_000, outputTokens: 125_000, latencyMs: 5 });
    expect(runRecordSchema.safeParse(rec).success).toBe(true);
  });

  it("with pricing, overrides a cost the gateway reported", async () => {
    const caller: ModelCaller = Object.assign(
      async (req: ModelRequest) => ({ text: ` A${req.input.slice(1)} `, costUsd: 99, latencyMs: 1, usage }),
      { reportsCost: true },
    );
    const rec = await runCases({ config: priced, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller));
    expect(rec.costSource).toBe("config");
    expect(rec.costUsd).toBe(1.5);
    expect(rec.results.every((r) => r.costUsd === 0.375)).toBe(true);
  });

  it("with pricing, aborts when a response has no usage, even if the gateway reported a cost", async () => {
    const caller: ModelCaller = Object.assign(async () => ({ text: "A0", costUsd: 0.1, latencyMs: 1 }), { reportsCost: true });
    const run = runCases({ config: priced, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller));
    await expect(run).rejects.toThrow(/billed but its cost is unknown.*no usable token counts/);
    await expect(run).rejects.toBeInstanceOf(RunnerError);
  });

  it("with pricing, aborts on a later call that has no usage", async () => {
    const { caller, requests } = tokenOnly((n) => (n === 3 ? undefined : usage));
    await expect(runCases({ config: priced, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller))).rejects.toThrow(/cost is unknown/);
    expect(requests).toHaveLength(3);
  });

  it("with pricing, enforces the cap on the token cost: 0.375 per call, maxUsd 1.125 allows exactly 3 calls", async () => {
    const { caller, requests } = tokenOnly(() => usage);
    const rec = await runCases({ config: priced, cases: mkCases(2), repeats: 3, maxUsd: 1.125 }, deps(caller));
    expect(requests).toHaveLength(3); // spent 1.125, reserve 0.375: the 4th would reach 1.5
    expect(rec.costUsd).toBe(1.125);
    expect(rec.stoppedEarly).toBe(true);
    expect(rec.results).toHaveLength(2); // only repeat 0 finished; the partial repeat 1 is dropped
  });

  it("with pricing, counts the reserve for a failed call, as without pricing", async () => {
    const { caller, requests } = tokenOnly(() => usage);
    const failing: ModelCaller = Object.assign(async (req: ModelRequest) => {
      if (requests.length === 1) {
        requests.push(req);
        throw new Error("boom");
      }
      return caller(req);
    }, {});
    const rec = await runCases({ config: priced, cases: mkCases(2), repeats: 2, maxUsd: 1.5 }, deps(failing));
    expect(rec.costUsd).toBe(1.5); // 3 calls x 0.375, plus 0.375 estimated for the failed one
    expect(rec.results[1]).toEqual({ caseId: "c1", repeat: 0, score: 0, error: "boom" });
  });

  it("without pricing and a caller that reports cost, uses the gateway cost and writes token counts when given", async () => {
    const caller: ModelCaller = Object.assign(
      async (req: ModelRequest) => ({ text: ` A${req.input.slice(1)} `, costUsd: 0.25, latencyMs: 1, usage: { inputTokens: 10, outputTokens: 2 } }),
      { reportsCost: true },
    );
    const rec = await runCases({ config, cases: mkCases(1), repeats: 2, maxUsd: 10 }, deps(caller));
    expect(rec.costSource).toBe("gateway");
    expect(rec.costUsd).toBe(0.5);
    expect(rec.results[0]).toMatchObject({ costUsd: 0.25, inputTokens: 10, outputTokens: 2 });
  });

  it("without pricing, a response with no cost aborts and never counts as 0", async () => {
    const caller: ModelCaller = Object.assign(async () => ({ text: "A0", latencyMs: 1, usage }), { reportsCost: true });
    await expect(runCases({ config, cases: mkCases(1), repeats: 2, maxUsd: 10 }, deps(caller))).rejects.toThrow(
      /cost is unknown.*invalid cost \(undefined\)/,
    );
  });

  it("without pricing and a caller that says nothing about cost, throws PricingNeededError with zero calls", async () => {
    const { caller, requests } = tokenOnly(() => usage);
    const bare: Config = { schemaVersion: 1, model: "anthropic.claude-x-v1:0", system: "s", gateway: "bedrock" };
    const run = runCases({ config: bare, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller));
    await expect(run).rejects.toBeInstanceOf(PricingNeededError);
    await expect(run).rejects.toBeInstanceOf(RunnerError);
    await expect(run).rejects.toMatchObject({ gateway: "bedrock", model: "anthropic.claude-x-v1:0" });
    await expect(run).rejects.toThrow(/"bedrock".*"anthropic\.claude-x-v1:0".*"pricing": \{ "inputPerMTok": .*"outputPerMTok": .*\}.*confirm them with the user/s);
    expect(requests).toHaveLength(0);
  });

  it("names the default gateway (vercel) when the config has none, and treats reportsCost: false like silence", async () => {
    const { caller, requests } = tokenOnly(() => usage, { reportsCost: false });
    await expect(runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller))).rejects.toMatchObject({
      name: "PricingNeededError",
      gateway: "vercel",
      model: "test/model",
    });
    expect(requests).toHaveLength(0);
  });

  it("createVercelCaller reports cost: NF-21's call shape runs without pricing", async () => {
    const sdk = {
      generateText: async () => ({ text: "A0", providerMetadata: { gateway: { generationId: "gen-1" } }, usage: { inputTokens: 3, outputTokens: 1 } }),
      getGenerationInfo: async () => ({ totalCost: 0.25 }),
    };
    const caller = createVercelCaller(sdk, { AI_GATEWAY_API_KEY: "k" });
    expect(caller.reportsCost).toBe(true);
    const rec = await runCases(
      { config, cases: mkCases(1), repeats: 2, maxUsd: 10 },
      { caller, scorer: exactMatch, now: () => new Date(times[0] as string), newId: () => "run-fixed" },
    );
    expect(rec.costSource).toBe("gateway");
    expect(rec.costUsd).toBe(0.5);
    expect(rec.results[0]).toMatchObject({ inputTokens: 3, outputTokens: 1 });
  });
});
