---
name: update-dependencies
description: Maintenance procedure for the retirement planner's dependencies - survey Dependabot pull requests and GitHub security alerts, update pnpm packages, the pnpm version itself, the Rust/wasm engine's crates and GitHub Actions in one branch, adopt what the new versions make possible, validate with the CI gates plus a browser smoke of the built bundle, and open one pull request. A check request returns the survey only and updates nothing. Use when asked to update, upgrade or bump dependencies, check security or vulnerability warnings, handle Dependabot, or modernize after an upgrade.
---

# Update Dependencies

One branch, one pull request, everything current. Branch from an up-to-date `origin/main`
(`git fetch origin && git switch -c deps/update-<YYYY-MM-DD> origin/main`), finish with an open
pull request against `main`, fix small things in the branch, and file issues for the rest.

When the request is only to check (security warnings, what is outdated, what Dependabot has
open), run section 1 and report in the session; update nothing, create no branch and write
nothing to GitHub. Section 1 only reads.

A dependency update here is not automatically routine: the Rust engine and the TypeScript
reference engine must agree to a 1e-9 relative tolerance (`src/lib/enginesParity.test.ts`), the
app promises no third-party network requests (README §1 Privacy), and a build-tool change can
ship an unstyled or chart-less page with no error. Section 3 lists what needs care. Read it
before updating.

## 1. Survey first

```sh
(
set -euo pipefail
repo=$(gh repo view "$(git remote get-url upstream 2>/dev/null || git remote get-url origin)" --json nameWithOwner --jq .nameWithOwner)
survey() {  # survey <label> <command...>: print the rows, then "<label>: <count>" or UNCHECKED
  local label=$1 out; shift
  if out=$("$@"); then
    printf '%s\n' "$out" | awk -v l="$label" 'NF { print; n++ } END { print l ": " n + 0 }'
  else
    echo "$label: UNCHECKED"
  fi
}
survey "dependabot pull requests" gh pr list -R "$repo" --author "app/dependabot" --state open --limit 200 --json number,title --jq '.[] | "#\(.number) \(.title)"'
survey "dependabot alerts" gh api --paginate "repos/$repo/dependabot/alerts?state=open&per_page=100" --jq '.[] | "\(.security_advisory.severity) \(.dependency.package.ecosystem) \(.dependency.package.name) \(.security_advisory.ghsa_id) patched=\(.security_vulnerability.first_patched_version.identifier // "none")"'
survey "code-scanning alerts" gh api --paginate "repos/$repo/code-scanning/alerts?state=open&per_page=100" --jq '.[] | "\(.rule.security_severity_level // "-") \(.rule.id) \(.most_recent_instance.location.path)"'
survey "secret-scanning alerts" gh api --paginate "repos/$repo/secret-scanning/alerts?state=open&per_page=100" --jq '.[].number'
survey "blocked issues" gh issue list -R "$repo" --label blocked --state open --limit 500 --json number,title --jq '.[] | "#\(.number) \(.title)"'
)
pnpm outdated
pnpm audit
(cd rust-engine && cargo update --dry-run)
```

- `repo` is the canonical repository: `upstream` when that remote exists, otherwise `origin`.
  In a fork clone `gh`'s default repository is the fork, whose alert feeds are disabled or
  empty; a survey of it says nothing about this project.
- Every `gh ... list` passes `--limit` and every `gh api` survey passes `--paginate`: a `gh` list
  defaults to 30 results and an unpaginated call returns the first page only, and either way the
  list silently looks complete. Compare each count with its limit.
- A feed that answers with an error (403 or 404: not enabled, or the token lacks access), or
  fails part-way through the pages, is **unchecked**, not empty. Say so in the report.
- Judge a feed by the exit status of `gh` itself, as `survey` does. Never pipe a survey into
  `wc` or `grep` and read the count: the pipeline reports the last command's status, and an
  error body counts as lines.
- The code-scanning and secret-scanning rows are for the session only (section 5); they are
  never copied into a pull request, an issue or a commit message.

There is no `.github/dependabot.yml`: Dependabot opens security updates only, so version
updates happen only through this task. `pnpm audit` reads the same public advisories for the
whole lockfile, transitive packages included, and usually finds more than the Dependabot
alerts. `cargo audit` does the same for `rust-engine/Cargo.lock` where it is installed. Note
which `blocked` issues and which holds from the last dependency pull request are upgrades
waiting on a peer range; this run is when they get rechecked.

## 2. Update — the routine ecosystems

- **pnpm packages** (one package, no workspace members): `pnpm update --latest`, holding a
  package back with `'!<name>'` (section 3 lists the usual holds). `update --latest` leaves
  transitive packages at their locked versions, so after it, re-run `pnpm audit` and refresh
  each transitive finding within its parent's range with `pnpm update <name>` (this does not add
  it to `package.json`). Only when the parent's range excludes the patched version, add a
  scoped override (`'<parent>><name>': <version>`) with a comment naming the condition for
  dropping it.
