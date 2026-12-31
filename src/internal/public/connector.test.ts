import { beforeEach, describe, expect, test } from "bun:test";
import { internalMutationGeneric } from "convex/server";
import { type PropertyValidators, v } from "convex/values";
import { Array as Arr, Effect, Option, Schema, Struct, flow } from "effect";
import { OPERATION_DEFAULTS, type ProviderDefinition, segmentedId } from "jive-abstract-resource-provider";
import {
  JOB,
  READER,
  action,
  callsOn,
  connectedIn,
  connectionKey,
  importable,
  may,
  mutation,
  query,
  sampleModules,
  startBackend,
  withSampleSystem,
  type Backend,
} from "../../testing/backend";
import * as connection from "../../testing/sample/connection";
import { connector as sampleConnector } from "../../testing/sample/connector";
import {
  ISSUE_TRACKERS,
  REPOSITORIES,
  behaviour,
  calls,
  ending,
  exchanges,
  failure,
  inOrganization,
  lasting,
  lastingJobCredential,
  sampleBlob,
  sampleHost,
  sampleSecondToken,
  sampleSystem,
  sampleToken,
  untyped,
  usual,
} from "../../testing/sample/system";
import { answered, conforms } from "./answers";
import { defineConnector } from "./connector";
import type { SystemJobCredential } from "./system";

/** A connector's functions on an in-memory Convex, with a system that records every call that reached it. */

/** What a sign-in in these tests requests unless a test says otherwise. */
const REQUESTED = [REPOSITORIES];
const recordedRepository = { organization: "org", resourceType: "repository", id: "acme/site" };

withSampleSystem();
let t: Backend;
beforeEach(() => {
  t = startBackend({});
});

const connect = (code = "lasting", reach: Array<string> = ["Acme"]) => callsOn(t).connect(code, { reach });
const allow = (id: string, holder: string, grants: ReadonlyArray<Readonly<Record<string, string>>>, organization = "org") =>
  t.mutation(mutation("connection:allow"), { connection: id, organization, holder, grants });
const reads = (instance: string) => [may("read", instance)];
const get = (id: string, repository = "acme/site", caller = READER) => callsOn(t).get(id, repository, caller);
/** A reply's JSON, for one that is null. */
const noNull = (value: unknown) => JSON.stringify(value);
/** The last call that reached the system; throws when none did. */
const latest = () => Option.getOrThrow(Arr.last(calls));

test("one sign-in serves two organizations, with grants and disconnect local to each", async () => {
  const uses = [
    { organization: "org", reach: ["Acme"] },
    { organization: "other-org", reach: ["Other"] },
  ];
  const result = await t.action(action("connection:connectShared"), {
    requested: REQUESTED,
    owner: "account",
    uses,
    blob: JSON.stringify({ code: "lasting" }),
  });
  const id = connectedIn(result).connection;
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
    expect(await get(id)).toMatchObject({ status: "refused", reason: expect.stringContaining('has no grant of "read"') });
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
  expect(
    await t.action(action("connection:issue"), { connection: id, caller: { ...READER, organization: "other-org" }, grant: may("read", "acme/site"), job: JOB }),
  ).toMatchObject({ status: "refused" });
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

  test('of "*" covers every resource of its type and no other permission', async () => {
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
    await expect(allow(id, READER.holder, [{ resourceType: "repository", instance: "*", permission: "own" }])).rejects.toThrow("has no permission");
    await expect(allow(id, READER.holder, [{ resourceType: "team", instance: "*", permission: "read" }])).rejects.toThrow("has no permission");
  });
});

