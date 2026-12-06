import { parseArgs } from "node:util";
import { defaultDeps, runCommand, type Command, type Deps } from "./commands.js";
import { readVersion } from "./version.js";

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

const HELP = `noisefloor - did your change really help, or is it just noise?

Usage:
  noisefloor <command> [options]

Commands:
  baseline   Run the current config and save it as the baseline
  compare    Run a candidate config against a baseline and give a verdict and next step

Both take --config <file> --cases <file> --repeats <n> --max-usd <usd> [--out <dir>] [--json].
compare also takes --baseline <run.json>. Pre-release: see the README for examples.

Options:
  -h, --help       Show this help
  -v, --version    Show the version
`;

export async function main(argv: string[], io: Io, deps: Partial<Deps> = {}): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "baseline" || command === "compare") {
    if (rest.includes("--help") || rest.includes("-h")) {
      io.out(HELP);
      return 0;
    }
    return runCommand(command satisfies Command, rest, io, { ...defaultDeps(), ...deps });
  }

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
