# noisefloor

Tells an agent whether a change to its prompt, model or config really made it better, or only looks better because results vary between runs.

**Status: pre-release.** Nothing is published yet, and the commands and file formats below can still change.

## Install

Not on npm yet. To try it from a clone, see Development below.

## Usage

Pre-release: run it from a clone (see Development). Two commands, both use the Vercel AI Gateway (the only gateway with a caller today) and need `AI_GATEWAY_API_KEY` in your environment. Noisefloor never stores or prints a key.

```sh
# 1. Run the current config and save it as the baseline
noisefloor baseline --config config.json --cases cases.jsonl --repeats 5 --max-usd 1

# 2. Run a changed config on the same cases and get a verdict and a next step
noisefloor compare --baseline .noisefloor/runs/<runId>.json --config candidate.json \
  --cases cases.jsonl --repeats 5 --max-usd 1
```

Both take `--out <dir>` (default `.noisefloor`, records go to `<dir>/runs/<runId>.json`) and `--json` (one JSON object on stdout, for agents). `--max-usd` is a hard cap per run. Exit codes: 0 when it worked, 1 for a run or file error (or no verdict because of bad data), 2 for a bad command line.

`compare` answers `real`, `noise` or `worse`, with the noise band and a next step. It gives no verdict, and exits 1, if either run has a failed call or fewer than 2 complete repeats. It stops before any call if the cases differ from the baseline's.

`config.json`:

```json
{
  "schemaVersion": 1,
  "model": "anthropic/claude-haiku-5.5",
  "system": "Answer with one word."
}
```

`cases.jsonl`, one case per line. Cases need an `expected` answer, which is matched exactly (trimmed, ignoring case):

```jsonl
{"id": "capital-fr", "input": "Capital of France?", "expected": "Paris"}
{"id": "capital-au", "input": "Capital of Australia?", "expected": "Canberra"}
```

## Gateways

| Gateway | Status |
| --- | --- |
| Vercel AI Gateway | Supported (the default) |
| OpenRouter | Next |
| Google Vertex AI | Coming later, after v1 |
| Amazon Bedrock | Coming later, after v1 |

A config can already say `"gateway": "vertex"` or `"gateway": "bedrock"`, but the commands stop before any call and say the gateway isn't supported yet. These two gateways don't report what a call costs, so when they arrive their configs will need `pricing` (USD per million input and output tokens) for the `--max-usd` cap to work.

## Development

Requires Node 22 or newer.

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run build
node dist/cli.js --help
```

## Licence

MIT
