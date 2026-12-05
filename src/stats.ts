// Pure stats for the verdict: no I/O, no randomness, no clock.
//
// The rule is deliberately simple: compare the difference in means against k
// standard errors of that difference. The noise band is exposed so the UI card
// can draw it. TODO: use a t-based k for small n (k = 2 is optimistic below ~10 runs).

export interface Summary {
  n: number;
  mean: number;
  /** Sample standard deviation (n - 1). */
  sd: number;
  /** Standard error of the mean: sd / sqrt(n). */
  se: number;
}

export type Verdict = "real" | "noise" | "worse";

/** Machine-readable next step: what an agent should do after a verdict. */
export type NextAction = "record" | "revert" | "more_runs" | "stop";

export interface NextStep {
  action: NextAction;
  /** One plain sentence an agent can follow. */
  text: string;
  /** Only for `more_runs`: estimated runs per arm needed to resolve this diff. */
  runsPerArm?: number;
}

export interface CompareOptions {
  /** How many standard errors the diff must clear. Default 2. */
  k?: number;
  /** Set false for cost or latency, where lower is better. Default true. */
  higherIsBetter?: boolean;
}

export interface Comparison {
  baseline: Summary;
  candidate: Summary;
  /** candidate mean - baseline mean (raw sign, not flipped by higherIsBetter). */
  diff: number;
  /** sqrt(se_baseline^2 + se_candidate^2) */
  seDiff: number;
  /** Noise band around 0: a diff inside it (or on its edge) is noise. */
  band: { low: number; high: number };
  k: number;
  higherIsBetter: boolean;
  verdict: Verdict;
  next: NextStep;
}

// More than this many runs per arm to resolve a diff means it is not worth chasing.
export const MAX_RUNS_PER_ARM = 200;

export function summarize(scores: readonly number[]): Summary {
  if (scores.length < 2) {
    throw new Error(`summarize needs at least 2 scores, got ${scores.length}`);
  }
  if (!scores.every(Number.isFinite)) {
    throw new Error("summarize needs finite numbers: found NaN or Infinity in scores");
  }

  const n = scores.length;
  const first = scores[0] as number;
  // Constant arms get an exact mean and sd 0; otherwise float rounding in the
  // sum can leave a tiny fake diff or sd between two identical-looking arms.
  if (scores.every((s) => s === first)) {
    return { n, mean: first, sd: 0, se: 0 };
  }

  const mean = scores.reduce((sum, s) => sum + s, 0) / n;
  const sumSq = scores.reduce((sum, s) => sum + (s - mean) ** 2, 0);
  const sd = Math.sqrt(sumSq / (n - 1));
  const se = sd / Math.sqrt(n);
  if (![mean, sd, se].every(Number.isFinite)) {
    throw new Error("summarize overflowed: scores are too large to summarise");
  }
  return { n, mean, sd, se };
}

export function compare(
  baselineScores: readonly number[],
  candidateScores: readonly number[],
  { k = 2, higherIsBetter = true }: CompareOptions = {},
): Comparison {
  if (!Number.isFinite(k) || k < 0) {
    throw new Error(`k must be a finite number >= 0, got ${k}`);
  }

  const baseline = summarize(baselineScores);
  const candidate = summarize(candidateScores);
  const diff = candidate.mean - baseline.mean;
  const seDiff = Math.sqrt(baseline.se ** 2 + candidate.se ** 2);
  const margin = k * seDiff;
  const band = { low: -margin, high: margin };

  // Positive means better, whichever way "better" points. Strict comparisons:
  // a diff exactly on the band edge is noise.
  const gain = higherIsBetter ? diff : -diff;
  const verdict: Verdict = gain > margin ? "real" : gain < -margin ? "worse" : "noise";

  return {
    baseline,
    candidate,
    diff,
    seDiff,
    band,
    k,
    higherIsBetter,
    verdict,
    next: nextStep(verdict, baseline, candidate, diff, gain, k),
  };
}

// Next step for a verdict. Rule for `noise`: extra runs can only help a candidate
// that leans the right way. If gain <= 0 (equal, or leaning worse, whichever way
// "better" points) more runs can only confirm "worse" or "noise", and neither
// ships the change, so say stop and keep the baseline. If gain > 0, estimate the
// runs needed to resolve it, and stop only when that is above MAX_RUNS_PER_ARM.
function nextStep(
  verdict: Verdict,
  baseline: Summary,
  candidate: Summary,
  diff: number,
  gain: number,
  k: number,
): NextStep {
  if (verdict === "real") {
    return {
      action: "record",
      text: "The change beat the noise band: record the decision and send it to the promotion gate.",
    };
  }
  if (verdict === "worse") {
    return {
      action: "revert",
      text: "The change is worse beyond the noise band: revert it and keep the baseline.",
    };
  }

  if (gain <= 0) {
    return {
      action: "stop",
      text: "The change did not beat the baseline, so more runs cannot ship it: stop and keep the baseline.",
    };
  }

  // Runs per arm needed for |diff| to clear k standard errors, assuming both
  // arms keep their current sd and the diff stays the same. With n runs per
  // arm, seDiff = sqrt((sd_b^2 + sd_c^2) / n), so we need
  //   |diff| > k * sqrt((sd_b^2 + sd_c^2) / n)  =>  n > k^2 (sd_b^2 + sd_c^2) / diff^2.
  // The strict inequality gives floor(...) + 1; never fewer than the runs we already have + 1.
  const needed = (k ** 2 * (baseline.sd ** 2 + candidate.sd ** 2)) / diff ** 2;
  const current = Math.max(baseline.n, candidate.n);
  const runsPerArm = Math.max(Math.floor(needed) + 1, current + 1);

  if (runsPerArm > MAX_RUNS_PER_ARM) {
    return {
      action: "stop",
      text: `The difference is too small to resolve in ${MAX_RUNS_PER_ARM} runs per arm: stop and treat it as no real effect.`,
    };
  }
  return {
    action: "more_runs",
    text: `Not clearly better or worse yet: run about ${runsPerArm} per arm, then compare again.`,
    runsPerArm,
  };
}