describe("a connection's reach", () => {
  test("refuses what is outside it, though the grant covers it", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    expect(await get(id, "other/site")).toMatchObject({ status: "refused", reason: expect.stringContaining("doesn't reach") });
    expect(await t.action(action("repositories:list"), { connection: id, caller: READER, parent: { organization: "other" } })).toMatchObject({
      status: "refused",
    });
    expect(calls).toEqual([]);
  });

  test('of "*" reaches every name', async () => {
    const id = await connect("lasting", ["*"]);
    await allow(id, READER.holder, reads("*"));
    expect(await get(id, "other/site")).toMatchObject({ status: "found" });
  });

  test("can't be empty", async () => {
    expect(
      await t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: [], blob: JSON.stringify({ code: "lasting" }) }),
    ).toMatchObject({ status: "refused" });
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
      await t.action(action("connection:issue"), { connection: id, caller: READER, grant: may("read", "acme/site"), job: JOB }),
    ];
    const stored = await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256));
    for (const text of [JSON.stringify(answers), JSON.stringify(stored)]) {
      expect(text).not.toContain(sampleToken);
      expect(text).not.toContain(sampleBlob);
    }
    expect(stored).toHaveLength(1);
  });

  test("can't be used without the key it was sealed under", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    process.env["CONNECTION_KEY"] = connectionKey({ version: "1", byte: 8, length: 32 });
    expect(await get(id)).toMatchObject({ status: "refused", reason: expect.stringContaining("can't be opened") });
    process.env["CONNECTION_KEY"] = connectionKey({ version: "2", byte: 7, length: 32 });
    expect(await get(id)).toMatchObject({ status: "refused", reason: expect.stringContaining("another version") });
    delete process.env["CONNECTION_KEY"];
    expect(await get(id)).toMatchObject({ status: "refused", reason: expect.stringContaining("isn't a usable key") });
    expect(calls).toEqual([]);
  });

  test("is refused, and nothing is stored, when the system refuses it or there is no key", async () => {
    const connectWith = (code: string) =>
      t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: ["acme"], blob: JSON.stringify({ code }) });
    expect(await connectWith("bad")).toEqual({ status: "refused", reason: "connecting failed: the account refused the credential" });
    delete process.env["CONNECTION_KEY"];
    expect(await connectWith("lasting")).toMatchObject({ status: "refused" });
    expect(await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256))).toEqual([]);
  });

  test("is refreshed before it ends, stored before it is used, and refreshed once", async () => {
    const id = await connect("expiring");
    await allow(id, READER.holder, reads("*"));
    const { sealed: before } = await callsOn(t).stored();
    expect(await get(id)).toMatchObject({ status: "found" });
    expect(calls.map(({ name, token }) => ({ name, token }))).toEqual([
      { name: "refresh", token: sampleToken },
      { name: "get", token: `${sampleToken}-renewed` },
    ]);
    expect((await callsOn(t).stored()).sealed).not.toBe(before);
    expect(await get(id)).toMatchObject({ status: "found" });
    expect(calls.filter(({ name }) => name === "refresh")).toHaveLength(1);
  });

  test("is refreshed by one caller at a time", async () => {
    const id = await connect("expiring");
    const stored = await callsOn(t).stored();
    const claim = () => t.mutation(mutation("connection:beginRefresh"), { connection: id, sealed: stored.sealed, now: Date.now() });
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
    const cleanup = () =>
      t.action((ctx) =>
        sampleConnector.maintainStoredResource(ctx, { ...recordedRepository, connection }, ({ token }) =>
          Effect.sync(() => {
            used.push(token);
          }),
        ),
      );
    expect(await get(connection)).toMatchObject({ status: "refused" });
    expect(await cleanup()).toEqual({ status: "maintained" });
    expect(await cleanup()).toEqual({ status: "maintained" });
    expect(used).toEqual([`${sampleSecondToken}-renewed`, `${sampleSecondToken}-renewed`]);
    expect(calls).toEqual([{ name: "refresh", token: sampleSecondToken, input: {} }]);
    expect(await t.run((ctx) => ctx.db.query("grants").withIndex("by_creation_time").take(256))).toEqual([]);
    expect(await get(connection)).toMatchObject({ status: "refused" });
    expect(sampleConnector.connection).not.toHaveProperty("maintainStoredResource");
    expect(sampleConnector.resourceType("repository")).not.toHaveProperty("maintainStoredResource");
  });

  test("refuses another organization and never substitutes a remaining connection after disconnect", async () => {
    const connection = await connect();
    await connect("second");
    const cleanup = (organization: string) =>
      t.action((ctx) =>
        sampleConnector.maintainStoredResource(ctx, { ...recordedRepository, connection, organization }, ({ token }) =>
          Effect.sync(() => {
            calls.push({ name: "cleanup", token, input: {} });
          }),
        ),
      );
    expect(await cleanup("other")).toMatchObject({ status: "refused" });
    expect(await t.action(action("connection:disconnect"), { connection, organization: "org" })).toEqual({ status: "disconnected" });
    expect(await cleanup("org")).toMatchObject({ status: "refused" });
    expect(calls).toEqual([{ name: "end", token: sampleToken, input: {} }]);
  });

  test("checks the organization's attachment to a shared connection", async () => {
    const shared = connectedIn(await callsOn(t).share("lasting", [{ organization: "org", reach: ["acme"] }], "owner"));
    const cleanup = (organization: string) =>
      t.action((ctx) => sampleConnector.maintainStoredResource(ctx, { ...recordedRepository, connection: shared.connection, organization }, () => Effect.void));
    expect(await cleanup("org")).toEqual({ status: "maintained" });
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
      const result = await t.action((ctx) =>
        sampleConnector.maintainStoredResource(ctx, { ...target, connection }, ({ token }) =>
          Effect.sync(() => {
            calls.push({ name: "cleanup", token, input: {} });
          }),
        ),
      );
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
    const result = await t.action((ctx) =>
      sampleConnector.maintainStoredResource(ctx, { ...recordedRepository, connection }, ({ token }) =>
        Effect.sync(() => {
          calls.push({ name: "cleanup", token, input: {} });
        }),
      ),
    );
    expect(result).toEqual({ status: "refused", reason: "the connection doesn't exist" });
    expect(calls).toEqual([]);
  });

  test.each(narrowed)("rechecks $name after refresh before calling cleanup", async ({ reach, requested }) => {
    const connection = await connect("expiring");
    const result = await t.action((ctx) =>
      sampleConnector.maintainStoredResource(
        {
          runQuery: ctx.runQuery,
          runMutation: async (ref, ...args) => {
            const answer = await ctx.runMutation(ref, ...args);
            // Replace the same sign-in after resealing and before the helper rereads the connection.
            if (answer === "kept") {
              const replaced = await ctx.runAction(action("connection:connect"), {
                organization: "org",
                reach,
                requested,
                blob: JSON.stringify({ code: "expiring" }),
              });
              expect(replaced).toMatchObject({ status: "connected", connection });
            }
            return answer;
          },
        },
        { ...recordedRepository, connection },
        ({ token }) =>
          Effect.sync(() => {
            calls.push({ name: "cleanup", token, input: {} });
          }),
      ),
    );
    expect(result).toEqual({ status: "refused", reason: "the connection doesn't exist" });
    expect(calls.map(({ name }) => name)).toEqual(["refresh", "end"]);
  });

  test("never returns a callback's failure text or unexpected success value", async () => {
    const target = { ...recordedRepository, connection: await connect() };
    const failed = await t.action((ctx) => sampleConnector.maintainStoredResource(ctx, target, ({ token }) => Effect.fail(failure(token))));
    const unexpected = await t.action((ctx) =>
      sampleConnector.maintainStoredResource(
        ctx,
        target,
        // A connector written in JavaScript can answer something where the contract has nothing.
        ({ token }) => Effect.map(Effect.succeed(token), (answer) => untyped(answer)),
      ),
    );
    for (const answer of [failed, unexpected]) {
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
    const grant = may("read", "acme/site");
    expect(await issue(id, grant)).toMatchObject({ status: "refused" });
    await allow(id, READER.holder, [grant]);
    expect(await issue(id, grant)).toEqual({ status: "issued", variables: { SAMPLE_LINK: "link-for-site" }, expiresAt: 1_000 });
  });

  const variables = { CONVEX_DEPLOY_KEY: sampleToken };
  const scoped = {
    status: "issued",
    variables,
    allowScopedSecrets: ["CONVEX_DEPLOY_KEY"],
    maybeExpiresAt: Option.some(1_000),
  } as const satisfies SystemJobCredential;

  test("only an explicit opt-in returns the scoped variable, without exposing the opt-in or changing resource calls", async () => {
    const id = await connect();
    const grant = may("read", "acme/site");
    await allow(id, READER.holder, [grant]);
    behaviour.issue = () => Effect.succeed(lastingJobCredential(variables));
    expect(await issue(id, grant)).toEqual({ status: "refused", reason: "making the credential gave an answer that can't be returned" });
    behaviour.issue = () => Effect.succeed(scoped);
    expect(await issue(id, grant)).toEqual({ status: "issued", variables, expiresAt: 1_000 });
    behaviour.get = () => Effect.succeed({ status: "found", resource: { id: "acme/site", name: sampleToken } });
    expect(await get(id)).toMatchObject({ status: "refused" });
  });

  test.each([
    { name: "an unlisted variable", answer: { ...scoped, variables: { ...variables, OTHER: sampleToken } } },
    { name: "a variable name", answer: { ...scoped, variables: { [sampleToken]: "safe" }, allowScopedSecrets: [sampleToken] } },
    { name: "a longer value", answer: { ...scoped, variables: { CONVEX_DEPLOY_KEY: `prefix-${sampleToken}` } } },
    { name: "the stored blob", answer: { ...scoped, variables: { CONVEX_DEPLOY_KEY: sampleBlob } } },
    { name: "a string instead of a list", answer: { ...scoped, allowScopedSecrets: "CONVEX_DEPLOY_KEY" } },
    { name: "a refusal", answer: { status: "refused", reason: `denied ${sampleToken}`, allowScopedSecrets: scoped.allowScopedSecrets } },
    { name: "an unavailable reason", answer: { status: "unavailable", reason: sampleToken } },
  ])("refuses a secret in $name", async ({ answer }) => {
    const id = await connect();
    const grant = may("read", "acme/site");
    await allow(id, READER.holder, [grant]);
    behaviour.issue = () => Effect.succeed(answer);
    expect(await issue(id, grant)).toEqual({ status: "refused", reason: "making the credential gave an answer that can't be returned" });
  });

  test("is made for one resource in reach, whatever the holder has on every one", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    expect(await issue(id, may("read", "*"))).toMatchObject({ status: "refused" });
    expect(await issue(id, may("read", "other/site"))).toMatchObject({ status: "refused", reason: expect.stringContaining("doesn't reach") });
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
  const hostile = [
    "acme/../other/site",
    "acme/..",
    "acme/a/b",
    "acme/%2e%2e",
    "acme/a%2fb",
    "acme\\site",
    "acme/si te",
    "acme/site\u0000",
    "acme/*",
    "*",
    " *",
    "acme/",
    "/site",
    "",
  ];
  test("that is no name the system allows is refused everywhere, and never reaches the system", async () => {
    const id = await connect("lasting", ["*"]);
    await allow(id, READER.holder, [...reads("*"), { resourceType: "repository", instance: "*", permission: "administer" }]);
    for (const text of hostile) {
      expect(await get(id, text)).toMatchObject({ status: "refused" });
      expect(await t.action(action("repositories:remove"), { connection: id, caller: READER, id: text })).toMatchObject({ status: "refused" });
      expect(await t.action(action("repositories:archiveLink"), { connection: id, caller: READER, id: text, ref: "main" })).toMatchObject({
        status: "refused",
      });
      expect(await t.action(action("connection:issue"), { connection: id, caller: READER, grant: may("read", text), job: JOB })).toMatchObject({
        status: "refused",
      });
    }
    expect(calls).toEqual([]);
  });

  test("that is none can't be granted", async () => {
    const id = await connect();
    for (const text of hostile.filter((one) => one !== "*")) await expect(allow(id, READER.holder, reads(text))).rejects.toThrow("no repository id");
  });

  test("of a spec is the one the system gets, however its fields divide it", async () => {
    const id = await connect("lasting", ["*"]);
    await allow(id, READER.holder, [{ resourceType: "repository", instance: "*", permission: "provision" }]);
    const create = (organization: string, name: string) =>
      t.action(action("repositories:create"), { connection: id, caller: READER, spec: { organization, name } });
    for (const spec of [
      { organization: "acme/a", name: "b" },
      { organization: "acme", name: "a/b" },
      { organization: "acme", name: ".." },
    ])
      expect(await create(spec.organization, spec.name)).toMatchObject({ status: "refused" });
    expect(await create("acme", "New")).toMatchObject({ status: "ready" });
    expect(calls).toMatchObject([{ name: "create", input: { organization: "acme", name: "New" } }]);
  });

  test("a listing is under is parsed too", async () => {
    const id = await connect("lasting", ["*"]);
    await allow(id, READER.holder, reads("*"));
    expect(await t.action(action("repositories:list"), { connection: id, caller: READER, parent: { organization: "acme/../other" } })).toMatchObject({
      status: "refused",
    });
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
    const link = (copiedFrom: string) =>
      t.action(action("repositories:archiveLink"), { connection: id, caller: READER, id: "acme/site", ref: "main", copiedFrom });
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
    await expect(allow(id, READER.holder, reads("*"), "other-org")).rejects.toThrow("the connection doesn't exist");
    expect(await t.query(query("connection:status"), { connection: id, organization: "other-org" })).toEqual({ status: "missing" });
    expect(await t.action(action("connection:disconnect"), { connection: id, organization: "other-org" })).toEqual({ status: "missing" });
    expect(calls).toEqual([]);
    expect(await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256))).toHaveLength(1);
  });
});

