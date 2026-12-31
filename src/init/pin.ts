import { BOM } from "../gate/discover.js";
import { escapeControlCharacters } from "../text.js";
import { EXACT, isNewer } from "./semver.js";

// Pins pharn-loop as an exact dev dependency in a Node project's package.json, so every person and every agent of the
// project runs the same version. The text is edited where the version goes, and nowhere else: the file's indent, its
// line breaks, its key order, its final line break and a byte-order mark at its start stay as they are. No lockfile is
// touched and no package manager is run: the user installs.

/** The package that is pinned. */
export const PACKAGE = "pharn-loop";

/**
 * What became of the pin. `kept` leaves the file as it is: with `conflict`, the project is not pinned to this version,
 * and `reason` says what would pin it.
 */
export type PinResult =
  | { action: "pinned"; text: string }
  | { action: "unchanged" }
  | { action: "kept"; conflict: boolean; reason: string }
  | { error: string };

/**
 * `text`, a package.json, with `devDependencies["pharn-loop"]` set to `version`. An exact pin of an older version is
 * replaced; a pin of a newer version, or one that is a range, a tag or a path, is kept unless `force`. A project that
 * has pharn-loop in its `dependencies` is kept as it is, even with `force`: moving it is the project's choice, and it
 * is pinned when `dependencies` holds this version.
 */
export function pinPackage(text: string, version: string, force: boolean): PinResult {
  const mark = text.startsWith(BOM) ? BOM : "";
  const json = text.slice(mark.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { error: "package.json is not JSON" };
  }
  if (!isObject(parsed)) return { error: "package.json is not a JSON object" };
  const dependencies = parsed.dependencies;
  if (isObject(dependencies) && Object.hasOwn(dependencies, PACKAGE)) {
    if (dependencies[PACKAGE] === version) {
      return { action: "kept", conflict: false, reason: `${PACKAGE} ${version} is pinned in dependencies` };
    }
    return {
      action: "kept",
      conflict: true,
      reason: `${PACKAGE} is in dependencies, not pinned to ${version}: pin it there, or move it to devDependencies`,
    };
  }
  const dev = parsed.devDependencies;
  if (dev !== undefined && !isObject(dev)) return { error: "package.json has devDependencies that is not an object" };
  const current = dev !== undefined && Object.hasOwn(dev, PACKAGE) ? dev[PACKAGE] : undefined;
  if (current === version) return { action: "unchanged" };
  if (current !== undefined && !force) {
    const held = `devDependencies holds ${PACKAGE} ${escapeControlCharacters(JSON.stringify(current))}`;
    if (!(typeof current === "string" && EXACT.test(current))) {
      return { action: "kept", conflict: true, reason: `${held}, not an exact version; init --force pins ${version}` };
    }
    // An older pharn-loop's init does not move the project back.
    if (isNewer(current, version)) {
      return { action: "kept", conflict: true, reason: `${held}, newer than this ${version}; init --force pins it` };
    }
  }
  const edited = edit(json, version);
  // The edit is checked against what it means to do: the same JSON with the one value set.
  const expected = { ...parsed, devDependencies: { ...(dev ?? {}), [PACKAGE]: version } };
  if (!sameJson(JSON.parse(edited), expected)) return { error: "package.json could not be edited in place" };
  return { action: "pinned", text: mark + edited };
}

