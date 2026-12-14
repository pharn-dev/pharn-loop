// The driver core imports no model SDK, no agent adapter and no network module, and never matches text: it decides
// from exit codes, validated fields and git facts only (CONSTITUTION.md, rule 4).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { codeOnly, importSpecifiers, regexLiterals, withoutComments } from "../support/source-scan.js";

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

  test("read a quote inside a regex literal as part of it, so the code after it stays code", () => {
    const source = `const quote = /'/;\nfetch("https://example.invalid");\nconst range = /[/"]/g; spawn(a);`;
    const code = codeOnly(source);
    expect(code).toContain("fetch(");
    expect(code).toContain("spawn(");
    expect(regexLiterals(code)).toEqual(["/'/", '/[/"]/']);
    expect(withoutComments(source)).toBe(source);
  });

  test("read an escaped slash before a regex's own as part of it, not as a comment", () => {
    const source = "const url = /https?:\\/\\//; fetch(url); // gone";
    expect(withoutComments(source)).toBe("const url = /https?:\\/\\//; fetch(url); ");
    expect(codeOnly(source)).toContain("fetch(url)");
  });

  test("take a slash after a value for a division, not a regex", () => {
    const code = codeOnly("const a = b / c; const d = (e) / 2 + f[0] / g; const h = returned / i; const j = x.in / 2;");
    expect(code).toBe("const a = b / c; const d = (e) / 2 + f[0] / g; const h = returned / i; const j = x.in / 2;");
    expect(regexLiterals(code)).toEqual([]);
  });

  test.each([
    ["an arrow", "const quote = () => /'/;"],
    ["an operator", "const quote = 1 + /'/.source.length;"],
    ["a keyword", "switch (x) { case /'/.source: }"],
    ["typeof", "const quote = typeof /'/;"],
  ])("read a regex after %s as one, so the code after it stays code", (_where, line) => {
    const source = `${line}\nfetch("https://example.invalid");`;
    expect(codeOnly(source)).toContain("fetch(");
    expect(withoutComments(source)).toBe(source);
    expect(regexLiterals(codeOnly(source))).toEqual(["/'/"]);
  });

  test("end an interpolation at its own brace, not at one in a string or a comment inside it", () => {
    const open = "$" + "{";
    const code = codeOnly(`const a = \`marker ${open}"{" /* { */} .test(\`;`);
    expect(code).not.toContain(".test(");
  });
});
