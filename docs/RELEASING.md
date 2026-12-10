# pharn-loop: Releasing

> **Status:** no release exists and the release workflow is not built. This is the process the
> first release will follow.

## What a release is

- An exact git tag `vX.Y.Z` on `main` and its GitHub Release. Tags never move.
- The npm package `pharn-loop` at the same version. Users run it with `npx pharn-loop`. Nothing is
  installed into their repository.
- Before 1.0, a breaking change bumps the minor version ([`CHANGELOG.md`](../CHANGELOG.md)).

## How it is published

- From GitHub Actions only, with npm Trusted Publishing and provenance. No npm token is stored.
- Two jobs. The first has no `id-token` permission: it installs, builds, tests and packs. The
  second has `id-token: write`, runs in a protected environment with a required reviewer, installs
  nothing and publishes the packed file.
- The gate tool is a pinned dependency of the package, so a user installs one thing.

## Before a release

1. `main` is green on every required check.
2. **Unreleased** in the changelog becomes the new version, and a new empty **Unreleased** section
   is added above it.
3. A maintainer decides the version and approves the publishing job.

## After a release

`npx pharn-loop@X.Y.Z --version` from an empty directory prints the version, and npm shows the
provenance of the package.

## Owner steps, done once

- Reserve the npm name.
- Add this repository and its release workflow as the package's trusted publisher.
- Protect release tags with the ruleset in `.github/rulesets/release-tags.json`.
