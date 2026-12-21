import { createHash } from "node:crypto";

// The files `pharn-loop init` installs for each agent: a skill the user starts by name, which starts `run` in the
// background and reads `status`. Paths and frontmatter read on 2026-12-14 from https://code.claude.com/docs/en/skills,
// https://developers.openai.com/codex/skills (served at https://learn.chatgpt.com/docs/build-skills), the Agent Skills
// specification https://agentskills.io/specification, and https://docs.npmjs.com/cli/v11/commands/npm-exec.
//
// - Claude Code: custom commands have been merged into skills. A project skill is `.claude/skills/<name>/SKILL.md`,
//   typed as `/<name>`. `disable-model-invocation: true` lets only the user start it. When the body has no
//   `$ARGUMENTS`, Claude Code appends `ARGUMENTS: <what the user typed>`, so the body needs no placeholder. A file
//   `.claude/commands/<name>.md`, the older format, is `/<name>` too, and a skill of that name wins over it: init
//   says so before it installs the skill over a command another tool or the user put there.
// - Codex CLI: custom prompts are deprecated and live only in `~/.codex/prompts`, outside the repository, so init
//   writes none. A project skill is `.agents/skills/<name>/SKILL.md`, typed as `$<name>` or picked with `/skills`. Its
//   `agents/openai.yaml` with `policy.allow_implicit_invocation: false` keeps Codex from starting it on its own.
// - Both follow the Agent Skills specification: `name` is 1 to 64 lowercase letters, digits and single hyphens, equal
//   to the directory's name; `description` is 1 to 1,024 characters; `metadata` is a map of strings, which holds the
//   version that wrote the file and a hash of its text, so a later init can tell a file changed by hand.
// - The launcher: `npx --no pharn-loop` in a Node project, which runs the pinned dev dependency from
//   `node_modules/.bin`; `--no` answers no to npm's prompt to install a package the project does not have.
//   Elsewhere `npx --yes pharn-loop@<version>`, which installs that exact version without the prompt.
//
// Each agent gets the same body (SKILL_BODY); only the frontmatter differs. The body says five things: when to use
// it, how to start a run without waiting for it, whose yes a run on this host needs, how to read its status, and how to
// answer the questions a run stopped on, which goes on with the run as `run` does. It asks the user before it records
// their yes, and names no flag that accepts the host: the file is the repository's, and a yes in it would be everyone's.
// It is no process to follow (CONSTITUTION.md, rule 5), and `test/unit/init-skill.test.ts` holds its byte budget.

/** The skill's name: its directory, and what the user types. */
export const SKILL_NAME = "pharn-loop";

/** The most bytes an installed skill file may have, frontmatter included. Raising it needs a measurement. */
export const SKILL_BUDGET_BYTES = 1500;

/** Where the launcher goes in SKILL_BODY. */
export const LAUNCHER = "{launcher}";

/** The marker lines between which the skill puts the task. */
export const TASK_MARKER = "PHARN_LOOP_TASK";

/** The words that stand for the task between the marker lines. */
export const TASK_PLACEHOLDER = "the task";

/** The body of every agent's skill, with LAUNCHER where the command that starts pharn-loop goes. */
export const SKILL_BODY = `Use this when the user asks for pharn-loop by name: the task is the text they gave with it. pharn-loop builds it with its own agents, on its own branch, until its gate passes or it stops. Do not build it yourself.

Start it in the background, with the task as standard input, word for word, between the two marker lines; if a line of the task is the marker, change both to a word that no line of it is:

\`\`\`sh
log="$(mktemp)"
nohup ${LAUNCHER} run - >"$log" 2>&1 <<'${TASK_MARKER}' &
${TASK_PLACEHOLDER}
${TASK_MARKER}
echo "$log"
\`\`\`

The log holds \`run <id>\` once it started, or why not: a sandbox can stop it; never turn \`gateSandbox\` off yourself.

If it says the run would execute on this host, ask the user if this and every later run of this repository may use their account: files, network and credentials. Only after their yes, run \`${LAUNCHER} host accept\` and start again. Never accept for them.

\`${LAUNCHER} status <id>\` shows the run and how it stopped. Tell the user what it says. If it shows questions, start the \`answer\` line it prints with their answers, like \`run\`.
`;

/** A file init installs: its path relative to the repository root, and its text. */
export interface InstalledFile {
  path: string;
  text: string;
}

/**
 * What init installs for one agent. `invoke` is how the user starts the skill there. `shadows` are the files that give
 * the agent the same name already, which the skill would take the place of.
 */
