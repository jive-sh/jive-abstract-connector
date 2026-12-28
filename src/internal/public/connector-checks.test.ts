import { beforeEach, describe, expect, test } from "bun:test";
import { internalQueryGeneric } from "convex/server";
import { v } from "convex/values";
import { Effect, Option } from "effect";
import {
  type Backend,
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
  startBackend,
  wire,
  withSampleSystem,
} from "../../testing/backend";
import * as connection from "../../testing/sample/connection";
import {
  ISSUE_TRACKERS,
  REPOSITORIES,
  behaviour,
  blobOf,
  calls,
  ending,
  exchanges,
  failure,
  inOrganization,
  lasting,
  sampleHost,
  sampleSecondToken,
  sampleSystem,
  sampleToken,
  untyped,
  usual,
  type RepositoryOf,
} from "../../testing/sample/system";
import type { IdFormat, ParsedId, ProviderDefinition } from "jive-abstract-resource-provider";
import { defineConnector } from "./connector";

/**
 * Each check between a caller and an outside account that the connector's other tests pass without: what is refused, in which
 * words, and what is never reached, stored or left valid.
 */

withSampleSystem();
let t: Backend;
let on: ReturnType<typeof callsOn>;
const use = (backend: Backend) => {
  t = backend;
  on = callsOn(t);
};
beforeEach(() => use(startBackend({})));

const names = () => calls.map(({ name, token }) => `${name} ${token}`);
const refusedFor = (reason: string) => ({ status: "refused", reason });
const NO_CONNECTION = refusedFor("the connection doesn't exist");

const type = sampleHost.resourceTypes.repository;
/** The sample connector with another definition of a repository, whose ids may have any parts. */
const useRepository = <IdParts extends string, CreatedInParts extends string>(definition: RepositoryOf<IdParts, CreatedInParts>, activation = false) => {
  const repository: typeof type = untyped(definition);
  const connector = defineConnector({
    providers: [{ ...sampleHost, resourceTypes: { ...sampleHost.resourceTypes, repository } }],
    system: sampleSystem,
    requireAccountActivation: () => activation,
  });
  use(startBackend({ "/convex/connection.ts": async () => connector.connection, "/convex/repositories.ts": async () => connector.resourceType("repository") }));
};

