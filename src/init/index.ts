import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { CONFIG_PATH, readConfig } from "../config.js";
import { discoverGates } from "../gate/discover.js";
import { shown } from "../text.js";
import { configText, keysToFill, skeletonConfigText } from "./config-file.js";
import { PACKAGE, pinPackage } from "./pin.js";
import { isNewer } from "./semver.js";
import { IGNORE_FILE, type SkeletonVersions, skeletonOf, withIgnored } from "./skeleton.js";
import { AGENT_SKILLS, fileState, launcherFor, withLf, writtenBy } from "./skill.js";

// `pharn-loop init`: what it writes, decided from the files as they are (planInit, pure), then written (applyInit),
// or compared (checkInit). `init --new` also writes a new Node project (skeleton.ts), where there is no code. It reads and
// writes only inside the repository, refuses a path that goes through a symbolic link, and starts no process: no git, no
// package manager, no agent, no network.

/** The package manifest of a Node project, at the repository root. */
export const MANIFEST = "package.json";

/**
 * Every path init writes for `agents`, relative to the repository root: the configuration, the manifest of a Node
 * project, and each agent's files. The one list of them, for `init --check` and for the protected paths (PL5.4).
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
 * The agents whose skill is installed under `root`, reached through no symbolic link. A skill found through one, such
 * as `.claude/skills` linked to `.agents/skills`, is another agent's, and init writes no file through a link.
 */
export function installedAgents(root: string): string[] {
  return Object.keys(AGENT_SKILLS).filter((agent) => {
    const path = AGENT_SKILLS[agent]?.skillPath;
    return path !== undefined && unsafePath(root, [path]) === null && existsSync(join(root, path));
  });
}

/**
 * What init does with one file. `kept` leaves a file as it is. With `conflict`, the setup is not what this version
 * writes, which makes init exit 1: `note` says what would settle it, `--force` or a change that is the person's.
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
  /** True when there is a file at a path relative to the repository root. Its text is not read. */
  exists: (path: string) => boolean;
  /**
   * Set for a new project (`init --new`): the versions of its test tools. The caller has found no code in the repository
   * (`codeIn`), so none of the files it writes is there but a `.gitignore`.
   */
  skeleton?: SkeletonVersions;
}

export interface InitPlan {
  actions: Action[];
  /** The scripts of package.json a run takes as its gate commands, when the configuration names none. */
  scripts: string[];
  /** The configuration's keys still marked to fill in, once the plan is applied. */
  fillIn: string[];
}

/** What init would do with each file, or why it cannot go on. Writes nothing. */
export function planInit(request: InitRequest): InitPlan | { error: string } {
  const { agents, force, version, read } = request;
  if (request.skeleton !== undefined) return planNew(request, request.skeleton);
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
    else actions.push({ path: MANIFEST, action: "kept", conflict: pin.conflict, note: pin.reason });
  }

  const skills = planSkills(request, node);
  if ("error" in skills) return skills;
  actions.push(...skills);
  return {
    actions,
    scripts: existing === null ? scripts : [],
    fillIn: keysToFill(existing ?? config),
  };
}

/** What init does with the files of each agent's skill, in a Node project or not. */
function planSkills(
  { agents, force, version, read, exists }: InitRequest,
  node: boolean,
): Action[] | { error: string } {
  const actions: Action[] = [];
  const launcher = launcherFor(node, version);
  for (const agent of agents) {
    const skill = AGENT_SKILLS[agent];
    if (skill === undefined) return { error: `no skill for the agent ${shown(agent)}` };
    // A file that gives the agent the skill's name already: the skill, once installed, is started in its place.
    const shadowed = skill.shadows.find((path) => exists(path));
    for (const file of skill.files(launcher, version)) {
      const kept = (note: string) => actions.push({ path: file.path, action: "kept", conflict: true, note });
      const found = read(file.path);
      // A checkout can turn the line breaks into CRLF: that is no change by hand, and no reason to write the file.
      const current = found === null ? null : withLf(found);
      if (current === null) {
        if (shadowed !== undefined && !force) {
          kept(
            `${shadowed} is ${skill.invoke} already, and the skill would be started in its place; init --force installs it`,
          );
        } else actions.push({ path: file.path, action: "write", text: file.text });
      } else if (current === file.text) actions.push({ path: file.path, action: "unchanged" });
      else if (fileState(current) === "pristine") {
        // An older pharn-loop's init does not move a newer one's file back.
        const writer = writtenBy(current);
        if (writer !== null && isNewer(writer, version) && !force) {
          kept(`written by pharn-loop ${writer}, newer than this ${version}; init --force replaces it`);
        } else actions.push({ path: file.path, action: "update", text: file.text });
      } else if (force) actions.push({ path: file.path, action: "replace", text: file.text });
      else kept("changed by hand; init --force replaces it");
    }
  }
  return actions;
}

