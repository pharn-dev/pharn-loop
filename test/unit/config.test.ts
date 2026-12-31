// The configuration file's schema and its validator (CORE-698). The schema file is the one definition of the
// keys: these tests hold the parser, the code's limits and docs/configuration.md to it.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { NAMED_ADAPTERS } from "../../src/agents/index.js";
import { loadReplySchema, REPLY_SCHEMA_URL } from "../../src/agents/reply.js";
import {
  GATE_FLOOR_MINUTES,
  MAX_AGENT_TIMEOUT_MINUTES,
  MAX_JUNIT,
  MAX_MAX_ITER,
  MAX_PATHS,
  OPTIONS,
} from "../../src/cli.js";
import {
  CONFIG_KEYS,
  FILE_ONLY_KEYS,
  loadSchema,
  readConfig,
  SCHEMA_KEY,
  SCHEMA_KEYWORDS,
  SCHEMA_URL,
  type Schema,
  validate,
} from "../../src/config.js";
import { MAX_GATES } from "../../src/driver/prompt.js";
import { MAX_QUESTION_CHARS, MAX_QUESTIONS } from "../../src/driver/state.js";

const schema = loadSchema();
const properties = schema.properties as Record<string, Schema>;

/** Every keyword used anywhere in `node`, the names under `properties` left out: they are keys, not keywords. */
function keywords(node: Schema): string[] {
  const found: string[] = [];
  for (const [keyword, value] of Object.entries(node)) {
    found.push(keyword);
    if (keyword === "properties") {
      for (const property of Object.values(value as Record<string, Schema>)) found.push(...keywords(property));
    } else if (keyword === "items") {
      found.push(...keywords(value as Schema));
    }
  }
  return found;
}

describe("the schema file", () => {
  test("uses only the keywords the validator reads, so no rule in it is silently skipped", () => {
    expect(keywords(schema).filter((keyword) => !SCHEMA_KEYWORDS.has(keyword))).toEqual([]);
  });

  test("is versioned: its name and its $id carry the version, and the package ships it", () => {
    expect(SCHEMA_URL.pathname).toMatch(/\/schema\/pharn-loop\.v1\.json$/);
    expect(schema.$id).toBe("https://raw.githubusercontent.com/pharn-dev/pharn-loop/main/schema/pharn-loop.v1.json");
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      files: string[];
    };
    expect(manifest.files).toContain("schema");
  });

  test("refuses every key it does not list", () => {
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
  });

  test("has no key that holds a secret: tokens and API keys come from the environment only", () => {
    expect(Object.keys(properties).filter((key) => /token|secret|password|api.?key|credential/i.test(key))).toEqual([]);
  });

  test("holds the same limits as the code", () => {
    expect(properties.agent?.enum).toEqual(Object.keys(NAMED_ADAPTERS));
    for (const key of ["agentTimeout", "gateTimeout"]) {
      expect(properties[key]).toMatchObject({ type: "integer", minimum: 1, maximum: MAX_AGENT_TIMEOUT_MINUTES });
    }
    expect(properties.gateFloor).toMatchObject({ minimum: GATE_FLOOR_MINUTES, maximum: MAX_AGENT_TIMEOUT_MINUTES });
    expect(properties.maxIter).toMatchObject({ minimum: 1, maximum: MAX_MAX_ITER });
    expect(properties.gate?.maxItems).toBe(MAX_GATES);
    expect(properties.junit?.maxItems).toBe(MAX_JUNIT);
    expect(properties.allowedPaths?.maxItems).toBe(MAX_PATHS);
    expect(properties.protectedPaths?.maxItems).toBe(MAX_PATHS);
    expect(properties.gateFiles?.maxItems).toBe(MAX_PATHS);
  });

  test("says which keys are planned, as the table does", () => {
    for (const { key, planned } of CONFIG_KEYS) {
      expect(String(properties[key]?.description).startsWith("Planned:"), key).toBe(planned);
    }
  });
});

