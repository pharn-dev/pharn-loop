// Reads TypeScript source as text for the boundary tests: its imports, and its code without comments or strings.
// A scan, not a parser: enough for the files of this repository, and tested in test/unit/driver-boundary.test.ts.

/** The module specifiers of every import and re-export in `source`. */
export function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  // `import x from "m"`, `import { x } from "m"`, `export { x } from "m"` and `import "m"`. The part before `from`
  // holds no `=`, `(` or `;`, so a declaration such as `export const a = ["m"]` is not taken for an import.
  // `source` has no comments: an import inside one is not an import.
  for (const match of source.matchAll(
    /^[ \t]*(?:import|export)\s[^;=(]*?\bfrom\s*["']([^"']+)["']|^[ \t]*import\s*["']([^"']+)["']/gm,
  )) {
    const specifier = match[1] ?? match[2];
    if (specifier !== undefined) specifiers.push(specifier);
  }
  return specifiers;
}

/** `source` with its comments removed and its strings and template literals as they are. */
export function withoutComments(source: string): string {
  let text = "";
  let index = 0;
  while (index < source.length) {
    const comment = commentEnd(source, index);
    if (comment !== null) {
      index = comment;
      continue;
    }
    const end = isQuote(source[index]) ? literalEnd(source, index) : index + 1;
    text += source.slice(index, end);
    index = end;
  }
  return text;
}

/** `source` with its comments removed and every string or template literal emptied. */
export function codeOnly(source: string): string {
  let code = "";
  let index = 0;
  while (index < source.length) {
    const char = source[index] as string;
    const comment = commentEnd(source, index);
    if (comment !== null) {
      index = comment;
    } else if (isQuote(char)) {
      // The code inside a template literal's `${...}` is code: it is kept, with its own strings emptied.
      const end = literalEnd(source, index);
      const interpolations = interpolationsOf(source, index, end).map((inner) => ` ${codeOnly(inner)} `);
      code += `${char}${char}${interpolations.join("")}`;
      index = end;
    } else {
      code += char;
      index++;
    }
  }
  return code;
}

function isQuote(char: string | undefined): boolean {
  return char === '"' || char === "'" || char === "`";
}

/** The index after the comment that starts at `index`, or null when none starts there. */
function commentEnd(source: string, index: number): number | null {
  const pair = source.slice(index, index + 2);
  if (pair === "//") {
    const end = source.indexOf("\n", index);
    return end === -1 ? source.length : end;
  }
  if (pair === "/*") {
    const end = source.indexOf("*/", index + 2);
    return end === -1 ? source.length : end + 2;
  }
  return null;
}

/** The index after the string or template literal that opens at `start`. */
function literalEnd(source: string, start: number): number {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length && source[index] !== quote) {
    if (quote === "`" && source.slice(index, index + 2) === "${") index = closingBrace(source, index + 2) + 1;
    else index += source[index] === "\\" ? 2 : 1;
  }
  return index + 1;
}

/** The code of each `${...}` of the template literal from `start` to `end`. */
function interpolationsOf(source: string, start: number, end: number): string[] {
  if (source[start] !== "`") return [];
  const inner: string[] = [];
  let index = start + 1;
  while (index < end - 1) {
    if (source.slice(index, index + 2) === "${") {
      const close = closingBrace(source, index + 2);
      inner.push(source.slice(index + 2, close));
      index = close + 1;
    } else {
      index += source[index] === "\\" ? 2 : 1;
    }
  }
  return inner;
}

/** The index of the `}` that closes the brace opened just before `start`. Braces in strings and comments do not count. */
function closingBrace(source: string, start: number): number {
  let depth = 1;
  let index = start;
  while (index < source.length) {
    const comment = commentEnd(source, index);
    if (comment !== null) {
      index = comment;
    } else if (isQuote(source[index])) {
      index = literalEnd(source, index);
    } else {
      if (source[index] === "{") depth++;
      if (source[index] === "}" && --depth === 0) return index;
      index++;
    }
  }
  return source.length;
}

/** Regex literals in code: a slash where a value starts, not a division. */
export function regexLiterals(code: string): string[] {
  return [...code.matchAll(/(?:^|[=(,:!&|?{};[]|\breturn)\s*(\/(?![/*])(?:\\.|[^/\n\\])+\/)/g)].map(
    (match) => match[1] as string,
  );
}
