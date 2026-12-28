import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { defineSchema, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Effect, Formatter, Option, Predicate, Schema, Struct } from "effect";
import { join } from "node:path";
import { connectionTables, defineConnector, deviceSignInTable } from "../../src/index";
import { READER, importable, withSampleSystem } from "../../src/testing/backend";
import { behaviour, calls, sampleHost, samplePasskeyStep } from "../../src/testing/sample/system";
import { wireDevice } from "./device";
import { wireSystem } from "./system";

/**
 * What a connector stores and what crosses to it and back, pinned byte for byte in transcript.json. That file was written by
 * version 0.12.0's code, whose documents live organizations hold: a difference here is a change to stored data or to a reply
 * an installed organization reads, and needs a migration. 0.14.0 added each account's status and setup steps to it, with
 * their tables and functions, and changed nothing that was there.
 *
 * `WRITE_TRANSCRIPT=true bun test test/wire` writes the file again.
 */

const TRANSCRIPT = join(import.meta.dir, "transcript.json");
const START = Date.UTC(2026, 0, 1);
const REPOSITORIES = { provider: "sample-host", resourceType: "repository" };
const ISSUE_TRACKERS = { provider: "sample-host", resourceType: "issueTracker" };
const JOB = { repository: { id: "1", owner: "acme", name: "site" }, environment: "latest", step: "deploy", idToken: "job-token" };

const schema = defineSchema({ ...connectionTables, deviceSignIns: deviceSignInTable });
const tables = ["accountAdmission", "connections", "connectionUses", "grants", "deviceSignIns", "completedSetupSteps", "passkeySigners"] as const;

/** Randomness that is the same in every run: a nonce or an id made of a counter. */
function countingRandomness() {
  let count = 0;
  const values = spyOn(crypto, "getRandomValues").mockImplementation((array) => {
    count += 1;
    if (array instanceof Uint8Array) array.fill(count);
    return array;
  });
  const ids = spyOn(crypto, "randomUUID").mockImplementation(() => {
    count += 1;
    return `00000000-0000-4000-8000-${String(count).padStart(12, "0")}`;
  });
  return () => {
    values.mockRestore();
    ids.mockRestore();
  };
}

withSampleSystem();
let restoreRandomness = () => {};
beforeEach(() => {
  setSystemTime(new Date(START));
  restoreRandomness = countingRandomness();
});
afterEach(() => {
  restoreRandomness();
  setSystemTime();
});

type Entry = { readonly step: string; readonly value: unknown };

/** A connector on an in-memory Convex that writes down each reply and, on `stored`, every document it holds. */
function recorded(input: { readonly active: boolean; readonly setupSteps: typeof wireSystem.setupSteps }) {
  const connector = defineConnector({
    providers: [sampleHost],
    system: { ...wireSystem, setupSteps: input.setupSteps },
    requireAccountActivation: () => input.active,
  });
  const modules = {
    connection: connector.connection,
    repositories: connector.resourceType("repository"),
    issueTrackers: connector.resourceType("issueTracker"),
    deviceSignIn: wireDevice,
  };
  const backend = convexTest(schema, {
    "/convex/_generated/api.js": async () => ({}),
    ...Object.fromEntries(Object.entries(modules).map(([name, functions]) => [`/convex/${name}.ts`, async () => functions])),
  });
  const entries: Array<Entry> = [];
  const note = async (step: string, reply: () => Promise<unknown>): Promise<unknown> => {
    const value = await reply().catch((error: unknown) => ({ thrown: String(error) }));
    entries.push({ step, value });
    return value;
  };
  return {
    modules,
    entries,
    backend,
    action: (name: string, args: Record<string, unknown>) =>
      note(`${name} ${JSON.stringify(args)}`, () => backend.action(makeFunctionReference<"action", Record<string, unknown>, unknown>(name), args)),
    mutation: (name: string, args: Record<string, unknown>) =>
      note(`${name} ${JSON.stringify(args)}`, () => backend.mutation(makeFunctionReference<"mutation", Record<string, unknown>, unknown>(name), args)),
    query: (name: string, args: Record<string, unknown>) =>
      note(`${name} ${JSON.stringify(args)}`, () => backend.query(makeFunctionReference<"query", Record<string, unknown>, unknown>(name), args)),
    stored: (step: string) =>
      note(`stored ${step}`, async () => {
        const documents = await backend.run(
          async ({ db }) => await Promise.all(tables.map(async (table) => ({ table, rows: await db.query(table).withIndex("by_creation_time").take(256) }))),
        );
        return documents.filter(({ rows }) => rows.length > 0);
      }),
    reached: (step: string) => note(`the system was called ${step}`, async () => calls.splice(0).map(({ name, token }) => ({ name, token }))),
  };
}

