import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Effect } from "effect";
import { v } from "convex/values";
import { answered, conforms } from "./answers";
import { segmentedId } from "./ids";
import { defineConnector } from "./connector";
import { calls, exchanges, overrides, sampleBlob, sampleHost, sampleSystem, sampleSecondToken, sampleToken } from "../../testing/sample/system";
import * as connection from "../../testing/sample/connection";
import * as repositories from "../../testing/sample/repositories";
import schema from "../../testing/sample/schema";

/** A connector's functions on an in-memory Convex, with a system that records every call that reached it. */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": async () => connection,
  "/convex/repositories.ts": async () => repositories,
};

const CONNECTION_KEY = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
const JOB = { repository: { id: "1", owner: "acme", name: "site" }, environment: "latest", step: "deploy" as const, idToken: null };
const READER = { holder: "repository:reader", organization: "org" };

const action = (name: string) => makeFunctionReference<"action">(name);
const mutation = (name: string) => makeFunctionReference<"mutation">(name);
const query = (name: string) => makeFunctionReference<"query">(name);

let t: TestConvex<typeof schema>;
let previousKey: string | undefined;

beforeEach(() => {
  previousKey = process.env["CONNECTION_KEY"];
  process.env["CONNECTION_KEY"] = CONNECTION_KEY;
  calls.length = 0;
  exchanges.length = 0;
  for (const name of Object.keys(overrides)) Reflect.deleteProperty(overrides, name);
  t = convexTest(schema, modules);
});
afterEach(() => {
  if (previousKey === undefined) delete process.env["CONNECTION_KEY"];
  else process.env["CONNECTION_KEY"] = previousKey;
});

const connect = async (code = "lasting", reach: Array<string> = ["Acme"]): Promise<string> => {
  const answer = await t.action(action("connection:connect"), { organization: "org", reach, blob: JSON.stringify({ code }) });
  expect(answer).toMatchObject({ status: "connected" });
  return answer.connection;
};
const allow = (id: string, holder: string, grants: Array<{ resourceType: string; instance: string; permission: string; immutableId?: string }>, organization = "org") =>
  t.mutation(mutation("connection:allow"), { connection: id, organization, holder, grants });
const reads = (instance: string) => [{ resourceType: "repository", instance, permission: "read" }];
const get = (id: string, repository = "acme/site", caller = READER) => t.action(action("repositories:get"), { connection: id, caller, id: repository });

test("one sign-in serves two organizations, with grants and disconnect local to each", async () => {
  const uses = [{ organization: "org", reach: ["Acme"] }, { organization: "other-org", reach: ["Other"] }];
  const result = await t.action(action("connection:connectShared"), { owner: "account", uses, blob: JSON.stringify({ code: "lasting" }) });
  expect(result).toMatchObject({ status: "connected" });
  const id = result.connection;
  expect(exchanges).toEqual(["lasting"]);
  for (const { organization } of uses) {
    expect(await t.query(query("connection:ofOrganization"), { organization })).toEqual({ status: "connected", connection: id });
  }
  const other = { ...READER, organization: "other-org" };
  await allow(id, READER.holder, reads("*"));
  expect(await get(id, "other/site", other)).toMatchObject({ status: "refused" });
  await allow(id, other.holder, reads("*"), other.organization);
  expect(await get(id, "acme/site")).toMatchObject({ status: "found" });
  expect(await get(id, "other/site", other)).toMatchObject({ status: "found" });
  expect(await get(id, "acme/site", other)).toMatchObject({ status: "refused" });
  expect(await get(id, "other/site")).toMatchObject({ status: "refused" });
  expect(await t.action(action("connection:disconnect"), { organization: "org", connection: id })).toEqual({ status: "disconnected" });
  expect(await t.query(query("connection:ofOrganization"), { organization: "org" })).toEqual({ status: "missing" });
  expect(await get(id, "acme/site")).toMatchObject({ status: "refused" });
  expect(await get(id, "other/site", other)).toMatchObject({ status: "found" });
  expect(calls.map(({ name }) => name)).toEqual(["get", "get", "get"]);
});

describe("a call without a grant", () => {
  test("is refused, and never reaches the system", async () => {
    const id = await connect();
    expect(await get(id)).toMatchObject({ status: "refused", reason: expect.stringContaining("has no grant of \"read\"") });
    expect(calls).toEqual([]);
  });

  test("is refused for a grant of another permission, resource or holder", async () => {
    const id = await connect();
    await allow(id, READER.holder, [{ resourceType: "repository", instance: "acme/site", permission: "provision" }]);
    expect(await get(id)).toMatchObject({ status: "refused" });
    await allow(id, READER.holder, reads("acme/other"));
    expect(await get(id)).toMatchObject({ status: "refused" });
    await allow(id, READER.holder, reads("acme/site"));
    expect(await get(id, "acme/site", { holder: "repository:someone-else", organization: "org" })).toMatchObject({ status: "refused" });
    expect(calls).toEqual([]);
  });
});

test("a caller of another organization is refused, holding the same grant, in the words of a missing connection", async () => {
  const id = await connect();
  await allow(id, READER.holder, reads("acme/site"));
  expect(await get(id, "acme/site", { ...READER, organization: "other-org" })).toEqual({ status: "refused", reason: "the connection doesn't exist" });
  expect(await t.action(action("connection:issue"), { connection: id, caller: { ...READER, organization: "other-org" }, grant: reads("acme/site")[0], job: JOB })).toMatchObject({ status: "refused" });
  expect(calls).toEqual([]);
});