/** The text with the pin set: the value replaced, the key added, or `devDependencies` added. */
function edit(text: string, version: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const top = membersOf(text, skipSpace(text, 0));
  // One level of indent is what stands before a top-level member. A line further in, such as an item of a list that
  // opens on the first line, is indented by more than one level.
  const indent = lineIndent(text, top.members) ?? "  ";
  const devMember = top.members.find((member) => member.key === "devDependencies");
  const value = JSON.stringify(version);
  if (devMember === undefined) {
    const block = `"devDependencies": {${eol}${indent}${indent}"${PACKAGE}": ${value}${eol}${indent}}`;
    return insertMember(text, top, block, top.members.length, { indent, eol, outer: "" });
  }
  const dev = membersOf(text, devMember.valueStart);
  const own = dev.members.find((member) => member.key === PACKAGE);
  if (own !== undefined) return text.slice(0, own.valueStart) + value + text.slice(own.valueEnd);
  const keys = dev.members.map((member) => member.key);
  const sorted = keys.every((key, index) => index === 0 || (keys[index - 1] as string) <= key);
  const at = sorted ? keys.filter((key) => key < PACKAGE).length : keys.length;
  const outer = lineIndent(text, [devMember]) ?? indent;
  const inner = lineIndent(text, dev.members) ?? `${outer}${indent}`;
  return insertMember(text, dev, `"${PACKAGE}": ${value}`, at, { indent: inner, eol, outer });
}

/** The white space before the first of `members` that starts a line of its own, or null when none does. */
function lineIndent(text: string, members: readonly Member[]): string | null {
  for (const { keyStart } of members) {
    const lineStart = text.lastIndexOf("\n", keyStart - 1) + 1;
    const before = text.slice(lineStart, keyStart);
    if (lineStart > 0 && /^[ \t]+$/.test(before)) return before;
  }
  return null;
}

/** A member of a JSON object: its key, and where its key and its value start and end in the text. */
interface Member {
  key: string;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
}

interface ObjectSpan {
  open: number;
  close: number;
  members: Member[];
}

/**
 * Inserts `member` into `object` as its `at`-th member, on a line of its own indented by `indent` and broken by `eol`.
 * `outer` indents the closing brace of an object that was empty.
 */
function insertMember(
  text: string,
  object: ObjectSpan,
  member: string,
  at: number,
  { indent, eol, outer }: { indent: string; eol: string; outer: string },
): string {
  const { members } = object;
  if (members.length === 0) {
    return `${text.slice(0, object.open + 1)}${eol}${indent}${member}${eol}${outer}${text.slice(object.close)}`;
  }
  const next = members[at];
  if (next !== undefined) {
    return `${text.slice(0, next.keyStart)}${member},${eol}${indent}${text.slice(next.keyStart)}`;
  }
  const last = members.at(-1) as Member;
  return `${text.slice(0, last.valueEnd)},${eol}${indent}${member}${text.slice(last.valueEnd)}`;
}

/** The members of the object whose `{` is at `open`. The text is JSON already parsed: no error is looked for. */
function membersOf(text: string, open: number): ObjectSpan {
  const members: Member[] = [];
  let index = skipSpace(text, open + 1);
  while (text[index] !== "}") {
    const keyStart = index;
    const keyEnd = stringEnd(text, index);
    const key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    const valueStart = skipSpace(text, skipSpace(text, keyEnd) + 1);
    const valueEnd = valueEndOf(text, valueStart);
    members.push({ key, keyStart, valueStart, valueEnd });
    index = skipSpace(text, valueEnd);
    if (text[index] === ",") index = skipSpace(text, index + 1);
  }
  return { open, close: index, members };
}

function valueEndOf(text: string, start: number): number {
  const char = text[start];
  if (char === '"') return stringEnd(text, start);
  if (char === "{" || char === "[") {
    let depth = 0;
    let index = start;
    while (index < text.length) {
      const at = text[index];
      if (at === '"') {
        index = stringEnd(text, index);
        continue;
      }
      if (at === "{" || at === "[") depth++;
      if ((at === "}" || at === "]") && --depth === 0) return index + 1;
      index++;
    }
    return index;
  }
  let index = start;
  while (index < text.length && !",}] \t\r\n".includes(text[index] as string)) index++;
  return index;
}

/** The index after the string that opens at `start`. */
function stringEnd(text: string, start: number): number {
  let index = start + 1;
  while (text[index] !== '"') index += text[index] === "\\" ? 2 : 1;
  return index + 1;
}

function skipSpace(text: string, start: number): number {
  let index = start;
  while (" \t\r\n".includes(text[index] ?? "x")) index++;
  return index;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted(value[key])]),
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
