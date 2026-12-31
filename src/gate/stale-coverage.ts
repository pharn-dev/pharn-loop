import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { byteText, lstatIfPresent, pathBytes, pathText } from "../git.js";
import { foldedPath } from "../letter-case.js";
import { nulFields, readGit } from "./git-read.js";

// Whether the coverage report was written for the run's change, read before pharn-guard starts. pharn-guard counts an
// added line only when the report holds a record for it, and passes over a changed file the report does not name: a
// report copied from the base commit leaves out every line the run added past the base's lines, and so passes a
// threshold with nothing measured. pharn-guard 0.19.0 has no rule of its own for this: it reports COVERAGE_PATHS_UNMATCHED
// only when the report names no tracked file at all.
//
// The rule cannot ask for a record on each added line. A coverage tool records the first line of each statement, not
// the lines of an import, a function's header, a closing brace or the middle of a long expression, so a report written
// afresh has no record for many added lines of code. Which line a tool records is the tool's to say, as it is for
// pharn-guard. What the rule uses instead is the report of the base round: the one the base commit's own commands wrote
// at entry, which the check port keeps in the run's directory. A report copied from the base commit holds, for each file,
// exactly the records the base round wrote, whatever is written around them; one written for the change does not, once
// the change adds or moves a line the tool records. So a changed source file is reported when:
// - the run added it, in a directory the base report measures, with a line of code in it, and the report holds the base
//   round's records and nothing else: a copy of the base report never names a new file;
// - the run modified it, the base report records it, the report holds the same records for it as the base report (for a
//   renamed file, under its new path or its old one, which only a copy still names), and the change moved a line the
//   base report records to a line it does not record or records with other hits, or added a line of code after the last
//   line it kept, on a line the base report does not record: a report written afresh records a moved line at its new
//   number, with its hits, and an added statement on a line of its own. A recorded line moved onto one the base report
//   records with the same hits, as when two statements that run as often trade places, or a line edited in place,
//   leaves a report written afresh with the base report's records.
// Another rule is for a report written afresh (CORE-1605). Where the file system does not tell letter case apart, as
// macOS's does not by default, code that loads `impl.js` as `./Impl.js` runs it, and the report names it as the code does:
// a path the commit does not hold, which pharn-guard passes over with every line it records. So a file of HEAD is
// reported when the report names it in another letter case or Unicode form than HEAD does, and the run changed it or the
// base report does not name it so (misnamedFiles). The file system says whether the two names are one file: a file git
// does not hold beside HEAD's, as on Linux, is another.
// A line of code is any line but a blank one, a comment (a first line `#!` included), a type-only declaration, an import
// or export of other modules, and closing brackets: lines no coverage tool records. A test file, by pharn-guard's names for one, is not a source file.
// What is not lcov, or a run whose base report is gone, is not checked. Every run that passed entry kept one (a run
// started by an older pharn-loop is not resumed), so only something that removed it, such as code the run changed,
// leaves none: that code can as well write the report itself, which no rule here catches. A changed path that is a
// submodule (a gitlink) is a commit, not a file: it is left out by its mode. When git cannot say what changed, or
// cannot show a changed source file, the rules cannot tell whether the report was written for the change: `staleCoverage`
// throws with git's message, and the check does not pass. A changed file is read by its blob id, never named to git,
// and a path is held against a report's as both give its bytes (pathText), so a path that is not UTF-8 is checked like
// any other.

/**
 * One file's records in a coverage report: the hits it records on each line (in the order the report gives them, when it
 * records a line more than once), and `text`, what the report says of the file, to compare: its function and branch
 * records and its line records, each sorted, a line with the most hits it records there. What measures nothing is left
 * out, so a copy that a run pads with it still compares equal: a malformed record, the totals, a line that is no lcov
 * record, a record written twice, a second record of a line with no more hits than the first. `checksums` are those the
 * report gives for a line's text, which some tools write.
 */
export interface FileRecords {
  hits: ReadonlyMap<number, string>;
  checksums: ReadonlyMap<number, ReadonlySet<string>>;
  text: string;
}

/** The checksums of a file whose record has none: one map for them all, since a report can name very many files. */
const NO_CHECKSUMS: ReadonlyMap<number, ReadonlySet<string>> = new Map();

