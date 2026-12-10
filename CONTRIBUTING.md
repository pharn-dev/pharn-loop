# Contributing to pharn-loop

Thanks for your interest in pharn-loop. [`AGENTS.md`](./AGENTS.md) holds the layout and the rules
every change follows; read it before your first PR.

## Getting set up

Node 24 (`.nvmrc`). There is nothing to install yet.

## What CI checks

| Check                                  | What it runs                                           |
| -------------------------------------- | ------------------------------------------------------ |
| `Action pins`                          | `node scripts/check-action-pins.mjs`                   |
| `gitleaks`                             | Secret scan of the full git history                    |
| `Socket Security: Project Report`      | Socket Security GitHub App                             |
| `Socket Security: Pull Request Alerts` | Socket Security GitHub App                             |

## Commits and pull requests

- Conventional Commits. PRs are squash-merged, so the PR title becomes the commit message on `main`.
- Commits on `main` are signed and history is linear.
- Add a line under **Unreleased** in [`CHANGELOG.md`](./CHANGELOG.md) for any user-visible change.
- Keep PRs focused; one logical change per PR.

## Conduct and security

- This project follows the [Code of Conduct](./CODE_OF_CONDUCT.md).
- Found a vulnerability? **Do not open a public issue or PR.** Follow [`SECURITY.md`](./SECURITY.md).

By contributing, you agree your contributions are licensed under the repository's
[Apache 2.0 license](./LICENSE).