const connect = (code: string, requested: ReadonlyArray<unknown> = [REPOSITORIES], reach: ReadonlyArray<string> = ["Acme"]) => ({
  organization: "org",
  reach,
  blob: JSON.stringify({ code }),
  requested,
});
const repository = (instance: string, permission: string) => ({ resourceType: "repository", instance, permission });
/** The id convex-test gives the nth document: a call after a connect names its connection by it. */
const connectionId = (reply: unknown): string => {
  if (Predicate.hasProperty(reply, "connection") && typeof reply.connection === "string") return reply.connection;
  throw new Error(`no connection in ${JSON.stringify(reply)}`);
};

/** What Convex reads off a function and off the tables when an app is deployed. Its types leave these out. */
const isRegistered = (value: unknown): value is { exportArgs(): string; exportReturns(): string } =>
  Predicate.hasProperty(value, "exportArgs") &&
  Predicate.isFunction(value.exportArgs) &&
  Predicate.hasProperty(value, "exportReturns") &&
  Predicate.isFunction(value.exportReturns);
const isExported = (value: unknown): value is { export(): string } => Predicate.hasProperty(value, "export") && Predicate.isFunction(value.export);

/** The validators of each function, which decide what an app may send and what it gets, and the tables' own. */
async function declarations(): Promise<ReadonlyArray<Entry>> {
  const { modules } = recorded({ active: false, setupSteps: [] });
  const described = Object.entries(modules).flatMap(([module, functions]) =>
    Object.entries(functions).map(([name, registered]) => {
      if (!isRegistered(registered)) throw new Error(`${name} is no Convex function`);
      const kind = ["isQuery", "isMutation", "isAction", "isPublic", "isInternal"].filter((flag) => flag in registered);
      return { step: `declares ${module}:${name}`, value: { kind, args: registered.exportArgs(), returns: registered.exportReturns() } };
    }),
  );
  if (!isExported(schema)) throw new Error("Convex can't export the tables");
  return [...described, { step: "declares the tables", value: schema.export() }];
}