describe("a connection changed while a call is under way", () => {
  test("a disconnect also ends a new sign-in for the same account", async () => {
    const id = await connect();
    const ended: Array<string> = [];
    const keep: typeof behaviour.end = ({ token }) =>
      Effect.promise(async () => {
        if (ended.push(token) === 1) {
          behaviour.end = usual.end;
          behaviour.exchange = () =>
            Effect.succeed({ covers: REQUESTED, account: { id: "account-of-lasting", name: "Sample" }, credential: lasting(sampleSecondToken) });
          expect(await connect("second")).toBe(id);
          behaviour.end = keep;
        }
      });
    behaviour.end = keep;
    expect(await t.action(action("connection:disconnect"), { connection: id, organization: "org" })).toEqual({ status: "disconnected" });
    expect(ended).toEqual([sampleToken, sampleSecondToken]);
  });

  test("a call waiting for refresh is refused when its account is disconnected", async () => {
    const id = await connect("expiring");
    await allow(id, READER.holder, reads("*"));
    const stored = await callsOn(t).stored();
    await t.mutation(mutation("connection:beginRefresh"), { connection: id, sealed: stored.sealed, now: Date.now() });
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
    behaviour.refresh = () =>
      Effect.sync(() => {
        delete process.env["CONNECTION_KEY"];
        return lasting("renewed-token");
      });
    expect(await get(id)).toMatchObject({ status: "refused" });
    expect(calls).toMatchObject([{ name: "end", token: "renewed-token" }]);
  });
});

describe("what a system throws, fails with or answers", () => {
  const thrown = () => {
    throw new Error(`boom ${sampleToken} ${sampleBlob}`);
  };
  const failed = () => Effect.fail(failure(`GitHub said ${sampleToken}`));
  const silent = (answer: unknown) => {
    expect(answer).toMatchObject({ status: "refused" });
    expect(JSON.stringify(answer)).not.toContain(sampleToken);
  };

  test("never carries the credential out of a call", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    const issue = () => t.action(action("connection:issue"), { connection: id, caller: READER, grant: may("read", "acme/site"), job: JOB });
    for (const make of [
      thrown,
      failed,
      () => Effect.die(sampleToken),
      () => Effect.succeed({ status: "found", resource: { id: "acme/site", name: sampleToken } }),
      () => Effect.succeed({ status: "found", resource: { id: "acme/site", name: 7, extra: sampleToken } }),
      () => Effect.succeed(sampleToken),
    ]) {
      behaviour.get = make;
      silent(await get(id));
    }
    for (const make of [
      thrown,
      failed,
      () => Effect.succeed(lastingJobCredential({ TOKEN: `x-${sampleToken}` })),
      () => Effect.succeed(lastingJobCredential(sampleToken)),
    ]) {
      behaviour.issue = make;
      silent(await issue());
    }
    behaviour.tokenOf = thrown;
    silent(await get(id));
    silent(await t.action(action("connection:disconnect"), { connection: id, organization: "org" }));
  });

  test("never carries it out of connecting, refreshing or ending", async () => {
    const connectWith = (code: string) =>
      t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: ["acme"], blob: JSON.stringify({ code }) });
    behaviour.exchange = ({ blob }) => {
      throw new Error(blob);
    };
    const answer = await connectWith("one-time-code");
    expect(answer).toMatchObject({ status: "refused" });
    expect(JSON.stringify(answer)).not.toContain("one-time-code");
    behaviour.exchange = usual.exchange;
    const id = await connect("expiring");
    await allow(id, READER.holder, reads("*"));
    for (const make of [thrown, failed]) {
      behaviour.refresh = make;
      silent(await get(id));
      const { _id } = await callsOn(t).stored();
      await t.run((ctx) => ctx.db.patch(_id, { refreshLockedUntil: 0 }));
      behaviour.end = make;
      silent(await t.action(action("connection:disconnect"), { connection: id, organization: "org" }));
    }
    behaviour.end = thrown;
    silent(await t.action(action("connection:disconnect"), { connection: id, organization: "org" }));
    expect(await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256))).toHaveLength(1);
  });

  test("that doesn't come in time is a refusal, so a refresh ends well inside its turn", async () => {
    const id = await connect("expiring");
    await allow(id, READER.holder, reads("*"));
    behaviour.refresh = () => Effect.never;
    const started = Date.now();
    expect(await get(id)).toMatchObject({ status: "refused", reason: expect.stringContaining("too long") });
    expect(Date.now() - started).toBeLessThan(45_000);
    expect(await t.query(query("connection:forOrganization"), { organization: "org" })).toMatchObject([{ status: { _tag: "Connected" } }]);
  }, 60_000);

  test("is checked against the declared shape without being printed", () => {
    const shape = v.object({ a: v.string(), b: v.optional(v.union(v.literal("x"), v.null())), c: v.array(v.number()), d: v.record(v.string(), v.boolean()) });
    expect(conforms(shape, { a: "1", c: [1], d: { k: true } })).toBe(true);
    for (const wrong of [
      { a: 1, c: [], d: {} },
      { a: "1", c: ["1"], d: {} },
      { a: "1", c: [], d: { k: 1 } },
      { a: "1", b: "y", c: [], d: {} },
      { a: "1", c: [], d: {}, extra: 1 },
      { c: [], d: {} },
      JSON.parse("null"),
      "a",
      [],
    ])
      expect(conforms(shape, wrong)).toBe(false);
  });
});

describe("a grant that pins the system's lasting id", () => {
  test("hands it to the system, and one that doesn't hands none", async () => {
    const id = await connect();
    await allow(id, READER.holder, [{ ...may("read", "acme/site"), immutableId: "42" }]);
    await get(id);
    await allow(id, READER.holder, reads("acme/site"));
    await get(id);
    expect(calls).toMatchObject([{ input: { immutableIds: Option.some(["42"]) } }, { input: { immutableIds: Option.none() } }]);
    await expect(allow(id, READER.holder, [{ ...may("read", "*"), immutableId: "42" }])).rejects.toThrow("names no one of them");
  });
});

test("a sealed credential moved to another organization's row doesn't open", async () => {
  const id = await connect();
  await allow(id, READER.holder, reads("*"));
  const { _id } = await callsOn(t).stored();
  await t.run((ctx) => ctx.db.patch(_id, { organization: "other-org" }));
  expect(await get(id, "acme/site", { ...READER, organization: "other-org" })).toMatchObject({
    status: "refused",
    reason: expect.stringContaining("can't be opened"),
  });
});

test('a reach is names, or "*" alone', async () => {
  for (const reach of [[""], ["acme", "*"], [" acme"], []])
    expect(
      await t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach, blob: JSON.stringify({ code: "lasting" }) }),
    ).toMatchObject({ status: "refused" });
});

test("an operation can't take the name of a function or an argument every call has", () => {
  const withOperation = (name: string, args: PropertyValidators) => () =>
    defineConnector<ReadonlyArray<ProviderDefinition>, string>({
      providers: [
        {
          ...sampleHost,
          resourceTypes: {
            repository: {
              ...sampleHost.resourceTypes.repository,
              operations: { [name]: { ...OPERATION_DEFAULTS, args, returns: v.null(), requires: "read" } },
            },
          },
        },
      ],
      system: untyped(sampleSystem),
      requireAccountActivation: () => false,
    });
  expect(withOperation("get", {})).toThrow("every type has");
  for (const argument of ["id", "caller", "connection", "token", "spec"]) expect(withOperation("copy", { [argument]: v.any() })).toThrow("every call has");
  const type = sampleHost.resourceTypes.repository;
  const preview = type.operations.previewImport;
  for (const argument of ["id", "parts", "caller", "connection", "token", "ctx", "immutableIds", "maybeImmutableIds", "changes", "parent"]) {
    const previewImport = { ...preview, args: { ...preview.args, [argument]: v.string() } };
    const repository = { ...type, operations: { ...type.operations, previewImport } };
    const provider = { ...sampleHost, resourceTypes: { ...sampleHost.resourceTypes, repository } };
    expect(() => defineConnector({ providers: [provider], system: sampleSystem, requireAccountActivation: () => false })).toThrow("every call has");
  }
});

