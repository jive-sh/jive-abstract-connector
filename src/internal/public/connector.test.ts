import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Effect } from "effect";
import { v } from "convex/values";
import { answered, conforms } from "./answers";
import { segmentedId } from "./ids";
import { defineConnector } from "./connector";
import { getRefusal, refused } from "./validators";
import { ISSUE_TRACKERS, REPOSITORIES, calls, exchanges, overrides, sampleBlob, sampleHost, sampleSystem, sampleSecondToken, sampleToken } from "../../testing/sample/system";

/** What a sign-in in these tests requests unless a test says otherwise. */
const REQUESTED = [REPOSITORIES];
import * as connection from "../../testing/sample/connection";
import * as issueTrackers from "../../testing/sample/issueTrackers";
import * as repositories from "../../testing/sample/repositories";
import { connector as sampleConnector } from "../../testing/sample/connector";
import schema from "../../testing/sample/schema";

/** A connector's functions on an in-memory Convex, with a system that records every call that reached it. */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": async () => connection,
  "/convex/repositories.ts": async () => repositories,
  "/convex/issueTrackers.ts": async () => issueTrackers,
};

const CONNECTION_KEY = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
const JOB = { repository: { id: "1", owner: "acme", name: "site" }, environment: "latest", step: "deploy" as const, idToken: null };
const READER = { holder: "repository:reader", organization: "org" };
const recordedRepository = { organization: "org", resourceType: "repository", id: "acme/site" };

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
  const answer = await t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach, blob: JSON.stringify({ code }) });
  expect(answer).toMatchObject({ status: "connected" });
  return answer.connection;
};
const allow = (id: string, holder: string, grants: Array<{ resourceType: string; instance: string; permission: string; immutableId?: string }>, organization = "org") =>
  t.mutation(mutation("connection:allow"), { connection: id, organization, holder, grants });
const reads = (instance: string) => [{ resourceType: "repository", instance, permission: "read" }];
const get = (id: string, repository = "acme/site", caller = READER) => t.action(action("repositories:get"), { connection: id, caller, id: repository });

test("one sign-in serves two organizations, with grants and disconnect local to each", async () => {
  const uses = [{ organization: "org", reach: ["Acme"] }, { organization: "other-org", reach: ["Other"] }];
  const result = await t.action(action("connection:connectShared"), { requested: REQUESTED, owner: "account", uses, blob: JSON.stringify({ code: "lasting" }) });
  expect(result).toMatchObject({ status: "connected" });
  const id = result.connection;
  expect(exchanges).toEqual(["lasting"]);
  for (const { organization } of uses) {
    expect(await t.query(query("connection:ofOrganization"), { organization })).toEqual({ status: "connected", connection: id });
  }
  const other = { ...READER, organization: "other-org" };
  await allow(id, READER.holder, reads("*"));
  expect(await get(id, "other/site", other)).toMatchObject({ status: "refused", code: "accessDenied" });
  await allow(id, other.holder, reads("*"), other.organization);
  expect(await get(id, "acme/site")).toMatchObject({ status: "found" });
  expect(await get(id, "other/site", other)).toMatchObject({ status: "found" });
  expect(await get(id, "acme/site", other)).toMatchObject({ status: "refused", code: "accessDenied" });
  expect(await get(id, "other/site")).toMatchObject({ status: "refused", code: "accessDenied" });
  expect(await t.action(action("connection:disconnect"), { organization: "org", connection: id })).toEqual({ status: "disconnected" });
  expect(await t.query(query("connection:ofOrganization"), { organization: "org" })).toEqual({ status: "missing" });
  expect(await get(id, "acme/site")).toEqual({ status: "refused", reason: "the connection doesn't exist" });
  expect(await get(id, "other/site", other)).toMatchObject({ status: "found" });
  expect(calls.map(({ name }) => name)).toEqual(["get", "get", "get"]);
});

describe("a call without a grant", () => {
  test("is refused, and never reaches the system", async () => {
    const id = await connect();
    expect(await get(id)).toEqual({ status: "refused", code: "accessDenied", reason: expect.stringContaining("has no grant of \"read\"") });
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
    expect(await get(id)).toMatchObject({ status: "found" });
    await allow(id, READER.holder, []);
    expect(await get(id)).toEqual({ status: "refused", code: "accessDenied", reason: expect.any(String) });
    expect(calls.map(({ name }) => name)).toEqual(["get"]);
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
    expect(await get(id, "other/site")).toEqual({ status: "refused", code: "accessDenied", reason: expect.stringContaining("doesn't reach") });
    expect(await t.action(action("repositories:list"), { connection: id, caller: READER, parent: { organization: "other" } })).toEqual({ status: "refused", reason: expect.any(String) });
    expect(calls).toEqual([]);
  });

  test("of \"*\" reaches every name", async () => {
    const id = await connect("lasting", ["*"]);
    await allow(id, READER.holder, reads("*"));
    expect(await get(id, "other/site")).toMatchObject({ status: "found" });
  });

  test("can't be empty", async () => {
    expect(await t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: [], blob: JSON.stringify({ code: "lasting" }) })).toMatchObject({ status: "refused" });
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
    const connectWith = (code: string) => t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: ["acme"], blob: JSON.stringify({ code }) });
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

