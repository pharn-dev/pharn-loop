# AGENTS.md

Instructions for AI coding agents (and humans) working in this repo. They govern all changes.

## What this is

pharn-loop is an agent-agnostic delivery loop: a task in, a green branch out, checked by a gate the
agent cannot game. There is no code yet.

## Layout

- `scripts/check-action-pins.mjs`: fails when a third-party action is not pinned to a commit SHA.
- `docs/`: threat model, limits and release process.
- `.github/`: workflows, rulesets as code, issue and pull request templates.

## Rules

1. **Never weaken, skip or delete a test or a check to make CI pass.** If it is wrong, fix it and
   explain why in the PR description.
2. **Keep dependencies minimal; justify every new one** in the PR.
3. **Pin third-party actions to a commit SHA.**

## Repo protection

`main` is protected by a GitHub ruleset: changes go through a pull request, squash-merge only, signed
commits, linear history, one approval including a code owner. The required checks are `gitleaks`,
`Action pins` and the two Socket Security checks. The job names in `.github/workflows/` are a contract
with the ruleset: renaming one blocks every PR until the ruleset is edited to match. The rulesets are
kept as code in `.github/rulesets/` (committing them does not apply them; see its README). Never
weaken them to get a change through.

## Commands

```bash
node scripts/check-action-pins.mjs
```

## Conventions

- Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, …).
- Add a line under **Unreleased** in `CHANGELOG.md` for every user-visible change.