/** The files of a coverage report that it records a line of, by path relative to the repository root. */
export type Records = ReadonlyMap<string, FileRecords>;

/** An lcov report: its records, and every path it names, that of a file it records no line of too. */
interface Lcov {
  records: Records;
  names: ReadonlySet<string>;
}

/**
 * A changed source file the report does not cover, with the added lines to name: those of code, else all of them. Or, with
 * `as`, a file of the commit that the report names `as`, in another letter case or Unicode form than the commit: no lines.
 */
export interface StaleFile {
  path: string;
  lines: readonly number[];
  as?: string;
}

/**
 * The text of the report `bytes`, a line at a time as pathText reads a path: a line that is not UTF-8, such as the
 * `SF:` line of a source file whose name is not, keeps its bytes, and every other line is UTF-8 as before.
 */
export function reportText(bytes: Buffer): string {
  const lines: string[] = [];
  for (let start = 0; start <= bytes.length; ) {
    const end = bytes.indexOf(0x0a, start);
    const stop = end === -1 ? bytes.length : end;
    lines.push(pathText(bytes.subarray(start, stop)));
    start = stop + 1;
  }
  return lines.join("\n");
}

/**
 * The records of an lcov report that say where a function or a branch is, or how often it ran: no totals, and none that
 * lacks the number it starts with or, for a branch, one of its four fields. What a name holds is the tool's to say, and a
 * count can be negative: vitest's v8 provider writes such ones.
 */
const FUNCTION_OR_BRANCH = /^(?:(?:FN|FNL|FNA|FNDA|MCDC):-?\d+,|BRDA:\d+,[^,]*,.*,(?:-|-?\d+)$)/;

/** A numeric field of a `DA` record, as pharn-guard reads it: a missing or a blank one is not a number, never 0. */
function numberField(field: string | undefined): number {
  return field === undefined || field.trim() === "" ? Number.NaN : Number(field);
}

/**
 * The largest lcov report the check compares, in bytes. Both reports, the base round's and the round's, are read in this
 * process, where one that takes more memory than there is ends the driver. Two of this size took up to 1.6 GB, with
 * 120,000 files of 30 lines each, with 1.4 million of two lines each and with one file.
 */
export const MAX_LCOV_BYTES = 64_000_000;

/** What every lcov report holds: the start of the line that names a file. */
const NAMES_A_FILE = "SF:";

/**
 * Why the report at `path` is not compared, or null: it is over MAX_LCOV_BYTES, and lcov, as far as its bytes say. Its
 * size is read first, and a report over it a part at a time: Node reads no file over 2 GiB whole.
 */
export function tooLargeToCompare(path: string): string | null {
  const { size } = statSync(path);
  if (size <= MAX_LCOV_BYTES || !holds(path, NAMES_A_FILE)) return null;
  return (
    `it is ${Math.ceil(size / 1_000_000)} MB, and pharn-loop compares lcov reports of up to ` +
    `${MAX_LCOV_BYTES / 1_000_000} MB: have the test command measure fewer files`
  );
}

/** True when the file at `path` holds the ASCII text `text`, read a part at a time. */
function holds(path: string, text: string): boolean {
  const part = Buffer.alloc(1 << 20);
  const fd = openSync(path, "r");
  try {
    // The end of each part is kept before the next one: the text can be cut in two there.
    for (let kept = 0; ; ) {
      const read = readSync(fd, part, kept, part.length - kept, null);
      if (read === 0) return false;
      const end = kept + read;
      if (part.subarray(0, end).includes(text)) return true;
      kept = Math.min(end, text.length - 1);
      part.copyWithin(0, end - kept, end);
    }
  } finally {
    closeSync(fd);
  }
}

/** The report `bytes`, or null when it is not lcov. */
function readLcov(bytes: Buffer, roots: readonly string[]): Lcov | null {
  return bytes.includes(NAMES_A_FILE) ? parseReport(reportText(bytes), roots) : null;
}

/** The records of the lcov report `text`, or null when it is not lcov (parseReport). */
export function parseLcov(text: string, roots: readonly string[]): Records | null {
  return parseReport(text, roots)?.records ?? null;
}