describe("connector-owned cleanup", () => {
  test("uses only the recorded connection after revocation and keeps the refreshed credential inside the callback", async () => {
    await connect();
    const connection = await connect("expiring-second");
    await allow(connection, READER.holder, reads("acme/site"));
    await allow(connection, READER.holder, []);
    const used: string[] = [];
    const cleanup = () => t.action((ctx) => sampleConnector.withStoredConnection(ctx, { ...recordedRepository, connection },
      ({ token }) => Effect.sync(() => { used.push(token); return null; })));
    expect(await get(connection)).toMatchObject({ status: "refused" });
    expect(await cleanup()).toBeNull();
    expect(await cleanup()).toBeNull();
    expect(used).toEqual([`${sampleSecondToken}-renewed`, `${sampleSecondToken}-renewed`]);
    expect(calls).toEqual([{ name: "refresh", token: sampleSecondToken, input: {} }]);
    expect(await t.run((ctx) => ctx.db.query("grants").collect())).toEqual([]);
    expect(await get(connection)).toMatchObject({ status: "refused" });
    expect(sampleConnector.connection).not.toHaveProperty("withStoredConnection");
    expect(sampleConnector.resourceType("repository")).not.toHaveProperty("withStoredConnection");
  });

  test("refuses another organization and never substitutes a remaining connection after disconnect", async () => {
    const connection = await connect();
    await connect("second");
    const cleanup = (organization: string) => t.action((ctx) => sampleConnector.withStoredConnection(ctx, { ...recordedRepository, connection, organization },
      ({ token }) => Effect.sync(() => { calls.push({ name: "cleanup", token, input: {} }); return null; })));
    expect(await cleanup("other")).toMatchObject({ status: "refused" });
    expect(await t.action(action("connection:disconnect"), { connection, organization: "org" })).toEqual({ status: "disconnected" });
    expect(await cleanup("org")).toMatchObject({ status: "refused" });
    expect(calls).toEqual([{ name: "end", token: sampleToken, input: {} }]);
  });

  test("checks the organization's attachment to a shared connection", async () => {
    const shared = await t.action(action("connection:connectShared"), {
      requested: REQUESTED, owner: "owner", uses: [{ organization: "org", reach: ["acme"] }], blob: JSON.stringify({ code: "lasting" }),
    });
    expect(shared.status).toBe("connected");
    const cleanup = (organization: string) => t.action((ctx) => sampleConnector.withStoredConnection(ctx,
      { ...recordedRepository, connection: shared.connection, organization }, () => Effect.succeed(null)));
    expect(await cleanup("org")).toBeNull();
    expect(await cleanup("owner")).toMatchObject({ status: "refused" });
    expect(await t.action(action("connection:disconnect"), { connection: shared.connection, organization: "org" })).toEqual({ status: "disconnected" });
    expect(await cleanup("org")).toEqual({ status: "refused", reason: "the connection doesn't exist" });
  });

  test("requires the full canonical id of a declared resource before refreshing", async () => {
    const connection = await connect("expiring");
    for (const target of [
      { ...recordedRepository, id: "Acme/Site" },
      { ...recordedRepository, id: "acme" },
      { ...recordedRepository, id: "*" },
      { ...recordedRepository, resourceType: "unknown" },
    ]) {
      const result = await t.action((ctx) => sampleConnector.withStoredConnection(ctx, { ...target, connection },
        ({ token }) => Effect.sync(() => { calls.push({ name: "cleanup", token, input: {} }); return null; })));
      expect(result).toEqual({ status: "refused", reason: "the connection doesn't exist" });
    }
    expect(calls).toEqual([]);
  });

  const narrowed = [
    { name: "narrower reach", reach: ["other"], requested: REQUESTED },
    { name: "a disabled resource type", reach: ["acme"], requested: [ISSUE_TRACKERS] },
  ];

  test.each(narrowed)("refuses $name on the same connection before refresh or cleanup", async ({ reach, requested }) => {
    const connection = await connect("expiring");
    const replaced = await t.action(action("connection:connect"), { organization: "org", reach, requested, blob: JSON.stringify({ code: "expiring" }) });
    expect(replaced).toMatchObject({ status: "connected", connection });
    const result = await t.action((ctx) => sampleConnector.withStoredConnection(ctx, { ...recordedRepository, connection },
      ({ token }) => Effect.sync(() => { calls.push({ name: "cleanup", token, input: {} }); return null; })));
    expect(result).toEqual({ status: "refused", reason: "the connection doesn't exist" });
    expect(calls).toEqual([]);
  });

  test.each(narrowed)("rechecks $name after refresh before calling cleanup", async ({ reach, requested }) => {
    const connection = await connect("expiring");
    const result = await t.action((ctx) => sampleConnector.withStoredConnection({
      runQuery: ctx.runQuery,
      runMutation: async (ref, ...args) => {
        const answer = await ctx.runMutation(ref, ...args);
        // Replace the same sign-in after resealing and before the helper rereads the connection.
        if (answer === "kept") {
          const replaced = await ctx.runAction(action("connection:connect"), { organization: "org", reach, requested, blob: JSON.stringify({ code: "expiring" }) });
          expect(replaced).toMatchObject({ status: "connected", connection });
        }
        return answer;
      },
    }, { ...recordedRepository, connection },
    ({ token }) => Effect.sync(() => { calls.push({ name: "cleanup", token, input: {} }); return null; })));
    expect(result).toEqual({ status: "refused", reason: "the connection doesn't exist" });
    expect(calls.map(({ name }) => name)).toEqual(["refresh", "end"]);
  });

  test("never returns a callback's failure text or unexpected success value", async () => {
    const target = { ...recordedRepository, connection: await connect() };
    const failure = await t.action((ctx) => sampleConnector.withStoredConnection(ctx, target,
      ({ token }) => Effect.fail({ _tag: "SystemFailure", message: token })));
    const unexpected = await t.action((ctx) => sampleConnector.withStoredConnection(ctx, target,
      // @ts-expect-error A JavaScript provider can violate the null-only callback contract.
      ({ token }) => Effect.succeed(token)));
    for (const answer of [failure, unexpected]) {
      expect(answer).toMatchObject({ status: "refused" });
      expect(JSON.stringify(answer)).not.toContain(sampleToken);
    }
  });
});

