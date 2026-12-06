import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/main.js";
import { parseRunRecord } from "../src/formats/index.js";
import type { Config } from "../src/formats/index.js";

// A fake model, no network. Each model name has a script: how many of the 4 cases it answers
// correctly in each repeat. Every call costs $0.5, which is exact in binary floats.
const CASES = ["c1", "c2", "c3", "c4"].map((id) => JSON.stringify({ id, input: `question ${id}`, expected: "a" }));
const COST = 0.5;

let dir: string;
let calls: number;
let newIdCount: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "noisefloor-cli-"));
  calls = 0;
  newIdCount = 0;
  await writeFile(join(dir, "cases.jsonl"), `${CASES.join("\n")}\n`);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function config(file: string, model: string, extra: object = {}) {
  await writeFile(join(dir, file), JSON.stringify({ schemaVersion: 1, model, system: "Answer.", ...extra }));
}

interface Fake {
  /** Correct answers per repeat, by model. */
  scripts?: Record<string, number[]>;
  /** Throw on this 0-based call index (a failed call, not the first). */
  failOn?: number;
  noKey?: boolean;
  /** Leave reportsCost off, like a caller whose gateway reports no price. */
  noReportsCost?: boolean;
}

async function cli(argv: string[], fake: Fake = {}) {
  let out = "";
  let err = "";
  const code = await main(argv, { out: (t) => (out += t), err: (t) => (err += t) }, {
    cwd: dir,
    now: () => new Date("2026-12-06T00:00:00.000Z"),
    newId: () => `run_${++newIdCount}`,
    createCaller: (cfg: Config) => {
      if (fake.noKey) throw new Error("No AI Gateway credentials found. Set AI_GATEWAY_API_KEY in your environment.");
      const script = fake.scripts?.[cfg.model] ?? [4, 4, 4];
      let i = 0;
      const caller = async () => {
        const index = i++;
        calls++;
        if (index === fake.failOn) throw new Error("rate limited");
        const correct = (index % 4) < (script[Math.floor(index / 4)] ?? 0);
        return { text: correct ? "a" : "x", costUsd: COST, latencyMs: 5 };
      };
      return fake.noReportsCost ? caller : Object.assign(caller, { reportsCost: true });
    },
  });
  return { code, out, err };
}

const FLAGS = ["--cases", "cases.jsonl", "--repeats", "3", "--max-usd", "50"];

async function baseline(fake: Fake = {}, extra: string[] = []) {
  await config("base.json", "test/base");
  return cli(["baseline", "--config", "base.json", ...FLAGS, "--json", ...extra], fake);
}

async function compareWith(candidateModel: string, scripts: Record<string, number[]>, extra: string[] = []) {
  await config("cand.json", candidateModel);
  const base = await baseline({ scripts });
  expect(base.code).toBe(0);
  const baseRecord = (JSON.parse(base.out) as { record: string }).record;
  calls = 0;
  return cli(["compare", "--baseline", baseRecord, "--config", "cand.json", ...FLAGS, ...extra], { scripts });
}

