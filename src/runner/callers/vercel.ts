// The Vercel AI Gateway model caller: AI SDK through AI Gateway. One of several callers;
// run.ts only knows the ModelCaller type.
//
// Cost: generateText does not return a price. The documented route is the generation ID in
// providerMetadata.gateway.generationId, then gateway.getGenerationInfo({ id }).totalCost,
// which retries while the gateway ingests the usage record. If the cost cannot be read the
// call throws CostUnknownError (the model answered, so it was billed): without a cost the
// max_usd cap cannot be enforced, so it fails closed, never 0.
//
// Keys: the SDK reads AI_GATEWAY_API_KEY (or a Vercel OIDC token) from the environment.
// Noisefloor never stores, logs or writes one, and error text is scrubbed of their values.

import { gateway, generateText } from "ai";
import type { Params } from "../../formats/index.js";
import { CostUnknownError, type ModelCaller, type ModelResponse } from "../run.js";

/** The two SDK calls the caller needs, injectable so tests never touch the network. */
export interface VercelSdk {
  generateText(args: GenerateArgs): Promise<{
    text: string;
    providerMetadata?: Record<string, unknown>;
    usage?: { inputTokens?: number; outputTokens?: number };
  }>;
  getGenerationInfo(args: { id: string }): Promise<{ totalCost?: unknown }>;
}

type GenerateArgs = Params & { model: string; system: string; prompt: string; maxRetries: number };

const defaultSdk: VercelSdk = {
  generateText: (args) => generateText(args),
  getGenerationInfo: (args) => gateway.getGenerationInfo(args),
};

const SECRET_VARS = ["AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN"] as const;

/**
 * Build the caller. Throws at once, before any call, when no credentials are set.
 * `env` defaults to process.env and is only read here, never stored.
 */
export function createVercelCaller(
  sdk: VercelSdk = defaultSdk,
  env: Record<string, string | undefined> = process.env,
): ModelCaller {
  if (!SECRET_VARS.some((name) => env[name])) {
    throw new Error(
      "No AI Gateway credentials found. Set AI_GATEWAY_API_KEY in your environment " +
        "(or use Vercel OIDC: `vercel link` then `vercel env pull`). Noisefloor never stores keys.",
    );
  }

  const caller: ModelCaller = async ({ model, system, input, params }) => {
    const started = performance.now();
    let result: Awaited<ReturnType<VercelSdk["generateText"]>>;
    try {
      // maxRetries 0: no retries in v1, so one call is one billable request.
      result = await sdk.generateText({ ...params, model, system, prompt: input, maxRetries: 0 });
    } catch (e) {
      throw fail(Error, e, env);
    }
    const latencyMs = Math.round(performance.now() - started);

    // From here the model has answered, so the call was billed. If its cost cannot be read,
    // throw CostUnknownError: the runner aborts instead of treating it as a plain failure.
    let costUsd: number;
    try {
      const gen = (result.providerMetadata?.["gateway"] as { generationId?: unknown } | undefined)?.generationId;
      if (typeof gen !== "string" || gen === "") {
        throw new Error("AI Gateway did not return a generation ID, so the cost of this call is unknown");
      }
      const { totalCost } = await sdk.getGenerationInfo({ id: gen });
      if (typeof totalCost !== "number" || !Number.isFinite(totalCost) || totalCost < 0) {
        throw new Error("AI Gateway did not report a cost for this call, so the max_usd cap cannot be enforced");
      }
      costUsd = totalCost;
    } catch (e) {
      throw fail(CostUnknownError, e, env);
    }

    const response: ModelResponse = { text: result.text, costUsd, latencyMs };
    const { inputTokens, outputTokens } = result.usage ?? {};
    if (typeof inputTokens === "number" && typeof outputTokens === "number") {
      response.usage = { inputTokens, outputTokens };
    }
    return response;
  };
  // The gateway reports a cost for every call (or the call throws CostUnknownError).
  caller.reportsCost = true;
  return caller;
}

/** Message only: no cause, headers or request body, and no key value. */
function fail(ErrorClass: new (message: string) => Error, e: unknown, env: Record<string, string | undefined>): Error {
  return new ErrorClass(scrub(e instanceof Error ? e.message : String(e), env));
}

function scrub(message: string, env: Record<string, string | undefined>): string {
  let out = message;
  for (const name of SECRET_VARS) {
    const secret = env[name];
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 500);
}
