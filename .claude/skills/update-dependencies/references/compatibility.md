# Upgrade compatibility

| Area                          | Check before moving                                                                                                                                                                                                                                                                |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wasm boundary                 | Coordinate `wasm-bindgen`, `js-sys`, and `serde-wasm-bindgen` versions. Rebuild `rust-engine/pkg` with wasm-pack, which fetches the matching binding CLI. Run the parity and locked Rust tests for bindings, serde, and numerical crates.                                          |
| TypeScript                    | Verify the resolved `typescript-eslint` peer range and the Svelte checking toolchain before selecting a major.                                                                                                                                                                     |
| Paraglide                     | Keep the Vite and CLI locale strategies aligned. The worker has no Paraglide Vite plugin and imports generated messages. Preserve `outputStructure: 'message-modules'` where required by that worker build.                                                                        |
| Vite, SvelteKit, and Tailwind | Review changed compilers, build defaults, and content scanning. Recheck the CommonJS `vite-plugin-top-level-await` overrides for `uuid` and SWC against the conditions in `pnpm-workspace.yaml`. Verify both shipped builds with the browser smoke.                                |
| Plotly                        | Keep the custom bundle in `src/lib/plotly.ts` working. Verify the supported import paths, rendered charts, and absence of tile hosts in the artifact.                                                                                                                              |
| Playwright or formatter       | After Playwright changes, install the matching Chromium build. Review formatter rewrites separately from behavioral changes.                                                                                                                                                       |
| Node and GitHub Actions       | If moving Node, check package engine floors and update both workflows and the README prerequisites as appropriate. For Actions, follow the existing floating major convention and keep the stable Rust toolchain reference. `pnpm/action-setup` reads the pin from `package.json`. |

Keep the `packageManager` pin in the form `pnpm@<version>+sha512.<hex>`. If an
update strips the digest, set `version` to the intended exact pnpm version and
retrieve the matching registry integrity.

```bash
(
  set -euo pipefail
  version=
  integrity=$(pnpm view "pnpm@${version:?set the exact pnpm version}" dist.integrity)
  case $integrity in
    sha512-?*) ;;
    *) printf '%s\n' 'Expected a sha512 integrity value' >&2; exit 1 ;;
  esac
  digest=$(printf '%s' "${integrity#sha512-}" | base64 -d | od -An -v -tx1 | tr -d ' \n')
  if [ "${#digest}" -ne 128 ]; then
    printf '%s\n' 'Expected a 64-byte digest' >&2
    exit 1
  fi
  printf 'pnpm@%s+sha512.%s\n' "$version" "$digest"
)
```

Verify `pnpm --version` and the frozen lockfile with the selected Node version.
Review lockfile format, release age, and build-script controls when moving pnpm
across a major. For a temporary release-age exception, record why the exact
release is needed and remove the exception once the release ages into the normal
window.
