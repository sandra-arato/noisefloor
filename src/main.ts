import { parseArgs } from "node:util";
import { readVersion } from "./version.js";

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

const HELP = `noisefloor - did your change really help, or is it just noise?

Usage:
  noisefloor [options]

Options:
  -h, --help       Show this help
  -v, --version    Show the version
`;

export function main(argv: string[], io: Io): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
      allowPositionals: true,
    });
  } catch (error) {
    io.err(`noisefloor: ${(error as Error).message}\nRun 'noisefloor --help' for usage.\n`);
    return 2;
  }

  const { values, positionals } = parsed;

  if (values.help) {
    io.out(HELP);
    return 0;
  }
  if (values.version) {
    io.out(`${readVersion()}\n`);
    return 0;
  }
  if (positionals.length > 0) {
    io.err(`noisefloor: unknown command '${positionals[0]}'\nRun 'noisefloor --help' for usage.\n`);
    return 2;
  }

  io.out(HELP);
  return 0;
}