// A key added to the schema without an entry in CONFIG_KEYS or FILE_ONLY_KEYS, or an entry without a key in the schema,
// fails here. The parser's options of `run` are built from CONFIG_KEYS, so every key of that table has its option, and
// the help lists each option. A key of FILE_ONLY_KEYS has none, so no command line can lower the gate the base sets.
describe("every key but the file-only ones has a command-line form", () => {
  test("the schema's keys are the two tables' keys, $schema aside, each in one table", () => {
    const keys = Object.keys(properties).filter((key) => key !== SCHEMA_KEY);
    const tables = [...CONFIG_KEYS.map(({ key }) => key), ...FILE_ONLY_KEYS];
    expect(new Set(tables)).toEqual(new Set(keys));
    expect(tables.length).toBe(keys.length);
  });

  test("a file-only key has no option, under any spelling, and the schema says so", () => {
    const options = Object.keys(OPTIONS);
    for (const key of FILE_ONLY_KEYS) {
      const kebab = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
      expect(options, key).not.toContain(kebab);
      expect(options, key).not.toContain(key);
      expect(String(properties[key]?.description), key).toContain("no command-line option");
    }
  });

  test("each key's option is one the parser takes, as a list when the key is one", () => {
    const flags = CONFIG_KEYS.map(({ flag }) => flag);
    expect(new Set(flags).size).toBe(flags.length);
    const options = OPTIONS as Record<string, { type: string; multiple?: boolean }>;
    for (const { key, flag, multiple } of CONFIG_KEYS) {
      // --agent alone is parsed as a list though its key is not one: init takes it once per agent, and run refuses a
      // second one (test/unit/cli.test.ts), so it is never the last one that wins.
      expect(options[flag], flag).toEqual({ type: "string", multiple: flag === "agent" ? true : multiple });
      if (properties[key]?.type === "array") expect(multiple, key).toBe(true);
    }
    // And the parser takes nothing else but --help, --version, --task-file, run's --accept-host-execution, init's
    // --force and --check, answer's --answer-file and clean's --dry-run. --task-file has no key on purpose: a task in
    // the configuration would be a file of the repository holding it, and a run's task is never committed (CORE-699).
    // Nor has --answer-file: answers belong to one run. Nor has --accept-host-execution: a key read from the base
    // commit would let whoever commits to the repository accept every developer's host for them (CORE-687).
    expect(Object.keys(OPTIONS).sort()).toEqual(
      [
        "help",
        "version",
        "task-file",
        "accept-host-execution",
        "force",
        "check",
        "new",
        "answer-file",
        "dry-run",
        ...flags,
      ].sort(),
    );
    expect(options["accept-host-execution"]).toEqual({ type: "boolean" });
    expect(Object.keys(properties)).not.toContain("acceptHostExecution");
    expect(options["answer-file"]).toEqual({ type: "string", multiple: true });
    expect(options.force).toEqual({ type: "boolean" });
    expect(options.check).toEqual({ type: "boolean" });
    expect(options.new).toEqual({ type: "boolean" });
    expect(options["dry-run"]).toEqual({ type: "boolean" });
    expect(options["task-file"]).toEqual({ type: "string", multiple: true });
    expect(Object.keys(properties)).not.toContain("taskFile");
    expect(Object.keys(properties)).not.toContain("task");
  });

  test("the option is the key in kebab case", () => {
    for (const { key, flag } of CONFIG_KEYS) {
      const kebab = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
      // A list key is plural, and its option is given once per item.
      expect([kebab, kebab.replace(/s$/, "")], key).toContain(flag);
    }
  });
});

