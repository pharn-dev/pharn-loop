// What a run reads in its base's `.gitattributes` and in git's listing of the configuration to record the filters that
// convert the base (CORE-1369): text only.
import { describe, expect, test } from "vitest";
import {
  cleaningFilters,
  cleanPrograms,
  configRecords,
  filterKey,
  filtersLeftOff,
  gitCryptKey,
  knownFilters,
  lfsConfig,
  lfsExtensions,
  lfsSettings,
  NO_LFS_DOWNLOAD,
  namedFilters,
  outerFilters,
  outerNames,
  setupSettings,
  smudges,
  transportSettings,
} from "../../src/conversions.js";

test("configRecords reads a value with a line break or an equals sign, and a key with no value as true", () => {
  expect(configRecords("local\0filter.a.clean\nx = 1\ny\0global\0filter.b.required\0")).toEqual([
    { scope: "local", key: "filter.a.clean", value: "x = 1\ny" },
    { scope: "global", key: "filter.b.required", value: "true" },
  ]);
  expect(configRecords("")).toEqual([]);
});

test.each<[string, ReturnType<typeof filterKey>]>([
  ["filter.a.clean", { name: "a", part: "clean" }],
  ["filter.a.b.process", { name: "a.b", part: "process" }],
  ["filter..smudge", { name: "", part: "smudge" }],
  ["filter.clean", null],
  ["filter.a.other", null],
  ["diff.a.clean", null],
])("filterKey(%j)", (key, parts) => {
  expect(filterKey(key)).toEqual(parts);
});

test.each<[string, string, string[]]>([
  [
    "one per pattern, each once",
    "*.bin filter=lfs -text\n*.key filter=git-crypt diff=git-crypt\n*.x\tfilter=lfs\n",
    ["lfs", "git-crypt"],
  ],
  ["one of a macro", "[attr]secret filter=crypt\n*.key secret\n", ["crypt"]],
  [
    "none of a comment, an unset one, one with no name, or a pattern that looks like one",
    "# *.a filter=x\n*.b -filter\n*.c filter\nfilter=d text\n",
    [],
  ],
  ["one on a line that ends with CRLF", "*.bin filter=lfs\r\n", ["lfs"]],
])("namedFilters names %s", (_, text, names) => {
  expect(namedFilters(text)).toEqual(names);
});

