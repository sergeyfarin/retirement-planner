---
name: drift-sweep
description: Check or correct stale Retirement Planner documentation, backlog entries, hosting claims, test references, and agent guidance using repository evidence.
---

# Sweep for drift

For a check, report each stale claim with its source and the evidence it conflicts
with. For cleanup, correct claims the evidence settles within the requested scope
and flag decisions about intended behavior, numerical assumptions, or priorities.
Preserve dated audits and completed backlog entries as historical records.

| Claims about                                        | Compare against                                                                                                                                                                                                             |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setup, commands, and test coverage                  | `package.json`, `vite.config.ts`, the Cargo manifest, workflow steps, and actual test selection. Verify skipped or apparently uncovered tests before calling a gate incomplete.                                             |
| Privacy, deployment, and asset paths                | `vite.config.ts`, `.github/workflows/`, `scripts/check-pages-deployment.sh`, and the built output. Confirm live claims with deployed evidence.                                                                              |
| Model assumptions, path counts, or result semantics | [README methodology](../../../README.md#4-return-generation-model), both engines, parity fixtures, and the generated market data. See [retirement-model](../retirement-model/SKILL.md) if the sweep touches assumptions.    |
| Open work and dependency holds                      | [Active backlog](../../../TODO.md#active-backlog--ordered-by-priority), relevant commits and tests, and canonical GitHub issues when accessible. A claim of completion needs evidence for the original acceptance criteria. |
| Agent instructions                                  | [AGENTS.md](../../../AGENTS.md), `CLAUDE.md`, `SKILL.md` frontmatter, linked paths, and `.agents/skills`. Run the guidance checks in [validate-planner](../validate-planner/SKILL.md).                                      |
