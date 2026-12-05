import { describe, expect, it } from "vitest";
import { CostUnknownError, createVercelCaller, type VercelSdk } from "../../../src/runner/index.js";

const KEY = "gw_secret_key_123";
const env = { AI_GATEWAY_API_KEY: KEY };
const req = { model: "test/model", system: "sys", input: "hello", params: { temperature: 0.2, topP: 0.9, maxOutputTokens: 50, seed: 3 } };

function fakeSdk(over: Partial<VercelSdk> = {}) {
  const generateCalls: unknown[] = [];
  const lookups: string[] = [];
  const sdk: VercelSdk = {
    generateText: async (args) => {
      generateCalls.push(args);
      return { text: "hi", providerMetadata: { gateway: { generationId: "gen_1" } }, usage: { inputTokens: 12, outputTokens: 3 } };
    },
    getGenerationInfo: async ({ id }) => {
      lookups.push(id);
      return { totalCost: 0.0125 };
    },
    ...over,
  };
  return { sdk, generateCalls, lookups };
}

describe("createVercelCaller", () => {
  it("fails before any call when there are no credentials, without naming a key value", () => {
    const { sdk, generateCalls } = fakeSdk();
    expect(() => createVercelCaller(sdk, {})).toThrow(/No AI Gateway credentials.*AI_GATEWAY_API_KEY/);
    expect(generateCalls).toHaveLength(0);
  });

  it("accepts a Vercel OIDC token instead of a key", () => {
    expect(() => createVercelCaller(fakeSdk().sdk, { VERCEL_OIDC_TOKEN: "t" })).not.toThrow();
  });

  it("maps the config to the SDK call and reads cost from the generation lookup", async () => {
    const { sdk, generateCalls, lookups } = fakeSdk();
    const res = await createVercelCaller(sdk, env)(req);
    expect(generateCalls).toEqual([
      { temperature: 0.2, topP: 0.9, maxOutputTokens: 50, seed: 3, model: "test/model", system: "sys", prompt: "hello", maxRetries: 0 },
    ]);
    expect(lookups).toEqual(["gen_1"]);
    expect(res).toMatchObject({ text: "hi", costUsd: 0.0125, usage: { inputTokens: 12, outputTokens: 3 } });
    expect(res.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("leaves usage out when the SDK reports no token counts", async () => {
    const { sdk } = fakeSdk({ generateText: async () => ({ text: "hi", providerMetadata: { gateway: { generationId: "g" } } }) });
    expect(await createVercelCaller(sdk, env)(req)).not.toHaveProperty("usage");
  });

  it("throws when the response has no generation ID", async () => {
    const { sdk } = fakeSdk({ generateText: async () => ({ text: "hi" }) });
    const run = createVercelCaller(sdk, env)(req);
    await expect(run).rejects.toThrow(/did not return a generation ID.*cost.*unknown/);
    await expect(run).rejects.toBeInstanceOf(CostUnknownError);
  });

  it.each([undefined, null, "0.01", Number.NaN, -1])("throws when the reported cost is %s, never assumes 0", async (totalCost) => {
    const { sdk } = fakeSdk({ getGenerationInfo: async () => ({ totalCost }) });
    const run = createVercelCaller(sdk, env)(req);
    await expect(run).rejects.toThrow(/did not report a cost/);
    await expect(run).rejects.toBeInstanceOf(CostUnknownError);
  });

  it("throws CostUnknownError, scrubbed, when the generation lookup fails after the model answered", async () => {
    const { sdk } = fakeSdk({
      getGenerationInfo: async () => {
        throw new Error(`lookup 500 for ${KEY}`);
      },
    });
    const err = await createVercelCaller(sdk, env)(req).then(
      () => new Error("did not throw"),
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(CostUnknownError);
    expect(err.message).toContain("lookup 500");
    expect(err.message).not.toContain(KEY);
  });

  it("keeps the key and auth headers out of error messages", async () => {
    const { sdk } = fakeSdk({
      generateText: async () => {
        throw Object.assign(new Error(`401 for key ${KEY}; Authorization: Bearer ${KEY}`), { requestHeaders: { authorization: KEY } });
      },
    });
    const err = await createVercelCaller(sdk, env)(req).then(
      () => new Error("did not throw"),
      (e: Error) => e,
    );
    expect(err).not.toBeInstanceOf(CostUnknownError); // the model never answered: a plain failure
    expect(err.message).toContain("401");
    expect(err.message).not.toContain(KEY);
    expect(err.cause).toBeUndefined();
    expect(JSON.stringify(err)).not.toContain(KEY);
  });
});
