// Which build tools and services public projects start in the commands a run would take, and what the driver does with a
// process that a command starts on purpose (command-daemons.md, CORE-1623). It needs dist/ for `starts`, and `gh` signed
// in for `projects`, which reads public repositories and changes nothing.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [what, ms = "3000"] = process.argv.slice(2);
if (what === "projects") projects();
else if (what === "starts") await starts(Number(ms));
else {
  console.error(
    "usage: node measurements/command-daemons.mjs projects | starts [<ms a process gets to end by itself>]",
  );
  process.exit(2);
}

/** What GitHub's API answers, asked again a few times: it can refuse for a while. */
function gh(...args) {
  for (let tries = 1; ; tries += 1) {
    const { stdout, stderr } = spawnSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 2 ** 28 });
    // A repository that cannot be read makes gh exit 1, and the answer still holds the others.
    if (stdout?.trimStart().startsWith("{")) return JSON.parse(stdout);
    if (tries === 5) throw new Error(`gh api: ${stderr}`);
    spawnSync("sleep", [String(3 * tries)]);
  }
}

/** The files of the root of each of the `pages` hundred most starred repositories of `language`: null for one that is not there. */
function corpus(language, pages) {
  const names = [];
  for (let page = 1; page <= pages; page += 1) {
    const q = `q=language:${language} stars:>500 archived:false`;
    const fields = [q, "sort=stars", "per_page=100", `page=${page}`].flatMap((field) => ["-f", field]);
    names.push(...gh("-X", "GET", "search/repositories", ...fields).items.map((one) => one.full_name));
  }
  const files = { package: "package.json", nx: "nx.json", gradlew: "gradlew", properties: "gradle.properties" };
  const found = [];
  for (let from = 0; from < names.length; from += 10) {
    const asks = names.slice(from, from + 10).map((full, at) => {
      const [owner, name] = full.split("/").map((part) => JSON.stringify(part));
      const texts = Object.entries(files).map(([as, path]) => `${as}: object(expression: "HEAD:${path}") { ...text }`);
      return `r${at}: repository(owner: ${owner}, name: ${name}) { nameWithOwner ${texts.join(" ")} }`;
    });
    const query = `query=fragment text on Blob { text } { ${asks.join("\n")} }`;
    for (const one of Object.values(gh("graphql", "-f", query).data ?? {})) {
      if (one === null) continue;
      const texts = Object.keys(files).map((as) => [as, one[as] === null ? null : (one[as].text ?? "")]);
      found.push({ name: one.nameWithOwner, ...Object.fromEntries(texts) });
    }
  }
  return found;
}

/** The text of the script `name`, with the scripts it calls by name. */
function expanded(scripts, name, seen = new Set()) {
  if (seen.has(name) || typeof scripts[name] !== "string") return "";
  seen.add(name);
  const own = [`pre${name}`, name, `post${name}`].flatMap((one) =>
    typeof scripts[one] === "string" ? [scripts[one]] : [],
  );
  const calls =
    /\b(?:npm run|npm run-script|pnpm run|pnpm|yarn run|yarn|bun run|run-s|run-p|npm-run-all)\s+(?:-{1,2}[\w=-]+\s+)*([\w:.*-]+)/g;
  const called = [...own.join("\n").matchAll(calls)].map(([, other]) => expanded(scripts, other, seen));
  return [...own, ...called].join("\n");
}