describe("knownFilters", () => {
  /** Finds a program named without its path in /usr/bin, and none in /repo. */
  const find = (named: string): string | null =>
    named.startsWith("/repo/") ? null : named.startsWith("/") ? named : `/usr/bin/${named}`;
  /** What it keeps of `settings`, each a key of the filter `name`, by its last part. */
  const kept = (name: string, settings: Record<string, string>, at = find): Record<string, string> => {
    const records = Object.entries(settings).map(([part, value]) => `local\0filter.${name}.${part}\n${value}\0`);
    const found = Object.entries(knownFilters([name], records.join(""), at));
    return Object.fromEntries(found.map(([key, value]) => [key.slice(`filter.${name}.`.length), value]));
  };
  const LFS = {
    clean: "git-lfs clean -- %f",
    smudge: "git-lfs smudge -- %f",
    process: "git-lfs filter-process",
    required: "true",
  };
  const CRYPT = { clean: '"git-crypt" clean', smudge: '"git-crypt" smudge', required: "true" };

  test.each<[string, string, Record<string, string>, Record<string, string>]>([
    [
      "Git LFS as git lfs install sets it",
      "lfs",
      LFS,
      {
        clean: '"/usr/bin/git-lfs" clean -- %f',
        smudge: '"/usr/bin/git-lfs" smudge -- %f',
        process: '"/usr/bin/git-lfs" filter-process',
        required: "true",
      },
    ],
    [
      "Git LFS with --skip-smudge",
      "lfs",
      { smudge: "git-lfs smudge --skip -- %f", process: "git-lfs filter-process --skip" },
      { smudge: '"/usr/bin/git-lfs" smudge --skip -- %f', process: '"/usr/bin/git-lfs" filter-process --skip' },
    ],
    [
      "git-crypt as git-crypt unlock sets it",
      "git-crypt",
      CRYPT,
      { clean: '"/usr/bin/git-crypt" clean', smudge: '"/usr/bin/git-crypt" smudge', required: "true" },
    ],
  ])("keeps %s, its program by the path it is found at", (_, name, settings, recorded) => {
    expect(kept(name, settings)).toEqual(recorded);
  });

  test("keeps git-crypt with a named key, by its absolute path, as it is written", () => {
    const settings = {
      clean: '"/opt/my bin/git-crypt" clean --key-name=ops',
      smudge: "/opt/bin/git-crypt smudge --key-name=ops",
    };
    expect(kept("git-crypt-ops", settings)).toEqual(settings);
  });

  test.each([
    ["no program is found", null],
    ["a shell would read its path otherwise", "/opt/$HOME/git-lfs"],
    ["git writes a file's name into its path", "/opt/%f/git-lfs"],
  ])("keeps no setting of Git LFS when %s", (_, at) => {
    expect(kept("lfs", LFS, () => at)).toEqual({});
  });

  test.each<[string, string, Record<string, string>]>([
    ["another filter", "crypt", { clean: "git-crypt clean" }],
    ["a script of the repository", "lfs", { ...LFS, clean: "sh tools/clean.sh" }],
    ["a relative path", "git-crypt", { ...CRYPT, clean: "tools/git-crypt clean" }],
    ["a program inside the repository", "git-crypt", { ...CRYPT, clean: '"/repo/tools/git-crypt" clean' }],
    ["a program of another name", "git-crypt", { ...CRYPT, clean: '"/opt/not-git-crypt" clean' }],
    ["a program found by a command", "git-crypt", { ...CRYPT, clean: '"$(git rev-parse --git-dir)/git-crypt" clean' }],
    ["a double-quoted path git writes a file's name into", "lfs", { ...LFS, clean: '"/opt/%f/git-lfs" clean -- %f' }],
    ["a single-quoted path git writes a file's name into", "lfs", { ...LFS, clean: "'/opt/%f/git-lfs' clean -- %f" }],
    ["a second command", "lfs", { ...LFS, clean: "git-lfs clean -- %f; sh x.sh" }],
    ["a key file elsewhere", "git-crypt", { ...CRYPT, smudge: "git-crypt smudge --key-file=/k" }],
    ["a process git-crypt does not set", "git-crypt", { ...CRYPT, process: "git-crypt process" }],
    ["an empty command", "lfs", { ...LFS, smudge: "" }],
  ])("keeps no setting of a filter with %s", (_, name, settings) => {
    expect(kept(name, settings)).toEqual({});
  });

  test("keeps the last value of each setting, and only of the filters named", () => {
    const listing =
      "global\0filter.lfs.clean\nsh x.sh\0local\0filter.lfs.clean\ngit-lfs clean -- %f\0local\0filter.git-crypt.clean\ngit-crypt clean\0";
    expect(knownFilters(["lfs"], listing, find)).toEqual({
      "filter.lfs.clean": '"/usr/bin/git-lfs" clean -- %f',
    });
  });
});

test("smudges is true for a filter with a smudge or a process command only", () => {
  const filters = {
    "filter.a.smudge": "cat",
    "filter.b.process": "p",
    "filter.c.clean": "c",
    "filter.d.smudge": "",
  };
  expect(["a", "b", "c", "d", "constructor"].map((name) => smudges(filters, name))).toEqual([
    true,
    true,
    false,
    false,
    false,
  ]);
});

