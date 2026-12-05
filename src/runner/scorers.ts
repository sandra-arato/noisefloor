// Scorers: turn a model answer into a number for one case. Pure, no I/O.

import type { Case } from "../formats/index.js";

/** Score one answer against its case. Higher is better. */
export type Scorer = (answer: string, c: Case) => number;

/** 1 when the trimmed answer equals the trimmed `expected`, ignoring case. Otherwise 0. */
export const exactMatch: Scorer = (answer, c) => {
  if (c.expected === undefined) {
    // runCases checks this before any call, so reaching it means a caller skipped that check.
    throw new Error(`case ${JSON.stringify(c.id)} has no "expected" value, so exactMatch cannot score it`);
  }
  return answer.trim().toLowerCase() === c.expected.trim().toLowerCase() ? 1 : 0;
};