describe("issue", () => {
  const issue = (id: string, grant: { resourceType: string; instance: string; permission: string }) =>
    t.action(action("connection:issue"), { connection: id, caller: READER, grant, job: JOB });

  test("needs the grant, and gives what the system made for that job", async () => {
    const id = await connect();
    const grant = reads("acme/site")[0]!;
    expect(await issue(id, grant)).toEqual({ status: "refused", reason: expect.any(String) });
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
        overrides.exchange = () => Effect.succeed({ covers: REQUESTED,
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
    expect(await waiting).toEqual({ status: "refused", reason: expect.any(String) });
    expect(calls.filter(({ name }) => name === "get")).toEqual([]);
    expect(await get(other)).toMatchObject({ status: "found" });
  });

  test("a grant revoked during refresh is checked again before the read", async () => {
    const id = await connect("expiring");
    await allow(id, READER.holder, reads("acme/site"));
    overrides.refresh = () => Effect.promise(async () => {
      await allow(id, READER.holder, []);
      return { blob: JSON.stringify({ token: sampleSecondToken }), expiresAt: null, refreshable: false };
    });
    expect(await get(id)).toEqual({ status: "refused", code: "accessDenied", reason: expect.any(String) });
    expect(calls.filter(({ name }) => name === "get")).toEqual([]);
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
  const silent = (answer: unknown) => { expect(answer).toEqual({ status: "refused", reason: expect.any(String) }); expect(JSON.stringify(answer)).not.toContain(sampleToken); };

  test("only the gate can mark a denial, even when the system copies its exact reason and code", async () => {
    const id = await connect();
    const denied = await get(id);
    expect(denied).toEqual({ status: "refused", code: "accessDenied", reason: expect.any(String) });
    await allow(id, READER.holder, reads("*"));
    overrides.get = () => Effect.fail({ _tag: "SystemFailure" as const, code: denied.code, message: denied.reason });
    expect(await get(id)).toEqual({ status: "refused", reason: denied.reason });
    overrides.get = () => Effect.succeed(denied);
    expect(await get(id)).toEqual({ status: "refused", reason: denied.reason });
    overrides.get = () => Effect.succeed({ ...denied, extra: sampleToken });
    expect(await get(id)).toEqual({ status: "refused", reason: denied.reason });
    overrides.get = () => Effect.succeed({ ...denied, reason: sampleToken });
    silent(await get(id));
  });

  test("get accepts a legacy refusal or the single denial code and rejects unrelated fields", () => {
    const legacy = { status: "refused", reason: "failed" };
    const denied = { ...legacy, code: "accessDenied" };
    expect(conforms(getRefusal, legacy)).toBe(true);
    expect(conforms(getRefusal, denied)).toBe(true);
    expect(conforms(refused, denied)).toBe(false);
    for (const invalid of [{ ...legacy, code: "other" }, { ...legacy, code: null }, { ...denied, reason: 1 }, { ...denied, token: sampleToken }]) {
      expect(conforms(getRefusal, invalid)).toBe(false);
    }
  });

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
    const connectWith = (code: string) => t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: ["acme"], blob: JSON.stringify({ code }) });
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
    expect(await get(id)).toEqual({ status: "refused", reason: expect.stringContaining("too long") });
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
  for (const reach of [[""], ["acme", "*"], [" acme"], []]) expect(await t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach, blob: JSON.stringify({ code: "lasting" }) })).toMatchObject({ status: "refused" });
});

test("an operation can't take the name of a function or an argument every call has", () => {
  const withOperation = (name: string, args: Record<string, any>) => () => defineConnector({
    providers: [{ ...sampleHost, resourceTypes: { repository: { ...sampleHost.resourceTypes.repository, operations: { [name]: { args, returns: v.null(), requires: "read" } } } } }] as any,
    system: sampleSystem as any,
  });
  expect(withOperation("get", {})).toThrow("every type has");
  for (const argument of ["id", "caller", "connection", "token", "spec"]) expect(withOperation("copy", { [argument]: v.any() })).toThrow("every call has");
  const type = sampleHost.resourceTypes.repository;
  const preview = type.operations.previewImport;
  for (const argument of ["id", "parts", "caller", "connection", "token", "ctx", "immutableIds", "currentPins", "changes", "parent"]) {
    const previewImport = { ...preview, args: { ...preview.args, [argument]: v.string() } };
    const repository = { ...type, operations: { ...type.operations, previewImport } };
    const provider = { ...sampleHost, resourceTypes: { ...sampleHost.resourceTypes, repository } };
    expect(() => defineConnector({ providers: [provider], system: sampleSystem })).toThrow("every call has");
  }
});