/**
 * The lcov report `text`, or null when it is not lcov (it names no file). A path is made relative to the
 * repository: an absolute one when it is inside one of `roots`, else it is left out, as is a relative one that climbs out.
 * A file with no line record has no records, as pharn-guard leaves it out. A file named twice has both, but for one
 * that holds the same line records again. A `DA` record pharn-guard passes over, with no line number or hit count it can
 * read, is no line record.
 */
function parseReport(text: string, roots: readonly string[]): Lcov | null {
  interface Read {
    /** The hits of each line, for each time the report names the file. */
    parts: Map<number, string>[];
    checksums: Map<number, Set<string>> | null;
    other: Set<string> | null;
  }
  const files = new Map<string, Read>();
  let current: Read | null = null;
  let part = new Map<number, string>();
  let named = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      named = true;
      current = null;
      const path = repoPath(line.slice(3), roots);
      if (path === null) continue;
      current = files.get(path) ?? { parts: [], checksums: null, other: null };
      files.set(path, current);
      part = new Map();
      current.parts.push(part);
    } else if (line === "end_of_record") {
      current = null;
    } else if (current !== null && line.startsWith("DA:")) {
      const [number, hits, checksum = ""] = line.slice(3).split(",");
      const n = numberField(number);
      const h = numberField(hits);
      if (!Number.isInteger(n) || n < 1 || !Number.isFinite(h) || h < 0) continue;
      part.set(n, joined(part.get(n), String(h)));
      if (checksum === "") continue;
      current.checksums ??= new Map();
      current.checksums.set(n, (current.checksums.get(n) ?? new Set()).add(checksum));
    } else if (current !== null && FUNCTION_OR_BRANCH.test(line)) {
      current.other ??= new Set();
      current.other.add(line);
    }
  }
  if (!named) return null;
  const records = new Map<string, FileRecords>();
  for (const [path, { parts, checksums, other }] of files) {
    const hits = together(parts);
    if (hits.size === 0) continue;
    const lines = [...hits].sort(([a], [b]) => a - b).map(([n, h]) => `DA:${n},${most(h)}`);
    const text = [...[...(other ?? [])].sort(), ...lines].join("\n");
    records.set(path, { hits, checksums: checksums ?? NO_CHECKSUMS, text });
  }
  return { records, names: new Set(files.keys()) };
}

/** The hits `before` of a line, when it has some, and then `hits`. */
function joined(before: string | undefined, hits: string): string {
  return before === undefined ? hits : `${before},${hits}`;
}

/** The most of `hits`, those of one line. */
function most(hits: string): number {
  return hits.split(",").reduce((top, h) => Math.max(top, Number(h)), 0);
}

/** The hits of each line in `parts`, one after the other. A part that holds what an earlier one holds adds nothing. */
function together(parts: readonly ReadonlyMap<number, string>[]): ReadonlyMap<number, string> {
  const [only] = parts;
  if (only !== undefined && parts.length === 1) return only;
  const all = new Map<number, string>();
  const seen = new Set<string>();
  for (const part of parts) {
    const same = JSON.stringify([...part]);
    if (seen.has(same)) continue;
    seen.add(same);
    for (const [line, hits] of part) all.set(line, joined(all.get(line), hits));
  }
  return all;
}

function repoPath(raw: string, roots: readonly string[]): string | null {
  const path = raw.trim();
  if (path === "") return null;
  if (isAbsolute(path)) {
    for (const root of roots) {
      const inside = relative(root, path);
      if (inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)) {
        return inside.split(sep).join("/");
      }
    }
    return null;
  }
  const normal = posix.normalize(path);
  return normal === "." || normal === ".." || normal.startsWith("../") ? null : normal;
}

export type Language = "js" | "ts" | "py";

const LANGUAGES: ReadonlyMap<string, Language> = new Map([
  ["js", "js"],
  ["jsx", "js"],
  ["mjs", "js"],
  ["cjs", "js"],
  ["ts", "ts"],
  ["tsx", "ts"],
  ["mts", "ts"],
  ["cts", "ts"],
  ["py", "py"],
]);

/** The language of a source file by its extension, as pharn-guard 0.19.0 reads it (`sourceLanguage`), or null. */
export function sourceLanguage(path: string): Language | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot === -1 ? null : (LANGUAGES.get(name.slice(dot + 1)) ?? null);
}