describe("a call with a grant", () => {
  test("reaches the system, with the connection's token, and answers what it answered", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("acme/site"));
    expect(await get(id)).toEqual({ status: "found", resource: { id: "acme/site", name: "site" } });
    expect(calls).toMatchObject([{ name: "get", token: sampleToken }]);
  });

  test("compares ids by their one spelling, stored and asked", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("ACME/Site"));
    expect(await get(id, "acme/SITE")).toMatchObject({ status: "found", resource: { id: "acme/site" } });
  });

  test("of \"*\" covers every resource of its type and no other permission", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    expect(await get(id, "acme/anything")).toMatchObject({ status: "found" });
    expect(await t.action(action("repositories:remove"), { connection: id, caller: READER, id: "acme/anything" })).toMatchObject({ status: "refused" });
  });

  test("is replaced whole by allow, so a grant taken away is gone", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("acme/site"));
    await allow(id, READER.holder, []);
    expect(await get(id)).toMatchObject({ status: "refused" });
  });

  test("of a resource type or permission the connector doesn't have can't be made", async () => {
    const id = await connect();
    expect(allow(id, READER.holder, [{ resourceType: "repository", instance: "*", permission: "own" }])).rejects.toThrow("has no permission");
    expect(allow(id, READER.holder, [{ resourceType: "team", instance: "*", permission: "read" }])).rejects.toThrow("has no permission");
  });
});

describe("a connection's reach", () => {
  test("refuses what is outside it, though the grant covers it", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    expect(await get(id, "other/site")).toMatchObject({ status: "refused", reason: expect.stringContaining("doesn't reach") });
    expect(await t.action(action("repositories:list"), { connection: id, caller: READER, parent: { organization: "other" } })).toMatchObject({ status: "refused" });
    expect(calls).toEqual([]);
  });

  test("of \"*\" reaches every name", async () => {
    const id = await connect("lasting", ["*"]);
    await allow(id, READER.holder, reads("*"));
    expect(await get(id, "other/site")).toMatchObject({ status: "found" });
  });

  test("can't be empty", async () => {
    expect(await t.action(action("connection:connect"), { organization: "org", reach: [], blob: JSON.stringify({ code: "lasting" }) })).toMatchObject({ status: "refused" });
  });
});

describe("create", () => {
  test("is decided on the spec's id, before anything is created", async () => {
    const id = await connect();
    const create = (organization: string) => t.action(action("repositories:create"), { connection: id, caller: READER, spec: { organization, name: "new" } });
    await allow(id, READER.holder, [{ resourceType: "repository", instance: "acme/new", permission: "provision" }]);
    expect(await create("acme")).toMatchObject({ status: "ready", resource: { id: "acme/new" } });
    expect(await create("other")).toMatchObject({ status: "refused", reason: expect.stringContaining("doesn't reach") });
    expect(calls.map(({ name }) => name)).toEqual(["create"]);
  });
});

describe("list", () => {
  test("needs the type's grant on every resource, not one of them", async () => {
    const id = await connect();
    const list = () => t.action(action("repositories:list"), { connection: id, caller: READER, parent: { organization: "acme" } });
    await allow(id, READER.holder, reads("acme/site"));
    expect(await list()).toMatchObject({ status: "refused" });
    await allow(id, READER.holder, reads("*"));
    expect(await list()).toEqual({ status: "listed", resources: [{ id: "acme/one", name: "one" }] });
  });
});

describe("a type's own operation", () => {
  test("needs its own grant and takes its own arguments", async () => {
    const id = await connect();
    const link = () => t.action(action("repositories:archiveLink"), { connection: id, caller: READER, id: "acme/site", ref: "main" });
    expect(await link()).toMatchObject({ status: "refused" });
    await allow(id, READER.holder, reads("acme/site"));
    expect(await link()).toEqual({ status: "issued", url: "https://example.test/acme/site/main" });
  });
});

describe("the sealed credential", () => {
  test("is stored only sealed, and is in no answer of any function", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    const answers = [
      await t.query(query("connection:status"), { connection: id, organization: "org" }),
      await get(id),
      await t.action(action("connection:issue"), { connection: id, caller: READER, grant: reads("acme/site")[0], job: JOB }),
    ];
    const stored = await t.run(async (ctx) => await ctx.db.query("connections").collect());
    for (const text of [JSON.stringify(answers), JSON.stringify(stored)]) {
      expect(text).not.toContain(sampleToken);
      expect(text).not.toContain(sampleBlob);
    }
    expect(stored).toHaveLength(1);
  });

  test("can't be used without the key it was sealed under", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(8)))}`;
    expect(await get(id)).toMatchObject({ status: "refused", reason: expect.stringContaining("can't be opened") });
    process.env["CONNECTION_KEY"] = `2:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
    expect(await get(id)).toMatchObject({ status: "refused", reason: expect.stringContaining("another version") });
    delete process.env["CONNECTION_KEY"];
    expect(await get(id)).toMatchObject({ status: "refused", reason: expect.stringContaining("isn't a usable key") });
    expect(calls).toEqual([]);
  });

  test("is refused, and nothing is stored, when the system refuses it or there is no key", async () => {
    const connectWith = (code: string) => t.action(action("connection:connect"), { organization: "org", reach: ["acme"], blob: JSON.stringify({ code }) });
    expect(await connectWith("bad")).toEqual({ status: "refused", reason: "connecting failed: the account refused the credential" });
    delete process.env["CONNECTION_KEY"];
    expect(await connectWith("lasting")).toMatchObject({ status: "refused" });
    expect(await t.run(async (ctx) => await ctx.db.query("connections").collect())).toEqual([]);
  });

  test("is refreshed before it ends, stored before it is used, and refreshed once", async () => {
    const id = await connect("expiring");
    await allow(id, READER.holder, reads("*"));
    const before = await t.run(async (ctx) => (await ctx.db.query("connections").first())?.sealed);
    expect(await get(id)).toMatchObject({ status: "found" });
    expect(calls.map(({ name, token }) => ({ name, token }))).toEqual([{ name: "refresh", token: sampleToken }, { name: "get", token: `${sampleToken}-renewed` }]);
    expect(await t.run(async (ctx) => (await ctx.db.query("connections").first())?.sealed)).not.toBe(before);
    expect(await get(id)).toMatchObject({ status: "found" });
    expect(calls.filter(({ name }) => name === "refresh")).toHaveLength(1);
  });

  test("is refreshed by one caller at a time", async () => {
    const id = await connect("expiring");
    const stored = await t.run(async (ctx) => await ctx.db.query("connections").first());
    const claim = () => t.mutation(mutation("connection:beginRefresh"), { connection: id, sealed: stored!.sealed, now: Date.now() });
    expect(await claim()).toBe("mine");
    expect(await claim()).toBe("waiting");
    expect(await t.mutation(mutation("connection:beginRefresh"), { connection: id, sealed: "another", now: Date.now() + 300_000 })).toBe("waiting");
  });
});