describe("an id", () => {
  /** A format that takes any text, whose `fromParts` answers `rebuilt` of what it is asked. */
  const loose = (rebuilt: IdFormat["fromParts"]): IdFormat => ({
    parseId: (text) => Option.some({ id: text, reach: "acme", parts: { name: text } }),
    fromParts: rebuilt,
  });
  const parsed = (name: string) => ({ id: name, reach: "acme", parts: { name } });
  const made =
    (change: (name: string) => ParsedId) =>
    ({ name = "" }: Readonly<Record<string, string>>) =>
      Option.some(change(name));

  test.each([
    { name: "that no address may hold", id: loose(made(parsed)), asked: "acme/../site" },
    { name: "that is a grant on everything", id: loose(made(parsed)), asked: "acme/*" },
    { name: "whose parts make another id", id: loose(made((name) => ({ ...parsed(name), id: "other" }))), asked: "site" },
    { name: "whose parts make other parts", id: loose(made((name) => ({ ...parsed(name), parts: { name: "other" } }))), asked: "site" },
    { name: "whose parts make more parts", id: loose(made((name) => ({ ...parsed(name), parts: { name, more: "other" } }))), asked: "site" },
    { name: "whose parts make none", id: { ...loose(made(parsed)), fromParts: () => Option.none() }, asked: "site" },
  ])("$name is refused, whatever the type's own format says", async ({ id, asked }) => {
    useRepository({ ...type, id });
    const connected = await on.connect("lasting", { reach: ["*"] });
    await on.allow(connected, [may("read", "*")]);
    expect(await on.get(connected, asked)).toEqual(refusedFor("that is no repository id"));
    expect(calls).toEqual([]);
  });

  test("of the same format is taken when its parts make it again", async () => {
    useRepository({ ...type, id: loose(made(parsed)) });
    const connected = await on.connect("lasting");
    await on.allow(connected, [may("read", "*")]);
    expect(await on.get(connected, "site")).toMatchObject({ status: "found" });
  });

  const place = { id: "acme/site", reach: "acme", parts: { organization: "acme", name: "site" } };
  test.each([
    { name: "id", written: { ...place, id: "acme/other" } },
    { name: "reach", written: { ...place, reach: "other" } },
    { name: "parts", written: { ...place, parts: { organization: "acme", name: "other" } } },
  ])("a create refuses a writer that changes only the $name", async ({ written }) => {
    useRepository({
      ...type,
      createdIn: {
        ...type.createdIn,
        readId: ({ name }) => Option.some(name === "written" ? written : place),
        write: (spec) => ({ ...spec, name: "written" }),
      },
    });
    const connected = await on.connect("lasting", { reach: ["*"] });
    await on.allow(connected, [may("provision", "*")]);
    expect(await on.on("repositories:create", connected, { spec: { organization: "acme", name: "site" } })).toEqual(refusedFor("that is no repository id"));
    expect(calls).toEqual([]);
  });

  test("a create gives the system what the type wrote back, not what the caller sent", async () => {
    useRepository({
      ...type,
      createdIn: { ...type.createdIn, write: (_spec, { parts }) => Object.assign({ organization: "", name: "" }, parts, { note: "written" }) },
    });
    const connected = await on.connect("lasting");
    await on.allow(connected, [may("provision", "*")]);
    await on.on("repositories:create", connected, { spec: { organization: "acme", name: "site" } });
    expect(calls.map(({ input }) => input)).toEqual([{ organization: "acme", name: "site", note: "written" }]);
  });

  test("a listing leaves out what has none", async () => {
    const connected = await on.connect("lasting");
    await on.allow(connected, [may("read", "*")]);
    behaviour.list = () =>
      Effect.succeed([
        { id: "acme/../secret", name: "x" },
        { id: "acme/one", name: "one" },
      ]);
    expect(await on.on("repositories:list", connected, { parent: { organization: "acme" } })).toEqual({
      status: "listed",
      resources: [{ id: "acme/one", name: "one" }],
    });
    for (const answer of ["everything", [{ name: "one" }], [{ id: 7, name: "one" }]]) {
      behaviour.list = () => Effect.succeed(answer);
      expect(await on.on("repositories:list", connected, { parent: { organization: "acme" } })).toEqual(
        refusedFor("list of repositories gave an answer that can't be returned"),
      );
    }
  });
});