describe("the follow-up security review", () => {
  const useType = (type: typeof sampleHost.resourceTypes.repository) => {
    const connector = defineConnector({ providers: [{ ...sampleHost, resourceTypes: { ...sampleHost.resourceTypes, repository: type } }], system: sampleSystem });
    t = convexTest(schema, {
      ...modules,
      "/convex/connection.ts": async () => connector.connection,
      "/convex/repositories.ts": async () => connector.resourceType("repository"),
    });
  };

  describe("a custom operation authorized at the creation parent", () => {
    const preview = (args: { connection: string; id: string; source?: string }) =>
      t.action(action("repositories:previewImport"), { caller: READER, spec: { name: "site" }, ...args });

    beforeEach(() => {
      const organization = sampleHost.resourceTypes.issueTracker.id;
      useType({
        ...sampleHost.resourceTypes.repository,
        createdIn: {
          id: organization,
          read: (spec) => organization.parse(spec.organization),
          write: (spec, { parts }) => ({ ...spec, organization: parts["organization"]! }),
        },
      });
    });

    test("passes the selected connection, canonical parent id and parsed parts to the system", async () => {
      const first = await connect();
      const second = await connect("second");
      await allow(second, READER.holder, reads("acme"));
      expect(await preview({ connection: first, id: "Acme" })).toMatchObject({ status: "refused" });
      expect(await preview({ connection: second, id: "Acme" })).toBeNull();
      expect(calls).toEqual([{
        name: "previewImport", token: sampleSecondToken,
        input: { connection: second, id: "acme", parts: { organization: "Acme" }, immutableIds: null, spec: { name: "site" }, source: undefined },
      }]);
    });

    test("legacy authorization accepts a wildcard for creation but a bound operation requires the named parent", async () => {
      const connection = await connect();
      await allow(connection, READER.holder, reads("*"));
      const request = { connection, caller: READER, grant: reads("acme")[0]!, names: "createdIn", reach: "acme" };
      expect((await t.query(query("connection:authorized"), request)).status).toBe("allowed");
      expect((await t.query(query("connection:authorized"), { ...request, namedOnly: true })).status).toBe("refused");
      expect(await preview({ connection, id: "acme" })).toMatchObject({ status: "refused" });
      expect(calls).toEqual([]);
    });

    test("reconnecting with every offer keeps the parent grant on its original connection", async () => {
      const first = await connect();
      const second = await connect("second");
      await allow(first, READER.holder, reads("acme"));
      await allow(second, READER.holder, reads("*"));
      const requested = sampleConnector.offers.map(({ provider, resourceType }) => ({ provider, resourceType }));
      expect(await t.action(action("connection:reconnect"), {
        organization: "org", reach: ["acme"], requested, blob: JSON.stringify({ code: "second" }),
        replacing: { organization: "org", connection: second, accountId: "account-of-second" },
      })).toMatchObject({ status: "connected", connection: second });
      expect(await get(first)).toEqual({ status: "refused", code: "accessDenied", reason: expect.stringContaining("no grant") });
      expect(await preview({ connection: second, id: "acme" })).toEqual({ status: "refused", reason: expect.stringContaining("no grant") });
      expect(await get(second)).toMatchObject({ status: "found" });
      expect(await preview({ connection: first, id: "acme" })).toBeNull();
      expect(calls).toMatchObject([
        { name: "get", token: sampleSecondToken, input: { connection: second } },
        { name: "previewImport", token: sampleToken, input: { connection: first } },
      ]);
    });

    test("a wildcard left after refresh cannot replace the explicit parent grant", async () => {
      const connection = await connect("expiring");
      await allow(connection, READER.holder, [...reads("acme"), ...reads("*")]);
      overrides.refresh = () => Effect.promise(async () => {
        await allow(connection, READER.holder, reads("*"));
        return { blob: JSON.stringify({ token: sampleSecondToken }), expiresAt: null, refreshable: false };
      });
      expect(await preview({ connection, id: "acme" })).toEqual({ status: "refused", reason: expect.stringContaining("no grant") });
      expect(calls).toEqual([]);
      expect(await get(connection)).toMatchObject({ status: "found" });
      expect(calls).toMatchObject([{ name: "get", token: sampleSecondToken }]);
    });

    test("requires the operation permission on that exact parent within reach", async () => {
      const connection = await connect("lasting", ["acme", "sibling"]);
      for (const grants of [
        reads("sibling"),
        reads("acme/site"),
        [{ resourceType: "repository", instance: "acme", permission: "provision" }],
      ]) {
        await allow(connection, READER.holder, grants);
        expect(await preview({ connection, id: "acme" })).toMatchObject({ status: "refused", reason: expect.stringContaining("no grant") });
      }
      await allow(connection, READER.holder, reads("other"));
      expect(await preview({ connection, id: "other" })).toMatchObject({ status: "refused", reason: expect.stringContaining("doesn't reach") });
      await allow(connection, READER.holder, reads("acme/site"));
      expect(await preview({ connection, id: "acme/site" })).toMatchObject({ status: "refused" });
      expect(calls).toEqual([]);
    });

    test("checks a secondary repository independently and passes its canonical id", async () => {
      const connection = await connect();
      const args = { connection, id: "acme", source: "Acme/Site" };
      await allow(connection, READER.holder, reads("acme"));
      expect(await preview(args)).toMatchObject({ status: "refused" });
      await allow(connection, READER.holder, [...reads("acme"), ...reads("other/site")]);
      expect(await preview({ ...args, source: "other/site" })).toMatchObject({ status: "refused" });
      await allow(connection, READER.holder, [...reads("acme"), { ...reads("acme/site")[0]!, immutableId: "42" }]);
      expect(await preview(args)).toMatchObject({ status: "refused", reason: expect.stringContaining("pins one resource") });
      expect(calls).toEqual([]);
      await allow(connection, READER.holder, [...reads("acme"), ...reads("*")]);
      expect(await preview(args)).toBeNull();
      expect(calls.at(-1)?.input).toMatchObject({ source: "acme/site" });
    });

    test("ordinary operations still take repository ids and both archiveLink and create accept wildcard grants", async () => {
      const connection = await connect();
      const archive = (id: string) => t.action(action("repositories:archiveLink"), { connection, caller: READER, id, ref: "main" });
      await allow(connection, READER.holder, reads("acme"));
      expect(await archive("acme/site")).toMatchObject({ status: "refused" });
      await allow(connection, READER.holder, [...reads("*"), { resourceType: "repository", instance: "*", permission: "provision" }]);
      expect(await archive("acme")).toMatchObject({ status: "refused" });
      expect(await archive("acme/site")).toMatchObject({ status: "issued" });
      expect(await t.action(action("repositories:create"), { connection, caller: READER, spec: { organization: "acme", name: "site" } })).toMatchObject({ status: "ready" });
    });
  });

  test("when both id formats coincide, only the named grant contributes pins even after refresh", async () => {
    const connection = await connect("expiring");
    const preview = () => t.action(action("repositories:previewImport"), { connection, caller: READER, id: "acme/site", spec: { name: "site" } });
    await allow(connection, READER.holder, reads("*"));
    expect(await preview()).toMatchObject({ status: "refused" });
    expect(calls).toEqual([]);
    await allow(connection, READER.holder, [...reads("*"), { ...reads("acme/site")[0]!, immutableId: "42" }]);
    expect(await preview()).toBeNull();
    expect(calls).toMatchObject([
      { name: "refresh", token: sampleToken },
      { name: "previewImport", token: `${sampleToken}-renewed`, input: { connection, immutableIds: ["42"] } },
    ]);
  });

  test("a parent with the resource id format rechecks both named pins independently of wildcards", async () => {
    const checks: boolean[] = [];
    const system: typeof sampleSystem = {
      ...sampleSystem,
      resources: {
        ...sampleSystem.resources,
        repository: {
          ...sampleSystem.resources.repository,
          previewImport: ({ connection, currentPins }) => Effect.promise(async () => {
            const pins = { permission: "administer", immutableId: "42", accountId: "account-of-lasting" };
            checks.push(await currentPins!(pins));
            await allow(connection, READER.holder, reads("*"));
            checks.push(await currentPins!(pins));
            return null;
          }),
        },
      },
    };
    const connector = defineConnector({ providers: [sampleHost], system });
    t = convexTest(schema, { ...modules, "/convex/repositories.ts": async () => connector.resourceType("repository") });
    const connection = await connect();
    const read = { ...reads("acme/site")[0]!, immutableId: "42" };
    await allow(connection, READER.holder, [...reads("*"), read, { ...read, permission: "administer" }]);
    expect(await t.action(action("repositories:previewImport"), {
      connection, caller: READER, id: read.instance, spec: { name: "site" },
    })).toBeNull();
    expect(checks).toEqual([true, false]);
  });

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
      expect(calls.at(-1)?.input).toEqual({ connection: id, id: "acme/site", immutableIds: pins });
    }
    await allow(id, READER.holder, [{ ...reads("acme/site")[0]!, immutableId: "42" }, ...reads("acme/site")]);
    await get(id);
    expect(calls.at(-1)?.input).toEqual({ connection: id, id: "acme/site", immutableIds: null });
  });

  test("rechecks both exact pins for this account and holder in one read", async () => {
    const id = await connect();
    const read = { ...reads("acme/site")[0]!, immutableId: "42" };
    const write = { ...read, permission: "administer" };
    const check = (accountId = "account-of-lasting") => t.query(query("connection:authorized"), {
      connection: id, caller: READER, names: "resource", reach: "acme", grant: reads("acme/site")[0]!,
      pins: { immutableId: "42", permission: "administer", accountId },
    });
    for (const grants of [[read], [read, { ...write, immutableId: "43" }], [read, { ...write, instance: "acme/other" }],
      [read, { ...reads("acme/site")[0]!, permission: write.permission }], [...reads("acme/site"), write]]) {
      await allow(id, READER.holder, grants);
      expect((await check()).status).toBe("refused");
    }
    await allow(id, READER.holder, [read, write]);
    expect((await check("other-account")).status).toBe("refused");
    expect((await check()).status).toBe("allowed");
    await allow(id, READER.holder, [read]);
    expect((await check()).status).toBe("refused");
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
      const answer = await t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: ["acme"], blob: "code" });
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
    overrides.exchange = () => Effect.succeed({ covers: REQUESTED, credential: { blob: sampleBlob, expiresAt: NaN, refreshable: true }, account: { id: "a", name: "A" } });
    expect(await t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: ["acme"], blob: "code" })).toEqual({ status: "refused", reason: "connecting gave no credential" });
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
    const openAnother = () => t.action(action("connection:connect"), { requested: REQUESTED,
      organization: "org", reach: ["acme"], blob: JSON.stringify({ code: "second" }),
    });
    const list = () => t.query(query("connection:forOrganization"), { organization: "org" });
    expect(await openAnother()).toMatchObject({ status: "refused" });
    expect(calls).toContainEqual(expect.objectContaining({ name: "end", token: sampleSecondToken }));
    expect(await list()).toMatchObject([{ connection: original }]);
    expect(await connect()).toBe(original);
    expect(await get(original)).toMatchObject({ status: "found" });
    expect(calls.at(-1)?.input).toEqual({ connection: original, id: "acme/site", immutableIds: ["legacy-repository"] });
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
    const connectShared = (owner: string, code: string, organizations: string[]) => t.action(action("connection:connectShared"), { requested: REQUESTED,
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

  test("distinct credentials for the same provider account keep grants, pins and cleanup on the recorded connection", async () => {
    overrides.exchange = () => Effect.succeed({ covers: REQUESTED,
      account: { id: "42", name: "Same account" },
      credential: { blob: JSON.stringify({ token: sampleToken }), expiresAt: null, refreshable: false },
    });
    const first = await connect();
    overrides.exchange = () => Effect.succeed({ covers: REQUESTED,
      account: { id: "42", name: "Same account" },
      credential: { blob: JSON.stringify({ token: sampleSecondToken }), expiresAt: null, refreshable: false },
    });
    const shared = await t.action(action("connection:connectShared"), { requested: REQUESTED,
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
    expect(await get(second, "acme/other")).toMatchObject({ status: "found" });
    const sharedRead = { name: "get", token: sampleSecondToken, input: { connection: second, id: "acme/other", immutableIds: ["second-repository"] } };
    expect(calls).toEqual([
      { name: "get", token: sampleToken, input: { connection: first, id: "acme/site", immutableIds: ["first-repository"] } },
      sharedRead,
    ]);

    await allow(first, READER.holder, []);
    expect(await get(first)).toMatchObject({ status: "refused" });
    const used: string[] = [];
    const cleanup = () => t.action((ctx) => sampleConnector.withStoredConnection(ctx, { ...recordedRepository, connection: first },
      ({ token }) => Effect.sync(() => { used.push(token); return null; })));
    expect(await cleanup()).toBeNull();
    expect(used).toEqual([sampleToken]);
    expect(await t.action(action("connection:disconnect"), { organization: "org", connection: first })).toEqual({ status: "disconnected" });
    expect(await cleanup()).toEqual({ status: "refused", reason: "the connection doesn't exist" });
    expect(used).toEqual([sampleToken]);
    expect(await t.query(query("connection:forOrganization"), { organization: "org" })).toEqual([
      { connection: second, account: { id: "42", name: "Same account" }, expiresAt: null, resources: REQUESTED },
    ]);
    calls.length = 0;
    expect(await get(first)).toMatchObject({ status: "refused" });
    expect(await get(second)).toMatchObject({ status: "refused" });
    expect(await get(second, "acme/other")).toMatchObject({ status: "found" });
    expect(calls).toEqual([sharedRead]);
  });

  test("disconnect removes only the selected shared account use", async () => {
    const open = (owner: string, code: string) => t.action(action("connection:connectShared"), { requested: REQUESTED,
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
    expect(await t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: ["acme"], blob: JSON.stringify({ code: "lasting" }) })).toMatchObject({ status: "refused" });
    expect(exchanges).toEqual([]);
  });

  test("that can't be stored ends the credential the system just issued", async () => {
    const answer = t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: ["acme"], blob: JSON.stringify({ code: "unstorable" }) });
    expect(await answer).toMatchObject({ status: "refused" });
    expect(calls).toMatchObject([{ name: "end", token: sampleToken }]);
    expect(await t.run(async (ctx) => await ctx.db.query("connections").collect())).toEqual([]);
  });

  test("a selected replacement checks the exchanged account, connection and organization before storing", async () => {
    const connection = await connect();
    await allow(connection, READER.holder, reads("*"));
    const replacing = { organization: "org", connection, accountId: "account-of-lasting" };
    const args = { requested: REQUESTED, organization: "org", reach: ["acme"], blob: JSON.stringify({ code: "second" }) };
    const reconnect = (expected: typeof replacing) => t.action(action("connection:reconnect"), { ...args, replacing: expected });
    expect(await reconnect(replacing)).toEqual({ status: "refused", reason: "The selected connector account did not match." });
    overrides.exchange = () => Effect.succeed({
      covers: REQUESTED, account: { id: replacing.accountId, name: "Renamed" },
      credential: { blob: JSON.stringify({ token: sampleSecondToken }), expiresAt: null, refreshable: false },
    });
    for (const change of [{ organization: "other" }, { connection: "another" }, { accountId: "different" }]) {
      expect(await reconnect({ ...replacing, ...change })).toMatchObject({ status: "refused" });
    }
    expect(calls).toMatchObject(Array.from({ length: 4 }, () => ({ name: "end", token: sampleSecondToken })));
    expect(await get(connection)).toMatchObject({ status: "found" });
    expect(calls.at(-1)).toMatchObject({ name: "get", token: sampleToken });
    expect(await reconnect(replacing)).toMatchObject({ status: "connected", connection, account: { name: "Renamed" } });
    expect(await get(connection)).toMatchObject({ status: "found" });
    expect(calls.at(-1)).toMatchObject({ name: "get", token: sampleSecondToken });
  });

  test("an old shared approval cannot reattach a disconnected organization", async () => {
    const args = {
      owner: "owner", uses: [{ organization: "org", reach: ["acme"] }, { organization: "other", reach: ["elsewhere"] }],
      requested: REQUESTED, blob: JSON.stringify({ code: "lasting" }),
    };
    const { connection } = await t.action(action("connection:connectShared"), args);
    const replacing = { organization: "org", connection, accountId: "account-of-lasting" };
    await t.action(action("connection:disconnect"), { organization: "org", connection });
    overrides.exchange = () => Effect.succeed({
      covers: REQUESTED, account: { id: replacing.accountId, name: "Sample" },
      credential: { blob: JSON.stringify({ token: sampleSecondToken }), expiresAt: null, refreshable: false },
    });
    expect(await t.action(action("connection:connectShared"), { ...args, replacing })).toMatchObject({ status: "refused" });
    expect(calls).toMatchObject([{ name: "end", token: sampleSecondToken }]);
    expect(await t.query(query("connection:forOrganization"), { organization: "org" })).toEqual([]);
    expect(await t.query(query("connection:forOrganization"), { organization: "other" })).toMatchObject([{ connection }]);
  });

  test("reconnecting the same account ends its previous credential once the new one is stored", async () => {
    const id = await connect();
    overrides.exchange = () => Effect.succeed({ covers: REQUESTED, account: { id: "account-of-lasting", name: "Sample" }, credential: { blob: JSON.stringify({ token: sampleSecondToken }), expiresAt: null, refreshable: false } });
    await connect("second");
    expect(calls).toMatchObject([{ name: "end", token: sampleToken }]);
    await allow(id, READER.holder, reads("*"));
    expect(await get(id)).toMatchObject({ status: "found" });
    expect(calls.at(-1)).toMatchObject({ name: "get", token: sampleSecondToken });
  });

  test("isn't overwritten by a refresh of the one it replaced", async () => {
    const id = await connect("expiring");
    const old = (await t.run(async (ctx) => await ctx.db.query("connections").first()))!.sealed;
    overrides.exchange = () => Effect.succeed({ covers: REQUESTED, account: { id: "account-of-expiring", name: "Sample" }, credential: { blob: JSON.stringify({ token: sampleSecondToken }), expiresAt: null, refreshable: false } });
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

describe("requested resources", () => {
  const trackerReads = (instance: string) => [{ resourceType: "issueTracker", instance, permission: "read" }];
  const getTracker = (id: string, tracker = "acme") => t.action(action("issueTrackers:get"), { connection: id, caller: READER, id: tracker });
  const connectRequesting = (requested: Array<{ provider: string; resourceType: string }>, code = "lasting") =>
    t.action(action("connection:connect"), { requested, organization: "org", reach: ["acme"], blob: JSON.stringify({ code }) });
  const stored = () => t.run(async (ctx) => await ctx.db.query("connections").collect());

  test("offers every resource type with its provider's label, description and permissions, and types follows them", async () => {
    expect(await t.query(query("connection:offers"), {})).toEqual([
      { provider: "sample-host", resourceType: "repository", label: "Repositories", description: "Repositories in the account's organizations", permissions: ["read", "provision", "administer"] },
      { provider: "sample-host", resourceType: "issueTracker", label: "Issue trackers", description: "The issue tracker of each organization", permissions: ["read"] },
    ]);
    expect(await t.query(query("connection:types"), {})).toEqual([
      { provider: "sample-host", type: "repository", permissions: ["read", "provision", "administer"] },
      { provider: "sample-host", type: "issueTracker", permissions: ["read"] },
    ]);
  });

  test("request answers the system's request and warning for what is requested, in the offers' order", async () => {
    expect(await t.query(query("connection:request"), { requested: [ISSUE_TRACKERS, REPOSITORIES] })).toEqual({
      status: "ready",
      request: { scopes: ["repo", "issues"], parameters: {} },
      warning: "The sample credential can change repository and issueTracker.",
    });
  });

  test("request names each resource the replaced connection enables that the new selection leaves out", async () => {
    const answer = await connectRequesting([REPOSITORIES, ISSUE_TRACKERS]);
    const replacing = { connection: answer.connection, organization: "org" };
    expect(await t.query(query("connection:request"), { requested: [ISSUE_TRACKERS], replacing })).toEqual({
      status: "ready",
      request: { scopes: ["issues"], parameters: {} },
      warning: "The sample credential can change issueTracker. If you replace this sign-in, you’ll lose access to Repositories.",
    });
    expect((await t.query(query("connection:request"), { requested: [REPOSITORIES, ISSUE_TRACKERS], replacing })).warning)
      .toBe("The sample credential can change repository and issueTracker.");
    expect(await t.query(query("connection:request"), { requested: [ISSUE_TRACKERS], replacing: { ...replacing, organization: "other-org" } }))
      .toEqual({ status: "refused", reason: "the connection doesn't exist" });
    expect(await connectRequesting([ISSUE_TRACKERS])).toMatchObject({ status: "connected", connection: answer.connection });
    expect((await stored())[0]!.resources).toEqual([ISSUE_TRACKERS]);
    expect((await t.query(query("connection:request"), { requested: [REPOSITORIES], replacing })).warning)
      .toBe("The sample credential can change repository. If you replace this sign-in, you’ll lose access to Issue trackers.");
  });

  test("request names both dropped resource types when neither stays selected", async () => {
    const wiki = { provider: "sample-host", resourceType: "wiki" };
    const provider = {
      ...sampleHost,
      resourceTypes: {
        ...sampleHost.resourceTypes,
        wiki: { ...sampleHost.resourceTypes.issueTracker, module: "wikis", label: "Wikis" },
      },
    };
    const preview = defineConnector({
      providers: [provider],
      system: {
        ...sampleSystem,
        credentialFor: () => ({ request: { scopes: ["wiki"], parameters: {} }, warning: "The new credential can read wikis." }),
        resources: { ...sampleSystem.resources, wiki: sampleSystem.resources.issueTracker },
      },
    });
    t = convexTest(schema, { ...modules, "/convex/connection.ts": async () => preview.connection });
    const { connection } = await connectRequesting([REPOSITORIES, ISSUE_TRACKERS]);
    expect(await t.query(query("connection:request"), { requested: [wiki], replacing: { connection, organization: "org" } })).toEqual({
      status: "ready",
      request: { scopes: ["wiki"], parameters: {} },
      warning: "The new credential can read wikis. If you replace this sign-in, you’ll lose access to Repositories and Issue trackers.",
    });
  });

  test("request refuses nothing requested, a type the connector doesn't offer, and a type asked twice", async () => {
    for (const requested of [[], [{ provider: "sample-host", resourceType: "wiki" }], [{ provider: "other-host", resourceType: "repository" }], [REPOSITORIES, REPOSITORIES]]) {
      expect(await t.query(query("connection:request"), { requested })).toMatchObject({ status: "refused" });
    }
  });

  test("request refuses a system request that throws or isn't a request", async () => {
    overrides.credentialFor = () => { throw new Error(sampleToken); };
    expect(await t.query(query("connection:request"), { requested: REQUESTED })).toEqual({ status: "refused", reason: "sample gave no request for those resource types" });
    overrides.credentialFor = () => ({ request: { scopes: "repo" }, warning: "w" });
    expect(await t.query(query("connection:request"), { requested: REQUESTED })).toEqual({ status: "refused", reason: "sample gave no request for those resource types" });
  });

  test("connect refuses what request refuses, before the system exchanges anything", async () => {
    for (const requested of [[], [{ provider: "sample-host", resourceType: "wiki" }], [REPOSITORIES, REPOSITORIES]]) {
      expect(await connectRequesting(requested)).toMatchObject({ status: "refused" });
    }
    expect(exchanges).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  test("connect hands the system what was requested, and stores it as the connection's resources", async () => {
    const seen: Array<unknown> = [];
    overrides.exchange = ({ requested }) => {
      seen.push(requested);
      return Effect.succeed({ account: { id: "a", name: "A" }, credential: { blob: sampleBlob, expiresAt: null, refreshable: false }, covers: requested });
    };
    const answer = await connectRequesting([ISSUE_TRACKERS, REPOSITORIES]);
    expect(answer).toMatchObject({ status: "connected" });
    expect(seen).toEqual([[REPOSITORIES, ISSUE_TRACKERS]]);
    expect((await stored())[0]!.resources).toEqual([REPOSITORIES, ISSUE_TRACKERS]);
    expect(await t.query(query("connection:forOrganization"), { organization: "org" })).toEqual([
      { connection: answer.connection, account: { id: "a", name: "A" }, expiresAt: null, resources: [REPOSITORIES, ISSUE_TRACKERS] },
    ]);
  });

  test("connect refuses a credential that covers less than was requested, ends it, and stores nothing", async () => {
    expect(await connectRequesting([REPOSITORIES, ISSUE_TRACKERS], "narrow")).toEqual({
      status: "refused", reason: "the credential sample issued doesn't cover Issue trackers",
    });
    expect(await stored()).toEqual([]);
    expect(calls).toMatchObject([{ name: "end", token: sampleToken }]);
  });

  test("connect refuses a coverage answer that isn't a list of resource types, or holds the credential", async () => {
    for (const covers of [undefined, "everything", [{ provider: "sample-host", resourceType: sampleToken }]]) {
      overrides.exchange = () => Effect.succeed({ account: { id: "a", name: "A" }, credential: { blob: sampleBlob, expiresAt: null, refreshable: false }, covers });
      const answer = await connectRequesting(REQUESTED);
      expect(answer).toEqual({ status: "refused", reason: "connecting gave an answer that can't be returned" });
    }
    expect(await stored()).toEqual([]);
  });

  test("a shared sign-in stores what it requested", async () => {
    const answer = await t.action(action("connection:connectShared"), { requested: [ISSUE_TRACKERS], owner: "account", uses: [{ organization: "org", reach: ["acme"] }], blob: JSON.stringify({ code: "lasting" }) });
    expect(answer).toMatchObject({ status: "connected" });
    expect((await stored())[0]!.resources).toEqual([ISSUE_TRACKERS]);
  });

  describe("the gate's check 5", () => {
    test("refuses a function of a type the connection doesn't enable, though the grant covers it, before the system", async () => {
      const id = await connect();
      await allow(id, READER.holder, [...trackerReads("acme"), ...reads("acme/site")]);
      expect(await getTracker(id)).toEqual({ status: "refused", reason: "Issue trackers isn't enabled on this connection" });
      expect(await t.action(action("connection:issue"), { connection: id, caller: READER, grant: trackerReads("acme")[0], job: JOB })).toEqual({ status: "refused", reason: "Issue trackers isn't enabled on this connection" });
      expect(calls).toEqual([]);
      expect(await get(id)).toMatchObject({ status: "found" });
    });

    test("serves a type the connection enables", async () => {
      const answer = await connectRequesting([ISSUE_TRACKERS]);
      await allow(answer.connection, READER.holder, [...trackerReads("acme"), ...reads("acme/site")]);
      expect(await getTracker(answer.connection)).toEqual({ status: "found", resource: { id: "acme" } });
      expect(await get(answer.connection)).toEqual({ status: "refused", reason: "Repositories isn't enabled on this connection" });
    });

    test("reads a connection stored before requested resources as having the system's legacy resources", async () => {
      const id = await connect();
      await t.run(async (ctx) => {
        const row = (await ctx.db.query("connections").first())!;
        const { _id, _creationTime, resources: _resources, ...before } = row;
        await ctx.db.replace(_id, before);
      });
      expect((await stored())[0]!.resources).toBeUndefined();
      await allow(id, READER.holder, [...trackerReads("acme"), ...reads("acme/site")]);
      expect(await get(id)).toMatchObject({ status: "found" });
      expect(await getTracker(id)).toEqual({ status: "refused", reason: "Issue trackers isn't enabled on this connection" });
      expect((await t.query(query("connection:forOrganization"), { organization: "org" }))[0].resources).toEqual([REPOSITORIES]);
      expect((await t.query(query("connection:request"), { requested: [ISSUE_TRACKERS], replacing: { connection: id, organization: "org" } })).warning)
        .toBe("The sample credential can change issueTracker. If you replace this sign-in, you’ll lose access to Repositories.");
    });
  });

  test("a system whose legacy resources its connector doesn't offer can't be defined", () => {
    expect(() => defineConnector({ providers: [sampleHost], system: { ...sampleSystem, legacyResources: [{ provider: "sample-host", resourceType: "wiki" }] } }))
      .toThrow("legacyResources");
  });
});

describe("moving a connection to another connector component", () => {
  /** The connector a merged package would be: the same sample, under another system name. */
  const merged = defineConnector({ providers: [sampleHost], system: { ...sampleSystem, system: "sample-merged" } });
  const mergedModules = {
    ...modules,
    "/convex/connection.ts": async () => merged.connection,
    "/convex/repositories.ts": async () => merged.resourceType("repository"),
    "/convex/issueTrackers.ts": async () => merged.resourceType("issueTracker"),
  };
  const exported = async () => {
    const id = await connect("lasting", ["Acme"]);
    const value = await t.query(query("connection:exportSealed"), { connection: id, organization: "org" });
    expect(value).toMatchObject({ organization: "org", system: "sample", account: { id: "account-of-lasting", name: "Sample" }, reach: ["acme"], resources: [REPOSITORIES] });
    return value;
  };
  const importInto = (target: TestConvex<typeof schema>, value: any, changes: Record<string, unknown> = {}) => {
    const { system, ...rest } = value;
    return target.action(action("connection:importSealed"), { ...rest, fromSystem: system, ...changes });
  };

  test("an exported connection is still sealed, and no other organization can export it", async () => {
    const value = await exported();
    expect(JSON.stringify(value)).not.toContain(sampleToken);
    expect(await t.query(query("connection:exportSealed"), { connection: (await t.query(query("connection:ofOrganization"), { organization: "org" })).connection, organization: "other-org" })).toBeNull();
  });

  test("an imported connection is re-sealed for its new system and serves the resources it was given", async () => {
    const value = await exported();
    const target = convexTest(schema, mergedModules);
    const answer = await importInto(target, value, { resources: [REPOSITORIES, ISSUE_TRACKERS] });
    expect(answer).toMatchObject({ status: "connected", account: { id: "account-of-lasting", name: "Sample" } });
    const rows = await target.run(async (ctx) => await ctx.db.query("connections").collect());
    expect(rows).toMatchObject([{ system: "sample-merged", organization: "org", reach: ["acme"], resources: [REPOSITORIES, ISSUE_TRACKERS] }]);
    expect(rows[0]!.sealed).not.toBe(value.sealed);
    await target.mutation(mutation("connection:allow"), { connection: answer.connection, organization: "org", holder: READER.holder, grants: reads("acme/site") });
    expect(await target.action(action("repositories:get"), { connection: answer.connection, caller: READER, id: "acme/site" })).toMatchObject({ status: "found" });
    expect(calls).toMatchObject([{ name: "get", token: sampleToken }]);
  });

  test("an import refuses a value sealed for another system, another organization or another key, and ends nothing", async () => {
    const value = await exported();
    const target = convexTest(schema, mergedModules);
    expect(await importInto(target, value, { fromSystem: "other" })).toEqual({ status: "refused", reason: "the sealed credential can't be opened with CONNECTION_KEY" });
    expect(await importInto(target, value, { organization: "other-org" })).toEqual({ status: "refused", reason: "the sealed credential can't be opened with CONNECTION_KEY" });
    process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(8)))}`;
    expect(await importInto(target, value)).toEqual({ status: "refused", reason: "the sealed credential can't be opened with CONNECTION_KEY" });
    expect(await target.run(async (ctx) => await ctx.db.query("connections").collect())).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("an import refuses resources the connector doesn't offer, or none", async () => {
    const value = await exported();
    const target = convexTest(schema, mergedModules);
    expect(await importInto(target, value, { resources: [] })).toEqual({ status: "refused", reason: "a sign-in requests at least one resource type" });
    expect(await importInto(target, value, { resources: [{ provider: "sample-host", resourceType: "wiki" }] })).toMatchObject({ status: "refused" });
    expect(await target.run(async (ctx) => await ctx.db.query("connections").collect())).toEqual([]);
  });

  test("a shared connection exports every organization it serves, and imports with them", async () => {
    const shared = await t.action(action("connection:connectShared"), { requested: REQUESTED, owner: "account", uses: [{ organization: "org", reach: ["acme"] }, { organization: "other-org", reach: ["other"] }], blob: JSON.stringify({ code: "lasting" }) });
    const value = await t.query(query("connection:exportSealed"), { connection: shared.connection, organization: "other-org" });
    expect(value).toMatchObject({ organization: "account:account", uses: [{ organization: "org", reach: ["acme"] }, { organization: "other-org", reach: ["other"] }] });
    const target = convexTest(schema, mergedModules);
    const answer = await importInto(target, value);
    expect(answer).toMatchObject({ status: "connected" });
    expect(await target.query(query("connection:ofOrganization"), { organization: "other-org" })).toEqual({ status: "connected", connection: answer.connection });
  });
});