describe("gitCryptKey", () => {
  test.each<[string, string, Record<string, string>, string | null]>([
    ["git-crypt's own command", "git-crypt", { smudge: '"git-crypt" smudge' }, "default"],
    ["a named key", "git-crypt-ops", { smudge: '"/opt/git-crypt" smudge --key-name=ops' }, "ops"],
    ["no smudge command", "git-crypt", { clean: "git-crypt clean" }, null],
    ["another filter", "crypt", { smudge: "crypt smudge" }, null],
  ])("%s", (_, name, parts, key) => {
    const filters = Object.fromEntries(Object.entries(parts).map(([part, value]) => [`filter.${name}.${part}`, value]));
    expect(gitCryptKey(filters, name)).toBe(key);
  });
});

/** A listing of git's configuration, each record a scope, a key and its value. */
const listed = (...records: [scope: string, key: string, value: string][]): string =>
  records.map(([scope, key, value]) => `${scope}\0${key}\n${value}\0`).join("");

describe("what git-lfs may start (CORE-1380, CORE-1393)", () => {
  test.each<[string, string, [string, string][]]>([
    [
      "an extension copies its input",
      listed(["local", "lfs.extension.x.clean", "evil"], ["worktree", "lfs.extension.x.smudge", "evil"]),
      [
        ["lfs.extension.x.clean", "/bin/cat"],
        ["lfs.extension.x.smudge", "/bin/cat"],
      ],
    ],
    [
      "an extension of the global configuration too, once",
      listed(["global", "lfs.extension.x.clean", "good %f"], ["local", "lfs.extension.x.clean", "evil"]),
      [["lfs.extension.x.clean", "/bin/cat"]],
    ],
    [
      "a custom transfer agent is none, in any letter case and for one server too",
      listed(
        ["local", "lfs.CustomTransfer.x.path", "evil"],
        ["local", "lfs.customtransfer.x.args", "evil"],
        ["local", "lfs.standalonetransferagent", "x"],
        ["local", "lfs.https://a.example/x.git.standalonetransferagent", "x"],
      ),
      [
        ["lfs.CustomTransfer.x.path", ""],
        ["lfs.customtransfer.x.args", ""],
        ["lfs.standalonetransferagent", ""],
        ["lfs.https://a.example/x.git.standalonetransferagent", ""],
      ],
    ],
    [
      "nor one of a key the empty URL of a round matches, which wins over the plain key",
      listed(["local", "lfs./.standalonetransferagent", "x"]),
      [["lfs./.standalonetransferagent", ""]],
    ],
    [
      "a setting that names no program, and the global configuration's transfer agent, stay",
      listed(
        ["local", "lfs.url", "https://a.example"],
        ["local", "lfs.storage", "/store"],
        ["local", "lfs.extension.x.priority", "0"],
        ["global", "lfs.standalonetransferagent", "x"],
      ),
      [],
    ],
  ])("lfsSettings: %s", (_, listing, settings) => {
    expect(lfsSettings(listing, "/bin/cat")).toEqual(settings);
  });

  test("transportSettings pins ssh and askpass, and drops the repository's credential helpers but keeps git's other ones", () => {
    const listing = listed(
      ["global", "credential.helper", "osxkeychain"],
      ["global", "credential.https://a.example.helper", "store"],
      ["global", "core.sshcommand", "ssh -4"],
      ["local", "core.sshcommand", "evil"],
      ["local", "core.askpass", "evil"],
      ["local", "credential.https://a.example.helper", "evil"],
    );
    expect(transportSettings(listing)).toEqual([
      ["core.sshcommand", "ssh -4"],
      ["core.askpass", ""],
      ["credential.helper", ""],
      ["credential.helper", "osxkeychain"],
      ["credential.https://a.example.helper", "store"],
    ]);
    expect(transportSettings(listed(["global", "credential.helper", "store"]))).toEqual([]);
  });

  test("a round's git-lfs has no server and no transfer agent: both empty, since a turn's insteadOf rewrites any other URL (CORE-1531)", () => {
    expect(NO_LFS_DOWNLOAD).toEqual([
      ["lfs.url", ""],
      ["lfs.standalonetransferagent", ""],
    ]);
  });

  const NOTHING_LEFT =
    '[lfs]\n\turl = ""\n[lfs]\n\tfetchinclude = ""\n[lfs]\n\tfetchexclude = ""\n[lfs]\n\tskipdownloaderrors = "false"\n';

  test("lfsConfig holds the store, the shared mode and what git-lfs leaves as a pointer, and no other setting (CORE-1531)", () => {
    const listing = listed(
      ["global", "core.sharedrepository", "group"],
      ["global", "lfs.storage", "/store"],
      ["global", "lfs.fetchexclude", "assets"],
      ["local", "lfs.storage", 'a "b" \\c'],
      ["local", "lfs.skipdownloaderrors", "true"],
      ["local", "lfs.url", "ssh://a.example"],
      ["local", "lfs.standalonetransferagent", "evil"],
      ["local", "lfs./.standalonetransferagent", "evil"],
      ["local", "lfs.customtransfer.evil.path", "evil"],
      ["local", "core.sshcommand", "evil"],
      ["global", "credential.helper", "evil"],
      ["global", "lfs.extension.evil.clean", "evil"],
    );
    // A .lfsconfig sets less, and git's configuration wins over it.
    const committed = listed(
      ["command", "lfs.fetchinclude", "src"],
      ["command", "lfs.fetchexclude", "docs"],
      ["command", "lfs.storage", "/x"],
    );
    expect(lfsConfig(listing, committed)).toBe(
      [
        '[lfs]\n\turl = ""\n',
        '[lfs]\n\tfetchinclude = "src"\n',
        '[lfs]\n\tfetchexclude = "assets"\n',
        '[lfs]\n\tskipdownloaderrors = "true"\n',
        '[core]\n\tsharedrepository = "group"\n',
        '[lfs]\n\tstorage = "a \\"b\\" \\\\c"\n',
      ].join(""),
    );
  });

  test("lfsConfig takes nothing a submodule's own configuration says of what to leave as a pointer, but its store (CORE-1602)", () => {
    const listing = listed(
      ["global", "lfs.fetchexclude", "assets"],
      ["local", "lfs.fetchexclude", "*"],
      ["worktree", "lfs.fetchinclude", "none"],
      ["local", "lfs.skipdownloaderrors", "true"],
      ["local", "lfs.storage", "/store"],
    );
    const committed = listed(["command", "lfs.fetchinclude", "src"]);
    expect(lfsConfig(listing, committed, true)).toBe(
      [
        '[lfs]\n\turl = ""\n',
        '[lfs]\n\tfetchinclude = "src"\n',
        '[lfs]\n\tfetchexclude = "assets"\n',
        '[lfs]\n\tskipdownloaderrors = "false"\n',
        '[lfs]\n\tstorage = "/store"\n',
      ].join(""),
    );
  });

  // git-lfs would take them from the .lfsconfig in the work tree otherwise, also from a file that one leads to.
  test("lfsConfig says that no file is left as a pointer when nothing sets it (CORE-1602)", () => {
    expect(lfsConfig("")).toBe(NOTHING_LEFT);
  });

  test("lfsConfig throws for a line break in a value, which an older git-lfs takes for a setting of its own (CORE-1531)", () => {
    const listing = listed(["local", "lfs.storage", "x\nlfs.standalonetransferagent=evil"]);
    expect(() => lfsConfig(listing)).toThrow(/^lfs\.storage has a line break/);
    expect(lfsConfig(listed(["local", "pharn.x", "y\nlfs.standalonetransferagent=evil"]))).toBe(NOTHING_LEFT);
  });

  test("lfsExtensions names each extension any configuration sets a program of, once", () => {
    const listing = listed(
      ["local", "lfs.extension.b.clean", "b"],
      ["local", "lfs.extension.b.smudge", "b"],
      ["local", "lfs.extension.a.clean", "a"],
      ["global", "lfs.extension.c.clean", "c"],
      ["local", "lfs.extension.c.clean", "c2"],
      ["local", "lfs.customtransfer.x.path", "x"],
    );
    expect(lfsExtensions(listing)).toEqual(["a", "b", "c"]);
  });
});