function projects() {
  /** The scripts src/gate/discover.ts takes, the first that is there of each. */
  const gates = [["test:coverage", "test"], ["lint"], ["typecheck"], ["format:check"]];
  const setups = ["setup", "prepare", "postinstall", "pretest", "bootstrap", "preinstall", "db:up", "services:up"];
  const tools = {
    nx: /(^|[\s;&|(])(npx |pnpm (exec )?|yarn |bunx )?nx(\s|$)/m,
    "lerna run": /(^|[\s;&|(])(npx )?lerna run/m,
    turbo: /(^|[\s;&|(])turbo(\s|$)/m,
    jest: /(^|[\s;&|(/])jest(\s|$|\.js)/m,
    bazel: /\bbazel(isk)?\b/m,
    "docker compose up": /docker[ -]compose[^\n]*\bup\b/m,
    "pg_ctl, redis-server or mongod": /pg_ctl|redis-server|mongod\b|daemonize/m,
    "a server for the tests": /start-server-and-test|(npm-run-all|run-p)\s[^\n]*(-r|--race)\s/m,
    "a command in the background (&)": /[^&]&\s*($|\n|[a-z])/m,
  };
  const all = [...corpus("TypeScript", 3), ...corpus("JavaScript", 2)];
  const [inGate, inSetup] = [new Map(), new Map()];
  const count = (into, text, name) => {
    for (const [tool, looks] of Object.entries(tools)) {
      if (looks.test(text)) into.set(tool, [...(into.get(tool) ?? []), name]);
    }
  };
  let [withPackage, withGate] = [0, 0];
  for (const one of all) {
    let scripts;
    try {
      scripts = JSON.parse((one.package ?? "").replace(/^\uFEFF/, "")).scripts ?? {};
    } catch {
      continue;
    }
    withPackage += 1;
    const names = gates.flatMap((group) => group.find((name) => typeof scripts[name] === "string") ?? []);
    if (names.length === 0) continue;
    withGate += 1;
    count(inGate, names.map((name) => expanded(scripts, name)).join("\n"), one.name);
    count(inSetup, setups.map((name) => expanded(scripts, name)).join("\n"), one.name);
  }
  console.log(
    `${all.length} JavaScript and TypeScript repositories, ${withPackage} with a package.json, ${withGate} with a gate`,
  );
  const say = (where, tool, names) => console.log(`${where}: ${tool}: ${names.length} ${names.join(" ")}`);
  for (const tool of Object.keys(tools)) say("in the gate", tool, inGate.get(tool) ?? []);
  for (const tool of Object.keys(tools)) say("in a setup-like script", tool, inSetup.get(tool) ?? []);
  const runsNx = new Set([...(inGate.get("nx") ?? []), ...(inGate.get("lerna run") ?? [])]);
  const daemon = all.filter(
    ({ name, nx }) => runsNx.has(name) && nx !== null && !/"useDaemonProcess"\s*:\s*false/.test(nx),
  );
  const names = daemon.map(({ name }) => name);
  say("in the gate", "nx or lerna run, with an nx.json that leaves the daemon on", names);

  for (const language of ["Java", "Kotlin"]) {
    const of = corpus(language, 1);
    const wrapped = of.filter(({ gradlew }) => gradlew !== null);
    const off = wrapped.filter(({ properties }) => /^\s*org\.gradle\.daemon\s*=\s*false/m.test(properties ?? ""));
    console.log(
      `${language}: ${of.length} repositories, ${wrapped.length} with gradlew, ${off.length} with its daemon off`,
    );
  }
}

/** What runStep does with each way to start a process that is to stay, as a stand-in of the same form. */
async function starts(letEnd) {
  const { LET_END } = await import("../dist/left-running.js");
  const { runStep } = await import("../dist/process.js");
  LET_END.ms = letEnd;
  // By the tools' sources: a fork, a session of its own, the three streams away, and no other descriptor closed.
  const forks =
    'use POSIX; exit if fork; setsid; open my $f, ">", "left"; print $f $$; close $f; open STDIN, "<", "/dev/null"; ' +
    'open STDOUT, ">", "/dev/null"; open STDERR, ">", "/dev/null"; exec "sleep", "120"';
  const detaches = (stays) =>
    'const child = require("node:child_process").spawn("sleep", ["120"], { detached: true, stdio: "ignore" }); ' +
    `require("node:fs").writeFileSync("left", String(child.pid)); child.unref(); setTimeout(() => {}, ${stays})`;
  const git =
    "git init --quiet . && git config core.fsmonitor true && git status --short && git fsmonitor--daemon status";
  const cases = [
    [
      "by fork and setsid, as pg_ctl start and redis-server --daemonize yes",
      ["sh", "-c", `perl -e '${forks}'; until [ -s left ]; do sleep 0.05; done`],
    ],
    ["by node, detached, as Nx, whose client goes on for 3 s", [process.execPath, "-e", detaches(3000)]],
    ["by node, detached, whose client ends at once", [process.execPath, "-e", detaches(50)]],
    ["git's own fsmonitor daemon", ["sh", "-c", git]],
  ];
  for (const [name, argv] of cases) {
    const cwd = mkdtempSync(join(tmpdir(), "command-daemons-"));
    try {
      let said = "";
      const from = performance.now();
      const ended = await runStep({
        ...{ who: "the setup command", argv, cwd, env: process.env, stdin: "ignore" },
        say: (text) => {
          said += text;
        },
        output: () => {},
        onStart: () => {},
        // git status can wait without end for the daemon it started.
        timeoutMs: 60_000,
      });
      const took = ((performance.now() - from) / 1000).toFixed(1);
      console.log(
        `${name}: ${took} s, ${ended.timedOut ? "timed out" : `exit ${ended.exitCode}`}, the result ${ended.timedOut || ended.left ? "does not count" : "counts"}`,
      );
      if (said !== "") console.log(`  ${said.trim()}`);
    } finally {
      const pid = existsSync(join(cwd, "left")) ? Number(readFileSync(join(cwd, "left"), "utf8")) : 0;
      try {
        if (pid > 0) process.kill(pid, "SIGKILL");
      } catch {
        // It ended with the step.
      }
      spawnSync("git", ["-C", cwd, "fsmonitor--daemon", "stop"], { stdio: "ignore" });
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}