describe("the follow-up security review", () => {
  const useType = (type: typeof sampleHost.resourceTypes.repository) => {
    const connector = defineConnector({
      providers: [{ ...sampleHost, resourceTypes: { ...sampleHost.resourceTypes, repository: type } }],
      system: sampleSystem,
      requireAccountActivation: () => false,
    });
    t = startBackend({
      "/convex/connection.ts": async () => connector.connection,
      "/convex/repositories.ts": async () => connector.resourceType("repository"),
    });
  };

  describe("a custom operation authorized at the creation parent", () => {
    const preview = (args: Readonly<Record<string, string>>) =>
      t.action(action("repositories:previewImport"), { caller: READER, spec: { name: "site" }, ...args });

    beforeEach(() => useType(untyped(inOrganization)));

    test("passes the selected connection, canonical parent id and parsed parts to the system", async () => {
      const first = await connect();
      const second = await connect("second");
      await allow(second, READER.holder, reads("acme"));
      expect(await preview({ connection: first, id: "Acme" })).toMatchObject({ status: "refused" });
      expect(noNull(await preview({ connection: second, id: "Acme" }))).toBe("null");
      expect(calls).toEqual([
        {
          name: "previewImport",
          token: sampleSecondToken,
          input: { connection: second, id: "acme", parts: { organization: "Acme" }, immutableIds: Option.none(), spec: { name: "site" } },
        },
      ]);
    });

    test("legacy authorization accepts a wildcard for creation but a bound operation requires the named parent", async () => {
      const connection = await connect();
      await allow(connection, READER.holder, reads("*"));
      const request = { connection, caller: READER, grant: may("read", "acme"), names: "createdIn", reach: "acme" };
      expect(await t.query(query("connection:authorized"), request)).toMatchObject({ status: "allowed" });
      expect(await t.query(query("connection:authorized"), { ...request, namedOnly: true })).toMatchObject({ status: "refused" });
      expect(await preview({ connection, id: "acme" })).toMatchObject({ status: "refused" });
      expect(calls).toEqual([]);
    });

    test("requires the operation permission on that exact parent within reach", async () => {
      const connection = await connect("lasting", ["acme", "sibling"]);
      for (const grants of [reads("sibling"), reads("acme/site"), [{ resourceType: "repository", instance: "acme", permission: "provision" }]]) {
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
      await allow(connection, READER.holder, [...reads("acme"), { ...may("read", "acme/site"), immutableId: "42" }]);
      expect(await preview(args)).toMatchObject({ status: "refused", reason: expect.stringContaining("pins one resource") });
      expect(calls).toEqual([]);
      await allow(connection, READER.holder, [...reads("acme"), ...reads("*")]);
      expect(noNull(await preview(args))).toBe("null");
      expect(latest().input).toMatchObject({ source: "acme/site" });
    });

    test("ordinary operations still take repository ids and both archiveLink and create accept wildcard grants", async () => {
      const connection = await connect();
      const archive = (id: string) => t.action(action("repositories:archiveLink"), { connection, caller: READER, id, ref: "main" });
      await allow(connection, READER.holder, reads("acme"));
      expect(await archive("acme/site")).toMatchObject({ status: "refused" });
      await allow(connection, READER.holder, [...reads("*"), { resourceType: "repository", instance: "*", permission: "provision" }]);
      expect(await archive("acme")).toMatchObject({ status: "refused" });
      expect(await archive("acme/site")).toMatchObject({ status: "issued" });
      expect(await t.action(action("repositories:create"), { connection, caller: READER, spec: { organization: "acme", name: "site" } })).toMatchObject({
        status: "ready",
      });
    });
  });

  test("when both id formats coincide, only the named grant contributes pins even after refresh", async () => {
    const connection = await connect("expiring");
    const preview = () => t.action(action("repositories:previewImport"), { connection, caller: READER, id: "acme/site", spec: { name: "site" } });
    await allow(connection, READER.holder, reads("*"));
    expect(await preview()).toMatchObject({ status: "refused" });
    expect(calls).toEqual([]);
    await allow(connection, READER.holder, [...reads("*"), { ...may("read", "acme/site"), immutableId: "42" }]);
    expect(noNull(await preview())).toBe("null");
    expect(calls).toMatchObject([
      { name: "refresh", token: sampleToken },
      { name: "previewImport", token: `${sampleToken}-renewed`, input: { connection, immutableIds: Option.some(["42"]) } },
    ]);
  });

  test("a custom format cannot change id or reach when rebuilt from its parts", async () => {
    const type = sampleHost.resourceTypes.repository;
    const elsewhere = flow(
      type.id.parseId,
      Option.map((parsed) => ({ ...parsed, reach: "other" })),
    );
    useType({ ...type, id: { ...type.id, parseId: elsewhere } });
    const id = await connect("lasting", ["*"]);
    await allow(id, READER.holder, reads("*"));
    expect(await get(id)).toEqual({ status: "refused", reason: "that is no repository id" });
    expect(calls).toEqual([]);
  });

  test("create and list refuse a writer that moves the checked resource", async () => {
    const { repository: type, issueTracker: organization } = sampleHost.resourceTypes;
    useType({
      ...type,
      createdIn: { ...type.createdIn, write: (spec) => ({ ...spec, name: "other" }) },
      listedIn: { id: organization.id, readId: organization.createdIn.readId, write: () => ({ organization: "other" }) },
    });
    const id = await connect("lasting", ["*"]);
    await allow(id, READER.holder, [{ resourceType: "repository", instance: "*", permission: "provision" }, ...reads("*")]);
    expect(await t.action(action("repositories:create"), { connection: id, caller: READER, spec: { organization: "acme", name: "site" } })).toEqual({
      status: "refused",
      reason: "that is no repository id",
    });
    expect(await t.action(action("repositories:list"), { connection: id, caller: READER, parent: { organization: "acme" } })).toEqual({
      status: "refused",
      reason: "that is no repository id",
    });
    expect(calls).toEqual([]);
  });

  test("an id argument must name a string and an existing type's permission", () => {
    const type = sampleHost.resourceTypes.repository;
    const build = (args: PropertyValidators, resourceType: string) =>
      defineConnector<ReadonlyArray<ProviderDefinition>, string>({
        providers: [
          {
            ...sampleHost,
            resourceTypes: {
              repository: {
                ...type,
                operations: {
                  copy: {
                    args,
                    returns: v.null(),
                    requires: "read",
                    authorizeOn: "resource",
                    idArguments: [{ argument: "source", resourceType, permission: "read" }],
                  },
                },
              },
            },
          },
        ],
        system: untyped(sampleSystem),
        requireAccountActivation: () => false,
      });
    expect(() => build({ source: v.array(v.string()) }, "repository")).toThrow("no text argument");
    expect(() => build({ source: v.string() }, "missing")).toThrow("no resource type");
    expect(() => build({ source: v.optional(v.string()) }, "repository")).not.toThrow();
  });

  test("an operation cannot declare the same id argument twice", () => {
    const type = sampleHost.resourceTypes.repository;
    const operation = type.operations.archiveLink;
    const [declaration] = operation.idArguments;
    expect(() =>
      defineConnector<ReadonlyArray<ProviderDefinition>, string>({
        providers: [
          { ...sampleHost, resourceTypes: { repository: { ...type, operations: { archiveLink: { ...operation, idArguments: [declaration, declaration] } } } } },
        ],
        system: untyped(sampleSystem),
        requireAccountActivation: () => false,
      }),
    ).toThrow("more than once");
  });

  test("secondary aliases reach the system only as their checked canonical ids", async () => {
    const type = sampleHost.resourceTypes.repository;
    const idFormat = { ...type.id, parseId: flow((text: string) => (text === "alias" ? "acme/other" : text), type.id.parseId) };
    useType({ ...type, id: idFormat, createdIn: { ...type.createdIn, id: idFormat } });
    const id = await connect();
    await allow(id, READER.holder, [...reads("acme/site"), ...reads("acme/other")]);
    const archive = (copiedFrom: string) =>
      t.action(action("repositories:archiveLink"), { connection: id, caller: READER, id: "acme/site", ref: "main", copiedFrom });
    expect(await archive("alias")).toMatchObject({ status: "issued" });
    expect(latest().input).toEqual({ id: "acme/site", ref: "main", copiedFrom: "acme/other" });
    calls.length = 0;
    expect(await archive("../outside")).toMatchObject({ status: "refused" });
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
    const idOf = flow(
      format(/^[A-Za-z]+$/).parseId,
      Option.map(({ id }) => id),
    );
    // The first letter is the Kelvin sign, which lower case folds into "k".
    expect(idOf("\u212Aube")).toEqual(Option.none());
    expect(idOf("Kube")).toEqual(Option.some("kube"));
  });

  test("all lasting ids reach the system, independent of grant order", async () => {
    const id = await connect();
    for (const pins of [
      ["42", "43"],
      ["43", "42"],
    ]) {
      await allow(
        id,
        READER.holder,
        pins.map((immutableId) => ({ ...may("read", "acme/site"), immutableId })),
      );
      await get(id);
      expect(latest().input).toEqual({ connection: id, id: "acme/site", immutableIds: Option.some(pins) });
    }
    await allow(id, READER.holder, [{ ...may("read", "acme/site"), immutableId: "42" }, ...reads("acme/site")]);
    await get(id);
    expect(latest().input).toEqual({ connection: id, id: "acme/site", immutableIds: Option.none() });
  });

  test("a secondary pinned id cannot pass by name alone", async () => {
    const id = await connect();
    await allow(id, READER.holder, [...reads("acme/site"), { ...may("read", "acme/other"), immutableId: "43" }]);
    expect(
      await t.action(action("repositories:archiveLink"), { connection: id, caller: READER, id: "acme/site", ref: "main", copiedFrom: "acme/other" }),
    ).toMatchObject({ status: "refused" });
    expect(calls).toEqual([]);
  });

  test("credential-producing failures and refusal-shaped successes disclose no new secret", async () => {
    const hidden = "newly-issued-secret-not-in-the-code";
    for (const make of [() => Effect.fail(failure(hidden)), () => Effect.succeed({ status: "refused", reason: hidden, credentialLeak: hidden })]) {
      behaviour.exchange = make;
      const answer = await t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: ["acme"], blob: "code" });
      expect(JSON.stringify(answer)).not.toContain(hidden);
      expect(answer).toMatchObject({ status: "refused" });
      behaviour.exchange = usual.exchange;
      const id = await connect("expiring");
      await allow(id, READER.holder, reads("*"));
      behaviour.refresh = make;
      const refreshed = await get(id);
      expect(JSON.stringify(refreshed)).not.toContain(hidden);
      expect(refreshed).toMatchObject({ status: "refused" });
    }
  });

  test("nonfinite credential expiry is refused before storage", async () => {
    behaviour.exchange = () => Effect.succeed({ covers: REQUESTED, credential: ending(sampleToken, NaN), account: { id: "a", name: "A" } });
    expect(await t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: ["acme"], blob: "code" })).toEqual({
      status: "refused",
      reason: "connecting gave no credential",
    });
    expect(await t.run((ctx) => ctx.db.query("connections").withIndex("by_creation_time").take(256))).toEqual([]);
    expect(calls).toMatchObject([{ name: "end", token: sampleToken }]);
  });

  test("invalid renewal metadata ends the recoverable credential and unlocks refresh", async () => {
    for (const expiresAt of [NaN, Infinity]) {
      const id = await connect("expiring");
      await allow(id, READER.holder, reads("*"));
      behaviour.refresh = () => Effect.succeed(ending("invalid-renewal-token", expiresAt));
      expect(await get(id)).toMatchObject({ status: "refused" });
      expect(calls.some((call) => call.name === "end" && call.token === "invalid-renewal-token")).toBe(true);
      expect((await callsOn(t).stored()).refreshLockedUntil).toBe(0);
      calls.length = 0;
    }
  });

  test("a refreshed credential is ended when resealing throws, and releases its lock", async () => {
    const reseal = internalMutationGeneric({
      args: v.any(),
      handler: async () => {
        throw new Error("storage failed");
      },
    });
    t = startBackend({ "/convex/connection.ts": async () => ({ ...connection, reseal }) });
    const brokenId = await connect("expiring");
    await allow(brokenId, READER.holder, reads("*"));
    expect(await get(brokenId)).toEqual({ status: "refused", reason: "the refreshed credential couldn't be stored" });
    expect(calls.some((call) => call.name === "end" && call.token === sampleToken + "-renewed")).toBe(true);
    expect((await callsOn(t).stored()).refreshLockedUntil).toBe(0);
  });

  test("bytes cannot leave even through an any validator", () => {
    const secret = new TextEncoder().encode(sampleToken);
    for (const bytes of [secret, secret.buffer])
      expect(answered("reading", v.any(), [sampleToken], { bytes })).toEqual({ status: "refused", reason: "reading gave an answer that can't be returned" });
    expect(answered("reading", v.any(), [sampleToken], { name: "safe" })).toEqual({ name: "safe" });
  });
});