describe("an answer that isn't what the contract says", () => {
  const LISTING = refusedFor("list of repositories gave an answer that can't be returned");
  const listed = async (answer: unknown) => {
    const connected = await on.connect("lasting");
    await on.allow(connected, [may("read", "*")]);
    behaviour.list = () => Effect.succeed(answer);
    return await on.on("repositories:list", connected, { parent: { organization: "acme" } });
  };

  test.each([
    { name: "one resource outside the reach", answer: { id: "other/site", name: "site" } },
    { name: "one resource inside the reach", answer: { id: "acme/site", name: "site" } },
    { name: "a list with an item that has no id", answer: [{ id: "acme/site", name: "site" }, { name: "secret" }] },
    { name: "nothing", answer: Option.none() },
  ])("a listing of $name is refused, whatever its type says a resource is", async ({ answer }) => {
    expect(await listed(answer)).toEqual(LISTING);
    for (const resource of [v.object({ name: v.string() }), v.any()]) {
      useRepository(untyped<typeof type>({ ...type, resource }));
      expect(await listed(answer)).toEqual(LISTING);
    }
  });

  const approval = { status: "passkeyApproval", reason: "a passkey approves it", url: "https://example.test/approve", rpId: "example.test" };
  test.each([
    { name: "doesn't say whether there is a passkey", answer: approval },
    { name: "names one the old way", answer: { ...approval, passkeyId: "passkey-1" } },
    { name: "says there is none and names one", answer: { ...approval, passkeyId: "passkey-1", maybePasskeyId: Option.none() } },
  ])("a passkey approval that $name is refused", async ({ answer }) => {
    const connector = defineConnector({
      providers: [sampleHost],
      system: {
        ...sampleSystem,
        resources: { ...sampleSystem.resources, repository: { ...sampleSystem.resources.repository, create: () => Effect.succeed(untyped(answer)) } },
      },
      requireAccountActivation: () => false,
    });
    use(
      startBackend({ "/convex/connection.ts": async () => connector.connection, "/convex/repositories.ts": async () => connector.resourceType("repository") }),
    );
    const connected = await on.connect("lasting");
    await on.allow(connected, [may("provision", "*")]);
    expect(await on.on("repositories:create", connected, { spec: { organization: "acme", name: "site" } })).toEqual(
      refusedFor("create on the repository gave an answer that can't be returned"),
    );
  });

  test.each([
    { name: "doesn't say when it ends", answer: { status: "issued", variables: { TOKEN: "t" } } },
    { name: "says so the old way", answer: { status: "issued", variables: { TOKEN: "t" }, expiresAt: 5 } },
    { name: "says so in two ways", answer: { status: "issued", variables: { TOKEN: "t" }, expiresAt: 5, maybeExpiresAt: Option.none() } },
  ])("a job's credential that $name is refused", async ({ answer }) => {
    const connected = await on.connect("lasting");
    await on.allow(connected, [may("read", "acme/site")]);
    behaviour.issue = () => Effect.succeed(answer);
    expect(await t.action(action("connection:issue"), { connection: connected, caller: READER, grant: may("read", "acme/site"), job: JOB })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("can't be returned"),
    });
  });
});

describe("a definition", () => {
  test("can't be of a provider that says what an operation's id names in the old way, since a grant on everything would then allow it", () => {
    const { authorizeOn: _, ...unsaid } = type.operations.previewImport;
    const { idArguments: __, ...withoutIds } = type.operations.previewImport;
    const oldName = { authorizeAt: "createdIn" };
    const both = { ...unsaid, authorizeOn: "resource", ...oldName };
    for (const previewImport of [{ ...unsaid, ...oldName }, both, unsaid, { ...unsaid, authorizeOn: "parent" }, withoutIds]) {
      const repository = { ...type, operations: { previewImport } };
      const define = () =>
        defineConnector({
          providers: untyped<[typeof sampleHost]>([{ ...sampleHost, resourceTypes: { ...sampleHost.resourceTypes, repository } }]),
          system: sampleSystem,
          requireAccountActivation: () => false,
        });
      expect(define).toThrow("doesn't say what its id names");
    }
  });

  test("can't have one resource type of two providers", () => {
    expect(() =>
      defineConnector<ReadonlyArray<ProviderDefinition>, string>({
        providers: [sampleHost, sampleHost],
        system: untyped(sampleSystem),
        requireAccountActivation: () => false,
      }),
    ).toThrow("two providers of one connector");
  });
});

describe("what a sign-in requests", () => {
  test("names the provider that provides it", async () => {
    const requested = [{ provider: "other-host", resourceType: "repository" }];
    expect(await t.query(query("connection:request"), { requested })).toEqual(refusedFor('sample provides no resource type "repository" of "other-host"'));
    expect(await on.signIn("lasting", { requested })).toEqual(refusedFor('sample provides no resource type "repository" of "other-host"'));
    expect(exchanges).toEqual([]);
  });

  test("is covered only by the same provider's", async () => {
    behaviour.exchange = () =>
      Effect.succeed({ account: { id: "a", name: "A" }, credential: lasting(sampleToken), covers: [{ provider: "other-host", resourceType: "repository" }] });
    expect(await on.signIn("lasting", {})).toEqual(refusedFor("the credential sample issued doesn't cover Repositories"));
    expect(names()).toEqual([`end ${sampleToken}`]);
  });
});

