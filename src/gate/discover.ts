// Gate commands found in a Node project's package.json, for a run started without `--gate`. A convenience for Node
// projects only: any other project names its commands with `--gate`. The scripts are taken from the base commit's
// package.json, and only by name from a fixed list, so no text of the file reaches a command line but the name of a
// script it has. Each runs as `npm run <script>`.

/**
 * The scripts a run takes as gate commands, in this order, each when package.json has it. In a group the first one
 * present is taken: `test:coverage` over `test`, because the check reads the coverage report the tests write.
 */
export const DISCOVERED_SCRIPTS: readonly (readonly string[])[] = [
  ["test:coverage", "test"],
  ["lint"],
  ["typecheck"],
  ["format:check"],
];

/** The gate commands that the text of a package.json gives, or why it gives none. */
export function discoverGates(manifest: string): { gates: string[] } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    return { error: "it is not JSON" };
  }
  const scripts = typeof parsed === "object" && parsed !== null ? (parsed as { scripts?: unknown }).scripts : undefined;
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return { error: "it has no scripts" };
  const gates: string[] = [];
  for (const group of DISCOVERED_SCRIPTS) {
    // Object.hasOwn: a script named like a member of Object.prototype is there only when the file has it.
    const name = group.find((script) => Object.hasOwn(scripts, script));
    if (name !== undefined) gates.push(`npm run ${name}`);
  }
  if (gates.length === 0) return { error: `it has none of the scripts ${DISCOVERED_SCRIPTS.flat().join(", ")}` };
  return { gates };
}
