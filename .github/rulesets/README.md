# Repository rules

These files record the rulesets that protect `pharn-dev/pharn-loop`. Committing them does not
configure GitHub; an admin applies a change after it merges.

`main.json` requires `gitleaks`, `Action pins`, the two Socket Security checks, `CI (Linux)` (format,
lint, typecheck, tests with coverage, the packed tarball and pharn-guard in block mode) and
`Tests (macOS)`. Add the CodeQL check once it runs.

## Check what is live

An admin runs this from the repository root. It only reads. No output means that GitHub holds what the
files say; `<` is the file and `>` is live.

```bash
for name in main release-tags; do
  id="$(gh api repos/pharn-dev/pharn-loop/rulesets --jq ".[] | select(.name == \"$name\") | .id")"
  diff <(jq -S . ".github/rulesets/$name.json") \
    <(gh api "repos/pharn-dev/pharn-loop/rulesets/$id" |
      jq -S '{name, target, enforcement, conditions, bypass_actors, rules}') || echo "$name differs"
done
```

GitHub shows `bypass_actors` only to someone who can edit the ruleset, so anyone else sees a difference
there.

On 2026-12-31 `release-tags` matched. The live `main` lacked two required checks, `CI (Linux)` and
`Tests (macOS)`, which `main.json` has had since 2026-12-11 (#9). Until an admin applies the file, GitHub
does not stop a merge while those two are red. Apply it once CI on `main` is green again (CORE-1949):
before that it blocks every pull request without the fix for the red tests, unless an admin bypasses it.
Remove this paragraph once an admin has applied the file and the command above prints nothing.
