# pharn-loop: Releasing

> **Status:** the release workflow ([`release.yml`](../.github/workflows/release.yml)) is built, and
> 0.1.0 is the first version it releases, and 0.4.0 is the latest. The gate dependency is `pharn-guard` (CORE-1211),
> so no released version depends on the deprecated `pharn-ci` or `pharn-gate` packages, the gate's old names.

## What a release is

- The npm package `pharn-loop` at version `X.Y.Z`, then an exact git tag `vX.Y.Z` on `main` and its
  GitHub Release. Tags never move.
- A repository pins that exact version when it runs `npx pharn-loop init`.
- Before 1.0, a breaking change bumps the minor version ([`CHANGELOG.md`](../CHANGELOG.md)).

## How it is published

From GitHub Actions only, with npm Trusted Publishing and a provenance attestation. No npm token is
stored. A maintainer runs `release.yml` by hand on `main`. It has four jobs, split by permission:

| Job                   | Permissions                         | Environment   | What it does                                                                                                                                                                                                                       |
| --------------------- | ----------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Release build`       | `contents: read`                    | none          | Refuses anything but `main`, a strict `X.Y.Z` equal to the version in `package.json`, an untagged version, the release PR's merge commit and a dated changelog section. Installs, runs every check, packs, runs the tarball from an empty directory and uploads it. Runs on a dry run too. |
| `Release npm publish` | `contents: read`, `id-token: write` | `npm-publish` | Checks out nothing, installs nothing and runs no script of the project. Publishes the tarball `Release build` uploaded, by its exact name, with `--ignore-scripts`. Skips the publish when npm already has the version.            |
| `Release tag`         | `contents: write`                   | `release`     | Checks out nothing and installs nothing. Creates the tag `vX.Y.Z` at the commit `Release build` checked, and the GitHub Release with the changelog section as its notes.                                                            |
| `Release smoke`       | `contents: read`                    | none          | Runs [`scripts/check-release.mjs`](../scripts/check-release.mjs) against the registry: `npx pharn-loop --version` from an empty directory, the provenance and the published file.                                                  |

- Only `Release npm publish` can request the id-token that npm trades for the right to publish, and
  a person approves each run of it in the `npm-publish` environment.
- The tag is created after the publish, so a tag always means "on npm", and a publish that is not
  approved leaves no tag behind.
- The gate tool is a pinned dependency of the package, so a user installs one thing.
- Residual: `Release build` installs the dev dependencies and runs their code. A compromised one can
  change what is packed, and the provenance then attests that file. It cannot publish on its own.

## Cutting a release

1. **The release PR**, titled `chore: release X.Y.Z`:
   - `package.json`: `"version": "X.Y.Z"`. It is the one source: `pharn-loop --version` reads it.
   - `CHANGELOG.md`: the entries under **Unreleased** move under a new `## [X.Y.Z] - YYYY-MM-DD`
     heading with the real date, and `## [Unreleased]` stays, empty.
   - `FEATURES.md` and this page: the status line that names the latest release.
   - Run `node scripts/release-notes.mjs X.Y.Z` (it prints the notes, or why it cannot) and
     `pnpm check` before you push. Merge it with every required check green.
   - Nothing else merges into `main` from this merge until `Release tag` is green or, when it fails, until
     [the section on that](#when-release-tag-fails-after-the-publish) allows it. If a run fails for good
     before the publish, nothing is released: merge the fix, then a new release PR. Before the run,
     `Release build` refuses a `HEAD` that is not `chore: release X.Y.Z (#N)`. During the run, a merge
     that changes a file under `.github/workflows/` can stop the tag after npm has the version.
2. **Dry run.** `gh workflow run release.yml --ref main -f version=X.Y.Z -f dry_run=true`. Only
   `Release build` runs, and its summary shows the notes and the tarball's sha512.
3. **Release.** `gh workflow run release.yml --ref main -f version=X.Y.Z -f dry_run=false`. Approve
   the `npm-publish` deployment, then the `release` deployment.
4. **Smoke.** `Release smoke` must be green. If it is red, the version is on npm anyway, and tagged
   unless `Release tag` failed too ([below](#when-release-tag-fails-after-the-publish)). Re-run
   `Release smoke` first: the registry may only have been slow. If it is red again, fix it with a new
   patch release. Never unpublish and never retag.

A run that fails after the build is re-run with **Re-run failed jobs**. `Release npm publish` skips a
version npm already has, `Release tag` goes on when the tag is already at the same commit and leaves
an existing GitHub Release alone, and a new run for a tagged version is refused by `Release build`.

## When `Release tag` fails after the publish

The version is then on npm with no GitHub Release, and most often no tag. Merge nothing into `main` until
both exist, or until step 2 sends you to a new patch release. The run keeps its artifact for 7 days, and
the checks below need it.

1. Once the whole run has finished, **Re-run failed jobs**, then approve the `release` deployment: each
   attempt waits for a new approval. That is enough when the cause was temporary.
2. **If it fails again, check before you tag by hand**, in a checkout of `main`:

   ```bash
   RUN=RUN_ID VERSION=X.Y.Z DIR="$(mktemp -d)"
   COMMIT="$(gh run view "$RUN" --json headSha --jq .headSha)"
   git fetch origin main
   git diff --name-only "$COMMIT" origin/main -- .github/workflows
   git ls-remote --tags origin "refs/tags/v$VERSION"
   gh run download "$RUN" -n release -D "$DIR"
   node scripts/check-release.mjs "$VERSION" --tarball "$DIR/pharn-loop-$VERSION.tgz" --commit "$COMMIT"
   ```

   `COMMIT` is the commit the run published from. `git diff` names the workflow files that changed on `main`
   since: with one there, see the likely cause below. `git ls-remote` prints nothing when no tag exists, and
   a line that starts with the tag's SHA when one does. The script passes only when the artifact's sha512 is
   npm's `dist.integrity` and the provenance names `COMMIT`. Then:

   - **The script passes and there is no tag:** go on to step 3.
   - **The script passes and the tag is at `COMMIT`:** only the GitHub Release is missing. Go on to step 3,
     but run only its last command, `gh release create`.
   - **The script fails:** run it once more, since the registry may only have been slow. If `Release smoke` is
     green, look at this machine first: that job runs the same script.
   - **It fails again, and not because of this machine, or the tag is at any other SHA:** create no tag and
     no GitHub Release, by hand or by a re-run. If the sha512 or the provenance does not match, npm serves a
     file this run did not build: find out why first. Then `main` may take merges again: fix it with a new
     patch release. X.Y.Z stays as it is for good, tagged or not. Never unpublish and never retag.
3. **Create the tag, and only the tag**, with the call the job makes. The token `gh` uses must be allowed
   to change workflows (the `workflow` scope, which `gh auth status` shows). Then re-run the job:

   ```bash
   gh api --method POST repos/pharn-dev/pharn-loop/git/refs -f ref="refs/tags/v$VERSION" -f sha="$COMMIT" &&
     gh run rerun "$RUN" --failed
   ```

   If GitHub refuses the tag, nothing is re-run: check the token, then do step 2 again. Once you approve the
   `release` deployment again, the job goes on when the tag is at its commit, and creates the GitHub Release.
   Nobody has tried this re-run after such a failure. If GitHub refuses the Release too, or step 2 found the
   tag at `COMMIT`, create the Release with the job's own command:

   ```bash
   gh release create "v$VERSION" --verify-tag --title "v$VERSION" --notes-file "$DIR/RELEASE_NOTES.md" --latest
   ```

The likely cause of `Resource not accessible by integration (HTTP 403)` here, not proven: a file under
`.github/workflows/` changed on `main` after the release commit. GitHub's documentation of
[Create a release](https://docs.github.com/en/rest/releases/releases#create-a-release) then asks for a token
that may change workflows, which `GITHUB_TOKEN` cannot be; its page for creating a ref, the call that failed,
does not say so. If that is the cause, every re-run without the tag fails the same way.

This is the one exception to creating release tags only through `release.yml`. Tags still never move: no
tag existed, `POST git/refs` refuses one that does, the tag names the commit the job would have used, and
the `release-tags` ruleset, which has no bypass actor, then forbids moving or deleting it. A wrong tag
would stay too, so the checks come first.

v0.4.0 is the one release tagged by hand, on 2026-12-31: `Release tag` failed with that 403 after #182 and
#172 had changed workflow files on `main` during the run. A maintainer created both the tag, at
`9da0b3dbf0850d806045e43b5ef7e95897fdf4a2`, and the GitHub Release, with the notes from the run's artifact.
The run itself was left red.

## Tags

- **Exact versions only.** No moving tag such as `v0` or `v1`.
- **Tags never move and are never deleted.** The workflow step that creates one, and the command for
  [the one exception](#when-release-tag-fails-after-the-publish), use `POST git/refs`, which refuses a
  tag that exists, and the `release-tags` ruleset
  ([`.github/rulesets/release-tags.json`](../.github/rulesets/release-tags.json)) forbids updating,
  force-pushing or deleting any `v*` tag.
- **Creating a tag is not restricted.** Anyone with write access can create a `v*` tag by hand, and
  it is then permanent. Create release tags only through `release.yml`, with
  [one exception](#when-release-tag-fails-after-the-publish). No ruleset can limit creation to the workflow:
  GitHub does not accept GitHub Actions as a bypass actor.
- **Tags are not signed.** They are lightweight tags made through the REST API. The checks are the
  commit SHA the tag points at and the npm provenance, which names that commit.

## Verify a release

1. `node scripts/check-release.mjs X.Y.Z --commit <the tag's commit SHA>` passes. It is what
   `Release smoke` runs, without the tarball.
2. The package page on npmjs.com shows the provenance.
3. The tag is on `main`: `git fetch --tags origin && git merge-base --is-ancestor vX.Y.Z origin/main`.

## Owner steps, done once

- [x] The npm name is reserved (`0.0.0`, a placeholder).
- [x] The environments `npm-publish` and `release`, each with a required reviewer and deployable from
      `main` only.
- [x] Immutable releases, and the `release-tags` ruleset.
- [x] The Trusted Publisher on npmjs.com, set on 2026-12-16 and validated by the 0.1.0 publish:
      owner `pharn-dev`, repository `pharn-loop`, workflow `release.yml`, environment `npm-publish`,
      with `npm publish` allowed. A Trusted Publisher made after 2026-09-03 allows only
      `npm stage publish` unless `npm publish` is ticked, and npm then refuses the workflow's
      `npm publish` with a 403. With no Trusted Publisher at all, npm refuses it with
      `E404 Not Found - PUT https://registry.npmjs.org/pharn-loop`, as the first 0.1.0 attempt did.
- [x] The package's publishing access set to "Require two-factor authentication and disallow bypass
      2fa tokens", on 2026-12-16 after the 0.1.0 release. No npm token can publish a version, and the
      Trusted Publisher still can. This is a setting on npmjs.com that nothing in this repository
      checks.