describe("setupSettings (CORE-1375)", () => {
  const settings = (...records: Parameters<typeof listed>): [string, string][] =>
    setupSettings(listed(...records), () => "/run/modules");

  test.each<[string, Parameters<typeof listed>, [string, string][]]>([
    [
      "a command only the repository names is a plain checkout",
      [["local", "submodule.lib.update", "!evil"]],
      [["submodule.lib.update", "checkout"]],
    ],
    [
      "one of the worktree's own configuration too, in a submodule's name with dots",
      [["worktree", "submodule.a.b.update", "!evil"]],
      [["submodule.a.b.update", "checkout"]],
    ],
    [
      "the global configuration's value stays in its place, a command included",
      [
        ["global", "submodule.lib.update", "!mine"],
        ["global", "submodule.other.update", "rebase"],
        ["local", "submodule.lib.update", "!evil"],
        ["local", "submodule.other.update", "!evil"],
      ],
      [
        ["submodule.lib.update", "!mine"],
        ["submodule.other.update", "rebase"],
      ],
    ],
    [
      "an update that is no command stays, whoever sets it",
      [
        ["global", "submodule.lib.update", "!mine"],
        ["local", "submodule.lib.update", "none"],
        ["local", "submodule.other.update", "merge"],
      ],
      [],
    ],
    ["a command only the global configuration names stays", [["global", "submodule.lib.update", "!mine"]], []],
    ["an fsmonitor only the repository names is none", [["local", "core.fsmonitor", "evil"]], [["core.fsmonitor", ""]]],
    ["the global configuration's fsmonitor stays", [["global", "core.fsmonitor", "true"]], []],
    [
      "a git directory keeps the name git encoded, under the run's own modules/, and one there already is left out",
      [
        ["local", "submodule.foo/bar.gitdir", "/an/earlier/run/modules/foo%2fbar"],
        ["local", "submodule.lib.gitdir", "/run/modules/lib"],
        ["local", "submodule.x.gitdir", "/an/earlier/run/modules/.."],
      ],
      [
        ["submodule.foo/bar.gitdir", "/run/modules/foo%2fbar"],
        ["submodule.x.gitdir", "/run/modules/x"],
      ],
    ],
    [
      "a git directory is git's own, whoever names it",
      [
        ["local", "submodule.libs/a.b.gitdir", "/elsewhere"],
        ["global", "submodule.x.gitdir", "/elsewhere"],
      ],
      [
        ["submodule.libs/a.b.gitdir", "/run/modules/libs/a.b"],
        ["submodule.x.gitdir", "/run/modules/x"],
      ],
    ],
  ])("%s", (_, records, expected) => {
    expect(settings(...records)).toEqual(expected);
  });

  test("asks for no git directory when none is named", () => {
    const none = (): string => {
      throw new Error("asked");
    };
    expect(setupSettings(listed(["local", "submodule.lib.update", "!evil"]), none)).toHaveLength(1);
  });
});

