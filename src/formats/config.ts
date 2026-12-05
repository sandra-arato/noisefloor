// Config format: the thing under test. One JSON object per file.
// The ID is computed from content (see configId), never read from the file.

import { z } from "zod";
import {
  describeIssues,
  FormatError,
  parseJsonObjectText,
  schemaVersionField,
  shortHash,
} from "./common.js";

export const paramsSchema = z.strictObject({
  temperature: z.number().min(0).optional(),
  topP: z.number().min(0).max(1).optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  seed: z.number().int().optional(),
});

export const configSchema = z.strictObject({
  schemaVersion: schemaVersionField,
  /** AI Gateway model ID, format-checked as `provider/model` only. */
  model: z.string().regex(/^[^\s/]+\/\S+$/, 'expected a model ID like "provider/model"'),
  system: z.string(),
  params: paramsSchema.optional(),
  /** Label for humans. Does not change the config ID. */
  name: z.string().optional(),
  /** Free text for humans. Does not change the config ID. */
  notes: z.string().optional(),
});

export type Params = z.infer<typeof paramsSchema>;
export type Config = z.infer<typeof configSchema>;

/** Parse a config from JSON text or an already-parsed object. Throws FormatError. */
export function parseConfig(input: unknown): Config {
  const value = typeof input === "string" ? parseJsonObjectText(input, "config") : input;
  const result = configSchema.safeParse(value);
  if (!result.success) {
    throw new FormatError(`Invalid config:\n${describeIssues(result.error.issues).map((l) => `  ${l}`).join("\n")}`);
  }
  return result.data;
}

/**
 * Stable ID from content: `cfg_` + first 12 hex chars of sha256 over the canonical JSON
 * of the knobs only (model, system, params). name and notes are ignored, and so is key
 * order. An empty `params` counts as no params, since it sets no knob.
 */
export function configId(config: Config): string {
  const { model, system, params } = config;
  const hasParams = params !== undefined && Object.values(params).some((v) => v !== undefined);
  return `cfg_${shortHash({ model, system, params: hasParams ? params : undefined })}`;
}

// TODO(NF-5): a config diff / "which knob changed" helper belongs with the runner, not here.
