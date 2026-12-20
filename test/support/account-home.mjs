// Takes the home directory of the operating system's account away from every test, so none can read or write the
// developer's own acceptances of this host (src/host-acceptance.ts). vitest loads this file in each worker before a
// test file (`setupFiles`), and it puts itself in NODE_OPTIONS, so every Node process a test starts, the built binary
// above all, loads it too. `os.userInfo()` then names the directory that PHARN_LOOP_TEST_ACCOUNT_HOME holds, by default one that
// cannot be created. The product reads no such variable: only this file does.
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

const { userInfo } = os;
os.userInfo = (options) => ({
  ...userInfo(options),
  homedir: process.env.PHARN_LOOP_TEST_ACCOUNT_HOME ?? `${os.devNull}/no-account-home`,
});
syncBuiltinESMExports();

const load = `--import=${import.meta.url}`;
const options = process.env.NODE_OPTIONS ?? "";
if (!options.split(" ").includes(load)) process.env.NODE_OPTIONS = `${options} ${load}`.trim();
