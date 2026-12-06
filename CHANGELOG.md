# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Repo scaffold: TypeScript package `@sandra-arato/noisefloor` with a `noisefloor` CLI entry (`--help`, `--version`).
- MIT licence and this changelog.
- GitHub Actions CI running typecheck, lint, test and build on Node 22.
- Stats core: `summarize` and `compare` return the noise band, a `real` / `noise` / `worse` verdict and a next step.
- Formats: zod schemas and pure parsers for the versioned config (with a content-derived `configId`), the JSONL cases file and the run record, plus `repeatScores` to feed `compare()`.
- Formats: `gateway` on the config (`vercel` by default, counts toward the config ID, model ID check per gateway), an optional `pricing` override, token counts on run results and `costSource` on run records. Config IDs change with this release.
- Runner core: `runCases` calls the model once per case per repeat through AI Gateway, scores with `exactMatch`, enforces the required `maxUsd` cap and returns a validated run record.
- Runner: a call's cost now comes from the config's `pricing` when set, else from the gateway. With neither, the run does not start and throws `PricingNeededError`, asking for per-token prices. Run results now record `inputTokens` and `outputTokens`, and the record notes its `costSource`.
- CLI: `noisefloor baseline` and `noisefloor compare` run the cases, write run records and print the verdict, noise band and next step (`--json` for agents).
- Formats: `casesId` no longer includes `tags`, so retagging a case keeps the ID. Cases IDs for sets with tags change once with this release; sets without tags keep theirs.
- Ledger: append-only `ledger.jsonl` of decisions (`recordDecision`, `getHistory`); overriding the recommended next step requires a note.