async function connections(): Promise<ReadonlyArray<Entry>> {
  const { entries, action, mutation, query, stored, reached } = recorded({ active: false, setupSteps: [] });
  await query("connection:offers", {});
  await query("connection:types", {});
  await query("connection:schema", {});
  for (const requested of [
    [REPOSITORIES],
    [ISSUE_TRACKERS, REPOSITORIES],
    [],
    [{ provider: "sample-host", resourceType: "wiki" }],
    [REPOSITORIES, REPOSITORIES],
  ]) {
    await query("connection:request", { requested });
  }
  await query("connection:ofOrganization", { organization: "org" });
  await query("connection:forOrganization", { organization: "org" });

  for (const code of ["bad", "narrow", "unstorable"]) await action("connection:connect", connect(code, [REPOSITORIES, ISSUE_TRACKERS]));
  await action("connection:connect", connect("lasting", [REPOSITORIES], []));
  await stored("after refused sign-ins");
  const lasting = connectionId(await action("connection:connect", connect("lasting")));
  const expiring = connectionId(await action("connection:connect", connect("expiring", [ISSUE_TRACKERS, REPOSITORIES])));
  await stored("after two sign-ins");
  await query("connection:ofOrganization", { organization: "org" });
  await query("connection:forOrganization", { organization: "org" });
  for (const connection of [lasting, expiring, "no-id"]) {
    await query("connection:status", { connection, organization: "org" });
    await query("connection:status", { connection, organization: "other-org" });
    await query("connection:request", { requested: [ISSUE_TRACKERS], replacing: { connection, organization: "org" } });
    await query("connection:exportSealed", { connection, organization: "org" });
    await query("connection:sealedOf", { connection, organization: "org" });
    await query("connection:sealedOf", { connection, organization: "other-org" });
    await query("connection:sealedOf", { connection, organization: "org", target: { resourceType: "repository", id: "acme/site" } });
    await query("connection:sealedOf", { connection, organization: "org", target: { resourceType: "repository", id: "other/site" } });
  }

  const allow = (connection: string, grants: ReadonlyArray<unknown>) =>
    mutation("connection:allow", { connection, organization: "org", holder: READER.holder, grants });
  await allow(lasting, [
    repository("ACME/Site", "read"),
    { ...repository("acme/pinned", "read"), immutableId: "42" },
    { ...repository("acme/pinned", "read"), immutableId: "43" },
  ]);
  await allow(expiring, [
    ...["read", "provision", "administer"].map((permission) => repository("*", permission)),
    { resourceType: "issueTracker", instance: "*", permission: "read" },
  ]);
  for (const grants of [[repository("acme/a/b", "read")], [repository("acme/site", "own")], [{ ...repository("*", "read"), immutableId: "42" }]]) {
    await allow(lasting, grants);
  }
  await allow("no-id", []);
  await stored("after granting");
  const authorized = (connection: string, grant: unknown, more: Record<string, unknown> = {}) =>
    query("connection:authorized", { connection, caller: READER, grant, names: "resource", reach: "acme", ...more });
  await authorized(lasting, repository("acme/site", "read"));
  await authorized(lasting, repository("acme/pinned", "read"));
  await authorized(lasting, repository("acme/other", "read"));
  await authorized(lasting, repository("acme/site", "read"), { reach: "other" });
  await authorized(lasting, { resourceType: "issueTracker", instance: "acme", permission: "read" });
  await authorized(expiring, repository("acme/site", "read"));
  await authorized(expiring, repository("acme/site", "read"), { namedOnly: true });
  await authorized("no-id", repository("acme/site", "read"));

  const issue = (connection: string, grant: unknown, job: unknown = JOB) => action("connection:issue", { connection, caller: READER, grant, job });
  await issue(lasting, repository("acme/site", "read"));
  await reached("to issue");
  await issue(expiring, repository("acme/site", "read"), { ...JOB, environment: JSON.parse("null"), idToken: JSON.parse("null") });
  await stored("after a refresh");
  await issue(expiring, repository("acme/site", "administer"));
  await issue(expiring, repository("acme/site", "provision"));
  await issue(expiring, repository("*", "read"));
  await issue(expiring, { resourceType: "team", instance: "acme", permission: "read" });
  await reached("to refresh and issue");
  return entries;
}