export interface AgentSkill {
  skillPath: string;
  invoke: string;
  shadows: readonly string[];
  files: (launcher: string, version: string) => InstalledFile[];
}

const CLAUDE_SKILL = `.claude/skills/${SKILL_NAME}/SKILL.md`;
const CLAUDE_COMMAND = `.claude/commands/${SKILL_NAME}.md`;
const CODEX_SKILL = `.agents/skills/${SKILL_NAME}/SKILL.md`;
const CODEX_POLICY = `.agents/skills/${SKILL_NAME}/agents/openai.yaml`;

/** The skill of each agent that `--agent` names. A test holds its keys equal to the adapters'. */
export const AGENT_SKILLS: Readonly<Record<string, AgentSkill>> = {
  "claude-code": {
    skillPath: CLAUDE_SKILL,
    invoke: `/${SKILL_NAME}`,
    shadows: [CLAUDE_COMMAND],
    files: (launcher, version) => [
      {
        path: CLAUDE_SKILL,
        text: skillFile(
          [
            `name: ${SKILL_NAME}`,
            `description: ${JSON.stringify(description(`/${SKILL_NAME}`))}`,
            'argument-hint: "<task>"',
            "disable-model-invocation: true",
          ],
          launcher,
          version,
        ),
      },
    ],
  },
  codex: {
    skillPath: CODEX_SKILL,
    invoke: `$${SKILL_NAME}`,
    // Codex's custom prompts live outside the repository: init reads none.
    shadows: [],
    files: (launcher, version) => [
      {
        path: CODEX_SKILL,
        text: skillFile(
          [`name: ${SKILL_NAME}`, `description: ${JSON.stringify(description(`$${SKILL_NAME}`))}`],
          launcher,
          version,
        ),
      },
      {
        path: CODEX_POLICY,
        text: hashed(
          [
            `# Written by pharn-loop init: Codex starts the ${SKILL_NAME} skill only when the user names it.`,
            `# generated-by: pharn-loop ${version}`,
          ].join("\n"),
          "# ",
          "policy:\n  allow_implicit_invocation: false\n",
        ),
      },
    ],
  },
};

/** The command that starts pharn-loop: the project's pinned dev dependency in a Node project, else this exact version. */
export function launcherFor(node: boolean, version: string): string {
  return node ? `npx --no ${SKILL_NAME}` : `npx --yes ${SKILL_NAME}@${version}`;
}

/** SKILL_BODY with `launcher` in its place. */
export function bodyWith(launcher: string): string {
  return SKILL_BODY.replaceAll(LAUNCHER, launcher);
}

function description(invoke: string): string {
  return `Start a pharn-loop run on the task the user gives with ${invoke}, in the background, and read its status.`;
}

/** A SKILL.md: `fields` and the metadata in the frontmatter, then the body with `launcher`. */
function skillFile(fields: readonly string[], launcher: string, version: string): string {
  const head = ["---", ...fields, "metadata:", `  generated-by: pharn-loop ${version}`].join("\n");
  return hashed(head, "  ", `---\n\n${bodyWith(launcher)}`);
}

/**
 * `head`, a line `<prefix>sha256: <hash>`, then `tail`. The hash is of the text without that line, so `fileState` can
 * tell whether the file is still as init wrote it.
 */
function hashed(head: string, prefix: string, tail: string): string {
  return `${head}\n${prefix}sha256: ${sha256(`${head}\n${tail}`)}\n${tail}`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const HASH_LINE = /^(?: {2}|# )sha256: ([0-9a-f]{64})\n/gm;
const GENERATED_BY = /^(?: {2}|# )generated-by: pharn-loop (\S+)$/m;

/**
 * `text` with each CRLF line break as LF, as init writes them: a checkout that turns line breaks into CRLF changes no
 * file by hand.
 */
export function withLf(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

/**
 * "pristine" when `text` is a file init wrote, unchanged since: it has one hash line, and the hash is of the rest of
 * the text. "changed" otherwise, which a file with no hash line is: a person's own file of that name. Line breaks are
 * read as LF.
 */
export function fileState(text: string): "pristine" | "changed" {
  const lf = withLf(text);
  const lines = [...lf.matchAll(HASH_LINE)];
  const [line] = lines;
  if (lines.length !== 1 || line === undefined) return "changed";
  const rest = lf.slice(0, line.index) + lf.slice(line.index + line[0].length);
  return sha256(rest) === line[1] ? "pristine" : "changed";
}

/** The version of pharn-loop that wrote `text`, a file init installed, or null when the file names none. */
export function writtenBy(text: string): string | null {
  return GENERATED_BY.exec(withLf(text))?.[1] ?? null;
}
