// Cases format: JSONL, one case per non-blank line, in order.
//
// Versioning: an optional first line `{"schemaVersion":1}` (the header). It keeps case
// lines free of boilerplate, so hand-written files stay one-liners and diffs show only
// cases. No header means version 1. Writers should emit it, so a future version 2 file
// is rejected by this parser instead of being half-read.

import { z } from "zod";
import { describeIssues, FormatError, schemaVersionField, shortHash } from "./common.js";

export const caseSchema = z.strictObject({
  id: z.string().min(1),
  input: z.string(),
  expected: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

export const casesHeaderSchema = z.strictObject({ schemaVersion: schemaVersionField });

export type Case = z.infer<typeof caseSchema>;

/** Parse a cases file. Returns the cases in order. Throws FormatError listing every bad line. */
export function parseCases(text: string): Case[] {
  const cases: Case[] = [];
  const firstLineOf = new Map<string, number>();
  const problems: string[] = [];
  let sawContent = false;

  text.split(/\r?\n/).forEach((raw, index) => {
    if (raw.trim() === "") return;
    const line = index + 1;
    const isFirstContentLine = !sawContent;
    sawContent = true;

    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (e) {
      problems.push(`line ${line}: not valid JSON (${(e as Error).message})`);
      return;
    }

    if (isFirstContentLine && isObject(value) && "schemaVersion" in value) {
      const header = casesHeaderSchema.safeParse(value);
      if (!header.success) {
        problems.push(...describeIssues(header.error.issues).map((l) => `line ${line}: header ${l}`));
      }
      return;
    }

    const parsed = caseSchema.safeParse(value);
    if (!parsed.success) {
      problems.push(...describeIssues(parsed.error.issues).map((l) => `line ${line}: ${l}`));
      return;
    }
    const firstLine = firstLineOf.get(parsed.data.id);
    if (firstLine !== undefined) {
      problems.push(`line ${line}: id: duplicate id ${JSON.stringify(parsed.data.id)} (first used on line ${firstLine})`);
      return;
    }
    firstLineOf.set(parsed.data.id, line);
    cases.push(parsed.data);
  });

  if (problems.length === 0 && cases.length === 0) {
    problems.push("the file has no cases (expected at least one JSON object per line)");
  }
  if (problems.length > 0) {
    throw new FormatError(`Invalid cases file:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  }
  return cases;
}

/**
 * Stable ID for a set of cases: `cases_` + first 12 hex chars of sha256 over the canonical
 * JSON of the cases, sorted by id. File order does not change it; any change to an id,
 * input, expected or tags does.
 */
export function casesId(cases: readonly Case[]): string {
  const sorted = [...cases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return `cases_${shortHash(sorted)}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