async function resources(): Promise<ReadonlyArray<Entry>> {
  const { entries, action, mutation, query, stored, reached } = recorded({ active: false, setupSteps: [] });
  const connection = connectionId(await action("connection:connect", connect("lasting", [REPOSITORIES, ISSUE_TRACKERS])));
  const grants = [
    ...["read", "provision", "administer"].map((permission) => repository("*", permission)),
    repository("acme/site", "read"),
    { resourceType: "issueTracker", instance: "*", permission: "read" },
  ];
  await mutation("connection:allow", { connection, organization: "org", holder: READER.holder, grants });
  const on = (name: string, args: Record<string, unknown>) => action(name, { connection, caller: READER, ...args });
  for (const name of ["new", "slow", "person", "unregistered", "registered", "denied", "failing", "../x"])
    await on("repositories:create", { spec: { organization: "Acme", name } });
  await on("repositories:create", { spec: { organization: "other", name: "new" } });
  for (const id of ["Acme/Site", "acme/missing", "acme/person", "other/site", "acme"]) {
    await on("repositories:get", { id });
    await on("repositories:update", { id, changes: {} });
    await on("repositories:update", { id, changes: { name: "Renamed" } });
    await on("repositories:remove", { id });
    await on("repositories:archiveLink", { id, ref: "main" });
    await on("repositories:archiveLink", { id, ref: "main", copiedFrom: "Acme/Other" });
    await on("repositories:previewImport", { id, spec: { name: "site" } });
    await on("repositories:previewImport", { id, spec: { name: "site" }, source: "acme/other" });
  }
  await on("repositories:list", { parent: { organization: "Acme" } });
  await on("repositories:list", { parent: { organization: "other" } });
  await on("repositories:list", { parent: { organization: "a/b" } });
  await on("issueTrackers:list", { parent: {} });
  await on("issueTrackers:get", { id: "Acme" });
  await on("issueTrackers:create", { spec: { organization: "Acme" } });
  await action("repositories:get", { connection, caller: { holder: "nobody", organization: "org" }, id: "acme/site" });
  await reached("on resources");

  // Moving, replacing, refreshing by hand and ending the connection.
  const exported = importable(await query("connection:exportSealed", { connection, organization: "org" }));
  const { sealed } = Schema.decodeUnknownSync(Schema.Struct({ sealed: Schema.String }))(exported);
  await action("connection:importSealed", { ...exported, fromSystem: "sample", resources: [ISSUE_TRACKERS] });
  await action("connection:importSealed", { ...exported, fromSystem: "other" });
  await action("connection:importSealed", { ...exported, fromSystem: "sample", resources: [] });
  await stored("after an import over the same account");
  const held = { sealed, keyVersion: 1, refreshable: true, account: { id: "stored", name: "Stored" }, reach: ["acme"], resources: [REPOSITORIES] };
  const first = await mutation("connection:store", { ...held, organization: "org", system: "sample", expiresAt: START + 5 });
  await mutation("connection:store", { ...held, organization: "org", system: "sample", expiresAt: JSON.parse("null"), refreshable: false });
  await mutation("connection:store", { ...held, organization: "org", system: "other", expiresAt: START });
  const id = connectionId(first);
  for (const step of ["first", "again"]) await mutation("connection:beginRefresh", { connection: id, sealed, now: step === "first" ? START : START + 1 });
  await mutation("connection:releaseRefresh", { connection: id, sealed });
  await mutation("connection:beginRefresh", { connection: id, sealed: "another", now: START });
  await mutation("connection:reseal", { connection: id, was: "another", sealed: "x.y", keyVersion: 1, expiresAt: START, refreshable: true });
  await mutation("connection:reseal", { connection: id, was: sealed, sealed: "x.y", keyVersion: 1, expiresAt: START + 9, refreshable: true });
  await stored("after resealing");
  await action("connection:disconnect", { connection: id, organization: "org" });
  await action("connection:disconnect", { connection: id, organization: "org", forgetUnreadable: true });
  await action("connection:disconnect", { connection: id, organization: "org" });
  await mutation("connection:forget", { connection, was: "another" });
  await action("connection:disconnect", { connection, organization: "org" });
  await mutation("connection:forget", { connection, was: sealed });
  await stored("after disconnecting");
  await reached("to disconnect");
  return entries;
}

async function shared(): Promise<ReadonlyArray<Entry>> {
  const { entries, action, mutation, query, stored, reached } = recorded({ active: true, setupSteps: [] });
  const share = (code: string, uses: ReadonlyArray<unknown>) =>
    action("connection:connectShared", { owner: "owner", uses, blob: JSON.stringify({ code }), requested: [REPOSITORIES] });
  const both = [
    { organization: "org", reach: ["Acme"] },
    { organization: "other-org", reach: ["Other"] },
  ];
  await share("lasting", []);
  await share("lasting", [{ organization: "org", reach: ["*"] }]);
  const connection = connectionId(await share("lasting", both));
  await stored("after a shared sign-in");
  await share("second", both);
  await mutation("connection:allow", { connection, organization: "org", holder: READER.holder, grants: [repository("acme/site", "read")] });
  await action("repositories:get", { connection, caller: READER, id: "acme/site" });
  await query("connection:exportSealed", { connection, organization: "org" });
  await query("connection:sealedOf", { connection, organization: "org" });
  await query("connection:additionalAccountsActive", { organization: "org" });
  await mutation("connection:activateAdditionalAccounts", { organization: "org" });
  await mutation("connection:activateAdditionalAccounts", { organization: "new-org" });
  await query("connection:additionalAccountsActive", { organization: "org" });
  await share("lasting", both.slice(0, 1));
  await stored("after an organization is left out");
  await mutation("connection:forget", { connection, was: "another" });
  await action("connection:disconnect", { connection, organization: "org" });
  await stored("after a shared connection is detached");
  await reached("on a shared connection");
  return entries;
}

