# Repository rules

These files record the rulesets that protect `pharn-dev/pharn-loop`. Committing them does not
configure GitHub; an admin applies a change after it merges.

`main` requires `gitleaks`, `Action pins`, the two Socket Security checks, `CI (Linux)` (format,
lint, typecheck, tests with coverage, the packed tarball and pharn-guard in block mode) and
`Tests (macOS)`. Add the CodeQL check once it runs.
