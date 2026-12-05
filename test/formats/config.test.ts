import { describe, expect, it } from "vitest";
import { configGateway, configId, FormatError, GATEWAYS, parseConfig } from "../../src/formats/index.js";

const base = {
  schemaVersion: 1,
  model: "anthropic/claude-sonnet-5-5",
  system: "You are terse.",
  params: { temperature: 0.2, seed: 7 },
};

describe("parseConfig", () => {
  it("accepts an object or JSON text and returns the same config", () => {
    expect(parseConfig(base)).toEqual(base);
    expect(parseConfig(JSON.stringify(base))).toEqual(base);
  });

  it("accepts the minimum: version, model, system", () => {
    const min = { schemaVersion: 1, model: "openai/gpt-5", system: "" };
    expect(parseConfig(min)).toEqual(min);
  });

  it("names the version found when it is unknown, and when it is missing", () => {
    expect(() => parseConfig({ ...base, schemaVersion: 2 })).toThrow(/schemaVersion: unsupported schemaVersion 2/);
    expect(() => parseConfig({ ...base, schemaVersion: "1" })).toThrow(/unsupported schemaVersion "1"/);
    expect(() => parseConfig({ ...base, schemaVersion: undefined })).toThrow(/schemaVersion: missing schemaVersion \(found none/);
  });

  it("rejects a typo'd knob with its path instead of dropping it", () => {
    const bad = { ...base, params: { temprature: 0.2 } };
    expect(() => parseConfig(bad)).toThrow(FormatError);
    expect(() => parseConfig(bad)).toThrow(/params: .*Unrecognized key: "temprature"/);
  });

  it("rejects unknown top-level keys, including a hand-written id", () => {
    expect(() => parseConfig({ ...base, id: "cfg_000000000000" })).toThrow(/Unrecognized key: "id"/);
  });

  it("format-checks the model as provider/model only", () => {
    for (const model of ["gpt-5", "/gpt-5", "openai/", "open ai/gpt", "openai/gpt 5"]) {
      expect(() => parseConfig({ ...base, model })).toThrow(/model: expected a model ID like "provider\/model"/);
    }
    expect(parseConfig({ ...base, model: "some-new/model-9.1:beta" }).model).toBe("some-new/model-9.1:beta");
  });

  it("applies the provider/model rule on vercel and openrouter, and by default", () => {
    for (const gateway of [undefined, "vercel", "openrouter"]) {
      const withGateway = { ...base, gateway };
      for (const model of ["gpt-5", "/gpt-5", "openai/", "open ai/gpt", "openai/gpt 5", ""]) {
        expect(() => parseConfig({ ...withGateway, model })).toThrow(/model: expected a model ID like "provider\/model"/);
      }
      expect(parseConfig({ ...withGateway, model: "openai/gpt-5" }).model).toBe("openai/gpt-5");
    }
  });

  it("names the gateway in the model error, with the error path on model", () => {
    expect(() => parseConfig({ ...base, gateway: "openrouter", model: "gpt-5" })).toThrow(
      /^Invalid config:\n {2}model: expected a model ID like "provider\/model" for gateway "openrouter"$/,
    );
    expect(() => parseConfig({ ...base, model: "gpt-5" })).toThrow(/for gateway "vercel"/);
  });

  it("accepts any non-empty ID without whitespace on vertex and bedrock", () => {
    const ids = [
      "gemini-2.5-pro",
      "us.anthropic.claude-sonnet-5-5-v1:0",
      "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-5-5-v1:0",
      "publishers/google/models/gemini-2.5-pro",
    ];
    for (const gateway of ["vertex", "bedrock"] as const) {
      for (const model of ids) expect(parseConfig({ ...base, gateway, model }).model).toBe(model);
    }
  });

  it("rejects empty or whitespace model IDs on vertex and bedrock, naming the gateway", () => {
    for (const gateway of ["vertex", "bedrock"] as const) {
      for (const model of ["", " ", "gemini 2.5", " gemini", "gemini\n"]) {
        expect(() => parseConfig({ ...base, gateway, model })).toThrow(
          new RegExp(`model: expected a non-empty model ID without whitespace for gateway "${gateway}"`),
        );
      }
    }
  });

  it("reports a wrong-typed model once, as a type problem", () => {
    expect(() => parseConfig({ ...base, gateway: "bedrock", model: 5 })).toThrow(/^Invalid config:\n {2}model: .*expected string/);
  });

  it("accepts the four gateways and rejects any other value", () => {
    expect(GATEWAYS).toEqual(["vercel", "vertex", "bedrock", "openrouter"]);
    for (const gateway of GATEWAYS) {
      expect(parseConfig({ ...base, gateway, model: "a/b" }).gateway).toBe(gateway);
    }
    expect(() => parseConfig({ ...base, gateway: "azure" })).toThrow(/gateway: /);
  });

  it("keeps gateway optional: a config without it parses and has no gateway key", () => {
    expect("gateway" in parseConfig(base)).toBe(false);
  });

  it("accepts a pricing override and keeps it", () => {
    const priced = { ...base, pricing: { inputPerMTok: 3, outputPerMTok: 15 } };
    expect(parseConfig(priced)).toEqual(priced);
    const free = { ...base, pricing: { inputPerMTok: 0, outputPerMTok: 0 } };
    expect(parseConfig(free)).toEqual(free);
  });

  it("rejects negative or non-finite prices, with the path", () => {
    const pricing = { inputPerMTok: 3, outputPerMTok: 15 };
    expect(() => parseConfig({ ...base, pricing: { ...pricing, inputPerMTok: -1 } })).toThrow(/pricing\.inputPerMTok: /);
    expect(() => parseConfig({ ...base, pricing: { ...pricing, outputPerMTok: -0.01 } })).toThrow(/pricing\.outputPerMTok: /);
    expect(() => parseConfig({ ...base, pricing: { ...pricing, inputPerMTok: Infinity } })).toThrow(/pricing\.inputPerMTok: /);
    expect(() => parseConfig({ ...base, pricing: { ...pricing, outputPerMTok: Number.NaN } })).toThrow(/pricing\.outputPerMTok: /);
    expect(() => parseConfig({ ...base, pricing: { ...pricing, inputPerMTok: "3" } })).toThrow(/pricing\.inputPerMTok: /);
  });

  it("rejects a typo'd or missing price key", () => {
    expect(() => parseConfig({ ...base, pricing: { inputPerMTok: 3, outputPerMtok: 15 } })).toThrow(
      /pricing: .*Unrecognized key: "outputPerMtok"/,
    );
    expect(() => parseConfig({ ...base, pricing: { inputPerMTok: 3, outputPerMTok: 15, currency: "AUD" } })).toThrow(
      /pricing: .*Unrecognized key: "currency"/,
    );
    expect(() => parseConfig({ ...base, pricing: { inputPerMTok: 3 } })).toThrow(/pricing\.outputPerMTok: /);
  });

  it("reports field path plus problem for wrong types, one line each", () => {
    let message = "";
    try {
      parseConfig({ ...base, system: 5, params: { topP: 2 } });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^Invalid config:/);
    expect(message).toMatch(/^ {2}system: .*expected string/m);
    expect(message).toMatch(/^ {2}params\.topP: /m);
  });

  it("gives a readable error for text that is not JSON", () => {
    expect(() => parseConfig("{nope")).toThrow(/Invalid config: not valid JSON/);
  });
});

describe("configId", () => {
  it("has the form cfg_ + 12 hex chars", () => {
    expect(configId(parseConfig(base))).toMatch(/^cfg_[0-9a-f]{12}$/);
  });

  it("is pinned to sha256 of the canonical knobs (checked with shasum)", () => {
    // printf '%s' '{"gateway":"vercel","model":"a/b","system":"s"}' | shasum -a 256  ->  534f2675b6e6...
    expect(configId({ schemaVersion: 1, model: "a/b", system: "s" })).toBe("cfg_534f2675b6e6");
  });

  it("is stable: same content gives the same ID", () => {
    expect(configId(parseConfig(base))).toBe(configId(parseConfig(structuredClone(base))));
  });

  it("ignores name and notes", () => {
    const id = configId(parseConfig(base));
    expect(configId(parseConfig({ ...base, name: "baseline", notes: "first try" }))).toBe(id);
  });

  it("ignores pricing, since it changes accounting and not model behaviour", () => {
    const id = configId(parseConfig(base));
    expect(configId(parseConfig({ ...base, pricing: { inputPerMTok: 3, outputPerMTok: 15 } }))).toBe(id);
    expect(configId(parseConfig({ ...base, pricing: { inputPerMTok: 0, outputPerMTok: 0 } }))).toBe(id);
  });

  it("gives a missing gateway and an explicit vercel the same ID", () => {
    expect(configId(parseConfig({ ...base, gateway: "vercel" }))).toBe(configId(parseConfig(base)));
  });

  it("gives each gateway a different ID", () => {
    const ids = GATEWAYS.map((gateway) => configId(parseConfig({ ...base, gateway, model: "a/b" })));
    expect(new Set(ids).size).toBe(GATEWAYS.length);
  });

  it("ignores key order, at the top level and inside params", () => {
    const shuffled = {
      params: { seed: 7, temperature: 0.2 },
      system: base.system,
      model: base.model,
      schemaVersion: 1,
    };
    expect(configId(parseConfig(shuffled))).toBe(configId(parseConfig(base)));
  });

  it("changes when any single knob changes", () => {
    const ids = new Set([
      configId(parseConfig(base)),
      configId(parseConfig({ ...base, model: "anthropic/claude-opus-5-5" })),
      configId(parseConfig({ ...base, system: "You are terse!" })),
      configId(parseConfig({ ...base, params: { ...base.params, temperature: 0.3 } })),
      configId(parseConfig({ ...base, params: { ...base.params, topP: 0.9 } })),
      configId(parseConfig({ ...base, params: { temperature: 0.2 } })),
    ]);
    expect(ids.size).toBe(6);
  });

  it("treats empty params like no params", () => {
    expect(configId(parseConfig({ ...base, params: {} }))).toBe(configId(parseConfig({ ...base, params: undefined })));
  });
});

describe("configGateway", () => {
  it("returns vercel when the config has no gateway", () => {
    expect(configGateway(parseConfig(base))).toBe("vercel");
    expect(configGateway({ gateway: undefined })).toBe("vercel");
  });

  it("returns the gateway the config names", () => {
    for (const gateway of GATEWAYS) expect(configGateway({ gateway })).toBe(gateway);
  });
});
