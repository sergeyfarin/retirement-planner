# Dependency survey

Run GitHub reads against the canonical repository. A fork may have different
features or alert access. Each count below depends on a successful command
through every page.

```bash
(
  set -euo pipefail
  repo=sergeyfarin/retirement-planner

  survey() {
    local label=$1 rows
    shift
    if rows=$("$@"); then
      printf '%s\n' "$rows" |
        awk -v label="$label" 'NF { print; count++ } END { print label ": " count + 0 }'
    else
      printf '%s: UNCHECKED\n' "$label"
    fi
  }

  survey "Dependabot PRs" gh pr list --repo "$repo" --author app/dependabot --state open \
    --limit 200 --json number,title --jq '.[] | "#\(.number) \(.title)"'
  survey "Dependabot alerts" gh api --paginate "repos/$repo/dependabot/alerts?state=open&per_page=100" \
    --jq '.[] | "\(.security_advisory.severity) \(.dependency.package.ecosystem) \(.dependency.package.name) \(.security_advisory.ghsa_id) patched=\(.security_vulnerability.first_patched_version.identifier // "none")"'
  survey "code scanning" gh api --paginate "repos/$repo/code-scanning/alerts?state=open&per_page=100" \
    --jq '.[] | "\(.rule.security_severity_level // "-") \(.rule.id) \(.most_recent_instance.location.path)"'
  if secrets=$(gh api --paginate "repos/$repo/secret-scanning/alerts?state=open&per_page=100" \
      --jq '.[].number'); then
    printf '%s\n' "$secrets" | awk 'NF { count++ } END { print "secret scanning: " count + 0 }'
  else
    printf '%s\n' 'secret scanning: UNCHECKED'
  fi
  survey "blocked issues" gh issue list --repo "$repo" --label blocked --state open \
    --limit 500 --json number,title --jq '.[] | "#\(.number) \(.title)"'
)
```

Check whether a list reached its limit. A denied, disabled, or partially failed
feed is unchecked. Run `pnpm outdated` and `pnpm audit` separately from the root.
Use `cargo update --dry-run` from `rust-engine/` to preview compatible crate
updates and `cargo audit` there if installed. Review recent dependency commits and
the prerequisites in `blocked` issues for previously held upgrades.

Track published advisories externally only by advisory ID and package, with
status and patch availability. Keep reachability analysis, unpublished security
findings, and secret-scanning results in the owner's session. Report secret alerts
without quoting their contents. Changes to alert state require the owner's direction.
