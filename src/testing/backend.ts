import { afterEach, beforeEach } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Schema, Struct } from "effect";
import * as connection from "./sample/connection";
import * as issueTrackers from "./sample/issueTrackers";
import * as repositories from "./sample/repositories";
import schema from "./sample/schema";
import { REPOSITORIES, resetSample } from "./sample/system";

/** Calling a connector's functions on an in-memory Convex as an installing app does: by name, knowing nothing of what comes back. */

type Args = Record<string, unknown>;
export const action = (name: string) => makeFunctionReference<"action", Args, unknown>(name);
export const mutation = (name: string) => makeFunctionReference<"mutation", Args, unknown>(name);
export const query = (name: string) => makeFunctionReference<"query", Args, unknown>(name);

/** A `CONNECTION_KEY` of `length` bytes, each `byte`, under `version`. */
export const connectionKey = (input: { readonly version: string; readonly byte: number; readonly length: number }): string =>
  `${input.version}:${btoa(String.fromCharCode(...new Uint8Array(input.length).fill(input.byte)))}`;
export const CONNECTION_KEY = connectionKey({ version: "1", byte: 7, length: 32 });

/** Gives each test of a file the sample system as it is and a usable `CONNECTION_KEY`, and puts the earlier one back after it. */
export function withSampleSystem(): void {
  const maybeEarlier = Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);
  beforeEach(() => {
    process.env["CONNECTION_KEY"] = CONNECTION_KEY;
    resetSample();
  });
  afterEach(() => {
    if (Option.isSome(maybeEarlier)) process.env["CONNECTION_KEY"] = maybeEarlier.value;
    else delete process.env["CONNECTION_KEY"];
  });
}

type Module = () => Promise<Record<string, unknown>>;
export const sampleModules: Readonly<Record<string, Module>> = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": async () => connection,
  "/convex/repositories.ts": async () => repositories,
  "/convex/issueTrackers.ts": async () => issueTrackers,
};

/** The sample connector, with `modules` in place of its own files of those names. */
export const startBackend = (modules: Readonly<Record<string, Module>>) => convexTest(schema, { ...sampleModules, ...modules });
export type Backend = ReturnType<typeof startBackend>;
/** `startBackend`, with each query and mutation held to Convex's own limits on what one transaction may read and write. */
export const startBackendWithConvexLimits = (modules: Readonly<Record<string, Module>>): Backend =>
  convexTest({ schema, modules: { ...sampleModules, ...modules }, transactionLimits: true });

/** The id a sign-in answered with, and its other fields; throws for a reply that has none. */
export const connectedIn = Schema.decodeUnknownSync(
  Schema.StructWithRest(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }), [Schema.Record(Schema.String, Schema.Unknown)]),
);

const Fields = Schema.Record(Schema.String, Schema.Unknown);
/** An object as it crosses to a component, where a field can be null, from its JSON. */
export const wire = Schema.decodeUnknownSync(Schema.fromJsonString(Fields));
/** What `connection.importSealed` takes, but its `fromSystem`, out of a reply of `connection.exportSealed`. */
export const importable = (reply: unknown) => Struct.omit(Schema.decodeUnknownSync(Fields)(reply), ["system"]);

export const READER = { holder: "repository:reader", organization: "org" };
export const JOB = wire('{"repository":{"id":"1","owner":"acme","name":"site"},"environment":"latest","step":"deploy","idToken":null}');

/** What a holder may do on repositories, as `connection.allow` takes it. */
export const may = (permission: string, instance: string) => ({ resourceType: "repository", instance, permission });

/** The calls most tests make, on one backend. */
export function callsOn(t: Backend) {
  const signIn = (code: string, more: Args) =>
    t.action(action("connection:connect"), { requested: [REPOSITORIES], organization: "org", reach: ["acme"], blob: JSON.stringify({ code }), ...more });
  return {
    signIn,
    connect: async (code: string, more: Args = {}) => connectedIn(await signIn(code, more)).connection,
    share: (code: string, uses: ReadonlyArray<{ readonly organization: string; readonly reach: ReadonlyArray<string> }>, owner: string) =>
      t.action(action("connection:connectShared"), { requested: [REPOSITORIES], owner, uses, blob: JSON.stringify({ code }) }),
    allow: (id: string, grants: ReadonlyArray<Args>, organization = "org") =>
      t.mutation(mutation("connection:allow"), { connection: id, organization, holder: READER.holder, grants }),
    get: (id: string, repository = "acme/site", caller = READER) => t.action(action("repositories:get"), { connection: id, caller, id: repository }),
    on: (name: string, id: string, args: Args) => t.action(action(name), { connection: id, caller: READER, ...args }),
    disconnect: (id: string, organization = "org") => t.action(action("connection:disconnect"), { connection: id, organization }),
    connections: () => t.run((ctx) => ctx.db.query("connections").withIndex("by_creation_time").take(256)),
    /** The earliest connection as it is stored; throws when there is none. */
    stored: async () => Option.getOrThrow(Option.fromNullOr(await t.run((ctx) => ctx.db.query("connections").withIndex("by_creation_time").first()))),
    grants: () => t.run((ctx) => ctx.db.query("grants").withIndex("by_creation_time").take(256)),
    uses: () => t.run((ctx) => ctx.db.query("connectionUses").withIndex("by_creation_time").take(256)),
    admissions: () => t.run((ctx) => ctx.db.query("accountAdmission").withIndex("by_creation_time").take(256)),
  };
}
