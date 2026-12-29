/**
 * EPERM is what a sandbox on macOS gives, EROFS a directory that a container or bubblewrap mounts read-only, and EACCES
 * the directory's own mode.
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
    throw new Error(`the system refuses to write in ${where} (${code}), as a sandbox can: ${then}`, { cause: error });
  }
}