/** What 0.14.0 added: an account's status, its setup steps and the organization's passkey signer. */
async function statuses(): Promise<ReadonlyArray<Entry>> {
  const { entries, action, mutation, query, stored } = recorded({ active: false, setupSteps: [samplePasskeyStep] });
  const connection = connectionId(await action("connection:connect", connect("lasting")));
  const listed = () => query("connection:forOrganization", { organization: "org" });
  await listed();
  await query("connection:passkeySignerOf", { organization: "org" });
  await mutation("connection:configurePasskeySigner", { organization: "org", signer: "function://sign", key: "first" });
  await mutation("connection:configurePasskeySigner", { organization: "org", signer: "function://sign", key: "second" });
  await query("connection:passkeySignerOf", { organization: "org" });
  await action("connection:completeSetupStep", { connection, organization: "org", step: "other" });
  await action("connection:completeSetupStep", { connection, organization: "other-org", step: "passkey" });
  await action("connection:completeSetupStep", { connection, organization: "org", step: "passkey" });
  behaviour.prove = () => Effect.void;
  await action("connection:completeSetupStep", { connection, organization: "org", step: "passkey" });
  await mutation("connection:recordSetupStep", { connection, organization: "org", step: "passkey" });
  await listed();
  const exported = importable(await query("connection:exportSealed", { connection, organization: "org" }));
  await mutation("connection:expireSignIn", { connection, was: "another" });
  await mutation("connection:expireSignIn", { connection, was: exported["sealed"] });
  await listed();
  await stored("after a step is done and the sign-in expired");
  await action("connection:connect", connect("lasting"));
  await stored("after an expired account is signed in again");
  await action("connection:disconnect", { connection, organization: "org" });
  await stored("after its account is disconnected");
  return entries;
}

/** Documents as versions before 0.12.0 stored them: a connection with no resources, and device sign-ins with fields missing. */
async function older(): Promise<ReadonlyArray<Entry>> {
  const { entries, backend, action, mutation, query, stored } = recorded({ active: false, setupSteps: [] });
  const made = connectionId(await action("connection:connect", connect("lasting")));
  await backend.run(async ({ db }) => {
    for (const row of await db.query("connections").withIndex("by_creation_time").take(256)) {
      await db.replace(row._id, Struct.omit(row, ["_id", "_creationTime", "resources"]));
      await db.insert("deviceSignIns", {
        owner: "older",
        organization: "org",
        requestId: "older-request",
        expiresAt: START + 60_000,
        state: {
          status: "waiting",
          userCode: "OLD",
          sealed: row.sealed,
          keyVersion: 1,
          verificationUrl: "https://example.test/device",
          intervalMs: 1000,
          pollAt: START,
        },
      });
    }
    await db.insert("deviceSignIns", {
      owner: "finished",
      organization: "org",
      requestId: "finished-request",
      expiresAt: START + 60_000,
      state: { status: "finished", result: { status: "connected", account: "Sample" } },
    });
  });
  await stored("as an older version left it");
  await query("connection:forOrganization", { organization: "org" });
  await query("connection:exportSealed", { connection: made, organization: "org" });
  await mutation("connection:allow", { connection: made, organization: "org", holder: READER.holder, grants: [repository("acme/site", "read")] });
  await action("repositories:get", { connection: made, caller: READER, id: "acme/site" });
  await action("connection:connect", connect("lasting"));
  await query("deviceSignIn:present", { owner: "older", organization: "org", requestId: "older-request" });
  await action("deviceSignIn:poll", { owner: "older", requestId: "older-request", uses: [{ organization: "org", reach: ["*"] }] });
  await action("deviceSignIn:poll", { owner: "finished", requestId: "finished-request", uses: [{ organization: "org", reach: ["*"] }] });
  await stored("after an older connection is signed in again");
  return entries;
}

