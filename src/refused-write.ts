/**
 * EPERM is what a sandbox on macOS gives, and EROFS a directory that a container or bubblewrap mounts read-only. EACCES
 * is mostly the owner and mode of the directory or of one above it, as an earlier run under sudo can leave them, but
 * Landlock, a sandbox on Linux, gives it too, and nothing in the error tells the two apart.
 */
const REFUSALS: ReadonlySet<string | undefined> = new Set(["EPERM", "EACCES", "EROFS"]);

/**
 * Gives what `write` gives. Where the system refuses that write, throws that it cannot be done in `where`, and `then`, what
 * to do about it: node names only a call and a path (CORE-1641). Any other error, such as a full disk, is thrown as it is.
 */
export function writing<T>(where: string, then: string, write: () => T): T {
  try {
    return write();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (!REFUSALS.has(code)) throw error;
    let why = `as a sandbox can: ${then}`;
    // Names no chmod or chown: the reader can be an agent in a sandbox, where neither lifts the refusal.
    if (code === "EACCES") {
      why =
        `because of the owner and mode of that directory or of one above it, or ${why}. ` +
        "With no sandbox here, the owner and mode are for a person to change";
    }
    throw new Error(`the system refuses to write in ${where} (${code}), ${why}`, { cause: error });
  }
}