describe("a credential the system gives", () => {
  const signedInWith = (credential: unknown) => {
    behaviour.exchange = () => Effect.succeed({ account: { id: "a", name: "A" }, credential, covers: [REPOSITORIES] });
    return on.signIn("lasting", {});
  };
  test.each([
    { name: "whose blob is no text", credential: { ...lasting(sampleToken), blob: 7 }, ended: [] },
    { name: "that doesn't say whether it can be refreshed", credential: { ...lasting(sampleToken), refreshable: "yes" }, ended: [`end ${sampleToken}`] },
    { name: "that doesn't say when it ends", credential: { blob: blobOf(sampleToken), refreshable: false }, ended: [`end ${sampleToken}`] },
    { name: "that ends at no time", credential: ending(sampleToken, Number.NaN), ended: [`end ${sampleToken}`] },
  ])("$name is refused, and ended where it can be", async ({ credential, ended }) => {
    expect(await signedInWith(credential)).toEqual(refusedFor("connecting gave no credential"));
    expect(names()).toEqual([...ended]);
    expect(await on.connections()).toEqual([]);
  });

  test("that the connector can't read is refused in fixed words, and nothing is stored", async () => {
    behaviour.tokenOf = (blob) => {
      throw new Error(blob);
    };
    expect(await on.signIn("lasting", {})).toEqual(refusedFor("the credential can't be read"));
    expect(await on.connections()).toEqual([]);
  });

  test("that is refused and can't be ended says so, since it is still valid", async () => {
    behaviour.end = () => Effect.fail(failure("the account is locked"));
    behaviour.exchange = () => Effect.succeed({ account: { id: "a", name: "A" }, credential: lasting(sampleToken), covers: [] });
    expect(await on.signIn("lasting", {})).toEqual(
      refusedFor("the credential sample issued doesn't cover Repositories; the credential sample issued couldn't be ended: the account is locked"),
    );
    expect(await on.connections()).toEqual([]);
  });

  test("is a secret whole, not only its token", async () => {
    behaviour.tokenOf = () => "short";
    const connected = await on.connect("lasting");
    await on.allow(connected, [may("read", "*")]);
    behaviour.get = ({ id }) => Effect.succeed({ status: "found", resource: { id, name: blobOf(sampleToken) } });
    expect(await on.get(connected)).toEqual(refusedFor("get on the repository gave an answer that can't be returned"));
  });

  test("is ended when the key is gone by the time it is sealed", async () => {
    behaviour.exchange = (input) => Effect.tap(usual.exchange(input), () => Effect.sync(() => delete process.env["CONNECTION_KEY"]));
    expect(await on.signIn("lasting", {})).toEqual(refusedFor("CONNECTION_KEY isn't a usable key on this component"));
    expect(names()).toEqual([`end ${sampleToken}`]);
  });

  test("is ended when it can't be stored, as over a shared sign-in of the same name", async () => {
    connectedIn(await on.share("lasting", [{ organization: "org", reach: ["acme"] }], "owner"));
    expect(await on.signIn("lasting", { organization: "account:owner" })).toEqual(refusedFor("the connection couldn't be stored"));
    expect(names()).toEqual([`end ${sampleToken}`]);
    expect(await on.connections()).toMatchObject([{ organization: "account:owner", shared: true }]);
  });

  test("that replaces one that can't be opened says the earlier may still be valid", async () => {
    await on.connect("lasting");
    process.env["CONNECTION_KEY"] = connectionKey({ version: "2", byte: 7, length: 32 });
    expect(await on.signIn("lasting", {})).toMatchObject({
      status: "connected",
      previousNotEnded: "the credential is sealed under another version of CONNECTION_KEY",
    });
  });

  test("that replaces one that can't be ended says why the earlier is still valid", async () => {
    await on.connect("lasting");
    behaviour.end = () => Effect.fail(failure("the account is locked"));
    behaviour.exchange = () =>
      Effect.succeed({ account: { id: "account-of-lasting", name: "Sample" }, credential: lasting(sampleSecondToken), covers: [REPOSITORIES] });
    expect(await on.signIn("lasting", {})).toMatchObject({ status: "connected", previousNotEnded: "the account is locked" });
  });
});

