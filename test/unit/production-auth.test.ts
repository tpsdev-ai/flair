// The authentication block layered on every census and current-policy Harper
// is the one `flair init` writes, and the drift checks name each key that
// differs (test/helpers/production-auth.ts).
import { describe, expect, test } from "bun:test";
import {
  PRODUCTION_AUTHENTICATION,
  ProductionAuthError,
  authenticationDiffs,
  initAuthentication,
  repoInitAuthentication,
  withProductionAuth,
} from "../helpers/production-auth";

const messageOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  return "no error";
};

describe("production authentication", () => {
  test("the layered block is exactly the block flair init writes", () => {
    expect(authenticationDiffs(repoInitAuthentication(), PRODUCTION_AUTHENTICATION, "the layered block sets", true)).toEqual([]);
    expect(PRODUCTION_AUTHENTICATION).toEqual({ authorizeLocal: false, enableSessions: true });
  });

  test("the serverEnv carries the block and removes ambient overrides", () => {
    const env = withProductionAuth({ FLAIR_MCP_OAUTH: "true" });
    expect(JSON.parse(env.HARPER_SET_CONFIG!)).toEqual({ authentication: { authorizeLocal: false, enableSessions: true } });
    expect(env.FLAIR_MCP_OAUTH).toBe("true");
    for (const name of ["AUTHENTICATION_AUTHORIZELOCAL", "AUTHENTICATION_ENABLESESSIONS", "DEV_MODE"]) {
      expect(Object.prototype.hasOwnProperty.call(env, name)).toBe(true);
      expect(env[name]).toBeUndefined();
    }
    expect(messageOf(() => withProductionAuth({ HARPER_SET_CONFIG: "{}" }))).toContain("already sets HARPER_SET_CONFIG");
  });

  test("a differing key is named, for the layered block and for a running instance", () => {
    const init = { authorizeLocal: false, enableSessions: true };
    expect(authenticationDiffs(init, { authorizeLocal: true, enableSessions: true }, "the layered block sets", true)).toEqual([
      "authentication.authorizeLocal: flair init writes false, the layered block sets true",
    ]);
    expect(authenticationDiffs(init, { enableSessions: true, cacheTTL: 30000 }, "the running instance has", false)).toEqual([
      "authentication.authorizeLocal: flair init writes false, the running instance has (unset)",
    ]);
    expect(authenticationDiffs(init, { ...init, extra: 1 }, "the layered block sets", true)).toEqual([
      "authentication.extra: flair init writes (unset), the layered block sets 1",
    ]);
  });

  test("flair init's source is read literally, and every block in it must agree", () => {
    const one = 'const a = JSON.stringify({ authentication: { authorizeLocal: false, enableSessions: true } });';
    expect(initAuthentication(one, "i.ts")).toEqual({ authorizeLocal: false, enableSessions: true });
    expect(messageOf(() => initAuthentication(`${one}\nconst b = { authentication: { authorizeLocal: true, enableSessions: true } };`, "i.ts"))).toContain(
      "i.ts: authentication blocks differ: i.ts:1",
    );
    expect(messageOf(() => initAuthentication("const a = { http: { port: 1 } };", "i.ts"))).toContain("i.ts: no authentication block found");
    expect(messageOf(() => initAuthentication("const a = { authentication: { authorizeLocal: flag } };", "i.ts"))).toContain("authentication value is not a literal: flag");
    expect(messageOf(() => initAuthentication("const a = { authentication: base };", "i.ts"))).toContain("authentication is not an object literal");
    expect(messageOf(() => initAuthentication("const a = { authentication: { ...base } };", "i.ts"))).toContain("authentication entry is not a literal property");
    expect(new ProductionAuthError("x").name).toBe("ProductionAuthError");
  });

  test("every launch configuration is read, including a shorthand authentication entry", () => {
    const first = 'const a = JSON.stringify({ authentication: { authorizeLocal: false, enableSessions: true } });\nspawn({ HARPER_SET_CONFIG: a });';
    expect(initAuthentication(first, "i.ts")).toEqual({ authorizeLocal: false, enableSessions: true });
    const second = 'const authentication = { authorizeLocal: true, enableSessions: true };\nconst setConfig = JSON.stringify({ authentication });\nwrite({ setConfig });';
    expect(messageOf(() => initAuthentication(`${first}\n${second}`, "i.ts"))).toContain("i.ts: authentication blocks differ");
    expect(messageOf(() => initAuthentication(`${first}\nwrite({ setConfig: build() });`, "i.ts"))).toContain("setConfig is not resolved to JSON.stringify of an object literal");
    expect(messageOf(() => initAuthentication(`${first}\nconst c = JSON.stringify({ rootPath: "/d" });\nspawn({ HARPER_SET_CONFIG: c });`, "i.ts"))).toContain("HARPER_SET_CONFIG carries no authentication entry");
  });

  test("a binding that is not const, or is assigned again, is unresolved", () => {
    const launch = "const setConfig = JSON.stringify({ authentication });\nwrite({ setConfig });";
    const reassigned = `let authentication = { authorizeLocal: false, enableSessions: true };\nauthentication = { authorizeLocal: true, enableSessions: true };\n${launch}`;
    expect(messageOf(() => initAuthentication(reassigned, "i.ts"))).toContain("i.ts:3: authentication is unresolved: its declaration at i.ts:1 is not const");
    const constReassigned = reassigned.replace("let authentication", "const authentication");
    expect(messageOf(() => initAuthentication(constReassigned, "i.ts"))).toContain("i.ts:3: authentication is unresolved: it is assigned again at i.ts:2");
    const destructured = `const authentication = { authorizeLocal: false, enableSessions: true };\n({ authentication } = other);\n${launch}`;
    expect(messageOf(() => initAuthentication(destructured, "i.ts"))).toContain("authentication is unresolved: it is assigned again at i.ts:2");
    expect(initAuthentication(`const authentication = { authorizeLocal: false, enableSessions: true };\n${launch}`, "i.ts")).toEqual({ authorizeLocal: false, enableSessions: true });
  });

  test("a reassigned launch binding is unresolved, whether by assignment, compound assignment or increment", () => {
    const block = "{ authorizeLocal: false, enableSessions: true }";
    const differing = `let cfg = { authentication: ${block} };\ncfg = { authentication: { authorizeLocal: true, enableSessions: true } };\nspawn({ HARPER_SET_CONFIG: JSON.stringify(cfg) });`;
    expect(messageOf(() => initAuthentication(differing, "i.ts"))).toContain("i.ts:3: cfg is unresolved: its declaration at i.ts:1 is not const");
    const dropped = `const cfg = { authentication: ${block} };\ncfg = { rootPath: "/d" };\nspawn({ HARPER_SET_CONFIG: JSON.stringify(cfg) });`;
    expect(messageOf(() => initAuthentication(dropped, "i.ts"))).toContain("i.ts:3: cfg is unresolved: it is assigned again at i.ts:2");
    const compound = `const setConfig = JSON.stringify({ authentication: ${block} });\nsetConfig += "";\nwrite({ setConfig });`;
    expect(messageOf(() => initAuthentication(compound, "i.ts"))).toContain("i.ts:3: setConfig is unresolved: it is assigned again at i.ts:2");
    const orAssign = compound.replace('setConfig += "";', 'setConfig ||= "";');
    expect(messageOf(() => initAuthentication(orAssign, "i.ts"))).toContain("i.ts:3: setConfig is unresolved: it is assigned again at i.ts:2");
    const increment = compound.replace('setConfig += "";', "setConfig++;");
    expect(messageOf(() => initAuthentication(increment, "i.ts"))).toContain("i.ts:3: setConfig is unresolved: it is assigned again at i.ts:2");
  });
});