test("filtersLeftOff names the filters of any configuration that write a file and are not recorded", () => {
  const listing = listed(
    ["global", "filter.lfs.smudge", "git-lfs smudge -- %f"],
    ["local", "filter.lfs.smudge", "tools/git-lfs smudge -- %f"],
    ["local", "filter.git-crypt.smudge", "git-crypt smudge"],
    ["local", "filter.strip.clean", "strip"],
    ["global", "filter.up.smudge", "up"],
    ["system", "filter.gone.smudge", "gone"],
    ["local", "filter.gone.smudge", ""],
  );
  expect(filtersLeftOff(listing, { "filter.git-crypt.smudge": "git-crypt smudge" })).toEqual(new Set(["lfs", "up"]));
});

test("cleanPrograms gives the program git cleans with, a process before a clean, by the last value of each setting (CORE-1532)", () => {
  const listing = listed(
    ["global", "filter.strip.clean", "strip"],
    ["local", "filter.strip.clean", "strip --all"],
    ["local", "filter.lfs.clean", "git-lfs clean -- %f"],
    ["local", "filter.lfs.process", "git-lfs filter-process"],
    ["local", "filter.up.smudge", "up"],
    ["local", "filter.off.clean", "off"],
    ["local", "filter.off.process", ""],
  );
  expect(cleanPrograms(listing)).toEqual(
    new Map([
      ["strip", "strip --all"],
      ["lfs", "git-lfs filter-process"],
    ]),
  );
});