describe("CONNECTION_KEY", () => {
  const key = connectionKey({ version: "1", byte: 7, length: 32 });
  test.each([
    { name: "without a version", value: key.slice(1) },
    { name: "with a version that is no integer", value: `1.5${key.slice(1)}` },
    { name: "with version 0", value: `0${key.slice(1)}` },
    { name: "of too few bytes", value: connectionKey({ version: "1", byte: 7, length: 16 }) },
    { name: "that is no base64", value: "1:not base64!" },
    // 43 digits are the base64 of 32 bytes, and also a whole number.
    { name: "with no separator", value: `${"1".repeat(43)}=` },
    { name: "that is empty", value: "" },
  ])("$name seals nothing, and no code is exchanged under it", async ({ value }) => {
    process.env["CONNECTION_KEY"] = value;
    expect(await on.signIn("lasting", {})).toEqual(refusedFor("CONNECTION_KEY isn't a usable key on this component"));
    expect(exchanges).toEqual([]);
  });

  test("opens only what it sealed, whole", async () => {
    const connected = await on.connect("lasting");
    await on.allow(connected, [may("read", "*")]);
    const { sealed } = await on.stored();
    const tamperedWith = async (sealed: string) => {
      await t.run(async (ctx) => {
        for (const { _id } of await ctx.db.query("connections").withIndex("by_creation_time").take(256)) await ctx.db.patch(_id, { sealed });
      });
      return await on.get(connected);
    };
    for (const changed of [`${sealed}.more`, sealed.replace(".", ""), `${sealed.slice(0, -4)}AAAA`]) {
      expect(await tamperedWith(changed)).toEqual(refusedFor("the sealed credential can't be opened with CONNECTION_KEY"));
    }
    expect(calls).toEqual([]);
    expect(await tamperedWith(sealed)).toMatchObject({ status: "found" });
  });
});