describe("beforeEnd", () => {
  const withCleanup = (beforeEnd: NonNullable<typeof sampleSystem.beforeEnd>) => {
    const connector = defineConnector({ providers: [sampleHost], system: { ...sampleSystem, beforeEnd }, requireAccountActivation: () => false });
    return callsOn(startBackend({ "/convex/connection.ts": async () => connector.connection }));
  };

  test("disconnect waits for cleanup with the connection still present and its token still valid", async () => {
    const valid = new Set<string>([sampleToken]);
    behaviour.end = ({ token }) => {
      valid.delete(token);
      return usual.end({ token });
    };
    const on = withCleanup(({ ctx, connection, token }) =>
      Effect.promise(async () => {
        const current = await ctx.runQuery(query("connection:status"), { connection, organization: "org" });
        calls.push({ name: "beforeEnd", token, input: { connection, current, valid: valid.has(token) } });
      }),
    );
    const id = await on.connect("lasting");
    await on.allow(id, reads("*"));
    expect(await on.disconnect(id)).toEqual({ status: "disconnected" });
    expect(calls).toMatchObject([
      { name: "beforeEnd", token: sampleToken, input: { connection: id, current: { status: "connected" }, valid: true } },
      { name: "end", token: sampleToken },
    ]);
    expect(valid.has(sampleToken)).toBe(false);
    expect(await on.connections()).toEqual([]);
    expect(await on.grants()).toEqual([]);
  });

  const thrown = () => {
    throw new Error(sampleBlob);
  };
  test.each([
    { name: "a SystemFailure", fail: () => Effect.fail(failure(sampleToken)) },
    { name: "a defect", fail: () => Effect.die(sampleToken) },
    { name: "a synchronous throw", fail: thrown },
  ])("disconnect still revokes and forgets the connection and grants after $name in cleanup", async ({ fail }) => {
    const on = withCleanup(({ connection, token }) => {
      calls.push({ name: "beforeEnd", token, input: { connection } });
      return fail();
    });
    const id = await on.connect("lasting");
    await on.allow(id, reads("*"));
    expect(await on.disconnect(id)).toEqual({ status: "disconnected" });
    expect(calls).toEqual([
      { name: "beforeEnd", token: sampleToken, input: { connection: id } },
      { name: "end", token: sampleToken, input: {} },
    ]);
    expect(await on.connections()).toEqual([]);
    expect(await on.grants()).toEqual([]);
  });

  const recordCleanup = ({ token }: { readonly token: string }) =>
    Effect.sync(() => {
      calls.push({ name: "beforeEnd", token, input: {} });
    });

  test("a failed end keeps the connection and grants for another disconnect attempt", async () => {
    const on = withCleanup(recordCleanup);
    const id = await on.connect("lasting");
    await on.allow(id, reads("*"));
    behaviour.end = () => Effect.fail(failure("revocation refused"));
    expect(await on.disconnect(id)).toEqual({ status: "refused", reason: "revocation refused" });
    expect(await on.connections()).toHaveLength(1);
    expect(await on.grants()).toHaveLength(1);
    behaviour.end = usual.end;
    expect(await on.disconnect(id)).toEqual({ status: "disconnected" });
    expect(calls.map(({ name }) => name)).toEqual(["beforeEnd", "beforeEnd", "end"]);
  });

  test("replacing a credential and detaching a shared sign-in skip cleanup", async () => {
    const on = withCleanup(recordCleanup);
    const shared = connectedIn(await on.share("lasting", [{ organization: "org", reach: ["acme"] }], "owner"));
    expect(await on.disconnect(shared.connection)).toEqual({ status: "disconnected" });
    const id = await on.connect("lasting");
    behaviour.exchange = () =>
      Effect.succeed({ covers: REQUESTED, account: { id: "account-of-lasting", name: "Sample" }, credential: lasting(sampleSecondToken) });
    expect(await on.connect("second")).toBe(id);
    expect(calls).toEqual([{ name: "end", token: sampleToken, input: {} }]);
  });
});

