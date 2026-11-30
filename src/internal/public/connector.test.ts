import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { calls, exchanges, sampleBlob, sampleSecondToken, sampleToken } from "../../testing/sample/system";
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
const allow = (id: string, holder: string, grants: Array<{ resourceType: string; instance: string; permission: string }>) =>
  t.mutation(mutation("connection:allow"), { connection: id, holder, grants });
const reads = (instance: string) => [{ resourceType: "repository", instance, permission: "read" }];
const get = (id: string, repository = "acme/site", caller = READER) => t.action(action("repositories:get"), { connection: id, caller, id: repository });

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
      await t.query(query("connection:status"), { connection: id }),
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
    expect(await connectWith("bad")).toMatchObject({ status: "refused", reason: "the account refused the credential" });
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

describe("a connection's life", () => {
  test("another account's connection keeps none of the grants; the same account's keeps them", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    expect(await connect("lasting")).toBe(id);
    expect(await get(id)).toMatchObject({ status: "found" });
    expect(await connect("lasting-other")).toBe(id);
    expect(await get(id)).toMatchObject({ status: "refused" });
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

  test("that replaces another ends the one before it, once the new one is stored", async () => {
    const id = await connect();
    await connect("second");
    expect(calls).toMatchObject([{ name: "end", token: sampleToken }]);
    await allow(id, READER.holder, reads("*"));
    expect(await get(id)).toMatchObject({ status: "found" });
    expect(calls.at(-1)).toMatchObject({ name: "get", token: sampleSecondToken });
  });

  test("isn't overwritten by a refresh of the one it replaced", async () => {
    const id = await connect("expiring");
    const old = (await t.run(async (ctx) => await ctx.db.query("connections").first()))!.sealed;
    await connect("second");
    const replaced = (await t.run(async (ctx) => await ctx.db.query("connections").first()))!.sealed;
    expect(await t.mutation(mutation("connection:reseal"), { connection: id, was: old, sealed: "late-refresh", keyVersion: 1, expiresAt: null, refreshable: false })).toBe("gone");
    expect((await t.run(async (ctx) => await ctx.db.query("connections").first()))!.sealed).toBe(replaced);
  });

  test("disconnecting ends the credential at the system, then forgets it and its grants", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    expect(await t.action(action("connection:disconnect"), { connection: id })).toEqual({ status: "disconnected" });
    expect(calls).toMatchObject([{ name: "end", token: sampleToken }]);
    expect(await t.run(async (ctx) => ({ connections: await ctx.db.query("connections").collect(), grants: await ctx.db.query("grants").collect() }))).toEqual({ connections: [], grants: [] });
    expect(await t.action(action("connection:disconnect"), { connection: id })).toEqual({ status: "missing" });
    expect(await get(id)).toMatchObject({ status: "refused" });
  });
});
