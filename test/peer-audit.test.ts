import { describe, expect, test } from "bun:test";
import { Option, Schema } from "effect";
import {
  HOST,
  Installed,
  WORKFLOW,
  fixtureAdapters,
  fixtureEnvironment,
  peerFailures,
  peerPlan,
  type Versions,
} from "../tools/resource-cli/modules/peer-audit/plan";

const ranges = { effect: "^4.1.7", convex: "^1.48.0" };

describe("the installed connector's runtime dependencies", () => {
  test("passes only the fixture environment to child processes", () => {
    const parent = { PATH: "/bin", HOME: "/runner", GITHUB_TOKEN: "test", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "test", LIVE_TESTS: "1" };
    expect(fixtureEnvironment(parent, "/fixture")).toEqual({
      extendEnv: false,
      env: { PATH: "/bin", HOME: "/fixture", CI: "true", TZ: "UTC" },
    });
  });

  test("keeps the advertised minimum, the fresh range resolution and the organization's exact pins distinct", () => {
    expect(peerPlan(ranges, {})).toEqual({
      errors: [],
      minimum: { effect: "4.1.7", convex: "1.48.0" },
      newest: ranges,
      host: { effect: "4.1.7", convex: "1.51.0" },
    });
    const workflow = peerPlan({ ...ranges, [WORKFLOW]: "^7.2.0" }, {});
    expect(Option.fromUndefinedOr(workflow.minimum[WORKFLOW])).toEqual(Option.some("7.2.0"));
    expect(Option.fromUndefinedOr(workflow.newest[WORKFLOW])).toEqual(Option.some("^7.2.0"));
  });

  test("use the organization adapter for Effect 4.1.7 and leave newer installations independent", () => {
    expect(fixtureAdapters(HOST)).toEqual({ "@effect/platform-bun": "4.1.7" });
    expect(fixtureAdapters(peerPlan(ranges, {}).minimum)).toEqual({ "@effect/platform-bun": "4.1.7" });
    expect(fixtureAdapters({ ...HOST, effect: "4.2.2" })).toEqual({});
  });

  const invalid: Array<{ reason: string; peers: Versions; deps: Versions }> = [
    { reason: "exact dependency", peers: ranges, deps: { effect: "4.1.7" } },
    { reason: "missing peer", peers: { convex: "^1.48.0" }, deps: {} },
    { reason: "unsupported range", peers: { ...ranges, effect: "latest" }, deps: {} },
    { reason: "host excluded", peers: { ...ranges, effect: "^4.2.2" }, deps: {} },
  ];
  test.each(invalid)("rejects $reason", ({ peers, deps }) => {
    expect(peerPlan(peers, deps).errors.length).toBeGreaterThan(0);
  });

  test.each([
    { reason: "a silent upgrade", name: "effect", version: "4.2.2", atRoot: true },
    { reason: "a second path at the same version", name: "effect", version: "4.1.7", atRoot: false },
    { reason: "a nested Convex", name: "convex", version: "1.52.0", atRoot: false },
  ])("rejects $reason", ({ name, version, atRoot }) => {
    const installed = Schema.decodeUnknownSync(Installed)({ name, version });
    expect(peerFailures({ installed, location: name, atRoot, selected: HOST })).toHaveLength(1);
  });

  test("an unsatisfied transitive peer fails even when Bun installs a single copy", () => {
    const manifest = { name: "@effect/platform-bun", version: "4.2.2", peerDependencies: { effect: "^4.2.2" } };
    const installed = Schema.decodeUnknownSync(Installed)(manifest);
    expect(Schema.encodeSync(Installed)(installed)).toEqual(manifest);
    const input = { installed, location: manifest.name, atRoot: true };
    expect(peerFailures({ ...input, selected: HOST })).toEqual(["@effect/platform-bun needs effect ^4.2.2, installed 4.1.7"]);
    expect(peerFailures({ ...input, selected: { ...HOST, effect: "4.2.2" } })).toEqual([]);
  });
});
