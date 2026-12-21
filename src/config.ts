import { readFileSync } from "node:fs";
import { parseManifest } from "./gate/discover.js";
import { shown } from "./text.js";

// The loop's configuration file: `.pharn/loop.json`, read from the commit a run starts from, never from the work tree,
// so a run cannot change its own configuration. The schema file `schema/pharn-loop.v1.json` is the one definition of
// its keys: the file is validated against it here, by an interpreter of the few JSON Schema keywords the schema uses
// (SCHEMA_KEYWORDS), so the loop needs no validator package. A test fails when the schema uses any other keyword.
// Every key but those of FILE_ONLY_KEYS has a `run` option of its own (CONFIG_KEYS): the command line's parser is built
// from that table, and the option wins over the file. A key of FILE_ONLY_KEYS has none on purpose: it can lower the
// gate, so only the file at the base commit sets it. A test fails when a key of the schema is in neither table, or a
// table has one the schema does not have.

/** The configuration file, relative to the repository root. */
export const CONFIG_PATH = ".pharn/loop.json";

/**
 * The schema, shipped with the package next to `dist/`. A breaking change gets a new file (`v2`): the meaning of `v1`
 * is never changed.
 */
export const SCHEMA_URL = new URL("../schema/pharn-loop.v1.json", import.meta.url);

/** The values of `run`'s options as the parser gives them, keyed by option name. Each is a string or a list of them. */
export interface RunValues {
  agent?: string | undefined;
  "agent-command"?: string | undefined;
  "agent-timeout"?: string | undefined;
  coverage?: string[] | undefined;
  gate?: string[] | undefined;
  junit?: string[] | undefined;
  "gate-file"?: string[] | undefined;
  "gate-timeout"?: string | undefined;
  "gate-floor"?: string | undefined;
  "max-iter"?: string | undefined;
  setup?: string[] | undefined;
  model?: string | undefined;
  "test-first"?: string | undefined;
  "allowed-path"?: string[] | undefined;
  "protected-path"?: string[] | undefined;
}

export type RunFlag = keyof RunValues;

/**
 * A key of the file and the option of `run` that sets the same value. `multiple` is how the parser takes the option: a
 * list key is given once per item, and `--coverage` and `--setup` are taken as lists too, so that giving one twice is an
 * error rather than the last one winning. `planned` marks a key that is accepted and not used yet.
 */
export interface ConfigKey {
  key: string;
  flag: RunFlag;
  multiple: boolean;
  planned: boolean;
}

export const CONFIG_KEYS: readonly ConfigKey[] = [
  { key: "agent", flag: "agent", multiple: false, planned: false },
  { key: "agentCommand", flag: "agent-command", multiple: false, planned: false },
  { key: "agentTimeout", flag: "agent-timeout", multiple: false, planned: false },
  { key: "gate", flag: "gate", multiple: true, planned: false },
  { key: "coverage", flag: "coverage", multiple: true, planned: false },
  { key: "junit", flag: "junit", multiple: true, planned: false },
  { key: "gateFiles", flag: "gate-file", multiple: true, planned: false },
  { key: "gateTimeout", flag: "gate-timeout", multiple: false, planned: false },
  { key: "gateFloor", flag: "gate-floor", multiple: false, planned: false },
  { key: "maxIter", flag: "max-iter", multiple: false, planned: false },
  { key: "setup", flag: "setup", multiple: true, planned: false },
  { key: "model", flag: "model", multiple: false, planned: false },
  { key: "testFirst", flag: "test-first", multiple: false, planned: false },
  { key: "allowedPaths", flag: "allowed-path", multiple: true, planned: true },
  { key: "protectedPaths", flag: "protected-path", multiple: true, planned: true },
];

/**
 * The keys of the file that no option of `run` sets. `strictTestIntegrity` turns the strict test-integrity policy off,
 * and `gateSandbox` the sandbox the gate commands run in (CORE-1352): each lowers the gate, so it comes from the file at
 * the run's base commit alone, which neither the run nor a person's command line changes.
 */
export const FILE_ONLY_KEYS = ["strictTestIntegrity", "gateSandbox"] as const;

/** The values the file sets for FILE_ONLY_KEYS, each left out when the file does not set it. */
export interface FileOnlyValues {
  strictTestIntegrity?: boolean;
  gateSandbox?: boolean;
}

/** The key of the schema that names the schema itself: metadata, with no option. */
export const SCHEMA_KEY = "$schema";

/** The JSON Schema keywords `validate` understands. The schema file uses no other. */
export const SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  "$schema",
  "$id",
  "title",
  "description",
  "type",
  "properties",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "enum",
  "minimum",
  "maximum",
]);

/** A schema, or one of its subschemas. */
export type Schema = Readonly<Record<string, unknown>>;

let schemaCache: Schema | null = null;

/** The schema file, read once. */
export function loadSchema(): Schema {
  schemaCache ??= JSON.parse(readFileSync(SCHEMA_URL, "utf8")) as Schema;
  return schemaCache;
}