describe("a refresh", () => {
  const RENEWED = "renewed-token";
  const inAnHour = () => Date.now() + 3_600_000;

  test("of a connection that was signed in again meanwhile isn't used, and what it got is ended", async () => {
    const connected = await on.connect("expiring");
    await on.allow(connected, [may("read", "*")]);
    behaviour.refresh = () =>
      Effect.promise(async () => {
        behaviour.refresh = usual.refresh;
        await on.connect("expiring");
        calls.length = 0;
        return ending(RENEWED, inAnHour());
      });
    expect(await on.get(connected)).toEqual(refusedFor("the connection was replaced or ended while its credential was refreshed"));
    expect(names()).toEqual([`end ${RENEWED}`]);
  });

  test("happens once in a call, though what it got ends soon too", async () => {
    const connected = await on.connect("expiring");
    await on.allow(connected, [may("read", "*")]);
    let refreshes = 0;
    behaviour.refresh = () =>
      Effect.sync(() => {
        refreshes += 1;
        return ending(RENEWED, Date.now() + 1_000);
      });
    expect(await on.get(connected)).toMatchObject({ status: "found" });
    expect(refreshes).toBe(1);
  });

  test("never happens for a credential that can't be refreshed, though it ends soon", async () => {
    behaviour.exchange = () =>
      Effect.succeed({
        account: { id: "a", name: "A" },
        credential: { ...ending(sampleToken, Date.now() + 1_000), refreshable: false },
        covers: [REPOSITORIES],
      });
    const connected = await on.connect("lasting");
    await on.allow(connected, [may("read", "*")]);
    expect(await on.get(connected)).toMatchObject({ status: "found" });
    expect(names()).toEqual([`get ${sampleToken}`]);
  });

  test("never happens for a credential that doesn't end, though it could be refreshed", async () => {
    behaviour.exchange = () =>
      Effect.succeed({ account: { id: "a", name: "A" }, credential: { ...lasting(sampleToken), refreshable: true }, covers: [REPOSITORIES] });
    const connected = await on.connect("lasting");
    await on.allow(connected, [may("read", "*")]);
    expect(await on.get(connected)).toMatchObject({ status: "found" });
    expect(names()).toEqual([`get ${sampleToken}`]);
  });

  test("another call holds for too long is a refusal", async () => {
    const connected = await on.connect("expiring");
    await on.allow(connected, [may("read", "*")]);
    const { sealed } = await on.stored();
    const claim = (credential: string) =>
      t.mutation(mutation("connection:beginRefresh"), { connection: connected, sealed: credential, now: Date.now() + 3_600_000 });
    expect(await claim(sealed)).toBe("mine");
    // Another credential's refresh came to nothing, which says nothing of this one's.
    await t.mutation(mutation("connection:releaseRefresh"), { connection: connected, sealed: "another" });
    const really = globalThis.setTimeout;
    globalThis.setTimeout = Object.assign((run: () => void, milliseconds: number) => really(run, milliseconds === 500 ? 0 : milliseconds), really);
    try {
      expect(await on.get(connected)).toEqual(refusedFor("another call is refreshing the connection's credential"));
    } finally {
      globalThis.setTimeout = really;
    }
    expect(calls).toEqual([]);
  });
});

describe("the gate", () => {
  /** A connector whose `authorized` answers each of `credentials` in turn. */
  const authorizing = (credentials: ReadonlyArray<string>) => {
    const left = [...credentials];
    const authorized = internalQueryGeneric({
      args: v.any(),
      handler: async () => ({
        status: "allowed",
        connection: { organization: "org", sealed: left.splice(0, 1).join(), keyVersion: 1, refreshable: false, ...wire('{"expiresAt":null}') },
        reach: ["*"],
        ...wire('{"immutableIds":null}'),
      }),
    });
    use(startBackend({ "/convex/connection.ts": async () => ({ ...connection, authorized }) }));
  };

  test("refuses a call whose ids were read off two credentials", async () => {
    authorizing(["one", "two"]);
    expect(await on.on("repositories:archiveLink", "any", { id: "acme/site", ref: "main", copiedFrom: "acme/other" })).toEqual(
      refusedFor("the connection was replaced during the call"),
    );
    expect(calls).toEqual([]);
  });

  test("tells grants apart by resource type and by what they name", async () => {
    useRepository(inOrganization);
    const connected = await on.connect("lasting", { requested: [REPOSITORIES, ISSUE_TRACKERS] });
    const authorized = (resourceType: string, names: string) =>
      t.query(query("connection:authorized"), {
        connection: connected,
        caller: READER,
        grant: { resourceType, instance: "acme", permission: "read" },
        names,
        reach: "acme",
      });
    await on.allow(connected, [{ resourceType: "issueTracker", instance: "acme", permission: "read" }]);
    expect(await authorized("issueTracker", "resource")).toMatchObject({ status: "allowed" });
    expect(await authorized("repository", "resource")).toMatchObject({ status: "refused" });
    await on.allow(connected, [may("read", "acme")]);
    expect(await authorized("repository", "createdIn")).toMatchObject({ status: "allowed" });
    expect(await authorized("repository", "resource")).toMatchObject({ status: "refused" });
  });

  test("allows a create by a grant on the parent it is made in, and pins no parent", async () => {
    useRepository(inOrganization);
    const connected = await on.connect("lasting");
    const create = () => on.on("repositories:create", connected, { spec: { organization: "acme", name: "site" } });
    await on.allow(connected, [may("provision", "acme/site")]);
    expect(await create()).toMatchObject({ status: "refused" });
    await on.allow(connected, [may("provision", "acme")]);
    expect(await create()).toMatchObject({ status: "ready" });
    await expect(on.allow(connected, [{ ...may("provision", "acme"), immutableId: "42" }])).rejects.toThrow("names no resource to pin");
  });
});

