// The driver core imports no model SDK, no agent adapter and no network module, and never matches text: it decides
// from exit codes, validated fields and git facts only (CONSTITUTION.md, rule 4).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const CORE = fileURLToPath(new URL("../../src/driver/", import.meta.url));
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
    for (const specifier of importSpecifiers(source)) {
      const own = specifier.startsWith("./") && !specifier.slice(2).includes("/");
      expect(own || ALLOWED_MODULES.has(specifier), specifier).toBe(true);
    }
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
});

/** The module specifiers of every import and re-export in `source`. */
function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  // `import x from "m"`, `import { x } from "m"`, `export { x } from "m"` and `import "m"`. The part before `from`
  // holds no `=`, `(` or `;`, so a declaration such as `export const a = ["m"]` is not taken for an import.
  for (const match of source.matchAll(
    /^(?:import|export)\s[^;=(]*?\bfrom\s*["']([^"']+)["']|^import\s*["']([^"']+)["']/gm,
  )) {
    const specifier = match[1] ?? match[2];
    if (specifier !== undefined) specifiers.push(specifier);
  }
  return specifiers;
}

/** `source` with its comments removed and every string or template literal emptied. */
function codeOnly(source: string): string {
  let code = "";
  let index = 0;
  while (index < source.length) {
    const char = source[index] as string;
    const pair = source.slice(index, index + 2);
    if (pair === "//") {
      const end = source.indexOf("\n", index);
      index = end === -1 ? source.length : end;
    } else if (pair === "/*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
    } else if (char === '"' || char === "'" || char === "`") {
      index++;
      let interpolations = "";
      while (index < source.length && source[index] !== char) {
        if (char === "`" && source.slice(index, index + 2) === "${") {
          // The code inside `${...}` is code: it is kept, with its own strings emptied.
          const end = closingBrace(source, index + 2);
          interpolations += ` ${codeOnly(source.slice(index + 2, end))} `;
          index = end + 1;
        } else {
          index += source[index] === "\\" ? 2 : 1;
        }
      }
      index++;
      code += `${char}${char}${interpolations}`;
    } else {
      code += char;
      index++;
    }
  }
  return code;
}

/** The index of the `}` that closes the brace opened just before `start`. */
function closingBrace(source: string, start: number): number {
  let depth = 1;
  for (let index = start; index < source.length; index++) {
    if (source[index] === "{") depth++;
    if (source[index] === "}" && --depth === 0) return index;
  }
  return source.length;
}

/** Regex literals in code: a slash where a value starts, not a division. */
function regexLiterals(code: string): string[] {
  return [...code.matchAll(/(?:^|[=(,:!&|?{};[]|\breturn)\s*(\/(?![/*])(?:\\.|[^/\n\\])+\/)/g)].map(
    (match) => match[1] as string,
  );
}
