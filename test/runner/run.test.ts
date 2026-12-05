import { describe, expect, it } from "vitest";
import { casesId, configId, repeatScores, runRecordSchema, type Case, type Config } from "../../src/formats/index.js";
import { exactMatch, runCases, RunnerError, type ModelCaller, type ModelRequest } from "../../src/runner/index.js";

const config: Config = { schemaVersion: 1, model: "test/model", system: "Answer briefly.", params: { temperature: 0, seed: 7 } };
const mkCases = (n: number): Case[] => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, input: `q${i}`, expected: `a${i}` }));

/** A fake caller that answers every case correctly and records what it was asked. */
function fake(cost: number | ((call: number) => number) = 0.25, fail: (call: number) => string | undefined = () => undefined) {
  const requests: ModelRequest[] = [];
  const caller: ModelCaller = async (req) => {
    requests.push(req);
    const n = requests.length;
    const failure = fail(n);
    if (failure) throw new Error(failure);
    return { text: ` A${req.input.slice(1)} `, costUsd: typeof cost === "function" ? cost(n) : cost, latencyMs: 10 + n };
  };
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
    const caller: ModelCaller = async () => ({ text: "nope", costUsd: 0.1, latencyMs: 1 });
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
      /first call failed.*invalid cost/,
    );
  });

  it("records a later failure as an error result with score 0, no cost, and carries on", async () => {
    const { caller, requests } = fake(0.25, (n) => (n === 3 ? "rate limited" : undefined));
    const rec = await runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller));
    expect(requests).toHaveLength(4);
    expect(rec.results[2]).toEqual({ caseId: "c0", repeat: 1, score: 0, error: "rate limited" });
    expect(rec.costUsd).toBe(0.75); // the failed call reported no cost, so it adds none
    expect(repeatScores(rec)).toEqual([1, 0.5]);
  });

  it("counts a failed call as 0 spend and adds no reserve", async () => {
    // Call 2 fails. Spend stays 0.25 and reserve 0.25, so call 3 (0.5 <= 0.5) runs and call 4 does not.
    const { caller, requests } = fake(0.25, (n) => (n === 2 ? "boom" : undefined));
    const rec = await runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 0.5 }, deps(caller));
    expect(requests).toHaveLength(3);
    expect(rec.costUsd).toBe(0.5);
    expect(rec.stoppedEarly).toBe(true);
  });

  it("records an invalid cost on a later call as an error and does not count it", async () => {
    const { caller } = fake((n) => (n === 2 ? -1 : 0.25));
    const rec = await runCases({ config, cases: mkCases(2), repeats: 2, maxUsd: 10 }, deps(caller));
    expect(rec.results[1]?.error).toMatch(/invalid cost/);
    expect(rec.costUsd).toBe(0.75);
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
