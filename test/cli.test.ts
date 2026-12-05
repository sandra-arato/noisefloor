import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { main } from "../src/main.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};

async function run(...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    out: (text) => (out += text),
    err: (text) => (err += text),
  });
  return { code, out, err };
}

describe("noisefloor cli", () => {
  it("prints usage for --help and for no arguments, listing both commands", async () => {
    for (const result of [await run("--help"), await run("-h"), await run(), await run("baseline", "--help")]) {
      expect(result.code).toBe(0);
      expect(result.out).toContain("Usage:");
      expect(result.out).toMatch(/^\s+baseline\s+\S/m);
      expect(result.out).toMatch(/^\s+compare\s+\S/m);
      expect(result.err).toBe("");
    }
  });

  it("prints the version from package.json for --version", async () => {
    for (const result of [await run("--version"), await run("-v")]) {
      expect(result.code).toBe(0);
      expect(result.out).toBe(`${pkg.version}\n`);
    }
  });

  it("exits non-zero with a short message for an unknown command", async () => {
    const result = await run("frobnicate");
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(result.err).toContain("unknown command 'frobnicate'");
  });

  it("exits non-zero with a short message for an unknown option", async () => {
    const result = await run("--nope");
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("noisefloor:");
  });
});