describe("issue", () => {
  const issue = (id: string, grant: { resourceType: string; instance: string; permission: string }) =>
    t.action(action("connection:issue"), { connection: id, caller: READER, grant, job: JOB });

  test("needs the grant, and gives what the system made for that job", async () => {
    const id = await connect();
    const grant = reads("acme/site")[0]!;
    expect(await issue(id, grant)).toMatchObject({ status: "refused" });
    await allow(id, READER.holder, [grant]);
    expect(await issue(id, grant)).toEqual({ status: "issued", variables: { SAMPLE_LINK: "link-for-site" }, expiresAt: 1_000 });
  });

  test("is made for one resource in reach, whatever the holder has on every one", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    expect(await issue(id, reads("*")[0]!)).toMatchObject({ status: "refused" });
    expect(await issue(id, reads("other/site")[0]!)).toMatchObject({ status: "refused", reason: expect.stringContaining("doesn't reach") });
    expect(await issue(id, { resourceType: "team", instance: "acme/site", permission: "read" })).toMatchObject({ status: "refused" });
    expect(calls).toEqual([]);
  });

  test("tells apart a job that may not from a system that can't make it yet", async () => {
    const id = await connect();
    await allow(id, READER.holder, [{ resourceType: "repository", instance: "acme/site", permission: "provision" }]);
    expect(await issue(id, { resourceType: "repository", instance: "acme/site", permission: "provision" })).toMatchObject({ status: "unavailable" });
  });
});

describe("an id", () => {
  const hostile = ["acme/../other/site", "acme/..", "acme/a/b", "acme/%2e%2e", "acme/a%2fb", "acme\\site", "acme/si te", "acme/site\u0000", "acme/*", "*", " *", "acme/", "/site", ""];
  test("that is no name the system allows is refused everywhere, and never reaches the system", async () => {
    const id = await connect("lasting", ["*"]);
    await allow(id, READER.holder, [...reads("*"), { resourceType: "repository", instance: "*", permission: "administer" }]);
    for (const text of hostile) {
      expect(await get(id, text)).toMatchObject({ status: "refused" });
      expect(await t.action(action("repositories:remove"), { connection: id, caller: READER, id: text })).toMatchObject({ status: "refused" });
      expect(await t.action(action("repositories:archiveLink"), { connection: id, caller: READER, id: text, ref: "main" })).toMatchObject({ status: "refused" });
      expect(await t.action(action("connection:issue"), { connection: id, caller: READER, grant: reads(text)[0], job: JOB })).toMatchObject({ status: "refused" });
    }
    expect(calls).toEqual([]);
  });

  test("that is none can't be granted", async () => {
    const id = await connect();
    for (const text of hostile.filter((one) => one !== "*")) expect(allow(id, READER.holder, reads(text))).rejects.toThrow("no repository id");
  });

  test("of a spec is the one the system gets, however its fields divide it", async () => {
    const id = await connect("lasting", ["*"]);
    await allow(id, READER.holder, [{ resourceType: "repository", instance: "*", permission: "provision" }]);
    const create = (organization: string, name: string) => t.action(action("repositories:create"), { connection: id, caller: READER, spec: { organization, name } });
    for (const spec of [{ organization: "acme/a", name: "b" }, { organization: "acme", name: "a/b" }, { organization: "acme", name: ".." }]) expect(await create(spec.organization, spec.name)).toMatchObject({ status: "refused" });
    expect(await create("acme", "New")).toMatchObject({ status: "ready" });
    expect(calls).toMatchObject([{ name: "create", input: { organization: "acme", name: "New" } }]);
  });

  test("a listing is under is parsed too", async () => {
    const id = await connect("lasting", ["*"]);
    await allow(id, READER.holder, reads("*"));
    expect(await t.action(action("repositories:list"), { connection: id, caller: READER, parent: { organization: "acme/../other" } })).toMatchObject({ status: "refused" });
    expect(calls).toEqual([]);
  });
});

describe("a call that touches another resource", () => {
  const administers = (instance: string) => ({ resourceType: "repository", instance, permission: "administer" });
  test("an update needs the grant for the id it results in", async () => {
    const id = await connect();
    const rename = (name: string) => t.action(action("repositories:update"), { connection: id, caller: READER, id: "acme/site", changes: { name } });
    await allow(id, READER.holder, [administers("acme/site")]);
    expect(await rename("other")).toMatchObject({ status: "refused", reason: expect.stringContaining("acme/other") });
    expect(await rename("../x")).toMatchObject({ status: "refused" });
    expect(calls).toEqual([]);
    await allow(id, READER.holder, [administers("acme/site"), administers("acme/other")]);
    expect(await rename("other")).toMatchObject({ status: "ready" });
  });

  test("an operation needs it for each argument that is an id", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("acme/site"));
    const link = (copiedFrom: string) => t.action(action("repositories:archiveLink"), { connection: id, caller: READER, id: "acme/site", ref: "main", copiedFrom });
    expect(await link("acme/secret")).toMatchObject({ status: "refused" });
    expect(await link("other/site")).toMatchObject({ status: "refused" });
    expect(calls).toEqual([]);
    expect(await link("acme/site")).toMatchObject({ status: "issued" });
  });
});

