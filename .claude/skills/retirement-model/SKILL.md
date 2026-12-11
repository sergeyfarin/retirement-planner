---
name: retirement-model
description: Change or verify Retirement Planner assumptions, historical market data, cash flows, withdrawal rules, Monte Carlo results, or Rust/Wasm and TypeScript engine parity.
---

# Retirement model

Start with the relevant methodology in the [README](../../../README.md#4-return-generation-model)
and the [engine contract](../../../README.md#two-engines-one-behaviour). Trace the
affected input from the planner through the worker and both implementations before
changing a calculation or its expected output.

## Changes that can move a result

- Land simulation behavior changes together in `src/lib/retirementEngine.ts` and
  `rust-engine/src/`. Follow input and output changes through `simulationValidation.ts`,
  `retirementWorker.ts`, and the Rust Wasm boundary in `lib.rs` and `structs.rs`. Review
  defaults and previously shared scenarios when the input shape or units change.
- Distinguish annual input amounts and assumptions, monthly simulation steps, and
  real output values. Preserve the month-by-month inflation tape in nominal cash flows
  and in replays. With historical data, inflation and returns sample the same source
  month. For cash-flow edits, cover age boundaries and the already-retired case.
- For a result change, record the affected scenario, expected direction or invariant,
  and observed difference on a fixed seed. Use a hand-checkable TS or native Rust
  regression for correctness as well as a seeded parity scenario. The parity suite
  compares full series and diagnostics at `1e-9` relative tolerance below the
  5,000-path reservoir threshold. For larger runs, compare each engine against its
  own baseline because Rust's reservoir draws advance its stream independently.
- Update the relevant methodology when an assumption or metric definition changes.
  Follow changed results into `resultPresentation.ts`, `actionableHeadline.ts`, and the
  affected charts so their language, units, and thresholds still match the calculation.

## Market data

`data/retirement/raw/` contains the checked-in source vintage.
`scripts/preprocess-retirement-market-data.mjs` generates
`static/assets/historical-market-data.json`, which the browser serves and consumes.
Use `pnpm run data:retirement:preprocess` for preprocessing changes. For an intended
source refresh, follow the [data pipeline](../../../README.md#data-pipeline) and record
the sources, regions, and date coverage that changed. The import contacts Stooq/FRED
and rewrites tracked CSVs. Use `--merge-rates` on the import script for a rate-only
refresh that preserves the committed equity and bond vintage. Verify the served JSON
and run a planner scenario for each affected region.

## Checks by change

| Change                                                   | Focused checks                                                                                                                      |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Cash-flow timing, inflation, withdrawal rules, or replay | `src/lib/retirementEngine.test.ts` and the relevant native Rust test target, such as `engine2_cashflows` or `engine2_evaluate_path` |
| RNG, bootstrap, path sampling, or result shape           | `src/lib/enginesParity.test.ts` and the relevant Rust tests under `rust-engine/tests/`                                              |
| Block-length analysis or calibration                     | `pnpm run test:blocklength` and, for calibration, `pnpm run data:retirement:blocklength`                                            |
| Result interpretation                                    | `src/lib/resultPresentation.test.ts`, `src/lib/actionableHeadline.test.ts`, and the affected planner browser flow                   |

Use the [validation matrix](../validate-planner/SKILL.md) for commands. Run the server
parity gate and native Rust tests for changes to simulation behavior.