/**
 * What `text`, the content of a configuration file, sets, as `run`'s option values and the values of FILE_ONLY_KEYS, or
 * every reason it is not valid. One byte order mark at its start, which some editors write, is dropped, as from a
 * package.json (parseManifest); a text that starts with two is not JSON.
 */
export function readConfig(
  text: string,
  schema: Schema = loadSchema(),
): { values: RunValues; fileOnly: FileOnlyValues } | { errors: string[] } {
  let parsed: unknown;
  try {
    parsed = parseManifest(text);
  } catch (error) {
    return { errors: [`not JSON: ${error instanceof Error ? error.message : String(error)}`] };
  }
  if (!isObject(parsed)) return { errors: ["is not a JSON object"] };
  const errors = validate(schema, parsed, "");
  if (Object.hasOwn(parsed, "agent") && Object.hasOwn(parsed, "agentCommand")) {
    errors.push("sets agent and agentCommand: set one");
  }
  if (errors.length > 0) return { errors };
  const values: Record<string, string | string[]> = {};
  for (const { key, flag, multiple } of CONFIG_KEYS) {
    if (!Object.hasOwn(parsed, key)) continue;
    const value = parsed[key];
    if (Array.isArray(value)) values[flag] = value.map(String);
    else values[flag] = multiple ? [String(value)] : String(value);
  }
  const fileOnly: FileOnlyValues = {};
  if (typeof parsed.strictTestIntegrity === "boolean") fileOnly.strictTestIntegrity = parsed.strictTestIntegrity;
  if (typeof parsed.gateSandbox === "boolean") fileOnly.gateSandbox = parsed.gateSandbox;
  return { values: values as RunValues, fileOnly };
}

/**
 * Every way `value` does not match `schema`, each as `<path>: <reason>`, the path written as `maxIter` or `gate[2]` and
 * left out at the top. Only the keywords of SCHEMA_KEYWORDS are read.
 */
export function validate(schema: Schema, value: unknown, path: string): string[] {
  const errors: string[] = [];
  const fail = (reason: string) => errors.push(path === "" ? reason : `${path}: ${reason}`);
  const type = schema.type;
  if (typeof type === "string" && !hasType(value, type)) {
    fail(`is ${described(value)}, not ${TYPE_NAMES[type] ?? type}`);
    return errors;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    fail(`takes one of ${schema.enum.join(", ")}, not ${described(value)}`);
  }
  if (typeof value === "number") {
    const min = numberOf(schema.minimum);
    const max = numberOf(schema.maximum);
    if ((min !== null && value < min) || (max !== null && value > max)) fail(`takes ${range(min, max)}, not ${value}`);
  }
  if (typeof value === "string") {
    const minLength = numberOf(schema.minLength);
    if (minLength !== null && [...value].length < minLength) fail(`is shorter than ${minLength} characters`);
    // Counted in code points, as JSON Schema counts a string's length.
    const maxLength = numberOf(schema.maxLength);
    if (maxLength !== null && [...value].length > maxLength) fail(`is longer than ${maxLength} characters`);
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) {
      fail(schema.pattern === "\\S" ? "is empty or blank" : `does not match ${shown(schema.pattern)}`);
    }
  }
  if (Array.isArray(value)) {
    const min = numberOf(schema.minItems);
    const max = numberOf(schema.maxItems);
    if ((min !== null && value.length < min) || (max !== null && value.length > max)) {
      fail(`has ${value.length} ${value.length === 1 ? "item" : "items"}: it takes ${range(min, max)}`);
    }
    if (isObject(schema.items)) {
      for (const [index, item] of value.entries()) errors.push(...validate(schema.items, item, `${path}[${index}]`));
    }
  }
  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    for (const key of Object.keys(value)) {
      // Object.hasOwn: a key named like a member of Object.prototype is a property only when the schema has it.
      const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (isObject(property)) {
        errors.push(...validate(property, value[key], path === "" ? key : `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        fail(`unknown key ${shown(key)}`);
      }
    }
  }
  return errors;
}

const TYPE_NAMES: Readonly<Record<string, string>> = {
  object: "an object",
  array: "a list",
  string: "a string",
  integer: "a whole number",
  number: "a number",
  boolean: "true or false",
};

function hasType(value: unknown, type: string): boolean {
  switch (type) {
    case "object":
      return isObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number";
    case "boolean":
      return typeof value === "boolean";
    default:
      return false;
  }
}

/** A value as an error shows it: a scalar as JSON, at most 80 characters of a string, a list or an object by kind. */
function described(value: unknown): string {
  if (Array.isArray(value)) return "a list";
  if (isObject(value)) return "an object";
  if (typeof value === "string") return shown(value.length > 80 ? `${value.slice(0, 80)}…` : value);
  return String(JSON.stringify(value));
}

function range(min: number | null, max: number | null): string {
  if (min !== null && max !== null) return `${min} to ${max}`;
  return min !== null ? `at least ${min}` : `at most ${max}`;
}

function numberOf(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
