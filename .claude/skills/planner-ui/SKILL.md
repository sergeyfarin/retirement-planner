---
name: planner-ui
description: Change Retirement Planner Svelte forms, results, charts, translations, share links, or browser simulation and worker interactions.
---

# Planner UI

Start with the [architecture](../../../README.md#2-architecture) and
[localization contract](../../../README.md#localisation). `RetirementPlanner.svelte`
owns planner state and worker lifecycle. Its panel and chart components use Svelte 5
runes. Keep result calculations in the existing model and presentation helpers and
follow the [model skill](../retirement-model/SKILL.md) if a change can move a number.

- Preserve the startup simulation, stale-results state after an input edit, and
  explicit Calculate flow. Keep the simulation in the worker and check that progress,
  errors, and results correspond to the current run.
- Add user-visible text, including accessible names and chart labels, to the catalogs
  under `messages/`. The generated Paraglide output is ignored. A locale switch
  updates the current view without remounting or triggering a simulation. The worker
  gets the locale in its message because it has no localStorage. Imperative Plotly
  effects read `currentLocale()` when they need to redraw.
- Keep scenarios in the `#s=` URL fragment and retain the current origin and path.
  Validate restored state in `shareState.ts` and keep existing links readable when
  adding a field. A locale from a link applies to the visit without replacing the
  stored preference. `defaultRowLabels.ts` localizes recognized starter labels while
  preserving user-edited labels.
- Keep the app's [privacy contract](../../../README.md#privacy). Reuse the registered
  traces in `src/lib/plotly.ts`, self-hosted fonts, and the same-origin historical
  data. Check both hosting bases after changed asset or worker paths.

## Checks by change

- For inputs, restored scenarios, or locale changes, run the focused server tests
  (`numberInput.test.ts`, `shareState.test.ts`, or `defaultRowLabels.test.ts`) and
  `src/lib/RetirementPlanner.svelte.test.ts` in the `client` project as applicable.
- For user-visible changes, exercise the affected path in Chromium. Check a narrow
  viewport and a longer translation for text or layout changes. For worker, chart,
  or asset changes, use the relevant artifact smoke in
  [validate-planner](../validate-planner/SKILL.md#production-artifacts).