/**
 * True when `init --new` may write its configuration in place of `existing`, the text of the one that is there, or null for
 * none: when it is as init wrote it, for any agent, with nothing filled in. As for a skill, a checkout that turned the line
 * breaks into CRLF is no change by hand.
 */
export function replacesConfig(existing: string | null): boolean {
  if (existing === null) return true;
  const untouched = Object.keys(AGENT_SKILLS).map((agent) => configText({ agent, gates: "fill-in" }));
  return untouched.includes(withLf(existing));
}

/**
 * What `init --new` writes: a Node project whose test command passes, pinned to this version, with its configuration and
 * the skills. A configuration that is there is replaced only when it is as init wrote it, nothing filled in: a person who
 * ran init first can then go on with --new.
 */
function planNew(request: InitRequest, versions: SkeletonVersions): InitPlan | { error: string } {
  const { agents, version, read } = request;
  const { manifest, files } = skeletonOf(versions);
  const pin = pinPackage(manifest, version, false);
  if ("error" in pin || pin.action !== "pinned") return { error: `${MANIFEST} of the new project could not be pinned` };
  const actions: Action[] = [{ path: MANIFEST, action: "write", text: pin.text }];

  const ignored = read(IGNORE_FILE);
  const ignores = withIgnored(ignored);
  if (ignores === ignored) actions.push({ path: IGNORE_FILE, action: "unchanged" });
  else actions.push({ path: IGNORE_FILE, action: ignored === null ? "write" : "update", text: ignores });
  for (const [path, text] of Object.entries(files)) actions.push({ path, action: "write", text });

  const existing = read(CONFIG_PATH);
  if (!replacesConfig(existing)) {
    return {
      error: `${CONFIG_PATH} is yours to edit and init never replaces it: move it away, or run init without --new`,
    };
  }
  const text = skeletonConfigText(agents[0] ?? "");
  actions.push({ path: CONFIG_PATH, action: existing === null ? "write" : "replace", text });

  const skills = planSkills(request, true);
  if ("error" in skills) return skills;
  actions.push(...skills);
  const found = discoverGates(manifest);
  return { actions, scripts: "gates" in found ? found.gates.map((gate) => gate.script) : [], fillIn: [] };
}

/**
 * How the installed files differ from what this version writes, one line each; none when they do not. The
 * configuration may hold anything valid, but no value still marked to fill in.
 */
export function checkInit(request: Omit<InitRequest, "force" | "skeleton">): string[] {
  const plan = planInit({ ...request, force: false });
  if ("error" in plan) return [plan.error];
  const lines: string[] = [];
  for (const action of plan.actions) {
    if (action.path === CONFIG_PATH) continue;
    if (action.action === "write") lines.push(`missing ${action.path}`);
    else if (action.action === "update") lines.push(`out of date ${action.path}`);
    else if (action.action === "pinned") lines.push(`not pinned ${PACKAGE} ${request.version} in ${action.path}`);
    else if (action.action === "kept" && action.conflict) lines.push(`differs ${action.path}: ${action.note}`);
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
 * lead outside the repository, one that is not inside it, or one with a file where a directory has to be, or a
 * directory where the file goes. All of them are found before any file is written.
 */
export function unsafePath(root: string, paths: readonly string[]): string | null {
  const real = realpathSync(root);
  for (const path of paths) {
    const target = join(real, path);
    const inside = relative(real, target);
    if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`))
      return `${path} is not inside the repository`;
    let at = real;
    const parts = inside.split(sep);
    for (const [index, part] of parts.entries()) {
      at = join(at, part);
      let found: { link: boolean; directory: boolean };
      try {
        const stats = lstatSync(at);
        found = { link: stats.isSymbolicLink(), directory: stats.isDirectory() };
      } catch {
        // Nothing there yet: init makes it, inside the repository.
        break;
      }
      const here = relative(real, at);
      if (found.link) return `${here} is a symbolic link: init writes no file through one`;
      const last = index === parts.length - 1;
      if (!last && !found.directory) return `${here} is not a directory: init cannot write ${path}`;
      if (last && found.directory) return `${here} is a directory: init writes a file there`;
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
    // Created here or not at all: `wx` fails on anything at that path, a symbolic link included, so no file is written
    // through one. A temporary file that was there already is someone else's, and it is left as it is.
    const descriptor = openSync(temporary, "wx");
    try {
      try {
        writeFileSync(descriptor, action.text);
      } finally {
        closeSync(descriptor);
      }
      renameSync(temporary, target);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }
}