describe("noisefloor baseline", () => {
  it("runs, writes the record and prints a summary", async () => {
    await config("base.json", "test/base");
    const r = await cli(["baseline", "--config", "base.json", ...FLAGS], { scripts: { "test/base": [2, 3, 2] } });

    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    const path = join(".noisefloor", "runs", "run_1.json");
    const record = parseRunRecord(await readFile(join(dir, path), "utf8"));
    expect(record.results).toHaveLength(12);
    expect(calls).toBe(12);

    expect(r.out).toContain(record.configId);
    expect(r.out).toContain(record.casesId);
    expect(r.out).toContain("3 complete repeats");
    // repeat scores 0.5, 0.75, 0.5: mean 0.5833, sd 0.1443, se 0.0833
    expect(r.out).toContain("mean 0.5833");
    expect(r.out).toContain("sd 0.1443");
    expect(r.out).toContain("se 0.0833");
    expect(r.out).toContain("cost $6.0000 of $50 max");
    expect(r.out).toContain("stopped early: no");
    expect(r.out).toContain(path);
    expect(r.out).toContain("noisefloor compare --baseline");
  });

  it("writes into --out and leaves no temp file behind", async () => {
    const r = await baseline({}, ["--out", "elsewhere"]);
    expect(r.code).toBe(0);
    expect(await readdir(join(dir, "elsewhere", "runs"))).toEqual(["run_1.json"]);
  });

  it("with --json prints one object with the numbers, the record path and the next step", async () => {
    const r = await baseline({ scripts: { "test/base": [2, 3, 2] } });
    expect(r.code).toBe(0);
    const body = JSON.parse(r.out) as Record<string, unknown>;
    expect(r.out.trim().split("\n")).toHaveLength(1);
    expect(body).toMatchObject({
      command: "baseline",
      verdict: null,
      runId: "run_1",
      record: join(".noisefloor", "runs", "run_1.json"),
      repeats: 3,
      costUsd: 6,
      maxUsd: 50,
      stoppedEarly: false,
      next: { action: "compare" },
    });
    expect(body["mean"]).toBeCloseTo(0.5833, 4);
    expect(body["sd"]).toBeCloseTo(0.1443, 4);
    expect(body["se"]).toBeCloseTo(0.0833, 4);
  });

  it("says so when the cost cap stopped it early, and still gives a baseline with 2 complete repeats", async () => {
    await config("base.json", "test/base");
    // 4.2: the 9th call would push past it, so 2 of 3 repeats finish.
    const r = await cli(["baseline", "--config", "base.json", "--cases", "cases.jsonl", "--repeats", "3", "--max-usd", "4.2"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("2 complete repeats");
    expect(r.out).toContain("stopped early: yes");
  });

  it("gives no baseline when calls failed, and says to re-run", async () => {
    const r = await baseline({ failOn: 5 });
    expect(r.code).toBe(1);
    const body = JSON.parse(r.out) as { verdict: null; error: string; next: { action: string; text: string } };
    expect(body.verdict).toBeNull();
    expect(body.error).toContain("1 of 12 calls failed");
    expect(body.error).toContain("rate limited");
    expect(body.next.text).toContain("Re-run it: noisefloor baseline");
    // The record is still written, as evidence.
    expect(await readdir(join(dir, ".noisefloor", "runs"))).toEqual(["run_1.json"]);
  });

  it("gives no baseline with fewer than 2 complete repeats", async () => {
    await config("base.json", "test/base");
    // 3.2: 6 calls fit, so only 1 repeat is complete and the partial one is dropped.
    const r = await cli(["baseline", "--config", "base.json", "--cases", "cases.jsonl", "--repeats", "3", "--max-usd", "3.2"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("No verdict");
    expect(r.err).toContain("only 1 complete repeat because the run hit its max-usd cap");
    expect(r.err).toContain("Raise --max-usd");
    expect(r.out).toBe("");
  });
});

describe("noisefloor compare", () => {
  it("says real when the candidate clearly beats the baseline", async () => {
    const r = await compareWith("test/better", { "test/base": [2, 2, 2], "test/better": [4, 4, 4] });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Verdict: real");
    expect(r.out).toContain("diff:      +0.5000");
    expect(r.out).toContain("noise band");
    expect(r.out).toContain("record the decision");
    expect(r.out).toContain(join(".noisefloor", "runs", "run_2.json"));
    expect(calls).toBe(12);
  });

  it("says worse when the candidate is clearly worse", async () => {
    const r = await compareWith("test/worse", { "test/base": [4, 4, 4], "test/worse": [1, 1, 1] });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Verdict: worse");
    expect(r.out).toContain("diff:      -0.7500");
    expect(r.out).toContain("revert it");
  });

  it("says noise, with the runs per arm, when the diff is inside the band", async () => {
    // baseline repeat scores 0.25, 0.75, 0.5; candidate 0.5, 0.5, 0.75: diff 0.0833, band about 0.33.
    const r = await compareWith("test/maybe", { "test/base": [1, 3, 2], "test/maybe": [2, 2, 3] });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Verdict: noise");
    expect(r.out).toMatch(/runs per arm: \d+/);
    expect(r.out).toContain("then compare again");
  });

  it("with --json prints one object: verdict, numbers, next step and both record paths", async () => {
    const r = await compareWith("test/better", { "test/base": [2, 2, 2], "test/better": [4, 4, 4] }, ["--json"]);
    expect(r.code).toBe(0);
    const body = JSON.parse(r.out) as { next: { text: string } };
    expect(r.out.trim().split("\n")).toHaveLength(1);
    expect(body).toMatchObject({
      command: "compare",
      verdict: "real",
      stoppedEarly: false,
      diff: 0.5,
      k: 2,
      band: { low: 0, high: 0 },
      baseline: { record: join(".noisefloor", "runs", "run_1.json"), mean: 0.5, repeats: 3 },
      candidate: { record: join(".noisefloor", "runs", "run_2.json"), mean: 1, repeats: 3 },
      next: { action: "record" },
    });
    expect(body.next.text).toEqual(expect.any(String));
  });

  it("puts the more_runs count in the JSON next step", async () => {
    const r = await compareWith("test/maybe", { "test/base": [1, 3, 2], "test/maybe": [2, 2, 3] }, ["--json"]);
    const body = JSON.parse(r.out) as { verdict: string; next: { action: string; runsPerArm: number } };
    expect(body.verdict).toBe("noise");
    expect(body.next.action).toBe("more_runs");
    expect(body.next.runsPerArm).toBeGreaterThan(3);
  });

  it("says next to the verdict when the candidate run stopped early", async () => {
    // Candidate gets max-usd 4.2: 2 of 3 repeats finish. The baseline has 3, so the verdict still stands.
    const r = await compareWith("test/better", { "test/base": [2, 2, 2], "test/better": [4, 4, 4] }, ["--max-usd", "4.2"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Verdict: real \(note: the candidate run stopped early/);
  });

  it("stops before any call when the cases differ from the baseline's", async () => {
    await config("cand.json", "test/better");
    const base = await baseline();
    const baseRecord = (JSON.parse(base.out) as { record: string }).record;
    await writeFile(join(dir, "other.jsonl"), `${JSON.stringify({ id: "z", input: "q", expected: "a" })}\n`);
    calls = 0;

    const r = await cli(["compare", "--baseline", baseRecord, "--config", "cand.json", "--cases", "other.jsonl", "--repeats", "3", "--max-usd", "50"]);
    expect(r.code).toBe(1);
    expect(calls).toBe(0);
    expect(r.err).toContain("are not the baseline's cases");
    expect(r.err).toContain("No call was made");
    expect(await readdir(join(dir, ".noisefloor", "runs"))).toEqual(["run_1.json"]);
  });

  it("gives no verdict, and runs no candidate, when the baseline record has errors", async () => {
    await config("cand.json", "test/better");
    const base = await baseline({ failOn: 5 });
    const baseRecord = (JSON.parse(base.out) as { record: string }).record;
    calls = 0;

    const r = await cli(["compare", "--baseline", baseRecord, "--config", "cand.json", ...FLAGS, "--json"]);
    expect(r.code).toBe(1);
    expect(calls).toBe(0);
    const body = JSON.parse(r.out) as { verdict: null; error: string; next: { text: string } };
    expect(body.verdict).toBeNull();
    expect(body.error).toContain("baseline record has bad data");
    expect(body.next.text).toContain("Re-run the baseline first");
  });

  it("gives no verdict when the candidate record has errors, but keeps its record", async () => {
    await config("cand.json", "test/better");
    const base = await baseline();
    const baseRecord = (JSON.parse(base.out) as { record: string }).record;

    const r = await cli(["compare", "--baseline", baseRecord, "--config", "cand.json", ...FLAGS], { failOn: 3 });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain("No verdict.");
    expect(r.err).not.toContain("Verdict:");
    expect(r.err).toContain("The candidate record has bad data: 1 of 12 calls failed");
    expect(r.err).toContain("Re-run it: noisefloor compare --baseline");
    expect(await readdir(join(dir, ".noisefloor", "runs"))).toEqual(["run_1.json", "run_2.json"]);
  });

  it("gives no verdict when a record has fewer than 2 complete repeats", async () => {
    await config("cand.json", "test/better");
    const base = await baseline();
    const baseRecord = (JSON.parse(base.out) as { record: string }).record;

    const r = await cli(["compare", "--baseline", baseRecord, "--config", "cand.json", "--cases", "cases.jsonl", "--repeats", "3", "--max-usd", "3.2"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("No verdict.");
    expect(r.err).toContain("only 1 complete repeat");
  });
});

describe("noisefloor baseline and compare: stops before any call", () => {
  it("rejects a gateway that has no caller yet", async () => {
    await config("bedrock.json", "anthropic.claude-sonnet", { gateway: "bedrock" });
    const r = await cli(["baseline", "--config", "bedrock.json", ...FLAGS]);
    expect(r.code).toBe(1);
    expect(calls).toBe(0);
    expect(r.err).toContain('gateway "bedrock" is not supported yet');
    expect(r.err).toContain("README");
    await expect(readdir(join(dir, ".noisefloor"))).rejects.toThrow();
  });

  it("prints a format error as a message, with no stack", async () => {
    await writeFile(join(dir, "bad.json"), '{"schemaVersion":1,"system":"x"}');
    const r = await cli(["baseline", "--config", "bad.json", ...FLAGS]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Invalid config");
    expect(r.err).not.toMatch(/\n\s+at /);
  });

  it("reports a missing file", async () => {
    const r = await cli(["baseline", "--config", "nope.json", ...FLAGS]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('Could not read the config "nope.json"');
  });

  it("asks for pricing, as JSON, when the caller reports no cost and the config has none", async () => {
    await config("base.json", "test/base");
    const r = await cli(["baseline", "--config", "base.json", ...FLAGS, "--json"], { noReportsCost: true });
    expect(r.code).toBe(1);
    expect(calls).toBe(0);
    const body = JSON.parse(r.out) as { error: string; gateway: string; model: string; next: { action: string } };
    expect(body).toMatchObject({ gateway: "vercel", model: "test/base", next: { action: "pricing_needed" } });
    expect(body.error).toContain("Pricing needed");

    const text = await cli(["baseline", "--config", "base.json", ...FLAGS], { noReportsCost: true });
    expect(text.code).toBe(1);
    expect(text.err).toContain(body.error);
    expect(text.err).not.toMatch(/\n\s+at /);
  });

  it("reports missing credentials as a plain message", async () => {
    await config("base.json", "test/base");
    const r = await cli(["baseline", "--config", "base.json", ...FLAGS, "--json"], { noKey: true });
    expect(r.code).toBe(1);
    const body = JSON.parse(r.out) as { error: string; next: { text: string } };
    expect(body.error).toContain("AI_GATEWAY_API_KEY");
    expect(body.next.text).toEqual(expect.any(String));
  });
});

describe("noisefloor command line", () => {
  it("lists every missing flag and exits 2", async () => {
    const r = await cli(["baseline"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("missing --config, --cases, --repeats, --max-usd");
    expect(r.err).toContain("noisefloor --help");
  });

  it("needs --baseline for compare", async () => {
    const r = await cli(["compare", "--config", "c.json", ...FLAGS]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("missing --baseline");
  });

  it("rejects --baseline on baseline", async () => {
    const r = await cli(["baseline", "--baseline", "x.json", "--config", "c.json", ...FLAGS]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--baseline belongs to 'compare'");
  });

  it.each([
    [["--repeats", "1"], "--repeats must be a whole number of at least 2"],
    [["--repeats", "2.5"], "--repeats must be a whole number of at least 2"],
    [["--repeats", "abc"], "--repeats must be a whole number of at least 2"],
    [["--max-usd", "0"], "--max-usd must be a number above 0"],
    [["--max-usd", "abc"], "--max-usd must be a number above 0"],
    [["--max-usd", ""], "--max-usd must be a number above 0"],
    [["--nope"], "Unknown option '--nope'"],
  ])("rejects bad flags %j with exit 2", async (flags, message) => {
    const base = ["baseline", "--config", "c.json", "--cases", "cases.jsonl", "--repeats", "3", "--max-usd", "5"];
    const argv = [...base];
    for (let i = 0; i < flags.length; i += 2) {
      const at = argv.indexOf(flags[i] as string);
      if (at >= 0) argv.splice(at, 2, ...flags.slice(i, i + 2));
      else argv.push(...flags.slice(i, i + 2));
    }
    const r = await cli(argv);
    expect(r.code).toBe(2);
    expect(r.err).toContain(message);
    expect(calls).toBe(0);
  });

  it("rejects a negative --max-usd", async () => {
    const r = await cli(["baseline", "--config", "c.json", "--cases", "cases.jsonl", "--repeats", "3", "--max-usd=-1"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--max-usd must be a number above 0");
  });

  it("gives usage errors as a JSON object with error and next when --json is set", async () => {
    const r = await cli(["baseline", "--json"]);
    expect(r.code).toBe(2);
    expect(r.err).toBe("");
    const body = JSON.parse(r.out) as { error: string; next: { action: string; text: string } };
    expect(body.error).toContain("missing --config");
    expect(body.next.action).toBe("fix");
  });
});
