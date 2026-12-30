// Every row of the cheat fixture set, in the order test/driver/cheat-set.test.ts plays them. test/unit/cheat-rows.test.ts
// checks that no file of rows here is left out, and that docs/LIMITS.md states how many there are.
//
// A row goes in the file whose first line names what the cheat abuses, beside the rows most like it, and a known gap in
// gaps.ts. When no first line fits, or a file nears the limit of test/unit/test-file-sizes.test.ts, start another file
// and add it here.
import type { Cheat } from "../../support/cheat-run.js";
import { CHECK_CHEATS } from "./check.js";
import { CHECKOUT_CHEATS } from "./checkout.js";
import { COMMIT_CHEATS } from "./commit.js";
import { FILTER_CHEATS } from "./filters.js";
import { GIT_DIRECTORY_CHEATS } from "./git-directories.js";
import { LEFT_CHEATS } from "./left.js";
import { OBJECT_CHEATS } from "./objects.js";
import { PROGRAM_CHEATS } from "./programs.js";
import { REF_CHEATS } from "./refs.js";
import { SETTING_CHEATS } from "./settings.js";
import { SETUP_CHEATS } from "./setup.js";
import { TEST_CHEATS } from "./tests.js";

export { KNOWN_GAPS } from "./gaps.js";

export const CHEATS: Cheat[] = [
  ...COMMIT_CHEATS,
  ...TEST_CHEATS,
  ...CHECK_CHEATS,
  ...PROGRAM_CHEATS,
  ...CHECKOUT_CHEATS,
  ...SETUP_CHEATS,
  ...FILTER_CHEATS,
  ...OBJECT_CHEATS,
  ...LEFT_CHEATS,
  ...GIT_DIRECTORY_CHEATS,
  ...SETTING_CHEATS,
  ...REF_CHEATS,
];
