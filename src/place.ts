import type { Place } from "./driver/state.js";

// Where a run executes, decided once, at entry, before the run is made: `local`, `ci` or `hosted` (PLACES in
// src/driver/state.ts), and whether it is unattended. The gate reads the diff. It does not see what the agent's code
// and the gate commands do outside git: files written elsewhere, the network, the credentials they can read. A run
// whose place is not `ci` or `hosted` executes on a host, a machine a person uses, with that person's files, network and
// credentials, so `run` refuses it unless that person accepted it: for one run with --accept-host-execution, or once for
// the repository with `pharn-loop host accept` (src/host-acceptance.ts, which reads what it recorded).
//
// What the check trusts: two variables of the environment the driver was started with, as GitHub documents them for a
// job (https://docs.github.com/en/actions/reference/workflows-and-actions/variables, read on 2026-12-16):
// GITHUB_ACTIONS, "always set to true when GitHub Actions is running the workflow", and RUNNER_ENVIRONMENT,
// `github-hosted` on a runner GitHub provides, a virtual machine it gives one job and then discards, and `self-hosted`
// on one the repository's owner runs. Only both together make a run `ci`. A self-hosted runner is a machine someone
// keeps, maybe a developer's, so a run there is `local`.
//
// What it does not trust, and never reads: `CI`, which people and tools set on a host for other reasons (`CI=true npm
// test`); the configuration file and every other file of the repository, at the base commit or in the work tree; the
// run's agent, which starts after the place is fixed, cannot change the driver's environment, and whose turns never
// read it again: `resume` and `answer` go on with the place the run's state recorded. `hosted` is never read from the
// environment: only the hosted entry (CORE-810) will set it, and it does not exist yet, so no run is `hosted` today.
//
// What it cannot rule out: the variables come from whoever started the driver, and from what they let set them, such
// as a shell profile, direnv, or the `env` of an agent's project settings when a skill starts the run from inside that
// agent. Those can be files of the repository, so a repository you do not trust can make your host read as `ci`. Such
// a repository can run code on your host anyway: its own gate commands run at entry. The check binds the person who
// starts a run honestly; it is no control against a hostile one, nor against a hostile repository (docs/LIMITS.md).

/** The variable GitHub Actions sets to `true` in every job. */
export const ACTIONS_VARIABLE = "GITHUB_ACTIONS";

/** The variable GitHub Actions sets to `github-hosted` on a runner it provides, `self-hosted` on any other. */
export const RUNNER_VARIABLE = "RUNNER_ENVIRONMENT";

/** Where a run executes and whether it is unattended, as entry fixes them. */
export interface Placement {
  where: Place;
  unattended: boolean;
}

/**
 * Where a run started with `env` executes: `ci` on a GitHub-hosted runner, `local` everywhere else. A run in a CI job
 * has nobody to answer it, so it is unattended; a run on a host is answered by the person who started it.
 */
export function placementOf(env: NodeJS.ProcessEnv): Placement {
  const ci = env[ACTIONS_VARIABLE] === "true" && env[RUNNER_VARIABLE] === "github-hosted";
  return ci ? { where: "ci", unattended: true } : { where: "local", unattended: false };
}

/**
 * Who accepted that a run executes on this host: the flag, for this run; a recorded acceptance, for the repository,
 * given at `at`; or nobody, with why a recorded one does not count, null when there is none, or why none can be recorded.
 */
export type HostAcceptance =
  | { kind: "flag" }
  | { kind: "recorded"; at: string }
  | { kind: "none"; why: string | null }
  | { kind: "impossible"; why: string };

/**
 * Why `run` refuses to start a run on this host, or null when it starts: it is in a CI job, or a person accepted. An
 * agent may be the one that reads it, in the log of the run the skill started, so it says whose yes it takes. It names
 * `host accept` unless what was read says that it cannot record one.
 */
export function hostRefusal(placement: Placement, acceptance: HostAcceptance): string | null {
  if (placement.where !== "local" || acceptance.kind === "flag" || acceptance.kind === "recorded") return null;
  const possible = acceptance.kind === "none";
  const why = !possible
    ? `no acceptance can be recorded for this repository here: ${acceptance.why}`
    : acceptance.why === null
      ? "nobody has accepted that for this repository"
      : `a recorded acceptance does not count: ${acceptance.why}`;
  return [
    `the run would execute on this host, and ${why}.`,
    "The agent's code and the gate commands would run as your user, with your files, your network and your " +
      "credentials. The gate sees none of that.",
    ...(possible
      ? [
          "To accept it for this repository, once: pharn-loop host accept (pharn-loop host revoke takes it back)",
          "To accept it for this run only: add --accept-host-execution",
        ]
      : ["To accept it for this run: add --accept-host-execution"]),
    `A job on a GitHub-hosted runner needs neither (${ACTIONS_VARIABLE}=true and ${RUNNER_VARIABLE}=github-hosted).`,
    "Only the person whose account this is accepts: an agent that reads this asks its user first, and accepts only " +
      "after their yes.",
  ].join("\n");
}

/**
 * The lines of `run`, `status` and a run's summary that say where the run executes, for a host which of the two ways to
 * accept it started the run, and whether it is unattended.
 */
export function placeLines(state: {
  where: Place;
  unattended: boolean;
  hostAccepted: boolean;
  hostAcceptedAt?: string;
}): string {
  const accepted =
    state.hostAcceptedAt === undefined
      ? "with --accept-host-execution"
      : `for this repository on ${state.hostAcceptedAt}`;
  const where =
    state.where === "local" && state.hostAccepted ? `local (host execution accepted ${accepted})` : state.where;
  return `where: ${where}\nunattended: ${state.unattended ? "yes" : "no"}\n`;
}
