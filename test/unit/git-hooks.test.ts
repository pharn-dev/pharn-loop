import { describe, expect, test } from "vitest";
import { hookNames, withHooksOff } from "../../src/git.js";

describe("hookNames", () => {
  test("names each hook once, a dot, an equals sign or no character in its name included, and passes over a key with no name", () => {
    const listing = [
      "hook.log.command",
      "hook.log.event",
      "hook.my.dotted.event",
      "hook.a=b.command",
      "hook..command",
      "hook.jobs",
      "",
    ];
    expect(hookNames(listing.join("\0"))).toEqual(["log", "my.dotted", "a=b", ""]);
    expect(hookNames("")).toEqual([]);
  });
});

describe("withHooksOff", () => {
  test("turns each hook off after the configuration the environment already passes, and changes no given object", () => {
    const env = { GIT_CONFIG_PARAMETERS: "'hook.log.enabled'='true'" };
    expect(withHooksOff(env, ["log", "a=b", "it's", ""])).toEqual({
      GIT_CONFIG_PARAMETERS:
        "'hook.log.enabled'='true' 'hook.log.enabled'='false' 'hook.a=b.enabled'='false' " +
        "'hook.it'\\''s.enabled'='false' 'hook..enabled'='false'",
    });
    expect(env.GIT_CONFIG_PARAMETERS).toBe("'hook.log.enabled'='true'");
    expect(withHooksOff({}, ["x"])).toEqual({ GIT_CONFIG_PARAMETERS: "'hook.x.enabled'='false'" });
  });

  test("leaves the environment as it is with no hook, and the count the environment passes as it was given", () => {
    const env = { PATH: "/bin" };
    expect(withHooksOff(env, [])).toBe(env);
    for (const count of ["1", "x", "-1", "1.5"]) {
      const given = { GIT_CONFIG_COUNT: count, GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "a" };
      expect(withHooksOff(given, ["log"])).toEqual({ ...given, GIT_CONFIG_PARAMETERS: "'hook.log.enabled'='false'" });
    }
  });
});