describe("another organization", () => {
  test("has no connection because this one has", async () => {
    const id = await connect();
    expect(await t.query(query("connection:ofOrganization"), { organization: "org" })).toEqual({ status: "connected", connection: id });
    expect(await t.query(query("connection:ofOrganization"), { organization: "other-org" })).toEqual({ status: "missing" });
  });

  test("can't grant on, read or end a connection, and is told there is none", async () => {
    const id = await connect();
    expect(allow(id, READER.holder, reads("*"), "other-org")).rejects.toThrow("the connection doesn't exist");
    expect(await t.query(query("connection:status"), { connection: id, organization: "other-org" })).toEqual({ status: "missing" });
    expect(await t.action(action("connection:disconnect"), { connection: id, organization: "other-org" })).toEqual({ status: "missing" });
    expect(calls).toEqual([]);
    expect(await t.run(async (ctx) => await ctx.db.query("connections").collect())).toHaveLength(1);
  });
});

describe("a connection changed while a call is under way", () => {
  test("a disconnect also ends a new sign-in for the same account", async () => {
    const id = await connect();
    const ended: Array<string> = [];
    overrides.end = ({ token }) => Effect.promise(async () => {
      if (ended.push(token) === 1) {
        const keep = overrides.end!;
        delete overrides.end;
        overrides.exchange = () => Effect.succeed({
          account: { id: "account-of-lasting", name: "Sample" },
          credential: { blob: JSON.stringify({ token: sampleSecondToken }), expiresAt: null, refreshable: false },
        });
        expect(await connect("second")).toBe(id);
        overrides.end = keep;
      }
    });
    expect(await t.action(action("connection:disconnect"), { connection: id, organization: "org" })).toEqual({ status: "disconnected" });
    expect(ended).toEqual([sampleToken, sampleSecondToken]);
  });

  test("a call waiting for refresh is refused when its account is disconnected", async () => {
    const id = await connect("expiring");
    await allow(id, READER.holder, reads("*"));
    const stored = await t.run(async (ctx) => await ctx.db.query("connections").first());
    await t.mutation(mutation("connection:beginRefresh"), { connection: id, sealed: stored!.sealed, now: Date.now() });
    const waiting = get(id);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const other = await connect("second");
    await allow(other, READER.holder, reads("*"));
    expect(await t.action(action("connection:disconnect"), { connection: id, organization: "org" })).toEqual({ status: "disconnected" });
    expect(await waiting).toMatchObject({ status: "refused" });
    expect(calls.filter(({ name }) => name === "get")).toEqual([]);
    expect(await get(other)).toMatchObject({ status: "found" });
  });

  test("a refresh that can't be sealed is ended", async () => {
    const id = await connect("expiring");
    await allow(id, READER.holder, reads("*"));
    overrides.refresh = ({ blob }) => Effect.sync(() => { delete process.env["CONNECTION_KEY"]; return { blob: blob.replace(sampleToken, "renewed-token"), expiresAt: null, refreshable: false }; });
    expect(await get(id)).toMatchObject({ status: "refused" });
    expect(calls).toMatchObject([{ name: "end", token: "renewed-token" }]);
  });
});

describe("what a system throws, fails with or answers", () => {
  const thrown = () => { throw new Error(`boom ${sampleToken} ${sampleBlob}`); };
  const failed = () => Effect.fail({ _tag: "SystemFailure" as const, message: `GitHub said ${sampleToken}` });
  const silent = (answer: unknown) => { expect(answer).toMatchObject({ status: "refused" }); expect(JSON.stringify(answer)).not.toContain(sampleToken); };

  test("never carries the credential out of a call", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    const issue = () => t.action(action("connection:issue"), { connection: id, caller: READER, grant: reads("acme/site")[0], job: JOB });
    for (const make of [thrown, failed, () => Effect.die(sampleToken), () => Effect.succeed({ status: "found", resource: { id: "acme/site", name: sampleToken } }), () => Effect.succeed({ status: "found", resource: { id: "acme/site", name: 7, extra: sampleToken } }), () => Effect.succeed(sampleToken)]) {
      overrides.get = make;
      silent(await get(id));
    }
    for (const make of [thrown, failed, () => Effect.succeed({ status: "issued", variables: { TOKEN: `x-${sampleToken}` }, expiresAt: null }), () => Effect.succeed({ status: "issued", variables: sampleToken, expiresAt: null })]) {
      overrides.issue = make;
      silent(await issue());
    }
    overrides.tokenOf = thrown;
    silent(await get(id));
    silent(await t.action(action("connection:disconnect"), { connection: id, organization: "org" }));
  });

  test("never carries it out of connecting, refreshing or ending", async () => {
    const connectWith = (code: string) => t.action(action("connection:connect"), { organization: "org", reach: ["acme"], blob: JSON.stringify({ code }) });
    overrides.exchange = ({ blob }) => { throw new Error(blob); };
    const answer = await connectWith("one-time-code");
    expect(answer).toMatchObject({ status: "refused" });
    expect(JSON.stringify(answer)).not.toContain("one-time-code");
    delete overrides.exchange;
    const id = await connect("expiring");
    await allow(id, READER.holder, reads("*"));
    for (const make of [thrown, failed]) {
      overrides.refresh = make;
      silent(await get(id));
      await t.run(async (ctx) => { await ctx.db.patch((await ctx.db.query("connections").first())!._id, { refreshLockedUntil: 0 }); });
      overrides.end = make;
      silent(await t.action(action("connection:disconnect"), { connection: id, organization: "org" }));
    }
    overrides.end = thrown;
    silent(await t.action(action("connection:disconnect"), { connection: id, organization: "org" }));
    expect(await t.run(async (ctx) => await ctx.db.query("connections").collect())).toHaveLength(1);
  });

  test("that doesn't come in time is a refusal, so a refresh ends well inside its turn", async () => {
    const id = await connect("expiring");
    await allow(id, READER.holder, reads("*"));
    overrides.refresh = () => Effect.never;
    const started = Date.now();
    expect(await get(id)).toMatchObject({ status: "refused", reason: expect.stringContaining("too long") });
    expect(Date.now() - started).toBeLessThan(45_000);
  }, 60_000);

  test("is checked against the declared shape without being printed", () => {
    const shape = v.object({ a: v.string(), b: v.optional(v.union(v.literal("x"), v.null())), c: v.array(v.number()), d: v.record(v.string(), v.boolean()) });
    expect(conforms(shape, { a: "1", c: [1], d: { k: true } })).toBe(true);
    for (const wrong of [{ a: 1, c: [], d: {} }, { a: "1", c: ["1"], d: {} }, { a: "1", c: [], d: { k: 1 } }, { a: "1", b: "y", c: [], d: {} }, { a: "1", c: [], d: {}, extra: 1 }, { c: [], d: {} }, null, "a", []]) expect(conforms(shape, wrong)).toBe(false);
  });
});

