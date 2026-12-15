// Exact versions, as init pins and compares them: `major.minor.patch` with an optional pre-release and build, ordered
// as Semantic Versioning 2.0.0 orders them (https://semver.org/#spec-item-11). An older pharn-loop's init must not
// move a project back, so it has to tell a newer version from an older one. The Claude Code adapter compares the
// version of the agent it starts with its oldest one the same way.

/** An exact version, as `npm install --save-exact` writes it: no range, no tag, no path. */
export const EXACT = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** True when `a` is a newer version than `b`. False when they are the same, or either is not an exact version. */
export function isNewer(a: string, b: string): boolean {
  const left = EXACT.exec(a);
  const right = EXACT.exec(b);
  if (left === null || right === null) return false;
  for (const part of [1, 2, 3]) {
    const difference = Number(left[part]) - Number(right[part]);
    if (difference !== 0) return difference > 0;
  }
  return comparePreRelease(left[4], right[4]) > 0;
}

/** Above zero when pre-release `a` comes after `b`, below when before. A version with none comes after one with any. */
function comparePreRelease(a: string | undefined, b: string | undefined): number {
  if (a === undefined || b === undefined) return a === b ? 0 : a === undefined ? 1 : -1;
  const left = a.split(".");
  const right = b.split(".");
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const one = left[index];
    const other = right[index];
    // With every identifier before it equal, the longer one comes after.
    if (one === undefined) return -1;
    if (other === undefined) return 1;
    const oneIsNumber = /^\d+$/.test(one);
    const otherIsNumber = /^\d+$/.test(other);
    if (oneIsNumber && otherIsNumber) {
      if (Number(one) !== Number(other)) return Number(one) - Number(other);
    } else if (oneIsNumber !== otherIsNumber) {
      // A numeric identifier comes before one with letters.
      return oneIsNumber ? -1 : 1;
    } else if (one !== other) {
      return one < other ? -1 : 1;
    }
  }
  return 0;
}