describe("a refusal the system answers with", () => {
  test("goes on without what else it holds", async () => {
    const connected = await on.connect("lasting");
    await on.allow(connected, [may("read", "*")]);
    behaviour.get = () => Effect.succeed({ status: "refused", reason: "the account is suspended", request: "r-1" });
    expect(await on.get(connected)).toEqual(refusedFor("the account is suspended"));
    behaviour.get = () => Effect.succeed({ status: "refused", reason: `no ${sampleToken}` });
    expect(await on.get(connected)).toEqual(refusedFor("get on the repository gave an answer that can't be returned"));
  });
});

describe("a shared sign-in", () => {
  const first = { organization: "org", reach: ["acme"] };
  const both = [first, { organization: "other-org", reach: ["other"] }];

  test.each([
    {
      name: "an organization without a name",
      uses: [{ organization: "", reach: ["acme"] }],
      owner: "owner",
      reason: "the sign-in needs distinct organizations with a named reach",
    },
    { name: "an organization twice", uses: [first, first], owner: "owner", reason: "the sign-in needs distinct organizations with a named reach" },
    { name: "no owner", uses: both, owner: "", reason: "the sign-in needs an owner and at least one organization" },
  ])("for $name is refused before any code is exchanged", async ({ uses, owner, reason }) => {
    expect(await on.share("lasting", uses, owner)).toEqual(refusedFor(reason));
    expect(exchanges).toEqual([]);
  });

  test("is listed only for the organizations it serves, and only by its own system", async () => {
    const { connection: shared } = connectedIn(await on.share("lasting", both, "owner"));
    const listed = (organization: string) => t.query(query("connection:forOrganization"), { organization });
    expect(await listed("org")).toMatchObject([{ connection: shared }]);
    expect(await listed("account:owner")).toEqual([]);
    await t.run(async (ctx) => {
      for (const { _id } of await ctx.db.query("connections").withIndex("by_creation_time").take(256)) await ctx.db.patch(_id, { system: "another" });
    });
    expect(await listed("org")).toEqual([]);
  });

  test("can't take the place of one organization's sign-in, nor the other way", async () => {
    const row = {
      system: "sample",
      account: { id: "a", name: "A" },
      reach: ["acme"],
      sealed: "x.y",
      keyVersion: 1,
      refreshable: true,
      expiresAt: 1,
      resources: [REPOSITORIES],
    };
    const store = (more: Record<string, unknown>) => t.mutation(mutation("connection:store"), { ...row, ...more });
    await store({ organization: "org" });
    await expect(store({ organization: "org", uses: both })).rejects.toThrow("a different sign-in uses that name");
    await store({ organization: "account:owner", uses: both });
    await expect(store({ organization: "account:owner" })).rejects.toThrow("a different sign-in uses that name");
  });

  test("signed in again serves exactly the organizations and reach it is given", async () => {
    const { connection: shared } = connectedIn(await on.share("lasting", both, "owner"));
    for (const { organization } of both) await on.allow(shared, [may("read", "*")], organization);
    await on.share("lasting", [{ organization: "org", reach: ["renamed"] }], "owner");
    expect(await on.uses()).toMatchObject([{ organization: "org", reach: ["renamed"] }]);
    // Served again later, the organization left out has none of its earlier grants.
    expect(await on.grants()).toMatchObject([{ organization: "org" }]);
  });

  test("isn't forgotten for an organization that isn't named", async () => {
    connectedIn(await on.share("lasting", both, "owner"));
    const { _id, sealed } = await on.stored();
    expect(await t.mutation(mutation("connection:forget"), { connection: _id, was: sealed })).toBe("replaced");
    expect(await on.connections()).toHaveLength(1);
    expect(await on.uses()).toHaveLength(2);
  });
});