describe("a grant that pins the system's lasting id", () => {
  test("hands it to the system, and one that doesn't hands null", async () => {
    const id = await connect();
    await allow(id, READER.holder, [{ ...reads("acme/site")[0]!, immutableId: "42" }]);
    await get(id);
    await allow(id, READER.holder, reads("acme/site"));
    await get(id);
    expect(calls).toMatchObject([{ input: { immutableIds: ["42"] } }, { input: { immutableIds: null } }]);
    expect(allow(id, READER.holder, [{ ...reads("*")[0]!, immutableId: "42" }])).rejects.toThrow("names no one of them");
  });
});

test("a sealed credential moved to another organization's row doesn't open", async () => {
  const id = await connect();
  await allow(id, READER.holder, reads("*"));
  await t.run(async (ctx) => { await ctx.db.patch((await ctx.db.query("connections").first())!._id, { organization: "other-org" }); });
  expect(await get(id, "acme/site", { ...READER, organization: "other-org" })).toMatchObject({ status: "refused", reason: expect.stringContaining("can't be opened") });
});

test("a reach is names, or \"*\" alone", async () => {
  for (const reach of [[""], ["acme", "*"], [" acme"], []]) expect(await t.action(action("connection:connect"), { organization: "org", reach, blob: JSON.stringify({ code: "lasting" }) })).toMatchObject({ status: "refused" });
});

test("an operation can't take the name of a function or an argument every call has", () => {
  const withOperation = (name: string, args: Record<string, any>) => () => defineConnector({
    providers: [{ ...sampleHost, resourceTypes: { repository: { ...sampleHost.resourceTypes.repository, operations: { [name]: { args, returns: v.null(), requires: "read" } } } } }] as any,
    system: sampleSystem as any,
  });
  expect(withOperation("get", {})).toThrow("every type has");
  for (const argument of ["id", "caller", "connection", "token"]) expect(withOperation("copy", { [argument]: v.any() })).toThrow("every call has");
});

