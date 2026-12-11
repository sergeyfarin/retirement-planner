# Agent instructions for Retirement Planner

The planner is a static Svelte 5 app. Production runs the Rust/WebAssembly simulator in
a Web Worker. The TypeScript reference engine, model documentation, and tests are
maintained in this repository. See the [README](README.md) for the architecture,
methodology, and hosting contract, and [TODO.md](TODO.md#active-backlog--ordered-by-priority)
for active work.

## Task scope

- Checks and reviews return findings. Drafts stay in the conversation unless a file is
  requested. For requested edits, validate and commit the scoped changes locally. Push,
  open pull requests, write to GitHub, or deploy only when asked.
- Use `sergeyfarin/retirement-planner` for repository-wide GitHub lookups and bare issue
  or PR numbers. For an explicit GitHub URL, use the repository in the URL.
- Use pnpm and match the Node major in [Publish Dist](.github/workflows/publish-dist.yml)
  when validating builds. Build the generated Rust package before a fresh pnpm install.

## Skills

The definitions live in `.claude/skills/`. Codex discovers the same files through the
`.agents/skills` symlink. If Git checked it out as a plain file, or if a skill is missing
from the skill list, open its `SKILL.md` from the table below. Open linked references
when they apply to the task.

| Work                                                                      | Skill                                                              |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Dependency upgrades, Dependabot, security alerts, and audits              | [update-dependencies](.claude/skills/update-dependencies/SKILL.md) |
| Simulation assumptions, numerical results, engine parity, and market data | [retirement-model](.claude/skills/retirement-model/SKILL.md)       |
| Svelte UI, localization, sharing, charts, and worker interactions         | [planner-ui](.claude/skills/planner-ui/SKILL.md)                   |
| Choosing and running validation for code, builds, hosting, and skills     | [validate-planner](.claude/skills/validate-planner/SKILL.md)       |
| Stale documentation, backlog entries, checks, and agent guidance          | [drift-sweep](.claude/skills/drift-sweep/SKILL.md)                 |