describe("an organization held at its incumbent account", () => {
  const useActivation = () => {
    let gated = false;
    const connector = defineConnector({ providers: [sampleHost], system: sampleSystem, requireAccountActivation: () => gated });
    use(startBackend({ "/convex/connection.ts": async () => connector.connection }));
    return { hold: () => (gated = true) };
  };
  const closed = refusedFor("additional accounts are unavailable until activated for this organization");

  test("is still held once the incumbent is disconnected", async () => {
    const { hold } = useActivation();
    const incumbent = await on.connect("lasting");
    hold();
    expect(await on.disconnect(incumbent)).toEqual({ status: "disconnected" });
    expect(await on.signIn("second", {})).toEqual(closed);
  });

  test("is still held once a shared sign-in leaves it out", async () => {
    const { hold } = useActivation();
    const shared = (organizations: ReadonlyArray<string>) =>
      on.share(
        "lasting",
        organizations.map((organization) => ({ organization, reach: ["acme"] })),
        "owner",
      );
    connectedIn(await shared(["org", "other-org"]));
    hold();
    connectedIn(await shared(["org"]));
    expect(await on.admissions()).toMatchObject([
      { organization: "org", active: false },
      { organization: "other-org", active: false },
    ]);
    expect(await on.signIn("second", { organization: "other-org" })).toEqual(closed);
  });
});

describe("an imported connection", () => {
  const exported = async () => {
    const id = await on.connect("lasting");
    const value = importable(await t.query(query("connection:exportSealed"), { connection: id, organization: "org" }));
    use(startBackend({}));
    return (changes: Record<string, unknown>) => t.action(action("connection:importSealed"), { ...value, fromSystem: "sample", ...changes });
  };

  test.each([
    {
      name: "a shared one for everything",
      changes: { uses: [{ organization: "org", reach: ["*"] }] },
      reason: "the sign-in needs distinct organizations with a named reach",
    },
    { name: "one that reaches nothing", changes: { reach: [] }, reason: "the connection's reach is empty or isn't a list of names" },
    { name: "one that ends at no time", changes: { expiresAt: Number.NaN }, reason: "the credential's expiry isn't a time" },
    {
      name: "one whose account holds the credential",
      changes: { account: { id: "a", name: sampleToken } },
      reason: "importing gave an answer that can't be returned",
    },
  ])("is refused for $name, and nothing is stored or ended", async ({ changes, reason }) => {
    const imported = await exported();
    expect(await imported(changes)).toEqual(refusedFor(reason));
    expect(await on.connections()).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("is refused when its credential can't be read", async () => {
    const imported = await exported();
    behaviour.tokenOf = () => {
      throw new Error(sampleToken);
    };
    expect(await imported({})).toEqual(refusedFor("the credential can't be read"));
    expect(await on.connections()).toEqual([]);
  });

  test("that is another organization's can't be named by a caller", async () => {
    const connected = await on.connect("lasting");
    await on.allow(connected, [may("read", "*")]);
    expect(await on.get(connected, "acme/site", { ...READER, organization: "other-org" })).toEqual(NO_CONNECTION);
    expect(await on.get("no-id")).toEqual(NO_CONNECTION);
    expect(await t.action(action("connection:issue"), { connection: "no-id", caller: READER, grant: may("read", "acme/site"), job: JOB })).toEqual(
      NO_CONNECTION,
    );
  });
});