describe("validate", () => {
  test.each([
    ["an empty file", {}, []],
    ["every key", everyKey(), []],
    ["agent", { agent: "claude-code" }, []],
    ["an unknown key", { maxIterations: 3 }, ['unknown key "maxIterations"']],
    ["a key named like a member of Object.prototype", { constructor: 1 }, ['unknown key "constructor"']],
    ["a key with a control character, escaped", { "a\u001b[2J": 1 }, ['unknown key "a\\u001b[2J"']],
    ["a whole number that is not one", { maxIter: 1.5 }, ["maxIter: is 1.5, not a whole number"]],
    ["a number as text", { maxIter: "3" }, ['maxIter: is "3", not a whole number']],
    ["a number past the limit", { maxIter: 101 }, ["maxIter: takes 1 to 100, not 101"]],
    ["a floor below the built-in one", { gateFloor: 1 }, ["gateFloor: takes 2 to 35791, not 1"]],
    ["an agent not in the list", { agent: "aider" }, ['agent: takes one of claude-code, codex, not "aider"']],
    ["a blank command", { agentCommand: "  " }, ["agentCommand: is empty or blank"]],
    ["a list that is a string", { gate: "npm test" }, ['gate: is "npm test", not a list']],
    ["an empty list", { gate: [] }, ["gate: has 0 items: it takes 1 to 16"]],
    ["an item of the wrong type", { gate: ["ok", { run: "x" }] }, ["gate[1]: is an object, not a string"]],
    ["a list as a string", { coverage: ["a"] }, ["coverage: is a list, not a string"]],
    ["the strict policy turned off", { strictTestIntegrity: false }, []],
    ["the gate's sandbox turned off", { gateSandbox: false }, []],
    ["the gate's sandbox as text", { gateSandbox: "no" }, ['gateSandbox: is "no", not true or false']],
    [
      "the strict policy as text",
      { strictTestIntegrity: "false" },
      ['strictTestIntegrity: is "false", not true or false'],
    ],
    [
      "every error at once",
      { junit: [""], model: null, extra: 1 },
      ["junit[0]: is empty or blank", "model: is null, not a string", 'unknown key "extra"'],
    ],
  ])("%s", (_name, value, errors) => {
    expect(validate(schema, value, "")).toEqual(errors);
  });

  test("a long string is shown cut", () => {
    const [error] = validate(schema, { agent: "x".repeat(200) }, "");
    expect(error).toBe(`agent: takes one of claude-code, codex, not "${"x".repeat(80)}…"`);
  });

  test("the keywords it reads outside this schema", () => {
    const small: Schema = {
      type: "object",
      properties: {
        name: { type: "string", minLength: 2, pattern: "^[a-z]+$" },
        count: { type: "number", minimum: 0 },
        top: { type: "integer", maximum: 9 },
        flag: { type: "boolean" },
        list: { type: "array", minItems: 2 },
        cap: { type: "array", maxItems: 1 },
        other: { type: "mystery" },
      },
    };
    expect(
      validate(small, { name: "A", count: -1, top: 10, flag: 1, list: [1], cap: [1, 2], other: 1, free: 1 }, ""),
    ).toEqual([
      "name: is shorter than 2 characters",
      'name: does not match "^[a-z]+$"',
      "count: takes at least 0, not -1",
      "top: takes at most 9, not 10",
      "flag: is 1, not true or false",
      "list: has 1 item: it takes at least 2",
      "cap: has 2 items: it takes at most 1",
      "other: is 1, not mystery",
    ]);
    expect(validate({ type: "object", properties: { inner: small } }, { inner: { count: -1 } }, "")).toEqual([
      "inner.count: takes at least 0, not -1",
    ]);
  });

  test("minLength counts code points, as maxLength does", () => {
    const long = { type: "string", minLength: 2 };
    // One code point and two UTF-16 units: too short, though its length in JavaScript is 2.
    expect(validate(long, "😀", "q")).toEqual(["q: is shorter than 2 characters"]);
    expect(validate(long, "😀😀", "")).toEqual([]);
  });

  test("maxLength counts code points, as JSON Schema does", () => {
    const short = { type: "string", maxLength: 3 };
    expect(validate(short, "abc", "")).toEqual([]);
    // Each of these is one code point and two UTF-16 units.
    expect(validate(short, "😀😀😀", "")).toEqual([]);
    expect(validate(short, "abcd", "q")).toEqual(["q: is longer than 3 characters"]);
    expect(validate(short, "😀😀😀😀", "")).toEqual(["is longer than 3 characters"]);
  });
});

describe("the reply schema", () => {
  const reply = loadReplySchema();

  test("uses only the keywords the validator reads", () => {
    expect(keywords(reply).filter((keyword) => !SCHEMA_KEYWORDS.has(keyword))).toEqual([]);
  });

  test("is versioned: its name and its $id carry the version, and it sits next to the configuration's", () => {
    expect(REPLY_SCHEMA_URL.pathname).toMatch(/\/schema\/pharn-loop-reply\.v1\.json$/);
    expect(reply.$id).toBe(
      "https://raw.githubusercontent.com/pharn-dev/pharn-loop/main/schema/pharn-loop-reply.v1.json",
    );
    expect(new URL(".", REPLY_SCHEMA_URL).href).toBe(new URL(".", SCHEMA_URL).href);
  });

  test("takes 1 to MAX_QUESTIONS questions, each one line of at most MAX_QUESTION_CHARS characters, and no other key", () => {
    expect(reply.additionalProperties).toBe(false);
    expect(reply.required).toBeUndefined();
    const questions = (reply.properties as Record<string, Schema>).questions as Schema;
    expect(questions).toMatchObject({ type: "array", minItems: 1, maxItems: MAX_QUESTIONS });
    expect(questions.items).toEqual({
      type: "string",
      pattern: "^[^\\r\\n]*\\S[^\\r\\n]*$",
      maxLength: MAX_QUESTION_CHARS,
    });
  });
});