describe("a connection's life", () => {
  const Listed = Schema.Array(Schema.Struct({ connection: Schema.String, account: Schema.Struct({ id: Schema.String }) }));
  const listed = async () => Schema.decodeUnknownSync(Listed)(await t.query(query("connection:forOrganization"), { organization: "org" }));

  test("a closed organization keeps its legacy connection until explicit account activation", async () => {
    let gated = false;
    const connector = defineConnector({ providers: [sampleHost], system: sampleSystem, requireAccountActivation: () => gated });
    t = startBackend({ "/convex/connection.ts": async () => connector.connection });
    const original = await connect();
    await allow(original, READER.holder, [{ ...may("read", "acme/site"), immutableId: "legacy-repository" }]);
    gated = true;
    const openAnother = () =>
      t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: ["acme"], blob: JSON.stringify({ code: "second" }) });
    const list = () => t.query(query("connection:forOrganization"), { organization: "org" });
    expect(await openAnother()).toMatchObject({ status: "refused" });
    expect(calls).toContainEqual(expect.objectContaining({ name: "end", token: sampleSecondToken }));
    expect(await list()).toMatchObject([{ connection: original }]);
    expect(await connect()).toBe(original);
    expect(await get(original)).toMatchObject({ status: "found" });
    expect(latest().input).toEqual({ connection: original, id: "acme/site", immutableIds: Option.some(["legacy-repository"]) });
    await t.mutation(mutation("connection:activateAdditionalAccounts"), { organization: "org" });
    await t.mutation(mutation("connection:activateAdditionalAccounts"), { organization: "org" });
    expect(await t.query(query("connection:additionalAccountsActive"), { organization: "org" })).toBe(true);
    expect(await t.query(query("connection:additionalAccountsActive"), { organization: "other-org" })).toBe(false);
    const second = connectedIn(await openAnother());
    expect(second.connection).not.toBe(original);
    expect(await get(second.connection)).toMatchObject({ status: "refused" });
    expect(await get(original)).toMatchObject({ status: "found" });
  });

  test("a detached legacy shared connection can reattach under its exact ID without admitting a replacement", async () => {
    let gated = false;
    const connector = defineConnector({ providers: [sampleHost], system: sampleSystem, requireAccountActivation: () => gated });
    t = startBackend({ "/convex/connection.ts": async () => connector.connection });
    const connectShared = (owner: string, code: string, organizations: string[]) =>
      t.action(action("connection:connectShared"), {
        requested: REQUESTED,
        owner,
        blob: JSON.stringify({ code }),
        uses: organizations.map((organization) => ({ organization, reach: ["acme"] })),
      });
    const first = connectedIn(await connectShared("legacy", "lasting", ["org"]));

    gated = true;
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
    expect((await listed()).map((entry) => entry.connection).sort()).toEqual([first, second].sort());
    expect(await get(first)).toMatchObject({ status: "found" });
    expect(await get(second)).toMatchObject({ status: "refused" });
    expect(await t.action(action("connection:disconnect"), { connection: first, organization: "org" })).toEqual({ status: "disconnected" });
    expect(await t.query(query("connection:ofOrganization"), { organization: "org" })).toEqual({ status: "connected", connection: second });
    expect(await get(first)).toMatchObject({ status: "refused" });
    expect(await get(second)).toMatchObject({ status: "refused" });
  });

  test("distinct credentials for the same provider account keep grants, pins and cleanup on the recorded connection", async () => {
    behaviour.exchange = () => Effect.succeed({ covers: REQUESTED, account: { id: "42", name: "Same account" }, credential: lasting(sampleToken) });
    const first = await connect();
    behaviour.exchange = () => Effect.succeed({ covers: REQUESTED, account: { id: "42", name: "Same account" }, credential: lasting(sampleSecondToken) });
    const shared = connectedIn(await callsOn(t).share("second", [{ organization: "org", reach: ["acme"] }], "different-owner"));
    expect(shared).toMatchObject({ account: { id: "42" } });
    const second = shared.connection;
    expect(second).not.toBe(first);

    expect(
      (await listed())
        .map(({ connection, account }) => ({ connection, accountId: account.id }))
        .sort((left, right) => left.connection.localeCompare(right.connection)),
    ).toEqual([first, second].sort().map((connection) => ({ connection, accountId: "42" })));

    await allow(first, READER.holder, [{ ...may("read", "acme/site"), immutableId: "first-repository" }]);
    await allow(second, READER.holder, [{ ...may("read", "acme/other"), immutableId: "second-repository" }]);
    expect(await get(first)).toMatchObject({ status: "found" });
    expect(await get(second)).toMatchObject({ status: "refused" });
    expect(await get(second, "acme/other")).toMatchObject({ status: "found" });
    const sharedRead = {
      name: "get",
      token: sampleSecondToken,
      input: { connection: second, id: "acme/other", immutableIds: Option.some(["second-repository"]) },
    };
    expect(calls).toEqual([
      { name: "get", token: sampleToken, input: { connection: first, id: "acme/site", immutableIds: Option.some(["first-repository"]) } },
      sharedRead,
    ]);

    await allow(first, READER.holder, []);
    expect(await get(first)).toMatchObject({ status: "refused" });
    const used: string[] = [];
    const cleanup = () =>
      t.action((ctx) =>
        sampleConnector.maintainStoredResource(ctx, { ...recordedRepository, connection: first }, ({ token }) =>
          Effect.sync(() => {
            used.push(token);
          }),
        ),
      );
    expect(await cleanup()).toEqual({ status: "maintained" });
    expect(used).toEqual([sampleToken]);
    expect(await t.action(action("connection:disconnect"), { organization: "org", connection: first })).toEqual({ status: "disconnected" });
    expect(await cleanup()).toEqual({ status: "refused", reason: "the connection doesn't exist" });
    expect(used).toEqual([sampleToken]);
    expect(await t.query(query("connection:forOrganization"), { organization: "org" })).toEqual([
      {
        connection: second,
        account: { id: "42", name: "Same account" },
        expiresAt: JSON.parse("null"),
        resources: REQUESTED,
        status: { _tag: "Connected" },
        setup: [],
      },
    ]);
    calls.length = 0;
    expect(await get(first)).toMatchObject({ status: "refused" });
    expect(await get(second)).toMatchObject({ status: "refused" });
    expect(await get(second, "acme/other")).toMatchObject({ status: "found" });
    expect(calls).toEqual([sharedRead]);
  });

  test("disconnect removes only the selected shared account use", async () => {
    const open = async (code: string) => connectedIn(await callsOn(t).share(code, [{ organization: "org", reach: ["acme"] }], "owner")).connection;
    const first = await open("lasting");
    const second = await open("second");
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
    expect(
      await t.action(action("connection:connect"), { requested: REQUESTED, organization: "org", reach: ["acme"], blob: JSON.stringify({ code: "lasting" }) }),
    ).toMatchObject({ status: "refused" });
    expect(exchanges).toEqual([]);
  });

  test("that can't be stored ends the credential the system just issued", async () => {
    const answer = t.action(action("connection:connect"), {
      requested: REQUESTED,
      organization: "org",
      reach: ["acme"],
      blob: JSON.stringify({ code: "unstorable" }),
    });
    expect(await answer).toMatchObject({ status: "refused" });
    expect(calls).toMatchObject([{ name: "end", token: sampleToken }]);
    expect(await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256))).toEqual([]);
  });

  test("reconnecting the same account ends its previous credential once the new one is stored", async () => {
    const id = await connect();
    behaviour.exchange = () =>
      Effect.succeed({ covers: REQUESTED, account: { id: "account-of-lasting", name: "Sample" }, credential: lasting(sampleSecondToken) });
    await connect("second");
    expect(calls).toMatchObject([{ name: "end", token: sampleToken }]);
    await allow(id, READER.holder, reads("*"));
    expect(await get(id)).toMatchObject({ status: "found" });
    expect(latest()).toMatchObject({ name: "get", token: sampleSecondToken });
  });

  test("isn't overwritten by a refresh of the one it replaced", async () => {
    const id = await connect("expiring");
    const old = (await callsOn(t).stored()).sealed;
    behaviour.exchange = () =>
      Effect.succeed({ covers: REQUESTED, account: { id: "account-of-expiring", name: "Sample" }, credential: lasting(sampleSecondToken) });
    await connect("second");
    const replaced = (await callsOn(t).stored()).sealed;
    expect(
      await t.mutation(mutation("connection:reseal"), { connection: id, was: old, sealed: "late-refresh", keyVersion: 1, expiresAt: 1, refreshable: false }),
    ).toBe("gone");
    expect((await callsOn(t).stored()).sealed).toBe(replaced);
  });

  test("without beforeEnd, disconnecting ends the credential at the system, then forgets it and its grants", async () => {
    const id = await connect();
    await allow(id, READER.holder, reads("*"));
    expect(await t.action(action("connection:disconnect"), { connection: id, organization: "org" })).toEqual({ status: "disconnected" });
    expect(calls).toEqual([{ name: "end", token: sampleToken, input: {} }]);
    expect(
      await t.run(async (ctx) => ({
        connections: await ctx.db.query("connections").withIndex("by_creation_time").take(256),
        grants: await ctx.db.query("grants").withIndex("by_creation_time").take(256),
      })),
    ).toEqual({
      connections: [],
      grants: [],
    });
    expect(await t.action(action("connection:disconnect"), { connection: id, organization: "org" })).toEqual({ status: "missing" });
    expect(await get(id)).toMatchObject({ status: "refused" });
  });
});

