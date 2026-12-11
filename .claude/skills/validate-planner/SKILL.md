---
name: validate-planner
description: Select and run Retirement Planner validation for Svelte and worker changes, the Rust/Wasm engine, market data, deployment paths, dependencies, and repository skills.
---

# Validate the planner

Use [Publish Dist](../../../.github/workflows/publish-dist.yml) and
[Deploy Pages](../../../.github/workflows/pages.yml) as the CI source of truth. Use
the Node major in both workflows and the pnpm pin in `package.json`.

## Build and install

From the repository root, build Wasm before the first pnpm install. Repeat the
sequence before validating dependency updates, including in an existing checkout.
pnpm links directly to `rust-engine/pkg`. After Rust source changes, the normal
`pnpm run dev` and `pnpm run build` commands rebuild the linked package in place.

```bash
(cd rust-engine && wasm-pack build --target web) &&
  pnpm install --frozen-lockfile
```

## Choose checks

Run the focused checks first, then the relevant gate below. Run commands from the
repository root. Install Chromium with `pnpm exec playwright install chromium` before
running browser tests if the matching browser is missing.

| Changed area                | Checks                                                                                                                                                                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prose or skills             | Verify links and commands and run `git diff --check`. Check skill frontmatter, name/folder matches, references, and discovery through `.agents/skills`.                                                                                 |
| Svelte or TypeScript        | `pnpm run lint`, `pnpm run check`, and `pnpm exec vitest run --project server <test-path>` or `pnpm exec vitest run --project client <test-path>` for the affected behavior.                                                            |
| Simulation or Wasm boundary | `pnpm run test:engines` and `cargo test --locked --manifest-path rust-engine/Cargo.toml`. See [retirement-model](../retirement-model/SKILL.md) for focused targets.                                                                     |
| Historical data or analysis | `pnpm run test:blocklength` for block-length logic. For changed data or preprocessing, check the regenerated output and exercise the affected region in the browser.                                                                    |
| Hosting or CI               | `node --test scripts/check-pages-deployment.test.mjs` for the Pages gate and the affected production hosting builds below.                                                                                                              |
| Dependency updates          | [Build Wasm and install](#build-and-install) first. Then run lint, type check, both Vitest projects (`pnpm exec vitest run`), the locked native Rust suite, the Pages gate and block-length tests, and both production artifact smokes. |

`pnpm run test:engines` rebuilds Wasm and runs the Vitest `server` project. The parity
suite reads the binary directly from `rust-engine/pkg`. The `client` project adds
browser tests. If a failure looks unrelated to the change, compare with the base
revision using existing logs or a separate checkout. Report failures and any
checks you could not run.

For Rust dependency updates, also run
`cargo clippy --locked --all-targets --manifest-path rust-engine/Cargo.toml` and
report warnings introduced by the upgrade.

## Production artifacts

Run the smoke immediately after its build because both modes replace `build/`.

```bash
pnpm run build && node .claude/skills/update-dependencies/smoke-build.mjs
pnpm run build:root && RETIREMENT_HOSTING=root node .claude/skills/update-dependencies/smoke-build.mjs
```

The smoke serves the actual adapter output at `/retirement/` or `/`. It verifies
that the artifact contains the freshly generated engine binary, then requires applied
styles, a successful startup and a new Calculate run, and a rendered forecast. It
checks for map-tile hosts in the artifact and observes page errors, browser and worker
requests, WebSockets, and cookies in Chromium.

Live verification requires a deployed commit and is separate from local artifact
checks. [Hosting and deployment](../../../README.md#hosting-and-deployment) documents
the trusted-main push gate. Publish Dist's manual dispatch publishes a release.