describe("readConfig", () => {
  test("gives each value as the option's value: numbers as text, a single value as a list where the option is one", () => {
    expect(readConfig(JSON.stringify(everyKey()))).toEqual({
      values: {
        "agent-command": "node agent.mjs {prompt_file}",
        "agent-timeout": "30",
        gate: ["npm test"],
        coverage: ["coverage/lcov.info"],
        junit: ["reports/junit.xml"],
        "gate-file": ["scripts/ci.sh", "*.cfg"],
        "gate-timeout": "20",
        "gate-floor": "5",
        "max-iter": "4",
        setup: ["npm ci"],
        model: "m",
        "allowed-path": ["src/"],
        "protected-path": [".github/"],
      },
      fileOnly: { strictTestIntegrity: false, gateSandbox: false },
    });
    expect(readConfig('{"agent": "codex"}')).toEqual({ values: { agent: "codex" }, fileOnly: {} });
  });

  test("drops one byte order mark at the start of the text, as an editor may write it", () => {
    expect(readConfig('\uFEFF{"agent": "codex"}')).toEqual({ values: { agent: "codex" }, fileOnly: {} });
    const twice = readConfig('\uFEFF\uFEFF{"agent": "codex"}');
    expect("errors" in twice && twice.errors).toEqual([expect.stringMatching(/^not JSON: /)]);
  });

  test.each([
    ["text that is not JSON", "{ maxIter: 3 }", /^not JSON: /],
    ["a list", "[]", /^is not a JSON object$/],
    ["null", "null", /^is not a JSON object$/],
    ["agent and agentCommand", '{"agent": "codex", "agentCommand": "x"}', /^sets agent and agentCommand: set one$/],
  ])("refuses %s", (_name, text, error) => {
    const read = readConfig(text);
    expect("errors" in read && read.errors).toEqual([expect.stringMatching(error)]);
  });
});

describe("docs/configuration.md", () => {
  const page = readFileSync(new URL("../../docs/configuration.md", import.meta.url), "utf8");
  const examples = [...page.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => match[1] as string);

  test("shows a file for a Node project, whose gate comes from package.json, and one for another language", () => {
    expect(examples.length).toBeGreaterThanOrEqual(2);
    const parsed = examples.map((text) => JSON.parse(text) as Record<string, unknown>);
    expect(parsed.some((example) => example.gate === undefined)).toBe(true);
    expect(parsed.some((example) => Array.isArray(example.gate))).toBe(true);
  });

  test("each example is valid against the schema and names it", () => {
    for (const example of examples) {
      expect(readConfig(example)).toHaveProperty("values");
      expect((JSON.parse(example) as Record<string, unknown>).$schema).toBe(schema.$id);
    }
  });

  test("its table has a row for each key of the schema, and no other", () => {
    const rows = [...page.matchAll(/^\| `([^`]+)`/gm)].map((match) => match[1]);
    expect(rows.sort()).toEqual(
      Object.keys(properties)
        .filter((key) => key !== "$schema")
        .sort(),
    );
  });
});

/** A file that sets every key once, agent aside: a file sets it or agentCommand. */
function everyKey(): Record<string, unknown> {
  return {
    $schema: schema.$id,
    agentCommand: "node agent.mjs {prompt_file}",
    agentTimeout: 30,
    gate: ["npm test"],
    coverage: "coverage/lcov.info",
    junit: ["reports/junit.xml"],
    gateFiles: ["scripts/ci.sh", "*.cfg"],
    gateTimeout: 20,
    gateFloor: 5,
    maxIter: 4,
    setup: "npm ci",
    model: "m",
    allowedPaths: ["src/"],
    protectedPaths: [".github/"],
    strictTestIntegrity: false,
    gateSandbox: false,
  };
}