const TEST_DIRECTORIES: ReadonlySet<string> = new Set(["test", "tests", "__tests__"]);
const TEST_NAMES = [
  /\.(?:test|spec)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/,
  /\.(?:e2e|pw)\.ts$/,
  /^test_.+\.py$/,
  /_test\.py$/,
  /_test\.go$/,
];

/** True for a test file as pharn-guard 0.19.0 names one (`isTestFile`): by its name, or a directory it is in. */
export function isTestFile(path: string): boolean {
  const segments = path.split("/");
  const name = segments.at(-1) ?? "";
  return TEST_NAMES.some((pattern) => pattern.test(name)) || segments.slice(0, -1).some((s) => TEST_DIRECTORIES.has(s));
}

/**
 * The lines of `text`, from 1, that hold code: all but blank lines, comments, type-only declarations (TypeScript),
 * imports and exports of other modules, and lines of closing brackets only. No coverage tool records those.
 */
export function codeLines(text: string, language: Language): Set<number> {
  return language === "py" ? pythonCode(text) : scriptCode(text, language === "ts");
}

/** Closing brackets, and what may follow them on their line, only. */
const CLOSING = /^[)\]}]+[)\]};,]*$/;

function scriptCode(text: string, typed: boolean): Set<number> {
  const code = new Set<number>();
  const scan: Scan = { comment: false, quote: "", parens: [], afterCondition: false };
  // A declaration that spans lines: whether it is a type, whose angle brackets count too, and how many brackets it has
  // open.
  let open: { type: boolean; depth: number } | null = null;
  let afterType = false;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    // A first line that starts with `#!` names the program that runs the file.
    if (index === 0 && line.startsWith("#!")) continue;
    const t = withoutComments(line, scan).trim();
    if (t === "") continue;
    if (open === null && afterType && /^[|&]/.test(t)) open = { type: true, depth: 0 };
    if (open !== null) {
      open.depth += bracketDepth(t, open.type);
      if (open.depth <= 0 && !goesOn(t, open.type)) open = null;
      continue;
    }
    afterType = false;
    const declaration = typed && isTypeOnly(t) ? "type" : isModuleLine(t) ? "module" : null;
    if (declaration !== null) {
      const type = declaration === "type";
      afterType = type;
      const depth = bracketDepth(t, type);
      if (depth > 0 || goesOn(t, type)) open = { type, depth };
      continue;
    }
    if (CLOSING.test(t)) continue;
    code.add(index + 1);
  }
  return code;
}

function isTypeOnly(t: string): boolean {
  return (
    /^(?:export\s+)?(?:default\s+)?declare\s/.test(t) ||
    /^(?:export\s+)?type\s+[\w$]+\s*(?:[<=]|$)/.test(t) ||
    /^(?:export\s+)?(?:default\s+)?interface\s+[\w$]/.test(t) ||
    /^export\s+as\s+namespace\s/.test(t)
  );
}