- **`pnpm-workspace.yaml`**: recheck every entry under `overrides`; each carries the condition
  for dropping it, so test that condition (remove the entry, `pnpm install`, run the failing
  step it names) and either drop it or note the version it was rechecked on. Remove
  `minimumReleaseAgeExclude` entries once the excluded version is older than 24 hours or no
  longer in the lockfile. Review `allowBuilds` when `pnpm install` reports a new package with a
  build script: allow it only when something needs the script to run, and say why in a comment.
- **pnpm itself**: `pnpm self-update` writes the new version to `packageManager` without its
  `+sha512.` hash. Put it back from what this prints, in hex. It prints the hash only when the
  lookup returns `sha512-` and the rest decodes completely to exactly 64 bytes; anything else
  prints nothing to stdout and exits non-zero:

  ```sh
  (
    set -euo pipefail
    i=$(pnpm view pnpm@<v> dist.integrity)
    case $i in sha512-?*) ;; *) echo "not a sha512 integrity" >&2; exit 1 ;; esac
    h=$(printf '%s' "${i#sha512-}" | base64 -d | od -An -v -tx1 | tr -d ' \n')
    [ "${#h}" -eq 128 ] || { echo "digest is not 64 bytes" >&2; exit 1; }
    printf '%s\n' "$h"
  )
  ```

  CI's `pnpm/action-setup` reads the version from `packageManager`; never also pin it in a
  workflow. After a Playwright bump run `pnpm exec playwright install chromium`.

- **Rust** (`rust-engine/`, its own `Cargo.lock`): raise direct versions in
  `rust-engine/Cargo.toml` to the latest compatible release, then `cargo update` in
  `rust-engine/`. CI uses the floating `stable` toolchain, so build and test with the current
  stable.
- **GitHub Actions**: review action versions in both files under `.github/workflows/`
  (`gh api repos/<owner>/<action>/releases/latest --jq .tag_name`). Use floating major tags so
  patch and minor fixes arrive between manual dependency reviews; change a tag only when moving
  to a new major, and keep `dtolnay/rust-toolchain@stable`. The Node version is stated in both
  workflows; change it everywhere or nowhere, and keep README §12 _Prerequisites_ consistent
  with it. Pushing a workflow file needs the `workflow` scope on the `gh` token.

## 3. Not routine — decide each one deliberately

