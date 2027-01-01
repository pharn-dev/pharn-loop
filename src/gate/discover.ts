import { shellWord } from "./shell.js";

// Gate commands found in a Node project's package.json, for a run started without `--gate`. A convenience for Node
// projects only: any other project names its commands with `--gate`. The scripts are chosen by name from a fixed list,
// and each one's command is its text in the base commit's package.json, with its `pre` and `post` scripts, as npm would
// run them. The gate runs that text, not `npm run <script>`: npm reads the package.json of the work tree, which the
// agent can edit, so a script the run rewrote would judge the run. The project's `node_modules/.bin` goes first on the
// PATH, as npm puts it (DISCOVERED_PATH, which the gate port applies, so the command stays the script's text). What
// else npm adds is not reproduced: the `npm_*` variables are not set, and a script that runs `npm run <other>` itself
// gets the work tree's `<other>`, which a run may not change: a turn that does stops the run for a person (watch.ts).
// package.json is read as npm reads it (parseManifest), here and in watch.ts: a byte order mark at its start is dropped.
// watch.ts still counts a mark added or dropped as a change of the tools' keys, which some tools do not read past it.
// A key written twice in one object is read two ways: JSON.parse, npm and pnpm take its last value, `node --run` its
// first (repeatedKeys finds it). Discovery refuses a file that writes `scripts` or a script it takes twice, and watch.ts
// counts a script or key of the gate's tools written twice as changed.

/** A byte order mark. It is no JSON, and npm, pnpm and `node --run` read a package.json that starts with one. */
export const BOM = "\uFEFF";

/**
 * The value of a package.json text, read as npm reads it: one byte order mark at its start is dropped, and the rest
 * must be JSON. Throws as JSON.parse does when it is not, so a text with two marks is not JSON, for npm either.
 */
export function parseManifest(text: string): unknown {
  return JSON.parse(text.startsWith(BOM) ? text.slice(BOM.length) : text);
}

/**
 * Where a JSON text writes a key twice in one object, each as the first two parts of its path from the top: the key, or
 * the index, at the top, then the one below it; a repeat deeper down is cut to those two, and each path comes once. Keys
 * are compared as JSON.parse reads them, escapes decoded: `"te\u0073t"` repeats `"test"`. `text` must be JSON as
 * parseManifest reads it, a byte order mark at its start allowed. One pass, and a stack with one small frame for each
 * object and array the text holds open, so neither a long nor a deeply nested text makes it slow.
 */
export function repeatedKeys(text: string): (string | number)[][] {
  const found = new Map<string, (string | number)[]>();
  /** An open object or array: the first two parts of its path, its keys (null for an array), the key or index next. */
  const open: { path: (string | number)[]; keys: Set<string> | null; next: string | number }[] = [];
  let isKey = false;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    const frame = open.at(-1);
    if (char === '"') {
      // A string ends at the first quote not escaped; every escape is a backslash and one more character, \u's four
      // hex digits holding neither.
      let end = at + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (isKey && frame?.keys) {
        const key = JSON.parse(text.slice(at, end + 1)) as string;
        if (frame.keys.has(key)) {
          const path = frame.path.length < 2 ? [...frame.path, key] : frame.path;
          found.set(JSON.stringify(path), path);
        } else frame.keys.add(key);
        frame.next = key;
        isKey = false;
      }
      at = end;
    } else if (char === "{" || char === "[") {
      const path = frame === undefined ? [] : frame.path.length < 2 ? [...frame.path, frame.next] : frame.path;
      open.push({ path, keys: char === "{" ? new Set() : null, next: 0 });
      isKey = char === "{";
    } else if (char === "}" || char === "]") {
      open.pop();
      isKey = false;
    } else if (char === "," && frame !== undefined) {
      if (frame.keys === null) frame.next = (frame.next as number) + 1;
      else isKey = true;
    }
  }
  return [...found.values()];
}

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

/** The directories, relative to the worktree, that go first on the PATH of discovered gate commands, as npm does. */
export const DISCOVERED_PATH: readonly string[] = ["node_modules/.bin"];

/** A script taken as a gate command: its name, and the command line that runs its base-commit text. */
export interface DiscoveredGate {
  script: string;
  command: string;
}

/** What a person does about a package.json with no script a run takes. */
const ADD_SCRIPT = "add a test script that writes a coverage report and commit it, or name your test command with gate";

/** The gate commands that the text of a package.json gives, or why it gives none and what to do about it. */
export function discoverGates(manifest: string): { gates: DiscoveredGate[] } | { error: string } {
  let parsed: unknown;
  try {
    parsed = parseManifest(manifest);
  } catch {
    return { error: "it is not JSON: correct it and commit it" };
  }
  const scripts = typeof parsed === "object" && parsed !== null ? (parsed as { scripts?: unknown }).scripts : undefined;
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts))
    return { error: `it has no scripts: ${ADD_SCRIPT}` };
  const table = scripts as Record<string, unknown>;
  const gates: DiscoveredGate[] = [];
  for (const group of DISCOVERED_SCRIPTS) {
    const script = group.find((name) => scriptText(table, name) !== null);
    if (script !== undefined) gates.push({ script, command: commandOf(table, script) });
  }
  if (gates.length === 0)
    return { error: `it has none of the scripts ${DISCOVERED_SCRIPTS.flat().join(", ")}: ${ADD_SCRIPT}` };
  // A text it takes is read one way only: npm and pnpm read the last of a key's values, `node --run` the first.
  const taken = new Set(gates.flatMap(({ script }) => [`pre${script}`, script, `post${script}`]));
  const repeat = repeatedKeys(manifest).find(
    ([top, below]) => top === "scripts" && (below === undefined || (typeof below === "string" && taken.has(below))),
  );
  if (repeat !== undefined) {
    const what = repeat.length === 1 ? '"scripts"' : `the script ${JSON.stringify(repeat[1])}`;
    return {
      error: `it writes ${what} twice: npm and pnpm read the last value, node --run the first; keep one and commit it`,
    };
  }
  return { gates };
}

/** The text of script `name`, or null when the file has no such script or it is not a command. */
function scriptText(scripts: Record<string, unknown>, name: string): string | null {
  // Object.hasOwn: a script named like a member of Object.prototype is there only when the file has it.
  if (!Object.hasOwn(scripts, name)) return null;
  const text = scripts[name];
  return typeof text === "string" && text.trim() !== "" ? text : null;
}

/** Script `name` with its `pre` and `post` scripts, each run by its own sh, stopping at the first that fails. */
function commandOf(scripts: Record<string, unknown>, name: string): string {
  const parts = [`pre${name}`, name, `post${name}`]
    .map((part) => scriptText(scripts, part))
    .filter((text): text is string => text !== null);
  if (parts.length === 1) return parts[0] as string;
  return parts.map((text) => `sh -c ${shellWord(text)}`).join(" && ");
}