describe("the follow-up security review", () => {
  const useType = (type: typeof sampleHost.resourceTypes.repository) => {
    const connector = defineConnector({ providers: [{ ...sampleHost, resourceTypes: { repository: type } }], system: sampleSystem });
    t = convexTest(schema, {
      ...modules,
      "/convex/connection.ts": async () => connector.connection,
      "/convex/repositories.ts": async () => connector.resourceType("repository"),
    });
  };

  test("a custom format cannot change id or reach when rebuilt from its parts", async () => {
    const type = sampleHost.resourceTypes.repository;
    useType({ ...type, id: { ...type.id, parse: (text) => {
      const parsed = type.id.parse(text);
      return parsed === null ? null : { ...parsed, reach: "other" };
    } } });
    const id = await connect("lasting", ["*"]);
    await allow(id, READER.holder, reads("*"));
    expect(await get(id)).toEqual({ status: "refused", reason: "that is no repository id" });
    expect(calls).toEqual([]);
  });

  test("create and list refuse a writer that moves the checked resource", async () => {
    const type = sampleHost.resourceTypes.repository;
    useType({ ...type, createdIn: { ...type.createdIn, write: (spec) => ({ ...spec, name: "other" }) }, listedIn: { ...type.listedIn, write: () => ({ organization: "other" }) } });
    const id = await connect("lasting", ["*"]);
    await allow(id, READER.holder, [{ resourceType: "repository", instance: "*", permission: "provision" }, ...reads("*")]);
    expect(await t.action(action("repositories:create"), { connection: id, caller: READER, spec: { organization: "acme", name: "site" } })).toEqual({ status: "refused", reason: "that is no repository id" });
    expect(await t.action(action("repositories:list"), { connection: id, caller: READER, parent: { organization: "acme" } })).toEqual({ status: "refused", reason: "that is no repository id" });
    expect(calls).toEqual([]);
  });

  test("an id argument must name a string and an existing type's permission", () => {
    const type = sampleHost.resourceTypes.repository;
    const build = (args: Record<string, any>, resourceType: string) => defineConnector({ providers: [{ ...sampleHost, resourceTypes: { repository: { ...type, operations: { copy: { args, returns: v.null(), requires: "read", idArguments: [{ argument: "source", resourceType, permission: "read" }] } } } } }], system: sampleSystem as any });
    expect(() => build({ source: v.array(v.string()) }, "repository")).toThrow("no text argument");
    expect(() => build({ source: v.string() }, "missing")).toThrow("no resource type");
    expect(() => build({ source: v.optional(v.string()) }, "repository")).not.toThrow();
  });

  test("an operation cannot declare the same id argument twice", () => {
    const type = sampleHost.resourceTypes.repository;
    const operation = type.operations.archiveLink;
    const declaration = operation.idArguments[0]!;
    expect(() => defineConnector({ providers: [{ ...sampleHost, resourceTypes: { repository: { ...type, operations: { archiveLink: { ...operation, idArguments: [declaration, declaration] } } } } }], system: sampleSystem as any })).toThrow("more than once");
  });

  test("secondary aliases reach the system only as their checked canonical ids", async () => {
    const type = sampleHost.resourceTypes.repository;
    const idFormat = { ...type.id, parse: (text: string) => type.id.parse(text === "alias" ? "acme/other" : text) };
    useType({ ...type, id: idFormat, createdIn: { ...type.createdIn, id: idFormat } });
    const id = await connect();
    await allow(id, READER.holder, [...reads("acme/site"), ...reads("acme/other")]);
    const archive = (copiedFrom: string) => t.action(action("repositories:archiveLink"), { connection: id, caller: READER, id: "acme/site", ref: "main", copiedFrom });
    expect((await archive("alias")).status).toBe("issued");
    expect(calls.at(-1)?.input).toEqual({ id: "acme/site", ref: "main", copiedFrom: "acme/other" });
    calls.length = 0;
    expect((await archive("../outside")).status).toBe("refused");
    expect(calls).toEqual([]);
  });

  test("ambiguous resource and creation-place spellings cannot become a grant", async () => {
    const type = sampleHost.resourceTypes.repository;
    useType({ ...type, createdIn: { ...type.createdIn, id: { ...type.id } } });
    const id = await connect();
    await expect(allow(id, READER.holder, reads("acme/site"))).rejects.toThrow("could be a repository");
  });

  test("ids refuse Unicode folding and patterns without a whole stable match", () => {
    const format = (allowed: RegExp) => segmentedId({ parts: [{ name: "name", allowed }], ignoresCase: true, reach: "name" });
    for (const pattern of [/[a-z]+/, /^[a-z]+$/g, /^[a-z]+$/y, /^[a-z]+$/m, /^[a-z]+$/iu]) expect(() => format(pattern)).toThrow();
    expect(format(/^[A-Za-z]+$/).parse("Kube")).toBeNull();
    expect(format(/^[A-Za-z]+$/).parse("Kube")?.id).toBe("kube");
  });

  test("all lasting ids reach the system, independent of grant order", async () => {
    const id = await connect();
    for (const pins of [["42", "43"], ["43", "42"]]) {
      await allow(id, READER.holder, pins.map((immutableId) => ({ ...reads("acme/site")[0]!, immutableId })));
      await get(id);
      expect(calls.at(-1)?.input).toEqual({ id: "acme/site", immutableIds: pins });
    }
    await allow(id, READER.holder, [{ ...reads("acme/site")[0]!, immutableId: "42" }, ...reads("acme/site")]);
    await get(id);
    expect(calls.at(-1)?.input).toEqual({ id: "acme/site", immutableIds: null });
  });

  test("a secondary pinned id cannot pass by name alone", async () => {
    const id = await connect();
    await allow(id, READER.holder, [...reads("acme/site"), { ...reads("acme/other")[0]!, immutableId: "43" }]);
    expect(await t.action(action("repositories:archiveLink"), { connection: id, caller: READER, id: "acme/site", ref: "main", copiedFrom: "acme/other" })).toMatchObject({ status: "refused" });
    expect(calls).toEqual([]);
  });

  test("credential-producing failures and refusal-shaped successes disclose no new secret", async () => {
    const hidden = "newly-issued-secret-not-in-the-code";
    for (const make of [
      () => Effect.fail({ _tag: "SystemFailure" as const, message: hidden }),
      () => Effect.succeed({ status: "refused", reason: hidden, credentialLeak: hidden }),
    ]) {
      overrides.exchange = make;
      const answer = await t.action(action("connection:connect"), { organization: "org", reach: ["acme"], blob: "code" });
      expect(JSON.stringify(answer)).not.toContain(hidden);
      expect(answer.status).toBe("refused");
      delete overrides.exchange;
      const id = await connect("expiring");
      await allow(id, READER.holder, reads("*"));
      overrides.refresh = make;
      const refreshed = await get(id);
      expect(JSON.stringify(refreshed)).not.toContain(hidden);
      expect(refreshed.status).toBe("refused");
    }
  });

  test("nonfinite credential expiry is refused before storage", async () => {
    overrides.exchange = () => Effect.succeed({ credential: { blob: sampleBlob, expiresAt: NaN, refreshable: true }, account: { id: "a", name: "A" } });
    expect(await t.action(action("connection:connect"), { organization: "org", reach: ["acme"], blob: "code" })).toEqual({ status: "refused", reason: "connecting gave no credential" });
    expect(await t.run((ctx) => ctx.db.query("connections").collect())).toEqual([]);
    expect(calls).toMatchObject([{ name: "end", token: sampleToken }]);
  });

  test("invalid renewal metadata ends the recoverable credential and unlocks refresh", async () => {
    for (const expiresAt of [NaN, Infinity]) {
      const id = await connect("expiring");
      await allow(id, READER.holder, reads("*"));
      overrides.refresh = () => Effect.succeed({ blob: JSON.stringify({ token: "invalid-renewal-token" }), expiresAt, refreshable: true });
      expect((await get(id)).status).toBe("refused");
      expect(calls.some((call) => call.name === "end" && call.token === "invalid-renewal-token")).toBe(true);
      expect((await t.run((ctx) => ctx.db.query("connections").first()))?.refreshLockedUntil).toBe(0);
      calls.length = 0;
    }
  });

  test("a refreshed credential is ended when resealing throws, and releases its lock", async () => {
    const functions = { ...connection, reseal: { ...connection.reseal, _handler: async () => { throw new Error("storage failed"); } } };
    const broken = convexTest(schema, { ...modules, "/convex/connection.ts": async () => functions });
    t = broken;
    const brokenId = await connect("expiring");
    await allow(brokenId, READER.holder, reads("*"));
    expect(await get(brokenId)).toEqual({ status: "refused", reason: "the refreshed credential couldn't be stored" });
    expect(calls.some((call) => call.name === "end" && call.token === sampleToken + "-renewed")).toBe(true);
    expect((await t.run((ctx) => ctx.db.query("connections").first()))?.refreshLockedUntil).toBe(0);
  });

  test("bytes cannot leave even through an any validator", () => {
    const secret = new TextEncoder().encode(sampleToken);
    for (const bytes of [secret, secret.buffer]) expect(answered("reading", v.any(), [sampleToken], { bytes })).toEqual({ status: "refused", reason: "reading gave an answer that can't be returned" });
    expect(answered("reading", v.any(), [sampleToken], { name: "safe" })).toEqual({ name: "safe" });
  });
});

