// Shared bits for the three file formats: versioning, error text, canonical JSON, hashing.
// Pure: no filesystem, network or clock. node:crypto is only used for sha256.

import { createHash } from "node:crypto";
import { z } from "zod";

export const SCHEMA_VERSION = 1;

/** `schemaVersion: 1`. A missing or unknown version fails with the version found in the message. */
export const schemaVersionField = z.literal(SCHEMA_VERSION, {
  error: (issue) =>
    issue.input === undefined
      ? `missing schemaVersion (found none, this noisefloor reads version ${SCHEMA_VERSION})`
      : `unsupported schemaVersion ${JSON.stringify(issue.input)} (this noisefloor reads version ${SCHEMA_VERSION})`,
});

/** Thrown by every parse function, so callers can tell a bad file from an I/O error. */
export class FormatError extends Error {
  override name = "FormatError";
}

/** One readable line per zod issue: `path: problem`. */
export function describeIssues(issues: readonly z.core.$ZodIssue[]): string[] {
  return issues.map((issue) => `${formatPath(issue.path)}: ${issue.message}`);
}

function formatPath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return "(root)";
  return path.reduce<string>(
    (out, key) =>
      typeof key === "number" ? `${out}[${key}]` : out === "" ? String(key) : `${out}.${String(key)}`,
    "",
  );
}

/** Parse JSON text for a single-object format, with a readable error. */
export function parseJsonObjectText(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new FormatError(`Invalid ${what}: not valid JSON (${(e as Error).message})`);
  }
}

/** JSON with object keys sorted at every depth, so key order never changes the output. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([k, v]) => [k, sortKeys(v)]));
  }
  return value;
}

/** First 12 hex characters of sha256 over the canonical JSON of `value`. */
export function shortHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 12);
}
