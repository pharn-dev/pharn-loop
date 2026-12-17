import { describe, expect, test } from "vitest";
import { hookNames, withHooksOff } from "../../src/git.js";

describe("hookNames", () => {
  test("names each hook once, a dot or an equals sign in its name included, and passes over a key with no name", () => {
    const listing = ["hook.log.command", "hook.log.event", "hook.my.dotted.event", "hook.a=b.command", "hook.jobs", ""];
    expect(hookNames(listing.join("\0"))).toEqual(["log", "my.dotted", "a=b"]);
    expect(hookNames("")).toEqual([]);
  });
});

describe("withHooksOff", () => {
  test("turns each hook off after the configuration the environment already passes, and changes no given object", () => {
    const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "a" };
    expect(withHooksOff(env, ["log", "a=b"])).toEqual({
      ...env,
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_1: "hook.log.enabled",
      GIT_CONFIG_VALUE_1: "false",
      GIT_CONFIG_KEY_2: "hook.a=b.enabled",
      GIT_CONFIG_VALUE_2: "false",
    });
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(withHooksOff({}, ["x"])).toEqual({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "hook.x.enabled",
      GIT_CONFIG_VALUE_0: "false",
    });
  });

  test("leaves the environment as it is with no hook, or with a count git cannot read", () => {
    const env = { PATH: "/bin" };
    expect(withHooksOff(env, [])).toBe(env);
    for (const count of ["x", "-1", "1.5"]) {
      const bad = { GIT_CONFIG_COUNT: count };
      expect(withHooksOff(bad, ["log"])).toBe(bad);
    }
  });
});
