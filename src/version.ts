import { readFileSync } from "node:fs";

// package.json sits one level above both src/ and dist/, so this resolves the
// same way in the compiled CLI and under vitest.
const pkgUrl = new URL("../package.json", import.meta.url);

export function readVersion(): string {
  const pkg = JSON.parse(readFileSync(pkgUrl, "utf8")) as { version: string };
  return pkg.version;
}
