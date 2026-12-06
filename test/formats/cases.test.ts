import { describe, expect, it } from "vitest";
import { casesId, FormatError, parseCases } from "../../src/formats/index.js";

const line = (o: object) => JSON.stringify(o);
const a = { id: "a", input: "What is 2+2?", expected: "4", tags: ["math"] };
const b = { id: "b", input: "Say hi" };

describe("parseCases", () => {
  it("returns cases in order and skips blank lines", () => {
    const text = `${line(a)}\n\n  \n${line(b)}\n`;
    expect(parseCases(text)).toEqual([a, b]);
  });

  it("handles CRLF line endings", () => {
    expect(parseCases(`${line(a)}\r\n${line(b)}\r\n`)).toEqual([a, b]);
  });

  it("accepts an optional version header on the first line and does not return it", () => {
    expect(parseCases(`{"schemaVersion":1}\n${line(a)}`)).toEqual([a]);
  });

  it("names the version found when the header is unknown", () => {
    expect(() => parseCases(`{"schemaVersion":2}\n${line(a)}`)).toThrow(
      /line 1: header schemaVersion: unsupported schemaVersion 2/,
    );
  });

  it("rejects a version key on a later line as an unknown key", () => {
    expect(() => parseCases(`${line(a)}\n{"schemaVersion":1}`)).toThrow(/line 2: .*Unrecognized key: "schemaVersion"/);
  });

  it("treats an empty file, blank lines or a header alone as an error", () => {
    expect(() => parseCases("")).toThrow(FormatError);
    expect(() => parseCases("\n  \n")).toThrow(/no cases/);
    expect(() => parseCases('{"schemaVersion":1}\n')).toThrow(/no cases/);
  });

  it("reports duplicate ids naming both lines", () => {
    const text = `${line(a)}\n\n${line({ id: "a", input: "again" })}`;
    expect(() => parseCases(text)).toThrow(/line 3: id: duplicate id "a" \(first used on line 1\)/);
  });

  it("rejects an empty id and unknown keys, with line number and field path", () => {
    expect(() => parseCases(line({ id: "", input: "x" }))).toThrow(/line 1: id: /);
    expect(() => parseCases(`${line(a)}\n${line({ id: "c", input: "x", expectd: "y" })}`)).toThrow(
      /line 2: .*Unrecognized key: "expectd"/,
    );
    expect(() => parseCases(line({ id: "c", input: "x", tags: ["ok", 3] }))).toThrow(/line 1: tags\[1\]: /);
  });

  it("reports invalid JSON with its line number", () => {
    expect(() => parseCases(`${line(a)}\n{oops`)).toThrow(/line 2: not valid JSON/);
  });

  it("collects every bad line in one error", () => {
    let message = "";
    try {
      parseCases(`{bad\n${line({ id: "x" })}\n${line(a)}`);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/line 1: not valid JSON/);
    expect(message).toMatch(/line 2: input: /);
  });
});

describe("casesId", () => {
  it("has the form cases_ + 12 hex chars and is stable", () => {
    const cases = parseCases(`${line(a)}\n${line(b)}`);
    expect(casesId(cases)).toMatch(/^cases_[0-9a-f]{12}$/);
    expect(casesId(cases)).toBe(casesId(structuredClone(cases)));
  });

  it("ignores file order and key order", () => {
    const one = parseCases(`${line(a)}\n${line(b)}`);
    const two = parseCases(`${line(b)}\n{"tags":["math"],"expected":"4","input":"What is 2+2?","id":"a"}`);
    expect(casesId(two)).toBe(casesId(one));
  });

  it("changes when an id, input or expected changes, or a case is added or removed", () => {
    const ids = new Set([
      casesId([a, b]),
      casesId([{ ...a, id: "z" }, b]),
      casesId([{ ...a, input: "What is 3+3?" }, b]),
      casesId([{ ...a, expected: "5" }, b]),
      casesId([a]),
      casesId([a, b, { id: "c", input: "More" }]),
    ]);
    expect(ids.size).toBe(6);
  });

  it("changes when expected is added to or removed from a case", () => {
    expect(casesId([b])).not.toBe(casesId([{ ...b, expected: "hi" }]));
    expect(casesId([a])).not.toBe(casesId([{ id: a.id, input: a.input }]));
  });

  it("ignores tags: adding, removing, changing and reordering them keep the ID", () => {
    const base = casesId([a, b]);
    expect(casesId([{ ...a, tags: ["math", "easy"] }, b])).toBe(base);
    expect(casesId([{ ...a, tags: ["easy", "math"] }, b])).toBe(base);
    expect(casesId([{ ...a, tags: [] }, b])).toBe(base);
    expect(casesId([{ id: a.id, input: a.input, expected: a.expected }, { ...b, tags: ["greeting"] }])).toBe(base);
  });

  it("keeps the ID it had before tags were excluded for cases without tags (golden)", () => {
    // Computed with the casesId from main at 5f28047, before this change, for this exact set.
    const untagged = [
      { id: "a", input: "What is 2+2?", expected: "4" },
      { id: "b", input: "Say hi" },
    ];
    expect(casesId(untagged)).toBe("cases_26ad67b177d7");
    expect(casesId([...untagged].reverse())).toBe("cases_26ad67b177d7");
  });

  it("leaves tags on parsed cases unchanged", () => {
    expect(parseCases(line(a))[0]?.tags).toEqual(["math"]);
  });
});