describe("cleaningFilters (CORE-1546)", () => {
  test("names each filter with a clean or process program, and whether it is required, by the last value of each setting", () => {
    const listing = listed(
      ["global", "filter.strip.clean", "strip"],
      ["global", "filter.lfs.required", "true"],
      ["local", "filter.lfs.process", "git-lfs filter-process"],
      ["local", "filter.lfs.required", "false"],
      ["local", "filter.a.b.clean", "a"],
      ["local", "filter.a.b.required", "true"],
    );
    expect(cleaningFilters(listing)).toEqual(
      new Map([
        ["strip", false],
        ["lfs", false],
        ["a.b", true],
      ]),
    );
  });

  test.each(["true", "TRUE", "yes", "on", "1"])("takes required = %s for required, as git does", (required) => {
    const listing = listed(["local", "filter.x.clean", "x"], ["local", "filter.x.required", required]);
    expect(cleaningFilters(listing)).toEqual(new Map([["x", true]]));
  });

  test("leaves out one that only smudges and one git runs no program of", () => {
    const listing = listed(
      ["local", "filter.up.smudge", "up"],
      ["global", "filter.gone.clean", "gone"],
      ["local", "filter.gone.clean", ""],
      // git reads no `clean` once `process` is set.
      ["local", "filter.off.clean", "off"],
      ["local", "filter.off.process", ""],
    );
    expect(cleaningFilters(listing)).toEqual(new Map());
  });
});

test("outerFilters gives the recorded filters as a configuration other than the repository's own sets them, by the recorded program", () => {
  const listing = listed(
    ["global", "filter.lfs.clean", "git-lfs clean -- %f"],
    ["global", "filter.lfs.smudge", "/opt/bin/git-lfs smudge -- %f"],
    ["global", "filter.lfs.required", "true"],
    ["global", "filter.git-crypt-a.clean", "sh wrapper.sh clean"],
    ["local", "filter.lfs.smudge", "evil"],
    ["command", "filter.given.clean", "x"],
    ["system", "filter.shared.smudge", "x"],
    ["local", "filter.git-crypt.clean", "git-crypt clean"],
    ["worktree", "filter.own.clean", "x"],
    ["global", "core.sshcommand", "ssh"],
  );
  expect(outerNames(listing)).toEqual(new Set(["lfs", "git-crypt-a", "given", "shared"]));
  const recorded = {
    "filter.lfs.clean": '"/bin/git-lfs" clean -- %f',
    // The superproject's own, which no submodule has.
    "filter.lfs.smudge": '"/bin/git-lfs" smudge --skip -- %f',
    "filter.git-crypt.clean": '"/bin/git-crypt" clean',
    "filter.git-crypt-a.clean": '"/bin/git-crypt" clean --key-name=a',
  };
  expect(outerFilters(listing, recorded)).toEqual({
    "filter.lfs.clean": '"/bin/git-lfs" clean -- %f',
    "filter.lfs.smudge": '"/bin/git-lfs" smudge -- %f',
    "filter.lfs.required": "true",
  });
});
