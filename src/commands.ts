// The `baseline` and `compare` commands: read the files, run, write the run record, print
// a summary or a verdict. Everything outside the process (caller, clock, IDs, working
// directory) is injected through Deps, so tests never need a network or a key.
//
// Every command returns an Outcome: the same facts as text for people and as one JSON
// object for agents. Rule from the decision log: no verdict on bad data (any result with
// an error, or fewer than 2 complete repeats). Say why, give the next step, exit 1.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  casesId,
  configGateway,
  parseCases,
  parseConfig,
  parseRunRecord,
  repeatScores,
  type Case,
  type Config,
  type RunRecord,
} from "./formats/index.js";
import { createVercelCaller, exactMatch, PricingNeededError, runCases } from "./runner/index.js";
import { compare, summarize, type Summary } from "./stats.js";

export type Command = "baseline" | "compare";
type Caller = Parameters<typeof runCases>[1]["caller"];

export interface Deps {
  /** Builds the model caller for a config. Throws when credentials are missing. */
  createCaller: (config: Config) => Caller;
  now: () => Date;
  newId: () => string;
  /** Relative paths in flags resolve against this. */
  cwd: string;
}

export function defaultDeps(): Deps {
  return {
    createCaller: () => createVercelCaller(),
    now: () => new Date(),
    newId: () => `run_${randomUUID()}`,
    cwd: process.cwd(),
  };
}

interface Flags {
  config: string;
  cases: string;
  repeats: number;
  maxUsd: number;
  out: string;
  json: boolean;
  baseline?: string;
}

/** What a command produced. Exit code 0 only when the command did its job. */
interface Outcome {
  code: number;
  text: string;
  json: Record<string, unknown>;
}

interface Next {
  action: string;
  text: string;
  runsPerArm?: number;
}

/** A bad command line: exit 2. */
class UsageError extends Error {
  override name = "UsageError";
}

const OPTIONS = {
  config: { type: "string" },
  cases: { type: "string" },
  repeats: { type: "string" },
  "max-usd": { type: "string" },
  out: { type: "string" },
  json: { type: "boolean" },
  baseline: { type: "string" },
} as const;

const DEFAULT_OUT = ".noisefloor";
const README = "see the Usage section of the README";

/** Run one command and print its outcome. Returns the exit code. */
export async function runCommand(
  command: Command,
  args: string[],
  io: { out: (text: string) => void; err: (text: string) => void },
  deps: Deps,
): Promise<number> {
  // parseArgs may fail before we know the flags, so look for --json by hand.
  const json = args.includes("--json");
  let outcome: Outcome;
  try {
    const flags = parseFlags(command, args);
    outcome = command === "baseline" ? await baselineCommand(flags, deps) : await compareCommand(flags, deps);
  } catch (e) {
    outcome = errorOutcome(e);
  }

  if (json) io.out(`${JSON.stringify(outcome.json)}\n`);
  else (outcome.code === 0 ? io.out : io.err)(outcome.text);
  return outcome.code;
}

function parseFlags(command: Command, args: string[]): Flags {
  let values;
  try {
    ({ values } = parseArgs({ args, options: OPTIONS, allowPositionals: false }));
  } catch (e) {
    throw new UsageError((e as Error).message);
  }

  const missing = ["config", "cases", "repeats", "max-usd", ...(command === "compare" ? ["baseline"] : [])].filter(
    (name) => values[name as keyof typeof values] === undefined,
  );
  if (missing.length > 0) throw new UsageError(`missing ${missing.map((m) => `--${m}`).join(", ")}`);
  if (command === "baseline" && values.baseline !== undefined) {
    throw new UsageError("--baseline belongs to 'compare'; 'baseline' makes the baseline");
  }

  const repeats = Number(values.repeats);
  if (!/^\d+$/.test(values.repeats ?? "") || repeats < 2) {
    throw new UsageError(`--repeats must be a whole number of at least 2 (got "${values.repeats}")`);
  }
  const maxUsd = Number(values["max-usd"]);
  if (!Number.isFinite(maxUsd) || maxUsd <= 0 || (values["max-usd"] ?? "").trim() === "") {
    throw new UsageError(`--max-usd must be a number above 0 (got "${values["max-usd"]}")`);
  }

  const flags: Flags = {
    config: values.config ?? "",
    cases: values.cases ?? "",
    repeats,
    maxUsd,
    out: values.out ?? DEFAULT_OUT,
    json: values.json === true,
  };
  if (values.baseline !== undefined) flags.baseline = values.baseline;
  return flags;
}

