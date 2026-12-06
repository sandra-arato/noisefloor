// Ledger: an append-only JSONL log of decisions, one entry per line, in `<dir>/ledger.jsonl`.
// `dir` is the .noisefloor folder (the CLI's --out). The clock and ID source are injected.
// No locking across machines: one appendFile call per entry is what keeps writers from interleaving.

import { appendFile, mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  FormatError,
  parseLedgerEntry,
  SCHEMA_VERSION,
  type LedgerEntry,
} from "../formats/index.js";

export const LEDGER_FILENAME = "ledger.jsonl";

export interface LedgerDeps {
  now: () => Date;
  /** The whole decision ID, `dec_` plus something random. */
  newId: () => string;
}

/** Everything the caller supplies. The ledger adds the version, the ID and the time. */
export type DecisionInput = Omit<LedgerEntry, "schemaVersion" | "decisionId" | "decidedAt">;

export interface HistoryFilter {
  /** Matches the baseline's or the candidate's config. */
  configId?: string;
  casesId?: string;
  /** Applied after the other filters: the newest `limit` matches. */
  limit?: number;
}

export interface History {
  /** Newest first. */
  entries: LedgerEntry[];
  /** True when a cut-off last line (a crash mid-write) was left out of `entries`. */
  skippedPartialLine: boolean;
}

/**
 * Validate and append one decision. Returns the full entry as written.
 * An invalid entry (FormatError) writes nothing, and neither creates the folder.
 */
export async function recordDecision(dir: string, input: DecisionInput, deps: LedgerDeps): Promise<LedgerEntry> {
  const entry = parseLedgerEntry({
    ...input,
    schemaVersion: SCHEMA_VERSION,
    decisionId: deps.newId(),
    decidedAt: deps.now().toISOString(),
  });

  const file = join(dir, LEDGER_FILENAME);
  await mkdir(dir, { recursive: true });
  // If an earlier crash left a last line without its newline, start on a fresh line so this
  // entry stays readable on its own. The cut-off line is left exactly as it is.
  const prefix = (await endsWithoutNewline(file)) ? "\n" : "";
  // One call for the whole line, so two writers appending at once do not interleave.
  await appendFile(file, `${prefix}${JSON.stringify(entry)}\n`, "utf8");
  return entry;
}

/**
 * Read the history, newest first. A missing file is an empty history.
 *
 * A bad line throws a FormatError that names its line number, and so does a schemaVersion this
 * version does not read. The one exception is a last line with no newline that is not valid
 * JSON: that is a write cut short, so it is skipped and `skippedPartialLine` says so.
 */
export async function getHistory(dir: string, filter: HistoryFilter = {}): Promise<History> {
  const { limit } = filter;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new RangeError(`limit must be a positive integer, got ${String(limit)}`);
  }

  let text: string;
  try {
    text = await readFile(join(dir, LEDGER_FILENAME), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], skippedPartialLine: false };
    throw e;
  }

  const lines = text.split("\n");
  // Text that ends in a newline leaves an empty last piece. Otherwise the last piece never got its newline.
  const lastIsUnterminated = lines[lines.length - 1] !== "";
  if (!lastIsUnterminated) lines.pop();

  const parsed: LedgerEntry[] = [];
  let skippedPartialLine = false;
  lines.forEach((line, i) => {
    if (line.trim() === "") return;
    const lineNumber = i + 1;
    try {
      parsed.push(parseLedgerEntry(line));
    } catch (e) {
      if (!(e instanceof FormatError)) throw e;
      if (lastIsUnterminated && i === lines.length - 1 && isJsonSyntaxError(line)) {
        skippedPartialLine = true;
        return;
      }
      throw new FormatError(`${LEDGER_FILENAME} line ${lineNumber}: ${e.message}`);
    }
  });

  // Newest by decidedAt; for equal times the line written later comes first.
  const matches = parsed
    .map((entry, index) => ({ entry, index, at: Date.parse(entry.decidedAt) }))
    .filter(({ entry }) => matchesFilter(entry, filter))
    .sort((a, b) => b.at - a.at || b.index - a.index)
    .map(({ entry }) => entry);

  return { entries: limit === undefined ? matches : matches.slice(0, limit), skippedPartialLine };
}

function matchesFilter(entry: LedgerEntry, filter: HistoryFilter): boolean {
  if (filter.casesId !== undefined && entry.casesId !== filter.casesId) return false;
  if (
    filter.configId !== undefined &&
    entry.baseline.configId !== filter.configId &&
    entry.candidate.configId !== filter.configId
  ) {
    return false;
  }
  return true;
}

function isJsonSyntaxError(line: string): boolean {
  try {
    JSON.parse(line);
    return false;
  } catch {
    return true;
  }
}

/** True when the file exists, is not empty, and its last byte is not a newline. */
async function endsWithoutNewline(file: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return false;
    const buf = Buffer.alloc(1);
    await handle.read(buf, 0, 1, size - 1);
    return buf[0] !== 0x0a;
  } finally {
    await handle.close();
  }
}
