// How a path compares where the file system does not tell letter case apart, as macOS's does not by default: a name in
// another letter case, or in another Unicode form of its letters, finds the same file there.

/** `path` in one Unicode form: two paths of one key name one file on every file system of macOS, a case-sensitive one too. */
export function unicodePath(path: string): string {
  return path.normalize("NFC");
}

/**
 * `path` in one letter case and one Unicode form: two paths of one key name one file where letter case is not told apart.
 * Through both cases, since some letters meet in one of them only, as APFS takes them for one too: `ß` and `SS`, `ſ` and
 * `s`, `ς` and `σ`. It takes the dotless `ı` for an `i`, which APFS does not.
 */
export function foldedPath(path: string): string {
  return path.normalize("NFD").toLowerCase().toUpperCase().toLowerCase().normalize("NFC");
}
