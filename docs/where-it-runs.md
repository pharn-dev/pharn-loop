# Where a run executes

```bash
npx pharn-loop host accept    # runs of this repository may execute on this machine
npx pharn-loop host status    # is that accepted?
npx pharn-loop host revoke    # take it back
```

On your machine, a run executes as your user. The agent and your checks can reach your files, your network
and your credentials. `run` starts there only after you accepted it, once for the repository with
`host accept` or for one run with `--accept-host-execution`. Without either, it makes nothing and exits
with 1.

A container that holds none of your credentials is a safer place. So is a CI job.

## What the gate does not see

The gate reads the diff. Nothing watches what the agent's code does outside Git:

- **Files elsewhere.** Your home directory, your shell profile, another checkout.
- **The network.** What it downloads, uploads or calls.
- **Secrets.** An SSH key, a token in your environment or the agent's own key can be read and sent out.

## The three places

`run`, `status` and the summary print where a run executes, as `where:`, and whether someone is there to
answer it, as `unattended:`.

| `where`  | When                                                                       | Needs your yes |
| -------- | -------------------------------------------------------------------------- | -------------- |
| `ci`     | A job on a GitHub-hosted runner                                            | No             |
| `local`  | Everywhere else, a self-hosted runner and a container you start included   | Yes            |
| `hosted` | Planned. A runner Pharn hosts. It does not exist yet.                      |                |

It reads this from `GITHUB_ACTIONS=true` and `RUNNER_ENVIRONMENT=github-hosted`, as GitHub sets them in
every job. It does not read `CI`.

This is not a sandbox, and it binds an honest operator only. Whoever starts `run` can set those variables,
and so can files of a repository you do not trust, such as the `env` of an agent's project settings.

## What an acceptance covers

- Every later run of the repository, whatever its commits, checks and agent are by then.
- Its worktrees too. Another clone, a copy or the repository at a new path asks again.
- Nothing in the repository can give it: there is no key for it in the configuration file, and the skill
  that `init` installs asks you.

The record is in `~/.local/state/pharn-loop/host-execution/`. [Limits](./LIMITS.md#where-a-run-executes)
says what it cannot rule out.
