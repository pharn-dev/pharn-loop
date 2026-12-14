import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { CONFIG_PATH, readConfig } from "../config.js";
import { discoverGates } from "../gate/discover.js";
import { shown } from "../text.js";
import { configText, keysToFill } from "./config-file.js";
import { PACKAGE, pinPackage } from "./pin.js";
import { AGENT_SKILLS, fileState, launcherFor } from "./skill.js";

// `pharn-loop init`: what it writes, decided from the files as they are (planInit, pure), then written (applyInit),
// or compared (checkInit). It reads and writes only inside the repository, refuses a path that goes through a symbolic
// link, and starts no process: no git, no package manager, no agent, no network.

/** The package manifest of a Node project, at the repository root. */
export const MANIFEST = "package.json";

/**
 * Every path init writes for `agents`, relative to the repository root: the configuration, the manifest of a Node
 * project, and each agent's files. The one list of them, for `init --check` and for the protected paths (PL13.4).
 */
export function installedPaths(agents: readonly string[], node: boolean): string[] {
  const paths = [CONFIG_PATH, ...(node ? [MANIFEST] : [])];
  for (const agent of agents) {
    const skill = AGENT_SKILLS[agent];
    if (skill !== undefined) paths.push(...skill.files("", "").map((file) => file.path));
  }
  return paths;
}

/**
 * What init does with one file. `kept` leaves a file as it is: `conflict` when it differs from what init would write
 * and `--force` would replace it, which makes init exit 1.
 */
export type Action =
  | { path: string; action: "write" | "update" | "replace" | "pinned"; text: string }
  | { path: string; action: "unchanged" }
  | { path: string; action: "kept"; conflict: boolean; note: string };

export interface InitRequest {
  agents: readonly string[];
  force: boolean;
  version: string;
  /** The text of a file at a path relative to the repository root, or null when there is none. */
  read: (path: string) => string | null;
}

export interface InitPlan {
  actions: Action[];
  /** The scripts of package.json a run takes as its gate commands, when the configuration names none. */
  scripts: string[];
  /** The configuration's keys still marked to fill in, once the plan is applied. */
  fillIn: string[];
}

/** What init would do with each file, or why it cannot go on. Writes nothing. */
export function planInit({ agents, force, version, read }: InitRequest): InitPlan | { error: string } {
  const manifest = read(MANIFEST);
  const node = manifest !== null;
  const actions: Action[] = [];

  const found = manifest === null ? null : discoverGates(manifest);
  const scripts = found !== null && "gates" in found ? found.gates.map((gate) => gate.script) : [];
  const config = configText({ agent: agents[0] ?? "", gates: scripts.length > 0 ? "package.json" : "fill-in" });
  const existing = read(CONFIG_PATH);
  if (existing === null) actions.push({ path: CONFIG_PATH, action: "write", text: config });
  else if (existing === config) actions.push({ path: CONFIG_PATH, action: "unchanged" });
  else
    actions.push({ path: CONFIG_PATH, action: "kept", conflict: false, note: "yours to edit: init never replaces it" });

  if (manifest !== null) {
    const pin = pinPackage(manifest, version, force);
    if ("error" in pin) return { error: pin.error };
    if (pin.action === "pinned") actions.push({ path: MANIFEST, action: "pinned", text: pin.text });
    else if (pin.action === "unchanged") actions.push({ path: MANIFEST, action: "unchanged" });
    else actions.push({ path: MANIFEST, action: "kept", conflict: true, note: pin.reason });
  }

  const launcher = launcherFor(node, version);
  for (const agent of agents) {
    const skill = AGENT_SKILLS[agent];
    if (skill === undefined) return { error: `no skill for the agent ${shown(agent)}` };
    for (const file of skill.files(launcher, version)) {
      const current = read(file.path);
      if (current === null) actions.push({ path: file.path, action: "write", text: file.text });
      else if (current === file.text) actions.push({ path: file.path, action: "unchanged" });
      else if (fileState(current) === "pristine") actions.push({ path: file.path, action: "update", text: file.text });
      else if (force) actions.push({ path: file.path, action: "replace", text: file.text });
      else {
        actions.push({
          path: file.path,
          action: "kept",
          conflict: true,
          note: "changed by hand; init --force replaces it",
        });
      }
    }
  }
  return {
    actions,
    scripts: existing === null ? scripts : [],
    fillIn: keysToFill(existing ?? config),
  };
}

/**
 * How the installed files differ from what this version writes, one line each; none when they do not. The
 * configuration may hold anything valid, but no value still marked to fill in.
 */
export function checkInit(request: Omit<InitRequest, "force">): string[] {
  const plan = planInit({ ...request, force: false });
  if ("error" in plan) return [plan.error];
  const lines: string[] = [];
  for (const action of plan.actions) {
    if (action.path === CONFIG_PATH) continue;
    if (action.action === "write") lines.push(`missing ${action.path}`);
    else if (action.action === "update") lines.push(`out of date ${action.path}`);
    else if (action.action === "pinned") lines.push(`not pinned ${PACKAGE} ${request.version} in ${action.path}`);
    else if (action.action === "kept") lines.push(`differs ${action.path}: ${action.note}`);
  }
  const config = request.read(CONFIG_PATH);
  if (config === null) {
    lines.push(`missing ${CONFIG_PATH}`);
  } else {
    const read = readConfig(config);
    if ("errors" in read) lines.push(...read.errors.map((error) => `${CONFIG_PATH}: ${error}`));
    const fill = keysToFill(config);
    if (fill.length > 0) lines.push(`fill in: ${fill.join(" and ")} in ${CONFIG_PATH}`);
  }
  return lines;
}

/**
 * Why init cannot write `paths` under `root`, or null when it can: a path that goes through a symbolic link, which can
 * lead outside the repository, or one that is not inside it.
 */
export function unsafePath(root: string, paths: readonly string[]): string | null {
  const real = realpathSync(root);
  for (const path of paths) {
    const target = join(real, path);
    const inside = relative(real, target);
    if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`))
      return `${path} is not inside the repository`;
    let at = real;
    for (const part of inside.split(sep)) {
      at = join(at, part);
      let isLink: boolean;
      try {
        isLink = lstatSync(at).isSymbolicLink();
      } catch {
        // Nothing there yet: init makes it, inside the repository.
        break;
      }
      if (isLink) return `${relative(real, at)} is a symbolic link: init writes no file through one`;
    }
  }
  return null;
}

/** The text of the file at `path` under `root`, or null when there is none. Read after `unsafePath` passed. */
export function readUnder(root: string, path: string): string | null {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Writes each file the plan writes, under `root`. Each one is written to a temporary file next to it, then renamed
 * over it, so a failure leaves no half-written file. A file the plan leaves as it is is not touched.
 */
export function applyInit(root: string, actions: readonly Action[]): void {
  for (const action of actions) {
    if (action.action === "unchanged" || action.action === "kept") continue;
    const target = join(root, action.path);
    mkdirSync(dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, action.text);
      renameSync(temporary, target);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
