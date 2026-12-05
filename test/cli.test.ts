import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { main } from "../src/main.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};

function run(...argv: string[]) {
  let out = "";
  let err = "";
  const code = main(argv, {
    out: (text) => (out += text),
    err: (text) => (err += text),
  });
  return { code, out, err };
}

describe("noisefloor cli", () => {
  it("prints usage for --help and for no arguments", () => {
    for (const result of [run("--help"), run("-h"), run()]) {
      expect(result.code).toBe(0);
      expect(result.out).toContain("Usage:");
      expect(result.err).toBe("");
    }
  });

  it("prints the version from package.json for --version", () => {
    for (const result of [run("--version"), run("-v")]) {
      expect(result.code).toBe(0);
      expect(result.out).toBe(`${pkg.version}\n`);
    }
  });

  it("exits non-zero with a short message for an unknown command", () => {
    const result = run("baseline");
    expect(result.code).not.toBe(0);
    expect(result.out).toBe("");
    expect(result.err).toContain("unknown command 'baseline'");
  });

  it("exits non-zero with a short message for an unknown option", () => {
    const result = run("--nope");
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("noisefloor:");
  });
});
