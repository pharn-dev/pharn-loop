// The driver core imports no model SDK, no agent adapter and no network module, and never matches text: it decides
// from exit codes, validated fields and git facts only (CONSTITUTION.md, rule 4).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const CORE = fileURLToPath(new URL("../../src/driver/", import.meta.url));
/** Names that only the adapters, outside the core, may use. Matched in lower case in the core's code and strings, not its comments. */
const ADAPTER_NAMES = ["claude", "codex", "anthropic", "openai", "agents/", "stream-json"];
const ALLOWED_MODULES: ReadonlySet<string> = new Set(["node:fs", "node:fs/promises", "node:path", "node:crypto"]);
/** Network, dynamic code, and matching on text. */
const FORBIDDEN = [
  "fetch(",
  "WebSocket",
  "XMLHttpRequest",
  "import(",
  "require(",
  "RegExp",
  ".includes(",
  ".match(",
  ".matchAll(",
  ".test(",
  ".search(",
  ".startsWith(",
  ".endsWith(",
];

const files = readdirSync(CORE)
  .filter((name) => name.endsWith(".ts"))
  .map((name) => ({ name, source: readFileSync(join(CORE, name), "utf8") }));

test("the core has files to check", () => {
  expect(files.map((file) => file.name)).toContain("driver.ts");
});

describe.each(files)("src/driver/$name", ({ source }) => {
  test("imports only its own files and the allowed node modules", () => {
    for (const specifier of importSpecifiers(withoutComments(source))) {
      const own = specifier.startsWith("./") && !specifier.slice(2).includes("/");
      expect(own || ALLOWED_MODULES.has(specifier), specifier).toBe(true);
    }
  });

  test("names no agent and no adapter: the command line passes them in as opaque strings", () => {
    // Strings are kept: an adapter's name would be one.
    const code = withoutComments(source).toLowerCase();
    for (const name of ADAPTER_NAMES) expect(code, name).not.toContain(name);
  });

  test("uses no network, no dynamic code and no matching on text", () => {
    const code = codeOnly(source);
    for (const token of FORBIDDEN) expect(code, token).not.toContain(token);
    expect(regexLiterals(code)).toEqual([]);
  });
});

describe("the checks themselves", () => {
  test("find every kind of import", () => {
    const source =
      'import a from "x";\nimport {\n  b,\n} from "./y.js";\nimport "z";\nexport { c } from "w";\nexport const d = ["v"];\n';
    expect(importSpecifiers(source)).toEqual(["x", "./y.js", "z", "w"]);
  });

  test("find an indented import, and not one in a comment", () => {
    const source = '/*\nimport a from "commented";\n*/\n// import b from "line";\n  import c from "indented";\n';
    expect(importSpecifiers(withoutComments(source))).toEqual(["indented"]);
  });

  test("keep a comment's markers inside a string", () => {
    expect(withoutComments('import a from "x//y"; /* z */')).toBe('import a from "x//y"; ');
  });

  test("ignore comments and strings, and find a regex literal in code", () => {
    const source =
      'const a = "x.includes(y)"; // .match(\n/* RegExp */ const b = /ab+c/u.exec(s); const c = d / e / f;';
    const code = codeOnly(source);
    expect(code).not.toContain(".includes(");
    expect(code).not.toContain(".match(");
    expect(code).not.toContain("RegExp");
    expect(regexLiterals(code)).toEqual(["/ab+c/"]);
  });

  test("keep the code inside a template literal's interpolations", () => {
    // The source text of a template literal: `${` is built from two parts, so the text holds no placeholder.
    const open = "$" + "{";
    const code = codeOnly(`const a = \`x ${open}b.includes(\`y ${open}c.match(d)}\`)} .test(\`;`);
    expect(code).toContain(".includes(");
    expect(code).toContain(".match(");
    expect(code).not.toContain(".test(");
  });

  test("end an interpolation at its own brace, not at one in a string or a comment inside it", () => {
    const open = "$" + "{";
    const code = codeOnly(`const a = \`marker ${open}"{" /* { */} .test(\`;`);
    expect(code).not.toContain(".test(");
  });
});

/** The module specifiers of every import and re-export in `source`. */
function importSpecifiers(source: string): string[] {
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
function withoutComments(source: string): string {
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
function codeOnly(source: string): string {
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
function regexLiterals(code: string): string[] {
  return [...code.matchAll(/(?:^|[=(,:!&|?{};[]|\breturn)\s*(\/(?![/*])(?:\\.|[^/\n\\])+\/)/g)].map(
    (match) => match[1] as string,
  );
}
