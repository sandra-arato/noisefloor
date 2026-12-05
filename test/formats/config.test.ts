import { describe, expect, it } from "vitest";
import { configId, FormatError, parseConfig } from "../../src/formats/index.js";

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
    // printf '%s' '{"model":"a/b","system":"s"}' | shasum -a 256  ->  ddf7170046a0...
    expect(configId({ schemaVersion: 1, model: "a/b", system: "s" })).toBe("cfg_ddf7170046a0");
  });

  it("is stable: same content gives the same ID", () => {
    expect(configId(parseConfig(base))).toBe(configId(parseConfig(structuredClone(base))));
  });

  it("ignores name and notes", () => {
    const id = configId(parseConfig(base));
    expect(configId(parseConfig({ ...base, name: "baseline", notes: "first try" }))).toBe(id);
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
