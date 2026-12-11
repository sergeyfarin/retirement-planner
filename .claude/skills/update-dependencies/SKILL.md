---
name: update-dependencies
description: Check security and vulnerability alerts or upgrade Retirement Planner's pnpm packages, Rust crates, toolchain pins, and GitHub Actions. Use for Dependabot, registry audits, or maintenance after a dependency bump.
---

# Update dependencies

Start with the [dependency survey](references/survey.md). For a check or report
request, return findings, access gaps, and candidate changes in the conversation.
Follow [AGENTS.md](../../../AGENTS.md#task-scope) for commits and GitHub actions.

## Upgrade

Unless the user supplied a target branch, start a topic branch from a fresh
canonical `main`. Keep the dependency updates together and review the
[compatibility checks](references/compatibility.md) before choosing versions.

- Identify peer and engine constraints before using `pnpm update --latest`. A
  negated pattern such as `'!typescript'` holds a package for that run. Preserve
  deliberate version ranges and keep the lockfile in sync with the manifest.
- Re-run `pnpm audit` after direct upgrades. For a transitive advisory, try a
  lockfile refresh within the parent's range and verify the affected paths with
  `pnpm why <package>` and the lockfile. If the range excludes the fix, use a
  parent-scoped override with a comment naming its removal condition.
- Recheck each existing override in `pnpm-workspace.yaml` against its removal
  condition and the build or test it protects. Keep the effective release-age
  gate, expire temporary exclusions when they age out or leave the lockfile, and
  allow package build scripts only when the project needs them.
- Update compatible direct versions in `rust-engine/Cargo.toml`, then resolve
  `rust-engine/Cargo.lock` with `cargo update` from that directory. Use the same
  stable Rust toolchain as CI. Review GitHub Action majors in both workflows.
- Read release notes for changes that affect the planner. Apply small, relevant
  deprecation or API migrations within scope. Record larger work and held
  upgrades with the affected paths and the prerequisite for revisiting them.
  Check existing tracking issues before proposing a new one.

## Verify and report

Run the dependency row in the [validation matrix](../validate-planner/SKILL.md#choose-checks),
including both artifact smokes. When engine dependencies change, name what moved
and investigate any numerical difference against the base revision. Preserve
the parity tolerance and expected results while evaluating dependency bumps.
Market-data vintages are maintained through the separate
[model workflow](../retirement-model/SKILL.md#market-data).

Summarize upgrades, holds and their prerequisites, published advisory status,
small migrations, and checks run or unavailable. Record which Dependabot PRs
the update covers. If publication was requested, use that summary in the PR and
check Publish Dist. Let Dependabot reconcile its own PRs after the update lands.
