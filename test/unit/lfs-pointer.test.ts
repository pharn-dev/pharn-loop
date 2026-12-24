// CORE-1345: a file a round's checkout writes otherwise than the commit holds it counts as the commit's when it is in
// Git LFS and holds what its pointer names. Only a pointer of the v1 spec, with no extension, names anything.
import { describe, expect, test } from "vitest";
import {
  lfsPointer,
  notAsCommittedMessage,
  recordedOtherwiseMessage,
  takenForOneMessage,
  unknownFilterMessage,
} from "../../src/git.js";

const OID = "4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393";
const VALID = `version https://git-lfs.github.com/spec/v1\noid sha256:${OID}\nsize 12345\n`;

describe("lfsPointer", () => {
  test("reads a Git LFS pointer of the v1 spec, and nothing else", () => {
    expect(lfsPointer(Buffer.from(VALID))).toEqual({ oid: OID, size: 12345 });
    expect(lfsPointer(Buffer.from(VALID.replace("size 12345", "size 0")))).toEqual({ oid: OID, size: 0 });
    const refused = [
      // An extension, which names a program that turns the content into other bytes.
      VALID.replace("oid ", "ext-0-foo sha256:0000000000000000000000000000000000000000000000000000000000000000\noid "),
      VALID.replace("oid ", "OID "),
      VALID.replace(OID, OID.toUpperCase()),
      VALID.replaceAll("\n", "\r\n"),
      VALID.replace("size 12345\n", ""),
      VALID.replace("size 12345", "size 012345"),
      VALID.replace("size 12345", "size -1"),
      VALID.replace("size 12345", "size 99999999999999999999"),
      VALID.slice(0, -1),
      `oid sha256:${OID}\nversion https://git-lfs.github.com/spec/v1\nsize 12345\n`,
      VALID.replace("spec/v1", "spec/v2"),
      VALID.replace("sha256:", "sha1:"),
      `${VALID}extra 1\n`,
      VALID.replace("size 12345", "size 12345 "),
      "",
    ];
    for (const text of refused) expect(lfsPointer(Buffer.from(text)), JSON.stringify(text)).toBeNull();
    // More than 1024 bytes is never a pointer, whatever it holds.
    expect(lfsPointer(Buffer.concat([Buffer.from(VALID), Buffer.alloc(1024)]))).toBeNull();
  });
});

describe("notAsCommittedMessage", () => {
  test("names each file, at most ten, and counts the rest", () => {
    expect(notAsCommittedMessage(["src/calc.js"])).toMatch(
      /^git wrote "src\/calc.js" otherwise than the commit holds it: /,
    );
    const many = Array.from({ length: 12 }, (_, at) => `f${at}`);
    const said = notAsCommittedMessage(many);
    expect(said).toMatch(/^git wrote "f0", "f1", .*"f9" and 2 more otherwise than the commit holds them: /);
    expect(said).not.toContain('"f10"');
    expect(said).toContain("goes in a .gitattributes the commit holds");
  });
});

describe("takenForOneMessage (CORE-1372)", () => {
  test("names both paths, says to rename one, and names no attribute", () => {
    expect(takenForOneMessage(new Map([["src/Impl.js", ["src/Impl.js", "src/impl.js"]]]))).toBe(
      'git wrote "src/Impl.js" otherwise than the commit holds it: the file system takes "src/Impl.js" and ' +
        '"src/impl.js" for one path, and holds only one of the two. Rename one, or run on a file system that tells them ' +
        "apart, as Linux's do",
    );
  });

  test("names the directory a file is in when that is what the file system takes for another path", () => {
    expect(takenForOneMessage(new Map([["src/Foo/x.js", ["src/Foo", "src/foo"]]]))).toContain(
      'git wrote "src/Foo/x.js" otherwise than the commit holds it: the file system takes "src/Foo" and "src/foo" for one ',
    );
  });

  test("shows two names that look the same by their characters' escapes, and others as they are", () => {
    const taken = (path: string, other: string): string => takenForOneMessage(new Map([[path, [path, other]]]));
    expect(taken("cafe\u0301.js", "caf\u00e9.js")).toContain('takes "cafe\\u0301.js" and "caf\\u00e9.js" for one path');
    expect(taken("\u212a.js", "K.js")).toContain('takes "\\u212a.js" and "K.js" for one path');
    expect(taken("\u00c9.js", "\u00e9.js")).toContain('takes "\u00c9.js" and "\u00e9.js" for one path');
  });

  test("names each file that is not on disk, at most ten, and one pair", () => {
    const said = takenForOneMessage(new Map(Array.from({ length: 12 }, (_, at) => [`F${at}`, [`F${at}`, `f${at}`]])));
    expect(said).toMatch(
      /^git wrote "F0", "F1", .*"F9" and 2 more otherwise than the commit holds them: the file system takes two paths of the commit for one, such as "F0" and "f0", and holds only one of the two\. /,
    );
    expect(said).not.toContain('"F10"');
  });
});

describe("the messages of a base run refuses (CORE-1370)", () => {
  test("unknownFilterMessage names each file and each filter once, and offers no remedy", () => {
    const said = unknownFilterMessage(["a.key", "b.key", "c.x"], ["rot", "rot", "enc"]);
    expect(said).toMatch(/^git wrote "a\.key", "b\.key", "c\.x" with the filters enc, rot: /);
    expect(said).toMatch(/a run cannot start from this base$/);
  });

  test("recordedOtherwiseMessage names each file, at most ten, and says what to commit", () => {
    const said = recordedOtherwiseMessage(Array.from({ length: 11 }, (_, at) => `f${at}`));
    expect(said).toMatch(
      /^git would record "f0", .*"f9" and 1 more otherwise than the base holds them once checked out: /,
    );
    expect(said).toContain("git add --renormalize :/ in the checkout, after git sparse-checkout disable");
  });
});