async function baselineCommand(flags: Flags, deps: Deps): Promise<Outcome> {
  const { config, cases } = await loadInputs(flags, deps);
  const { record, path } = await execute(config, cases, flags, deps);

  const problem = dataProblem(record);
  if (problem !== undefined) {
    return noVerdict("baseline", problem, rerun("baseline", flags, record), { record: path });
  }

  const s = summarize(repeatScores(record));
  const next: Next = {
    action: "compare",
    text: `Run a candidate against it: noisefloor compare --baseline ${path} --config <candidate config> --cases ${flags.cases} --repeats ${flags.repeats} --max-usd ${flags.maxUsd}`,
  };
  return {
    code: 0,
    text: [
      "Baseline run finished (no verdict yet: that needs a candidate).",
      armLine("baseline", record, s),
      `  stopped early: ${record.stoppedEarly ? "yes, it hit the max-usd cap" : "no"}`,
      `  record:        ${path}`,
      `Next: ${next.text}`,
      "",
    ].join("\n"),
    json: { command: "baseline", verdict: null, ...armJson(record, path, s), next },
  };
}

async function compareCommand(flags: Flags, deps: Deps): Promise<Outcome> {
  const baselinePath = flags.baseline ?? "";
  const baseline = parseRunRecord(await readText(baselinePath, "baseline record", deps));

  // Check the baseline before spending anything on a candidate.
  const baselineProblem = dataProblem(baseline);
  if (baselineProblem !== undefined) {
    const next = `Re-run the baseline first (noisefloor baseline --config <baseline config> --cases ${flags.cases} --repeats ${flags.repeats} --max-usd ${flags.maxUsd}), then compare again. No candidate was run.`;
    return noVerdict("compare", `The baseline record has bad data: ${baselineProblem}`, next, { baseline: baselinePath });
  }

  const { config, cases } = await loadInputs(flags, deps);
  if (casesId(cases) !== baseline.casesId) {
    throw new Error(
      `These cases (${casesId(cases)}) are not the baseline's cases (${baseline.casesId}), so the two runs cannot be compared. ` +
        "Use the cases file the baseline ran, or make a new baseline on these cases. No call was made.",
    );
  }
  // TODO: warn when the candidate config only differs from the baseline's in name or notes
  // (same config ID), and say which knob changed when it differs.

  const { record: candidate, path } = await execute(config, cases, flags, deps);
  const candidateProblem = dataProblem(candidate);
  if (candidateProblem !== undefined) {
    return noVerdict(
      "compare",
      `The candidate record has bad data: ${candidateProblem}`,
      rerun("compare", flags, candidate),
      { baseline: baselinePath, candidate: path },
    );
  }

  const c = compare(repeatScores(baseline), repeatScores(candidate));
  const stopped = [baseline.stoppedEarly && "baseline", candidate.stoppedEarly && "candidate"].filter(Boolean);
  const note = stopped.length > 0 ? ` (note: the ${stopped.join(" and ")} run stopped early at its max-usd cap)` : "";
  const sign = c.diff >= 0 ? "+" : "";

  return {
    code: 0,
    text: [
      `Verdict: ${c.verdict}${note}`,
      armLine("baseline ", baseline, c.baseline),
      armLine("candidate", candidate, c.candidate),
      `  diff:      ${sign}${fmt(c.diff)} (candidate - baseline)`,
      `  noise band: ${fmt(c.band.low)} to +${fmt(c.band.high)} (k=${c.k} standard errors)`,
      `Next: ${c.next.text}`,
      ...(c.next.runsPerArm !== undefined ? [`  runs per arm: ${c.next.runsPerArm}`] : []),
      `  baseline record:  ${baselinePath}`,
      `  candidate record: ${path}`,
      "",
    ].join("\n"),
    json: {
      command: "compare",
      verdict: c.verdict,
      stoppedEarly: stopped.length > 0,
      diff: c.diff,
      band: c.band,
      k: c.k,
      baseline: armJson(baseline, baselinePath, c.baseline),
      candidate: armJson(candidate, path, c.candidate),
      next: c.next,
    },
  };
}

/** Read and parse both input files, and stop before any call if the gateway has no caller. */
async function loadInputs(flags: Flags, deps: Deps): Promise<{ config: Config; cases: Case[] }> {
  const config = parseConfig(await readText(flags.config, "config", deps));
  const gateway = configGateway(config);
  if (gateway !== "vercel") {
    throw new Error(
      `gateway "${gateway}" is not supported yet: only "vercel" has a caller today (${README}). No call was made.`,
    );
  }
  const cases = parseCases(await readText(flags.cases, "cases file", deps));
  return { config, cases };
}