function isModuleLine(t: string): boolean {
  if (/^import\s*[(.]/.test(t) || /^import\s+[\w$]+\s*=/.test(t)) return false;
  return /^import[\s{*"'`]/.test(t) || /^export\s*(?:type\s*)?[*{]/.test(t);
}

/** True when the declaration on `t` goes on to the next line: `t` ends with an operator, a comma or, in a type, a `<`. */
function goesOn(t: string, type: boolean): boolean {
  return (type ? /[=|&,<]$/ : /[=|&,]$/).test(t);
}

/**
 * How many brackets `t` opens, less those it closes, outside its strings. In a type (`angles`) the angle brackets of its
 * generics count too, but not the `>` of an arrow `=>`.
 */
function bracketDepth(t: string, angles = false): number {
  let depth = 0;
  let previous = "";
  for (const c of t.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "")) {
    if (c === "{" || c === "[" || c === "(" || (angles && c === "<")) depth++;
    else if (c === "}" || c === "]" || c === ")" || (angles && c === ">" && previous !== "=")) depth--;
    previous = c;
  }
  return depth;
}

/**
 * What `withoutComments` carries from one line to the next: a block comment or a template string open at the end of the
 * line, the round brackets open there (true for those of an `if`, `while`, `for` or `with` condition), and whether the
 * last thing read closed such a condition.
 */
interface Scan {
  comment: boolean;
  quote: string;
  parens: boolean[];
  afterCondition: boolean;
}

/**
 * `line` without its comments, `scan` carrying what is open at its end to the next line. A string or a regex literal is
 * kept as it is, so a `//` in one is not a comment.
 */
function withoutComments(line: string, scan: Scan): string {
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const c = line.charAt(i);
    // Only blanks and comments may come between a condition's `)` and the `/` of a regex literal.
    const afterCondition = scan.afterCondition;
    const opensComment = c === "/" && (line.charAt(i + 1) === "*" || line.charAt(i + 1) === "/");
    if (c !== " " && c !== "\t" && !opensComment && !scan.comment && scan.quote === "") scan.afterCondition = false;
    if (scan.comment) {
      if (c === "*" && line.charAt(i + 1) === "/") {
        scan.comment = false;
        i++;
      }
    } else if (scan.quote !== "") {
      out += c;
      if (c === "\\") out += line.charAt(++i);
      else if (c === scan.quote) scan.quote = "";
    } else if (c === '"' || c === "'" || c === "`") {
      scan.quote = c;
      out += c;
    } else if (c === "/" && line.charAt(i + 1) === "/") {
      break;
    } else if (c === "/" && line.charAt(i + 1) === "*") {
      scan.comment = true;
      i++;
    } else if (c === "/" && (afterCondition || startsRegex(out))) {
      // A regex literal, kept as it is: a `/*` or `//` in it starts no comment.
      const end = regexEnd(line, i);
      out += line.slice(i, end);
      i = end - 1;
    } else {
      // The brackets of an `if`, `while`, `for` or `with` condition: a `/` right after them starts a regex literal.
      if (c === "(") scan.parens.push(/(?:^|[^\w$.])(?:if|while|for|with)\s*$/.test(out));
      else if (c === ")") scan.afterCondition = scan.parens.pop() === true;
      out += c;
    }
  }
  // Only a template string goes on to the next line.
  if (scan.quote !== "`") scan.quote = "";
  return out;
}

/**
 * True when a `/` after `before` starts a regex literal rather than a division: at the start of the line, after an
 * operator or an opening bracket, or after a keyword that an expression follows.
 */
function startsRegex(before: string): boolean {
  const t = before.trimEnd();
  return (
    t === "" ||
    /[(,=:[!&|?{};+\-*%<>~^]$/.test(t) ||
    /(?:^|[^\w$.])(?:return|typeof|case|do|else|in|of|void|yield|await|delete|throw|new)$/.test(t)
  );
}

/** Where the regex literal that starts at `line[start]` ends: past its closing `/`, or the end of the line. */
function regexEnd(line: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < line.length; i++) {
    const c = line.charAt(i);
    if (c === "\\") i++;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) return i + 1;
  }
  return line.length;
}

function pythonCode(text: string): Set<number> {
  const code = new Set<number>();
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    let quote = "";
    let out = "";
    for (let i = 0; i < line.length; i++) {
      const c = line.charAt(i);
      if (quote !== "") {
        if (c === "\\") i++;
        else if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
      else if (c === "#") break;
      out += c;
    }
    const t = out.trim();
    if (t !== "" && !CLOSING.test(t)) code.add(index + 1);
  }
  return code;
}

/** A hunk of a diff without context: the lines it removes from the old file, and those it adds to the new one. */
export interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The mode git records for a submodule: a commit, not a file. */
const GITLINK = "160000";

/** The hunks of `diff`, a diff written with `--unified=0`. */
export function parseHunks(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  for (const line of diff.split("\n")) {
    const match = HUNK.exec(line);
    if (match === null) continue;
    hunks.push({
      oldStart: Number(match[1]),
      oldCount: match[2] === undefined ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newCount: match[4] === undefined ? 1 : Number(match[4]),
    });
  }
  return hunks;
}

/** The lines of the new file that `hunks` add, in order. */
export function addedLines(hunks: readonly Hunk[]): number[] {
  return hunks.flatMap(({ newStart, newCount }) => Array.from({ length: newCount }, (_, i) => newStart + i));
}

/** The number in the new file of line `old` of the old file, or null when `hunks` remove it. */
export function newLineOf(old: number, hunks: readonly Hunk[]): number | null {
  let shift = 0;
  for (const { oldStart, oldCount, newCount } of hunks) {
    // A hunk that removes nothing adds its lines after line `oldStart`.
    if (oldCount === 0 ? oldStart >= old : oldStart > old) break;
    if (oldCount > 0 && old < oldStart + oldCount) return null;
    shift += newCount - oldCount;
  }
  return old + shift;
}

function lineCount(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/** True when a directory of `records`' files holds `path`, or one above it does; the root holds only its own files. */
function measuredDirectory(path: string, records: Records): boolean {
  const dir = posix.dirname(path);
  for (const measured of records.keys()) {
    const parent = posix.dirname(measured);
    if (parent === "." ? dir === "." : dir === parent || dir.startsWith(`${parent}/`)) return true;
  }
  return false;
}

/**
 * True when `now` gives a line another checksum than `was`, and `hunks` put another text there: `now` is of the changed
 * file. On a line that kept its place and its text, a report written afresh has the checksum it had. A checksum in one of
 * the two only says nothing: a copy can have them put in, or taken out.
 */
function checksumOfChange(now: FileRecords, was: FileRecords, hunks: readonly Hunk[]): boolean {
  return [...was.checksums].some(([line, before]) => {
    const after = now.checksums.get(line);
    if (after === undefined || newLineOf(line, hunks) === line) return false;
    return ![...after].some((checksum) => before.has(checksum));
  });
}

/** True when `now` holds each hit count that `was` records of a line, in its order, as a copy does, padded or not. */
function holdsEach(now: FileRecords, was: FileRecords): boolean {
  return [...was.hits].every(([line, hits]) => {
    const left = hits.split(",");
    for (const h of now.hits.get(line)?.split(",") ?? []) if (h === left[0]) left.shift();
    return left.length === 0;
  });
}

/** True when `report` says of the files what `base` says of them, and of no others. */
export function sameRecords(report: Records, base: Records): boolean {
  if (report.size !== base.size) return false;
  for (const [path, file] of base) if (report.get(path)?.text !== file.text) return false;
  return true;
}

/**
 * The changed source file `to` (`from` at the base) as a file the report was not written for, or null when it was, by the
 * rules in the comment at the top. `kind` is git's status letter for it; `oldBlob` and `newBlob` are the ids of its
 * blob at the base and at HEAD.
 */
function staleFile(change: {
  git: (...args: string[]) => string;
  kind: string;
  from: string;
  to: string;
  oldBlob: string;
  newBlob: string;
  language: Language;
  before: Records;
  after: Records;
  copied: boolean;
}): StaleFile | null {
  const { git, kind, from, to, before, after } = change;
  // git is asked about the file only once the reports leave the answer to it, by its blob's id: no path is named.
  const codeOf = (): Set<number> => codeLines(git("cat-file", "blob", change.newBlob), change.language);
  if (kind === "A") {
    if (!change.copied || after.has(to) || !measuredDirectory(to, before)) return null;
    const code = codeOf();
    return code.size === 0 ? null : { path: to, lines: [...code] };
  }
  const was = before.get(from);
  // A renamed file is gone from its old path at HEAD, so a report written for the change records it under its new path
  // only: one that still records the old path as the base report did is a copy too.
  const now = after.get(to) ?? (from === to ? undefined : after.get(from));
  if (was === undefined || now?.text !== was.text) return null;
  // What an agent turn can write must not shape this diff (CORE-1273). git takes a blob's id for its path: an attribute
  // whose pattern matches an id, or a setting such as diff.default.binary, would leave it with no hunk, so `--text`. And
  // diff.interHunkContext would join hunks over the lines the change kept.
  const asIs = ["--text", "--inter-hunk-context=0", "--no-color", "--no-ext-diff", "--no-textconv"];
  const hunks = parseHunks(git("diff", "--unified=0", ...asIs, change.oldBlob, change.newBlob));
  const added = addedLines(hunks);
  if (added.length === 0 || checksumOfChange(now, was, hunks)) return null;
  // A recorded line the change kept, now on a line the report does not record, or records with other hits: a report
  // written afresh takes a line's hits with it. One that lands on a line the report records with the same hits is no
  // sign of a copy: when two statements that run as often trade places, a report written afresh holds the base's records.
  // Two suites' reports put together record a line twice, and `1,0` is not `1,1`. Those are held apart when the report
  // records what the base report did, as a copy does: one written afresh can have the same most hits from other records.
  // It is also a copy when it holds more, put in. Two lines with a different number of records then say nothing: a line
  // written afresh with its two records holds the one that the base recorded there.
  const asWas = [...was.hits].every(([line, hits]) => now.hits.get(line) === hits);
  const padded = !asWas && holdsEach(now, was);
  const apart = (a: string, b: string): boolean =>
    most(a) !== most(b) || (a !== b && (asWas || (padded && a.split(",").length === b.split(",").length)));
  const moved = [...was.hits].some(([line, hits]) => {
    const at = newLineOf(line, hunks);
    if (at === null) return false;
    const there = was.hits.get(at);
    return there === undefined || apart(there, hits);
  });
  let lastKept = 0;
  for (let old = lineCount(git("cat-file", "blob", change.oldBlob)); old > 0; old--) {
    const now = newLineOf(old, hunks);
    if (now !== null) {
      lastKept = now;
      break;
    }
  }
  const code = codeOf();
  const addedCode = added.filter((line) => code.has(line));
  // Code added past the last line kept, on a line the report does not record: a line edited in place keeps its record.
  if (!moved && !addedCode.some((line) => line > lastKept && !was.hits.has(line))) return null;
  return { path: to, lines: addedCode.length > 0 ? addedCode : added };
}

/**
 * The files of the commit that `report` names otherwise than the commit does: a name that is none of `held`, the paths of
 * HEAD, finds the same file as one of them that differs from it in letter case or Unicode form alone. The file system says
 * so, by the entry: where the two are two files, as a generated one beside the commit's is on Linux, or the report names a
 * file that is not there, it is none. Nor is one the base round's report names so too, unless the run changed the file: the
 * project itself loads it by that name. Nor one the report only lists so (isOnlyListed). A name counts with no line record
 * too: vitest records none for a file that only exports what others hold.
 */
function misnamedFiles(request: {
  cwd: string;
  report: Lcov;
  base: Lcov;
  held: ReadonlySet<string>;
  changed: ReadonlySet<string>;
}): StaleFile[] {
  const { cwd, report, base, held, changed } = request;
  const others = [...report.names].filter((name) => !held.has(name));
  if (others.length === 0) return [];
  const byKey = Map.groupBy(others, foldedPath);
  const onDisk = namesOnDisk(cwd);
  return [...held].flatMap((path) =>
    (byKey.get(foldedPath(path)) ?? [])
      .filter((name) => changed.has(path) || !base.names.has(name))
      .filter((name) => isSameEntry(join(cwd, name), join(cwd, path)) && !isOnlyListed(onDisk, report, path, name))
      .map((name) => ({ path, lines: [], as: name })),
  );
}

/**
 * True when `report` may only list the file at `path` as `name`: no line it records under `name` ran, and `name` is the
 * disk's own. A tool that lists the files no test loads, as vitest does with `coverage.include`, takes their names from the
 * disk, where a directory that git holds in two letter cases has one. No line is lost then: `report` records lines
 * of the file at `path` too, which pharn-guard counts, or none under `name`. That no line ran does not tell by itself: code
 * can load a file and run none of its lines, when they are all in functions, or there are none.
 */
function isOnlyListed(onDisk: (name: string) => boolean, report: Lcov, path: string, name: string): boolean {
  const hits = report.records.get(name)?.hits;
  if (hits !== undefined && (!report.records.has(path) || [...hits.values()].some((line) => most(line) > 0)))
    return false;
  return onDisk(name);
}

/**
 * Says of a name whether each directory on the way from `cwd` to the file at it holds the next name as it is, byte for byte,
 * not only finds it. Each directory is read once, however many names lead through it.
 */
function namesOnDisk(cwd: string): (name: string) => boolean {
  // The bytes of each entry's name, as Latin-1: one character for each byte.
  const read = new Map<string, ReadonlySet<string>>();
  const entriesOf = (dir: string): ReadonlySet<string> => {
    const known = read.get(dir);
    if (known !== undefined) return known;
    const entries = new Set(readdirSync(pathBytes(dir), "buffer").map((entry) => entry.toString("latin1")));
    read.set(dir, entries);
    return entries;
  };
  return (name) => {
    let dir = cwd;
    return name.split("/").every((part) => {
      const held = entriesOf(dir).has(pathBytes(part).toString("latin1"));
      dir = join(dir, part);
      return held;
    });
  };
}

/** True when `a` and `b` find one entry of a directory, a symbolic link's own, and not what it leads to. */
function isSameEntry(a: string, b: string): boolean {
  const paths = [pathBytes(a), pathBytes(b)] as const;
  if (paths.some((path) => lstatIfPresent(path) === undefined)) return false;
  // As big integers: a file system can give ids that differ past what a number holds.
  const [one, other] = [lstatSync(paths[0], { bigint: true }), lstatSync(paths[1], { bigint: true })];
  return one.dev === other.dev && one.ino === other.ino;
}

/**
 * The changed source files of the run's commits, from `base` to HEAD in the work tree at `cwd`, that the coverage report
 * at `report` was not written for, judged against the base round's report, `baseReport` (see the comment at the top), and
 * the files of HEAD that it names otherwise than HEAD does.
 * None when either report is not lcov or there is no base report. A submodule is left out. Throws when the report is too
 * large to compare, and, with git's message, when git cannot say what changed or cannot show a changed source file.
 */
export function staleCoverage(request: {
  /** The environment git reads the run in: that of the check's own git directory (git-dir.ts). */
  env: NodeJS.ProcessEnv;
  cwd: string;
  base: string;
  report: string;
  /** The bytes of the base round's report, as the check at entry kept them, or null when it kept none. */
  baseReport: Buffer | null;
}): StaleFile[] {
  const { cwd, base } = request;
  if (request.baseReport === null) return [];
  let places: string[];
  try {
    // The second also gives each directory its own letter case, which a tool gets when it asks for its working directory.
    places = [cwd, realpathSync(cwd), realpathSync.native(cwd)];
  } catch {
    places = [cwd];
  }
  // A report's line that is not UTF-8 is read byte by byte, the root's own characters included: each root is also
  // matched that way.
  const roots = [...new Set(places.flatMap((place) => [place, byteText(Buffer.from(place))]))];
  // The check at entry refused a base report too large to compare.
  const large = tooLargeToCompare(request.report);
  if (large !== null) throw new Error(large);
  const before = readLcov(request.baseReport, roots);
  const after = readLcov(readFileSync(request.report), roots);
  if (before === null || after === null) return [];
  const read = (...args: string[]): Buffer => readGit(cwd, request.env, args);
  const git = (...args: string[]): string => read(...args).toString("utf8");
  // The raw diff: each change is `:<old mode> <new mode> <old id> <new id> <status>`, then its path, and a rename's new
  // path. Its modes tell a submodule from a file, and its ids name each side's blob in full. A path is its bytes.
  const changes = nulFields(
    read("diff", "--raw", "-z", "--no-abbrev", "--find-renames", "--no-ext-diff", `${base}...HEAD`),
  );
  const copied = sameRecords(after.records, before.records);
  const stale: StaleFile[] = [];
  const changed = new Set<string>();
  for (let i = 0; i < changes.length; ) {
    const header = changes[i++]?.toString("latin1") ?? "";
    const [oldMode = "", newMode = "", oldBlob = "", newBlob = "", status = ""] = header.slice(1).split(" ");
    const from = pathText(changes[i++] ?? Buffer.alloc(0));
    const to = status.startsWith("R") || status.startsWith("C") ? pathText(changes[i++] ?? Buffer.alloc(0)) : from;
    const kind = status.charAt(0);
    changed.add(to);
    const language = sourceLanguage(to);
    if (!"AMTR".includes(kind) || language === null || isTestFile(to)) continue;
    // A submodule is recorded by its commit: there is no file to read on that side.
    if (oldMode === GITLINK || newMode === GITLINK) continue;
    const file = staleFile({
      git,
      kind,
      from,
      to,
      oldBlob,
      newBlob,
      language,
      before: before.records,
      after: after.records,
      copied,
    });
    if (file !== null) stale.push(file);
  }
  const held = new Set(nulFields(read("ls-tree", "-r", "-z", "--name-only", "--full-tree", "HEAD")).map(pathText));
  stale.push(...misnamedFiles({ cwd, report: after, base: before, held, changed }));
  return stale.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