describe("requested resources", () => {
  const mayTracker = (instance: string) => ({ resourceType: "issueTracker", instance, permission: "read" });
  const trackerReads = (instance: string) => [mayTracker(instance)];
  const Warned = Schema.decodeUnknownSync(Schema.Struct({ warning: Schema.String }));
  const warning = async (args: Record<string, unknown>) => Warned(await t.query(query("connection:request"), args)).warning;
  const getTracker = (id: string, tracker = "acme") => t.action(action("issueTrackers:get"), { connection: id, caller: READER, id: tracker });
  const connectRequesting = (requested: ReadonlyArray<{ readonly provider: string; readonly resourceType: string }>, code = "lasting") =>
    t.action(action("connection:connect"), { requested, organization: "org", reach: ["acme"], blob: JSON.stringify({ code }) });
  const stored = () => t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256));

  test("exposes every resource type with its provider's label, description and permissions through schema, and types follows them without offers", async () => {
    expect("offers" in sampleConnector.connection).toBe(false);
    expect("offers" in sampleConnector).toBe(false);
    expect("offers" in connection).toBe(false);
    expect(await t.query(query("connection:schema"), {})).toMatchObject([
      {
        provider: "sample-host",
        resourceTypes: [
          {
            name: "repository",
            label: "Repositories",
            description: "Repositories in the account's organizations",
            permissions: ["read", "provision", "administer"],
          },
          {
            name: "issueTracker",
            label: "Issue trackers",
            description: "The issue tracker of each organization",
            permissions: ["read"],
          },
        ],
      },
    ]);
    expect(await t.query(query("connection:types"), {})).toEqual([
      { provider: "sample-host", type: "repository", permissions: ["read", "provision", "administer"] },
      { provider: "sample-host", type: "issueTracker", permissions: ["read"] },
    ]);
  });

  test("request answers the system's request and warning for what is requested, in the providers' order", async () => {
    expect(await t.query(query("connection:request"), { requested: [ISSUE_TRACKERS, REPOSITORIES] })).toEqual({
      status: "ready",
      request: { scopes: ["repo", "issues"], parameters: {} },
      warning: "The sample credential can change repository and issueTracker.",
    });
  });

  test("request names each resource the replaced connection enables that the new selection leaves out", async () => {
    const answer = connectedIn(await connectRequesting([REPOSITORIES, ISSUE_TRACKERS]));
    const replacing = { connection: answer.connection, organization: "org" };
    expect(await t.query(query("connection:request"), { requested: [ISSUE_TRACKERS], replacing })).toEqual({
      status: "ready",
      request: { scopes: ["issues"], parameters: {} },
      warning: "The sample credential can change issueTracker. If you replace this sign-in, you’ll lose access to Repositories.",
    });
    expect(await warning({ requested: [REPOSITORIES, ISSUE_TRACKERS], replacing })).toBe("The sample credential can change repository and issueTracker.");
    expect(await t.query(query("connection:request"), { requested: [ISSUE_TRACKERS], replacing: { ...replacing, organization: "other-org" } })).toEqual({
      status: "refused",
      reason: "the connection doesn't exist",
    });
    expect(await connectRequesting([ISSUE_TRACKERS])).toMatchObject({ status: "connected", connection: answer.connection });
    expect(await stored()).toMatchObject([{ resources: [ISSUE_TRACKERS] }]);
    expect(await warning({ requested: [REPOSITORIES], replacing })).toBe(
      "The sample credential can change repository. If you replace this sign-in, you’ll lose access to Issue trackers.",
    );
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
      requireAccountActivation: () => false,
    });
    t = startBackend({ "/convex/connection.ts": async () => preview.connection });
    const { connection } = connectedIn(await connectRequesting([REPOSITORIES, ISSUE_TRACKERS]));
    expect(await t.query(query("connection:request"), { requested: [wiki], replacing: { connection, organization: "org" } })).toEqual({
      status: "ready",
      request: { scopes: ["wiki"], parameters: {} },
      warning: "The new credential can read wikis. If you replace this sign-in, you’ll lose access to Repositories and Issue trackers.",
    });
  });

  test("request refuses nothing requested, a type the connector doesn't provide, and a type asked twice", async () => {
    for (const requested of [
      [],
      [{ provider: "sample-host", resourceType: "wiki" }],
      [{ provider: "other-host", resourceType: "repository" }],
      [REPOSITORIES, REPOSITORIES],
    ]) {
      expect(await t.query(query("connection:request"), { requested })).toMatchObject({ status: "refused" });
    }
  });

  test("request refuses a system request that throws or isn't a request", async () => {
    behaviour.credentialFor = () => {
      throw new Error(sampleToken);
    };
    expect(await t.query(query("connection:request"), { requested: REQUESTED })).toEqual({
      status: "refused",
      reason: "sample gave no request for those resource types",
    });
    behaviour.credentialFor = () => ({ request: { scopes: "repo" }, warning: "w" });
    expect(await t.query(query("connection:request"), { requested: REQUESTED })).toEqual({
      status: "refused",
      reason: "sample gave no request for those resource types",
    });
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
    behaviour.exchange = ({ requested }) => {
      seen.push(requested);
      return Effect.succeed({ account: { id: "a", name: "A" }, credential: lasting(sampleToken), covers: requested });
    };
    const answer = connectedIn(await connectRequesting([ISSUE_TRACKERS, REPOSITORIES]));
    expect(seen).toEqual([[REPOSITORIES, ISSUE_TRACKERS]]);
    expect(await stored()).toMatchObject([{ resources: [REPOSITORIES, ISSUE_TRACKERS] }]);
    expect(await t.query(query("connection:forOrganization"), { organization: "org" })).toEqual([
      {
        connection: answer.connection,
        account: { id: "a", name: "A" },
        expiresAt: JSON.parse("null"),
        resources: [REPOSITORIES, ISSUE_TRACKERS],
        status: { _tag: "Connected" },
        setup: [],
      },
    ]);
  });

  test("connect refuses a credential that covers less than was requested, ends it, and stores nothing", async () => {
    expect(await connectRequesting([REPOSITORIES, ISSUE_TRACKERS], "narrow")).toEqual({
      status: "refused",
      reason: "the credential sample issued doesn't cover Issue trackers",
    });
    expect(await stored()).toEqual([]);
    expect(calls).toMatchObject([{ name: "end", token: sampleToken }]);
  });

  test("connect refuses a coverage answer that isn't a list of resource types, or holds the credential", async () => {
    for (const more of [{}, { covers: "everything" }, { covers: [{ provider: "sample-host", resourceType: sampleToken }] }]) {
      behaviour.exchange = () => Effect.succeed({ account: { id: "a", name: "A" }, credential: lasting(sampleToken), ...more });
      const answer = await connectRequesting(REQUESTED);
      expect(answer).toEqual({ status: "refused", reason: "connecting gave an answer that can't be returned" });
    }
    expect(await stored()).toEqual([]);
  });

  test("a shared sign-in stores what it requested", async () => {
    const answer = await t.action(action("connection:connectShared"), {
      requested: [ISSUE_TRACKERS],
      owner: "account",
      uses: [{ organization: "org", reach: ["acme"] }],
      blob: JSON.stringify({ code: "lasting" }),
    });
    expect(answer).toMatchObject({ status: "connected" });
    expect(await stored()).toMatchObject([{ resources: [ISSUE_TRACKERS] }]);
  });

  describe("the gate's check 5", () => {
    test("refuses a function of a type the connection doesn't enable, though the grant covers it, before the system", async () => {
      const id = await connect();
      await allow(id, READER.holder, [...trackerReads("acme"), ...reads("acme/site")]);
      expect(await getTracker(id)).toEqual({ status: "refused", reason: "Issue trackers isn't enabled on this connection" });
      expect(await t.action(action("connection:issue"), { connection: id, caller: READER, grant: mayTracker("acme"), job: JOB })).toEqual({
        status: "refused",
        reason: "Issue trackers isn't enabled on this connection",
      });
      expect(calls).toEqual([]);
      expect(await get(id)).toMatchObject({ status: "found" });
    });

    test("serves a type the connection enables", async () => {
      const answer = connectedIn(await connectRequesting([ISSUE_TRACKERS]));
      await allow(answer.connection, READER.holder, [...trackerReads("acme"), ...reads("acme/site")]);
      expect(await getTracker(answer.connection)).toEqual({ status: "found", resource: { id: "acme" } });
      expect(await get(answer.connection)).toEqual({ status: "refused", reason: "Repositories isn't enabled on this connection" });
    });

    test("reads a connection stored before requested resources as having the system's legacy resources", async () => {
      const id = await connect();
      const row = await callsOn(t).stored();
      await t.run((ctx) => ctx.db.replace(row._id, Struct.omit(row, ["_id", "_creationTime", "resources"])));
      expect(await callsOn(t).stored()).not.toHaveProperty("resources");
      await allow(id, READER.holder, [...trackerReads("acme"), ...reads("acme/site")]);
      expect(await get(id)).toMatchObject({ status: "found" });
      expect(await getTracker(id)).toEqual({ status: "refused", reason: "Issue trackers isn't enabled on this connection" });
      expect(await t.query(query("connection:forOrganization"), { organization: "org" })).toMatchObject([{ resources: [REPOSITORIES] }]);
      expect(await warning({ requested: [ISSUE_TRACKERS], replacing: { connection: id, organization: "org" } })).toBe(
        "The sample credential can change issueTracker. If you replace this sign-in, you’ll lose access to Repositories.",
      );
    });
  });

  test("a system whose legacy resources its connector doesn't provide can't be defined", () => {
    expect(() =>
      defineConnector({
        providers: [sampleHost],
        system: { ...sampleSystem, legacyResources: [{ provider: "sample-host", resourceType: "wiki" }] },
        requireAccountActivation: () => false,
      }),
    ).toThrow("legacyResources");
  });
});

