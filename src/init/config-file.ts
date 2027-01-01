import { CONFIG_KEYS } from "../config.js";
import { parseManifest } from "../gate/discover.js";
import { SKELETON_COVERAGE, SKELETON_JUNIT, SKELETON_SETUP } from "./skeleton.js";

// The configuration file init writes once: `.pharn/loop.json`, which is the person's to edit from then on. A value
// only the person knows, such as the coverage report their tests write, is written with the mark FILL_IN in front, and
// `run` refuses a value that still starts with it, so a file nobody filled in never starts a run.

/** The mark on a value a person must fill in. */
export const FILL_IN = "FILL IN: ";

/** The schema's URL, for editors. */
export const SCHEMA_URL = "https://raw.githubusercontent.com/pharn-dev/pharn-loop/main/schema/pharn-loop.v1.json";

const COVERAGE =
  `${FILL_IN}the lcov or Cobertura report your test command writes, relative to the repository root and ` +
  "ignored by git, such as coverage/lcov.info";
const GATE = `${FILL_IN}your test command, which writes the coverage report`;

/**
 * The text of a new configuration file for `agent`. With `gates: "package.json"` it names no gate command: a run takes
 * them from package.json at the commit it starts from, which the agent cannot change. Writing them here as `npm run`
 * would run the work tree's scripts, which the agent can edit.
 */
export function configText({ agent, gates }: { agent: string; gates: "package.json" | "fill-in" }): string {
  const config: Record<string, unknown> = { $schema: SCHEMA_URL, agent };
  if (gates === "fill-in") config.gate = [GATE];
  config.coverage = COVERAGE;
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** The text of the configuration of a new project `init --new` writes, for `agent`: nothing in it is left to fill in. */
export function skeletonConfigText(agent: string): string {
  const config = {
    $schema: SCHEMA_URL,
    agent,
    setup: SKELETON_SETUP,
    coverage: SKELETON_COVERAGE,
    junit: [SKELETON_JUNIT],
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * The keys of a configuration file's text whose value, or an item of it, still starts with FILL_IN, in table order. The
 * text is read as readConfig reads it: one byte order mark at its start is dropped.
 */
export function keysToFill(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = parseManifest(text);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const values = parsed as Record<string, unknown>;
  return CONFIG_KEYS.map(({ key }) => key).filter((key) => {
    if (!Object.hasOwn(values, key)) return false;
    const value = values[key];
    const items = Array.isArray(value) ? value : [value];
    return items.some((item) => typeof item === "string" && item.startsWith(FILL_IN));
  });
}