async function devices(): Promise<ReadonlyArray<Entry>> {
  const { entries, action, mutation, query, stored } = recorded({ active: false, setupSteps: [] });
  const requested = [REPOSITORIES];
  const uses = [{ organization: "org", reach: ["*"] }];
  const requestIdOf = (reply: unknown): string => (Predicate.hasProperty(reply, "requestId") ? String(reply.requestId) : "no-request");
  const start = async (owner: string, inputs: Record<string, string>) =>
    requestIdOf(await action("deviceSignIn:start", { owner, organization: "org", inputs, requested }));
  await action("deviceSignIn:start", { owner: "nothing", organization: "org", requested: [] });
  await start("refused", { begin: "refused" });
  await start("failed", { begin: "failed" });
  await stored("after sign-ins that didn't start");
  // convex-test's clock never goes back, so each sign-in starts after the one before it.
  let now = START;
  const after = (milliseconds: number) => {
    now += milliseconds;
    setSystemTime(new Date(now));
  };
  for (const code of ["connected", "bare", "denied", "expired", "refused", "retry"]) {
    after(10_000);
    const requestId = await start(code, { begin: code === "bare" ? "plain" : "complete", code });
    await query("deviceSignIn:present", { owner: code, organization: "org", requestId });
    await query("deviceSignIn:present", { owner: code, organization: "other-org", requestId });
    await start(code, { begin: "complete", code });
    await action("deviceSignIn:poll", { owner: code, requestId, uses });
    await stored(`while ${code} waits`);
    after(2000);
    await action("deviceSignIn:poll", { owner: code, requestId, uses: [] });
    await action("deviceSignIn:poll", { owner: code, requestId, organization: "other-org", uses });
    await action("deviceSignIn:poll", { owner: code, requestId, organization: "org", uses });
    await action("deviceSignIn:poll", { owner: code, requestId, uses });
    await stored(`after ${code} is polled`);
  }
  after(10_000);
  const late = await start("late", { begin: "complete", code: "retry" });
  await mutation("deviceSignIn:claim", { owner: "late", requestId: late, claimId: "early", organizations: ["org"] });
  after(2000);
  await mutation("deviceSignIn:claim", { owner: "late", requestId: late, claimId: "claim", organizations: ["org"], organization: "org" });
  await stored("while a poll holds the claim");
  await mutation("deviceSignIn:claim", { owner: "late", requestId: late, claimId: "second", organizations: ["org"] });
  await mutation("deviceSignIn:finishPoll", { owner: "late", requestId: late, claimId: "second", result: { status: "retry", extraMs: 1 } });
  await mutation("deviceSignIn:finishPoll", { owner: "late", requestId: late, claimId: "claim", result: { status: "retry", extraMs: 1 } });
  after(900_000);
  await mutation("deviceSignIn:claim", { owner: "late", requestId: late, claimId: "claim", organizations: ["org"] });
  await mutation("deviceSignIn:reserve", { owner: "direct", organization: "org", requestId: "direct", requested });
  await mutation("deviceSignIn:reserve", { owner: "direct", organization: "org", requestId: "other", requested });
  await stored("while a sign-in starts");
  await mutation("deviceSignIn:cancelStart", { owner: "direct", requestId: "other" });
  await mutation("deviceSignIn:activate", {
    owner: "direct",
    requestId: "direct",
    userCode: "A",
    intervalMs: 1000,
    expiresAt: now,
    sealed: "x.y",
    keyVersion: 1,
  });
  await mutation("deviceSignIn:cancelStart", { owner: "direct", requestId: "direct" });
  await mutation("deviceSignIn:activate", {
    owner: "direct",
    requestId: "direct",
    userCode: "A",
    intervalMs: 1000,
    expiresAt: now + 100_000,
    sealed: "x.y",
    keyVersion: 1,
  });
  await stored("at the end");
  return entries;
}

test("documents, requests and replies are what version 0.12.0 stored, took and gave", async () => {
  const transcript: Record<string, ReadonlyArray<Entry>> = {};
  for (const [name, run] of Object.entries({ declarations, connections, resources, shared, older, devices, statuses })) transcript[name] = await run();
  const text = `${Formatter.formatJson(transcript, { space: 1 })}\n`;
  if (Option.contains(Option.fromUndefinedOr(process.env["WRITE_TRANSCRIPT"]), "true")) await Bun.write(TRANSCRIPT, text);
  expect(text).toBe(await Bun.file(TRANSCRIPT).text());
}, 60_000);
