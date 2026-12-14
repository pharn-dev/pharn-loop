// Pins pharn-loop as an exact dev dependency in a Node project's package.json, so every person and every agent of the
// project runs the same version. The text is edited where the version goes, and nowhere else: the file's indent, its
// key order and its final line break stay as they are. No lockfile is touched and no package manager is run: the user
// installs.

/** The package that is pinned. */
export const PACKAGE = "pharn-loop";

/** An exact version, as `npm install --save-exact` writes it: no range, no tag, no path. */
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export type PinResult =
  | { action: "pinned"; text: string }
  | { action: "unchanged" }
  | { action: "kept"; reason: string }
  | { error: string };

/**
 * `text`, a package.json, with `devDependencies["pharn-loop"]` set to `version`. A pin that is already exact is
 * replaced; one that is a range, a tag or a path is kept unless `force`. A project that has pharn-loop in its
 * `dependencies` is kept as it is: moving it is the project's choice.
 */
export function pinPackage(text: string, version: string, force: boolean): PinResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: "package.json is not JSON" };
  }
  if (!isObject(parsed)) return { error: "package.json is not a JSON object" };
  const dependencies = parsed.dependencies;
  if (isObject(dependencies) && Object.hasOwn(dependencies, PACKAGE)) {
    return { action: "kept", reason: `${PACKAGE} is in dependencies: move it to devDependencies to pin it there` };
  }
  const dev = parsed.devDependencies;
  if (dev !== undefined && !isObject(dev)) return { error: "package.json has devDependencies that is not an object" };
  const current = dev !== undefined && Object.hasOwn(dev, PACKAGE) ? dev[PACKAGE] : undefined;
  if (current === version) return { action: "unchanged" };
  if (current !== undefined && !(typeof current === "string" && EXACT.test(current)) && !force) {
    return {
      action: "kept",
      reason: `devDependencies holds ${PACKAGE} ${JSON.stringify(current)}, not an exact version; init --force pins ${version}`,
    };
  }
  const edited = edit(text, version);
  // The edit is checked against what it means to do: the same JSON with the one value set.
  const expected = { ...parsed, devDependencies: { ...(dev ?? {}), [PACKAGE]: version } };
  if (!sameJson(JSON.parse(edited), expected)) return { error: "package.json could not be edited in place" };
  return { action: "pinned", text: edited };
}

/** The text with the pin set: the value replaced, the key added, or `devDependencies` added. */
function edit(text: string, version: string): string {
  const indent = indentOf(text);
  const top = membersOf(text, skipSpace(text, 0));
  const devMember = top.members.find((member) => member.key === "devDependencies");
  const value = JSON.stringify(version);
  if (devMember === undefined) {
    const block = `"devDependencies": {\n${indent}${indent}"${PACKAGE}": ${value}\n${indent}}`;
    return insertMember(text, top, block, indent, top.members.length);
  }
  const dev = membersOf(text, devMember.valueStart);
  const own = dev.members.find((member) => member.key === PACKAGE);
  if (own !== undefined) return text.slice(0, own.valueStart) + value + text.slice(own.valueEnd);
  const keys = dev.members.map((member) => member.key);
  const sorted = keys.every((key, index) => index === 0 || (keys[index - 1] as string) <= key);
  const at = sorted ? keys.filter((key) => key < PACKAGE).length : keys.length;
  return insertMember(text, dev, `"${PACKAGE}": ${value}`, `${indent}${indent}`, at, indent);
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
 * Inserts `member` into `object` as its `at`-th member, on a line of its own indented by `indent`. `outer` indents the
 * closing brace of an object that was empty.
 */
function insertMember(
  text: string,
  object: ObjectSpan,
  member: string,
  indent: string,
  at: number,
  outer = "",
): string {
  const { members } = object;
  if (members.length === 0) {
    return `${text.slice(0, object.open + 1)}\n${indent}${member}\n${outer}${text.slice(object.close)}`;
  }
  const next = members[at];
  if (next !== undefined) {
    return `${text.slice(0, next.keyStart)}${member},\n${indent}${text.slice(next.keyStart)}`;
  }
  const last = members.at(-1) as Member;
  return `${text.slice(0, last.valueEnd)},\n${indent}${member}${text.slice(last.valueEnd)}`;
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

/** The indent of one level: the leading white space of the file's first indented line, two spaces when it has none. */
function indentOf(text: string): string {
  const line = /\n([ \t]+)\S/.exec(text);
  return line?.[1] ?? "  ";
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
