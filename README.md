# noisefloor

Tells an agent whether a change to its prompt, model or config really made it better, or only looks better because results vary between runs.

**Status: pre-release.** Nothing is published yet and the CLI does not do anything useful so far.

## Install

Not on npm yet. To try it from a clone, see Development below.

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