describe("moving a connection to another connector component", () => {
  /** The connector a merged package would be: the same sample, under another system name. */
  const merged = defineConnector({ providers: [sampleHost], system: { ...sampleSystem, system: "sample-merged" }, requireAccountActivation: () => false });
  const mergedModules = {
    ...sampleModules,
    "/convex/connection.ts": async () => merged.connection,
    "/convex/repositories.ts": async () => merged.resourceType("repository"),
    "/convex/issueTrackers.ts": async () => merged.resourceType("issueTracker"),
  };
  const exported = async () => {
    const id = await connect("lasting", ["Acme"]);
    const value = await t.query(query("connection:exportSealed"), { connection: id, organization: "org" });
    expect(value).toMatchObject({
      organization: "org",
      system: "sample",
      account: { id: "account-of-lasting", name: "Sample" },
      reach: ["acme"],
      resources: [REPOSITORIES],
    });
    return importable(value);
  };
  const importInto = (target: Backend, value: Readonly<Record<string, unknown>>, changes: Record<string, unknown> = {}) =>
    target.action(action("connection:importSealed"), { ...value, fromSystem: "sample", ...changes });

  test("an exported connection is still sealed, and no other organization can export it", async () => {
    const value = await exported();
    expect(JSON.stringify(value)).not.toContain(sampleToken);
    const { connection: exportedId } = connectedIn(await t.query(query("connection:ofOrganization"), { organization: "org" }));
    expect(noNull(await t.query(query("connection:exportSealed"), { connection: exportedId, organization: "other-org" }))).toBe("null");
  });

  test("an imported connection is re-sealed for its new system and serves the resources it was given", async () => {
    const value = await exported();
    const target = startBackend(mergedModules);
    const answer = connectedIn(await importInto(target, value, { resources: [REPOSITORIES, ISSUE_TRACKERS] }));
    expect(answer).toMatchObject({ account: { id: "account-of-lasting", name: "Sample" } });
    expect(await callsOn(target).connections()).toMatchObject([
      { system: "sample-merged", organization: "org", reach: ["acme"], resources: [REPOSITORIES, ISSUE_TRACKERS] },
    ]);
    expect((await callsOn(target).stored()).sealed).not.toBe(value["sealed"]);
    await target.mutation(mutation("connection:allow"), {
      connection: answer.connection,
      organization: "org",
      holder: READER.holder,
      grants: reads("acme/site"),
    });
    expect(await target.action(action("repositories:get"), { connection: answer.connection, caller: READER, id: "acme/site" })).toMatchObject({
      status: "found",
    });
    expect(calls).toMatchObject([{ name: "get", token: sampleToken }]);
  });

  test("an import refuses a value sealed for another system, another organization or another key, and ends nothing", async () => {
    const value = await exported();
    const target = startBackend(mergedModules);
    expect(await importInto(target, value, { fromSystem: "other" })).toEqual({
      status: "refused",
      reason: "the sealed credential can't be opened with CONNECTION_KEY",
    });
    expect(await importInto(target, value, { organization: "other-org" })).toEqual({
      status: "refused",
      reason: "the sealed credential can't be opened with CONNECTION_KEY",
    });
    process.env["CONNECTION_KEY"] = connectionKey({ version: "1", byte: 8, length: 32 });
    expect(await importInto(target, value)).toEqual({ status: "refused", reason: "the sealed credential can't be opened with CONNECTION_KEY" });
    expect(await target.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256))).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("an import refuses resources the connector doesn't provide, or none", async () => {
    const value = await exported();
    const target = startBackend(mergedModules);
    expect(await importInto(target, value, { resources: [] })).toEqual({ status: "refused", reason: "a sign-in requests at least one resource type" });
    expect(await importInto(target, value, { resources: [{ provider: "sample-host", resourceType: "wiki" }] })).toMatchObject({ status: "refused" });
    expect(await target.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256))).toEqual([]);
  });

  test("a shared connection exports every organization it serves, and imports with them", async () => {
    const shared = connectedIn(
      await callsOn(t).share(
        "lasting",
        [
          { organization: "org", reach: ["acme"] },
          { organization: "other-org", reach: ["other"] },
        ],
        "account",
      ),
    );
    const value = await t.query(query("connection:exportSealed"), { connection: shared.connection, organization: "other-org" });
    expect(value).toMatchObject({
      organization: "account:account",
      uses: [
        { organization: "org", reach: ["acme"] },
        { organization: "other-org", reach: ["other"] },
      ],
    });
    const target = startBackend(mergedModules);
    const answer = connectedIn(await importInto(target, importable(value)));
    expect(await target.query(query("connection:ofOrganization"), { organization: "other-org" })).toEqual({
      status: "connected",
      connection: answer.connection,
    });
  });
});