async function execute(config: Config, cases: Case[], flags: Flags, deps: Deps) {
  const caller = deps.createCaller(config);
  const record = await runCases(
    { config, cases, repeats: flags.repeats, maxUsd: flags.maxUsd },
    { caller, scorer: exactMatch, now: deps.now, newId: deps.newId },
  );
  return { record, path: await writeRecord(record, flags.out, deps.cwd) };
}

/** Write to a temp file in the same folder, then rename, so a crash never leaves half a record. */
async function writeRecord(record: RunRecord, out: string, cwd: string): Promise<string> {
  const shown = join(out, "runs", `${record.runId}.json`);
  const file = resolve(cwd, shown);
  const tmp = `${file}.tmp`;
  await mkdir(resolve(cwd, out, "runs"), { recursive: true });
  try {
    await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`);
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  return shown;
}

async function readText(path: string, what: string, deps: Deps): Promise<string> {
  try {
    return await readFile(resolve(deps.cwd, path), "utf8");
  } catch (e) {
    throw new Error(`Could not read the ${what} "${path}": ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`, {
      cause: e,
    });
  }
}

/** Why this record cannot be compared, or undefined when it is fine. */
function dataProblem(record: RunRecord): string | undefined {
  const failed = record.results.filter((r) => r.error !== undefined);
  if (failed.length > 0) {
    return `${failed.length} of ${record.results.length} calls failed (first error: ${failed[0]?.error}).`;
  }
  const repeats = repeatScores(record).length;
  if (repeats < 2) {
    const why = record.stoppedEarly ? " because the run hit its max-usd cap" : "";
    return `only ${repeats} complete repeat${repeats === 1 ? "" : "s"}${why}, and at least 2 are needed.`;
  }
  return undefined;
}

function rerun(command: Command, flags: Flags, record: RunRecord): string {
  const cap = record.stoppedEarly ? " Raise --max-usd, because the run hit its cap." : "";
  const base = command === "compare" ? `--baseline ${flags.baseline} ` : "";
  return `Re-run it: noisefloor ${command} ${base}--config ${flags.config} --cases ${flags.cases} --repeats ${flags.repeats} --max-usd ${flags.maxUsd}.${cap}`;
}

function noVerdict(command: Command, why: string, next: string, records: Record<string, string>): Outcome {
  return {
    code: 1,
    text: `No verdict. ${why}\nNext: ${next}\n${Object.entries(records).map(([k, v]) => `  ${k} record: ${v}\n`).join("")}`,
    json: { command, verdict: null, error: why, ...records, next: { action: "rerun", text: next } },
  };
}

function errorOutcome(e: unknown): Outcome {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof PricingNeededError) {
    const next =
      'Ask the user for the per-token prices (or look them up and confirm them with the user), add "pricing" to the config, then run the command again.';
    return {
      code: 1,
      text: `noisefloor: ${message}\nNext: ${next}\n`,
      json: { error: message, gateway: e.gateway, model: e.model, next: { action: "pricing_needed", text: next } },
    };
  }
  const usage = e instanceof UsageError;
  const next = usage
    ? "Fix the command line and run it again. Run 'noisefloor --help' for usage."
    : "Fix the cause above and run the command again.";
  return {
    code: usage ? 2 : 1,
    text: `noisefloor: ${message}\nNext: ${next}\n`,
    json: { error: message, next: { action: "fix", text: next } },
  };
}

function armLine(label: string, r: RunRecord, s: Summary): string {
  return (
    `  ${label}: ${r.configId} on ${r.casesId}, ${s.n} complete repeats, ` +
    `mean ${fmt(s.mean)}, sd ${fmt(s.sd)}, se ${fmt(s.se)}, cost $${fmt(r.costUsd)} of $${r.maxUsd} max`
  );
}

function armJson(r: RunRecord, path: string, s: Summary) {
  return {
    runId: r.runId,
    record: path,
    configId: r.configId,
    casesId: r.casesId,
    repeats: s.n,
    mean: s.mean,
    sd: s.sd,
    se: s.se,
    costUsd: r.costUsd,
    maxUsd: r.maxUsd,
    stoppedEarly: r.stoppedEarly,
  };
}

function fmt(n: number): string {
  return n.toFixed(4);
}
