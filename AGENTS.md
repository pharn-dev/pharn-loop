# AGENTS.md

Instructions for AI coding agents (and humans) working in this repo. They govern all changes.

## What this is

pharn-loop is an agent-agnostic delivery loop: a task in, a green branch out, checked by a gate the
agent cannot game. There is no code yet.

## Layout

- `CONSTITUTION.md`: the rules the project does not trade away. Read it before a design change.
- `ARCHITECTURE.md`: how one run works. `FEATURES.md`: what is planned and what is built.
- `scripts/check-action-pins.mjs`: fails when a third-party action is not pinned to a commit SHA.
- `docs/`: threat model, limits and release process.
- `.github/`: workflows, rulesets as code, issue and pull request templates.

## Rules

1. **Never weaken, skip or delete a test or a check to make CI pass.** If it is wrong, fix it and
   explain why in the PR description.
2. **Keep dependencies minimal; justify every new one** in the PR.
3. **Pin third-party actions to a commit SHA.**
4. **Structure lives in the driver's code.** The driver branches on exit codes and validated
   fields. It never asks a model what to do next.
5. **The agent prompt fits on one screen.** Do not add steps, stages or emphasis to it. Raising its
   byte budget needs a measurement.
6. **A step is added only after a measurement** shows the failure it prevents.
7. **Commit no process record**: no spec, plan or run log. A measurement of the product under
   `measurements/` is a product document, not a process record.
8. **A doc says "planned" until the code and its test are on `main`.** `docs/THREAT-MODEL.md` is
   merged by a person.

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