describe("a connection's life", () => {
  test("a closed organization keeps its legacy connection until explicit account activation", async () => {
    let selected = connection;
    t = convexTest(schema, { ...modules, "/convex/connection.ts": async () => selected });
    const original = await connect();
    await allow(original, READER.holder, [{ ...reads("acme/site")[0]!, immutableId: "legacy-repository" }]);
    const gated = defineConnector({ providers: [sampleHost], system: sampleSystem, requireAccountActivation: () => true });
    selected = gated.connection;
    const openAnother = () => t.action(action("connection:connect"), {
      organization: "org", reach: ["acme"], blob: JSON.stringify({ code: "second" }),
    });
    const list = () => t.query(query("connection:forOrganization"), { organization: "org" });
    expect(await openAnother()).toMatchObject({ status: "refused" });
    expect(calls).toContainEqual(expect.objectContaining({ name: "end", token: sampleSecondToken }));
    expect(await list()).toMatchObject([{ connection: original }]);
    expect(await connect()).toBe(original);
    expect(await get(original)).toMatchObject({ status: "found" });
    expect(calls.at(-1)?.input).toEqual({ id: "acme/site", immutableIds: ["legacy-repository"] });
    await t.mutation(mutation("connection:activateAdditionalAccounts"), { organization: "org" });
    await t.mutation(mutation("connection:activateAdditionalAccounts"), { organization: "org" });
    expect(await t.query(query("connection:additionalAccountsActive"), { organization: "org" })).toBe(true);
    expect(await t.query(query("connection:additionalAccountsActive"), { organization: "other-org" })).toBe(false);
    const second = await openAnother();
    expect(second).toMatchObject({ status: "connected" });
    expect(second.connection).not.toBe(original);
    expect(await get(second.connection)).toMatchObject({ status: "refused" });
    expect(await get(original)).toMatchObject({ status: "found" });
  });

  test("a detached legacy shared connection can reattach under its exact ID without admitting a replacement", async () => {
    let selected = connection;
    t = convexTest(schema, { ...modules, "/convex/connection.ts": async () => selected });
    const connectShared = (owner: string, code: string, organizations: string[]) => t.action(action("connection:connectShared"), {
      owner, blob: JSON.stringify({ code }), uses: organizations.map((organization) => ({ organization, reach: ["acme"] })),
    });
    const first = await connectShared("legacy", "lasting", ["org"]);
    expect(first).toMatchObject({ status: "connected" });

    selected = defineConnector({ providers: [sampleHost], system: sampleSystem, requireAccountActivation: () => true }).connection;
    const blocked = { status: "refused", reason: "additional accounts are unavailable until activated for this organization" };
    expect(await connectShared("another-owner", "second", ["unconnected-org", "org"])).toEqual(blocked);
    expect(await t.query(query("connection:forOrganization"), { organization: "unconnected-org" })).toEqual([]);
    expect(await t.action(action("connection:disconnect"), { organization: "org", connection: first.connection })).toEqual({ status: "disconnected" });
    expect(await connectShared("another-owner", "second", ["org"])).toEqual(blocked);
    expect(await connectShared("legacy", "lasting", ["org"])).toMatchObject({ status: "connected", connection: first.connection });
  });

  test("account selection refuses ambiguity and disconnect never moves grants or bindings", async () => {
    const first = await connect();
    await allow(first, READER.holder, reads("*"));
    expect(await connect("lasting")).toBe(first);
    const second = await connect("second");
    expect(second).not.toBe(first);
    expect(await t.query(query("connection:ofOrganization"), { organization: "org" })).toMatchObject({ status: "refused" });
    const listed = await t.query(query("connection:forOrganization"), { organization: "org" });
    expect(listed.map((entry: { connection: string }) => entry.connection).sort()).toEqual([first, second].sort());
    expect(await get(first)).toMatchObject({ status: "found" });
    expect(await get(second)).toMatchObject({ status: "refused" });
    expect(await t.action(action("connection:disconnect"), { connection: first, organization: "org" })).toEqual({ status: "disconnected" });
    expect(await t.query(query("connection:ofOrganization"), { organization: "org" })).toEqual({ status: "connected", connection: second });
    expect(await get(first)).toMatchObject({ status: "refused" });
    expect(await get(second)).toMatchObject({ status: "refused" });
  });

  test("distinct credentials for the same provider account retain separate grants and resource pins", async () => {
    overrides.exchange = () => Effect.succeed({
      account: { id: "42", name: "Same account" },
      credential: { blob: JSON.stringify({ token: sampleToken }), expiresAt: null, refreshable: false },
    });
    const first = await connect();
    overrides.exchange = () => Effect.succeed({
      account: { id: "42", name: "Same account" },
      credential: { blob: JSON.stringify({ token: sampleSecondToken }), expiresAt: null, refreshable: false },
    });
    const shared = await t.action(action("connection:connectShared"), {
      owner: "different-owner", uses: [{ organization: "org", reach: ["acme"] }], blob: JSON.stringify({ code: "second" }),
    });
    expect(shared).toMatchObject({ status: "connected", account: { id: "42" } });
    const second = shared.connection;
    expect(second).not.toBe(first);

    const listed = await t.query(query("connection:forOrganization"), { organization: "org" });
    expect(listed.map(({ connection, account }: { connection: string; account: { id: string } }) => ({
      connection, accountId: account.id,
    })).sort((left: { connection: string }, right: { connection: string }) => left.connection.localeCompare(right.connection))).toEqual(
      [first, second].sort().map((connection) => ({ connection, accountId: "42" })),
    );

    await allow(first, READER.holder, [{ ...reads("acme/site")[0]!, immutableId: "first-repository" }]);
    await allow(second, READER.holder, [{ ...reads("acme/other")[0]!, immutableId: "second-repository" }]);
    expect(await get(first)).toMatchObject({ status: "found" });
    expect(await get(second)).toMatchObject({ status: "refused" });

    expect(await t.action(action("connection:disconnect"), { organization: "org", connection: first })).toEqual({ status: "disconnected" });
    expect(await t.query(query("connection:forOrganization"), { organization: "org" })).toEqual([
      { connection: second, account: { id: "42", name: "Same account" }, expiresAt: null },
    ]);
    expect(await get(first)).toMatchObject({ status: "refused" });
    expect(await get(second)).toMatchObject({ status: "refused" });
    expect(await get(second, "acme/other")).toMatchObject({ status: "found" });
    expect(calls.at(-1)?.input).toEqual({ id: "acme/other", immutableIds: ["second-repository"] });
  });

  test("disconnect removes only the selected shared account use", async () => {
    const open = (owner: string, code: string) => t.action(action("connection:connectShared"), {
      owner, uses: [{ organization: "org", reach: ["acme"] }], blob: JSON.stringify({ code }),
    });
    const first = (await open("owner", "lasting")).connection;
    const second = (await open("owner", "second")).connection;
    expect(first).not.toBe(second);
    await allow(first, READER.holder, reads("*"));
    expect(await t.query(query("connection:ofOrganization"), { organization: "org" })).toMatchObject({ status: "refused" });
    expect(await t.action(action("connection:disconnect"), { connection: first, organization: "org" })).toEqual({ status: "disconnected" });
    expect(await get(first)).toMatchObject({ status: "refused" });
    expect(await get(second)).toMatchObject({ status: "refused" });
    expect(await t.query(query("connection:ofOrganization"), { organization: "org" })).toEqual({ status: "connected", connection: second });
  });

  test("with no usable key exchanges no code, so the system issues nothing that would be left open", async () => {
    process.env["CONNECTION_KEY"] = "malformed";
    expect(await t.action(action("connection:connect"), { organization: "org", reach: ["acme"], blob: JSON.stringify({ code: "lasting" }) })).toMatchObject({ status: "refused" });
    expect(exchanges).toEqual([]);
  });

  test("that can't be stored ends the credential the system just issued", async () => {
    const answer = t.action(action("connection:connect"), { organization: "org", reach: ["acme"], blob: JSON.stringify({ code: "unstorable" }) });
    expect(await answer).toMatchObject({ status: "refused" });
    expect(calls).toMatchObject([{ name: "end", token: sampleToken }]);
    expect(await t.run(async (ctx) => await ctx.db.query("connections").collect())).toEqual([]);
  });

  test("reconnecting the same account ends its previous credential once the new one is stored", async () => {
    const id = await connect();
    overrides.exchange = () => Effect.succeed({ account: { id: "account-of-lasting", name: "Sample" }, credential: { blob: JSON.stringify({ token: sampleSecondToken }), expiresAt: null, refreshable: false } });
    await connect("second");
    expect(calls).toMatchObject([{ name: "end", token: sampleToken }]);
    await allow(id, READER.holder, reads("*"));
    expect(await get(id)).toMatchObject({ status: "found" });
    expect(calls.at(-1)).toMatchObject({ name: "get", token: sampleSecondToken });
  });

  test("isn't overwritten by a refresh of the one it replaced", async () => {
    const id = await connect("expiring");
    const old = (await t.run(async (ctx) => await ctx.db.query("connections").first()))!.sealed;
    overrides.exchange = () => Effect.succeed({ account: { id: "account-of-expiring", name: "Sample" }, credential: { blob: JSON.stringify({ token: sampleSecondToken }), expiresAt: null, refreshable: false } });
    await connect("second");
    const replaced = (await t.run(async (ctx) => await ctx.db.query("connections").first()))!.sealed;
    expect(await t.mutation(mutation("connection:reseal"), { connection: id, was: old, sealed: "late-refresh", keyVersion: 1, expiresAt: null, refreshable: false })).toBe("gone");
    expect((await t.run(async (ctx) => await ctx.db.query("connections").first()))!.sealed).toBe(replaced);
  });

  test("disconnecting ends the credential at the system, then forgets it and its grants", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    expect(await t.action(action("connection:disconnect"), { connection: id, organization: "org" })).toEqual({ status: "disconnected" });
    expect(calls).toMatchObject([{ name: "end", token: sampleToken }]);
    expect(await t.run(async (ctx) => ({ connections: await ctx.db.query("connections").collect(), grants: await ctx.db.query("grants").collect() }))).toEqual({ connections: [], grants: [] });
    expect(await t.action(action("connection:disconnect"), { connection: id, organization: "org" })).toEqual({ status: "missing" });
    expect(await get(id)).toMatchObject({ status: "refused" });
  });
});