| Dependency                                                         | Why                                                                                                                                                      | What to do                                                                                                                                                                                    |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wasm-bindgen`, `js-sys`, `serde-wasm-bindgen`                     | The wasm boundary between the Rust engine and the app; `wasm-pack` fetches the matching `wasm-bindgen` CLI                                               | Move together. The parity suite in `pnpm run test:engines` must pass unchanged                                                                                                                |
| `serde` and any new crate in the engine's numerical path           | The engines must agree to 1e-9; a crate that changes float formatting or math moves results                                                              | Run `test:engines` and `cargo test --locked`. Never loosen a parity tolerance in a dependency pull request                                                                                    |
| `typescript`                                                       | Bounded by the `typescript-eslint` peer range (`pnpm view typescript-eslint peerDependencies`)                                                           | Move only when the peer range allows; never force a peer range                                                                                                                                |
| `@inlang/paraglide-js` majors                                      | The Vite plugin and the CLI (`i18n:compile`, used by `check` and `prepare`) must produce the same runtime, and the worker bundle has no Paraglide plugin | Read the changelog (paraglidejs.com/changelog). Keep the plugin options and the CLI flags in step; 3.x needs `outputStructure: 'message-modules'` in `vite.config.ts` (see the comment there) |
| `vite-plugin-top-level-await`, `@swc/core`, `@swc/wasm`, `uuid`    | Overrides in `pnpm-workspace.yaml` work around this CommonJS plugin                                                                                      | Recheck each override's stated condition every run (section 2)                                                                                                                                |
| `plotly.js`                                                        | `src/lib/plotly.ts` builds a custom bundle from `plotly.js/lib/core` and named traces; the privacy claim depends on geo/mapbox code staying out          | Check the import paths still exist, the charts render (smoke), and the build contains no tile host (section 6)                                                                                |
| `prettier`, `prettier-plugin-svelte`                               | A formatting change can rewrite many `.svelte` files                                                                                                     | Apply it with `pnpm run format` as its own commit; check it changes whitespace only and the browser smoke still passes                                                                        |
| `tailwindcss`, `vite`, `svelte`, `@sveltejs/kit` majors            | A content-glob or build change produces an unstyled page with no error                                                                                   | Allowed, with the browser smoke in section 6 on both builds                                                                                                                                   |
| Rust toolchain / `wasm-pack`                                       | Installed on the machine and in CI from the floating installer, not pinned in the repo                                                                   | Not part of this task; mention a stale local `wasm-pack` in the session only                                                                                                                  |
| Market data (`data/`, `static/assets/historical-market-data.json`) | A data vintage, not a dependency                                                                                                                         | Never refresh as a side effect                                                                                                                                                                |

## 4. Hold what cannot move

A version that a peer dependency rejects, that section 3 holds, or that fails validation for a
reason too large to fix here is held. Say which and why in the commit and in the pull request
under _Held back on purpose_, and record it on the issue that tracks it (create one when none
exists, labelled `blocked`, with the prerequisite named).

## 5. Modernize, and settle the alerts

- Read the release notes of every major and notable minor bump. Look for an API that replaces a
  local helper or workaround, a deprecation the code now triggers, a default that changed, and a
  new lint. Small and local: do it in this pull request as its own commit. Anything else: an
  issue naming the new option and the code it would simplify.

What may be said in public about an alert depends on whether the vulnerability is already
public. Nothing unpublished is disclosed before a fix.

- **Published advisories** (Dependabot alerts, `pnpm audit` and `cargo audit` findings, which
  come from public GHSA/CVE records) are tracked in the open **by advisory ID and dependency
  only**. Each ends in one of three states, listed in the pull request: **fixed** by an update in
  this branch; **not fixable yet** (no patched release, or the patch is held), with an issue
  naming the advisory ID and the dependency; or **believed not applicable**, stated without the
  reasoning.
- Whether the vulnerable code is **reachable in this app**, and through which path, is not
  published while the alert is open: it turns a public advisory into a map of how to attack
  the deployment. Give that analysis to the owner in the session.
- **First-party findings** (code-scanning alerts on this repository's own code, and anything you
  notice yourself) are unpublished. Do not name, describe or link them in the pull request, a
  commit message, an issue or a comment. Report them to the owner in the session, ranked, with
  your recommendation; the owner chooses a private route (a GitHub security advisory draft). A
  code-scanning rule that is about code quality and not security is ordinary work.
- **Secret-scanning alerts** are reported to the owner at once and never quoted.
- Dismissing any alert on GitHub is the owner's call; never dismiss one yourself.

## 6. Validate

Run the CI sequence from `.github/workflows/publish-dist.yml`, plus both production builds and
the browser smoke. The strict subshell stops at the first failure:

```sh
(
  set -euo pipefail
  (cd rust-engine && wasm-pack build --target web)   # first: package.json depends on rust-engine/pkg
  pnpm install --frozen-lockfile
  pnpm exec playwright install chromium              # needs the installed playwright package
  pnpm run lint
  pnpm run check
  pnpm exec vitest run                       # client (browser) and server projects; CI runs server only
  (cd rust-engine && cargo test --locked)
  node --test scripts/check-pages-deployment.test.mjs
  pnpm run test:blocklength
  pnpm run build
  node .claude/skills/update-dependencies/smoke-build.mjs
  pnpm run build:root
  RETIREMENT_HOSTING=root node .claude/skills/update-dependencies/smoke-build.mjs
)
```

- Both builds write `build/`, so each smoke runs straight after its own build.
  `smoke-build.mjs` serves `build/` itself, the artifact Publish Dist packages and Deploy Pages
  uploads, at the base path the build used. It does not use `vite preview`, which serves
  SvelteKit's intermediate `.svelte-kit/output` and so would miss broken adapter output.
- The smoke first scans every file in `build/` for a map-tile host (the README §1 privacy
  claim); a match or an unreadable file fails. In headless Chromium it then waits for the
  automatic startup run, changes the simulation count, clicks Calculate, and requires the
  status to report results for the new count. That count is set only on success, so charts
  left from the startup run cannot pass it. It also fails on an error box, a missing forecast
  chart, a page or console error, a request to any other origin (exact origin match, workers
  included), any WebSocket, a cookie, or unapplied styles.
  It is the only gate that loads the shipped bundle with its worker and wasm.
- `cargo clippy --all-targets` is not a CI gate; run it and report only warnings this branch
  introduces.
- If a gate fails, find whether the update caused it (`git stash`, or rerun on `origin/main`)
  before fixing. A failure that exists on `main` too is reported, not fixed here.

**Can it move an answer?** When `rust-engine/Cargo.lock` or `Cargo.toml` changed, or any package
the engines import at runtime moved, the parity suite and the Rust tests are the evidence; name
the crates that moved in the pull request. No tolerance or expected-value changes in a
dependency pull request: a moved number is a finding, so back the update out and file an issue
with the diff.

## 7. Ship

Commit in reviewable pieces: the dependency updates (with any fix the build needs to work
again, such as a changed plugin default), each modernization, a formatter's reformat, and this
skill when it changes. Push the branch and open one pull request against `main`. Its body
lists: what moved (majors called out), what is held and why, the state of each published
advisory by ID, what was modernized, the gates run and not run, the follow-up issues, and the
Dependabot pull requests it covers (`Covers #73, #74`). CI (Publish Dist) runs on the pull
request; check its result before calling the update done.

Do not close those Dependabot pull requests. The owner may reject this pull request or drop an
upgrade in review, and a closed Dependabot pull request would then claim an update that never
landed. Dependabot closes its own pull request once `main` has the same or a newer version;
after this one merges, list any that are still open for the owner.
