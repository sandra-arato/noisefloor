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

/** The ways a run can reach a model. Only vercel and openrouter report a dollar cost per request. */
export const GATEWAYS = ["vercel", "vertex", "bedrock", "openrouter"] as const;
export type Gateway = (typeof GATEWAYS)[number];
export const gatewaySchema = z.enum(GATEWAYS);

const DEFAULT_GATEWAY: Gateway = "vercel";

/** USD per million tokens. Wins over any cost the gateway reports. */
export const pricingSchema = z.strictObject({
  inputPerMTok: z.number().min(0),
  outputPerMTok: z.number().min(0),
});

export const configSchema = z
  .strictObject({
    schemaVersion: schemaVersionField,
    /** Optional. Missing means "vercel". Counts toward the config ID. */
    gateway: gatewaySchema.optional(),
    /** Model ID as the gateway knows it. The accepted shape depends on the gateway. */
    model: z.string(),
    system: z.string(),
    params: paramsSchema.optional(),
    /** Price override, USD per million tokens. Does not change the config ID. */
    pricing: pricingSchema.optional(),
    /** Label for humans. Does not change the config ID. */
    name: z.string().optional(),
    /** Free text for humans. Does not change the config ID. */
    notes: z.string().optional(),
  })
  .superRefine((config, ctx) => {
    const gateway = configGateway(config);
    const message = modelProblem(gateway, config.model);
    if (message !== undefined) ctx.addIssue({ code: "custom", path: ["model"], message });
  });

export type Params = z.infer<typeof paramsSchema>;
export type Pricing = z.infer<typeof pricingSchema>;
export type Config = z.infer<typeof configSchema>;

/** The gateway a config runs through: its `gateway`, or "vercel" when it has none. */
export function configGateway(config: { gateway?: Gateway | undefined }): Gateway {
  return config.gateway ?? DEFAULT_GATEWAY;
}

/** Why `model` is not a valid ID for this gateway, or undefined when it is fine. */
function modelProblem(gateway: Gateway, model: unknown): string | undefined {
  if (typeof model !== "string") return undefined; // the string check reports this
  if (gateway === "vercel" || gateway === "openrouter") {
    return /^[^\s/]+\/\S+$/.test(model)
      ? undefined
      : `expected a model ID like "provider/model" for gateway "${gateway}"`;
  }
  return /^\S+$/.test(model)
    ? undefined
    : `expected a non-empty model ID without whitespace for gateway "${gateway}" (for example a model name or an ARN)`;
}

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
 * of the knobs only (resolved gateway, model, system, params). name, notes and pricing are
 * ignored, and so is key order. A missing gateway counts as "vercel". An empty `params` counts as no params, since it sets no knob.
 */
export function configId(config: Config): string {
  const { model, system, params } = config;
  const hasParams = params !== undefined && Object.values(params).some((v) => v !== undefined);
  return `cfg_${shortHash({ gateway: configGateway(config), model, system, params: hasParams ? params : undefined })}`;
}

// TODO(NF-5): a config diff / "which knob changed" helper belongs with the runner, not here.
