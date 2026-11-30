import { actionGeneric, defineSchema, internalMutationGeneric, internalQueryGeneric, makeFunctionReference, mutationGeneric, queryGeneric, type ActionBuilder, type DataModelFromSchemaDefinition, type GenericActionCtx, type MutationBuilder, type QueryBuilder, type RegisteredAction } from "convex/server";
import { v, type Infer } from "convex/values";
import { Effect, Result } from "effect";
import type { OperationDefinition, ProviderDefinition, ResourceTypeDefinition } from "./provider";
import { open, seal, type SealingFailure } from "./sealing";
import { connectionTables } from "./tables";
import type { ConnectorSystem, SystemCall, SystemFailure, TypesOf } from "./system";
import { caller, connected, connection, disconnected, ensuredOf, grant, issued, job, listedOf, missing, personNeeded, refused, unavailable } from "./validators";

/**
 * A connector's Convex functions. The component keeps every connection sealed under `CONNECTION_KEY` and every grant.
 * Each function loads the connection, checks the grant of `caller.holder` and the connection's reach, and only then
 * opens the credential and runs the system's code, so no connector can skip the check. Nothing here returns, logs or
 * throws a credential.
 *
 * The connector's files, each function exported under its own name because the functions call one another by it:
 * ```ts
 * // src/component/schema.ts
 * export default defineSchema({ ...connectionTables });
 * // src/component/connection.ts
 * export const { connect, store, status, types, disconnect, forget, allow, issue, authorized, sealedOf, beginRefresh, reseal } = connector.connection;
 * // src/component/repositories.ts
 * export const { create, get, list, update, remove, archiveLink } = connector.resourceType("repository");
 * ```
 */

type Refused = Infer<typeof refused>;
type Connection = Infer<typeof connection>;
type Grant = Infer<typeof grant>;
type Caller = Infer<typeof caller>;
type AnyType = ResourceTypeDefinition<any, any, any, any, any, any>;

const connectionSchema = defineSchema(connectionTables);
type DataModel = DataModelFromSchemaDefinition<typeof connectionSchema>;
type ActionCtx = GenericActionCtx<DataModel>;

/** The builders, typed with the tables every connector has; its own tables never reach these functions. */
const action: ActionBuilder<DataModel, "public"> = actionGeneric;
const query: QueryBuilder<DataModel, "public"> = queryGeneric;
const mutation: MutationBuilder<DataModel, "public"> = mutationGeneric;
const internalQuery: QueryBuilder<DataModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<DataModel, "internal"> = internalMutationGeneric;

/** How long one refresh of a connection's credential may take before another caller may start its own. */
const REFRESH_LOCK_MS = 120_000;
/** How long before its end a credential is refreshed. */
const REFRESH_BEFORE_MS = 60_000;
const REFRESH_WAIT_MS = 500;
const REFRESH_WAITS = 60;

/** The credential a call uses: the sealed blob as stored, and what decides whether it must be refreshed. */
const sealedConnection = v.object({
  sealed: v.string(),
  keyVersion: v.number(),
  expiresAt: v.union(v.number(), v.null()),
  refreshable: v.boolean(),
});

const authorizedResult = v.union(v.object({ status: v.literal("allowed"), connection: sealedConnection, reach: v.array(v.string()) }), refused);

/** A part of a connection's reach: an organization's name, or "*" for all of it. */
const REACH_EVERYTHING = "*";
/** A grant on every resource of a type in the connection's reach. */
const EVERY_INSTANCE = "*";

const refusedBecause = (reason: string): Refused => ({ status: "refused", reason });

const SEALING_REASONS: Readonly<Record<SealingFailure, string>> = {
  keyUnusable: "CONNECTION_KEY isn't a usable key on this component",
  keyVersionDiffers: "the credential is sealed under another version of CONNECTION_KEY",
  unreadable: "the sealed credential can't be opened with CONNECTION_KEY",
};

/** A function reference to a function of the connector's own `connection.ts`, by name. */
const ownFunction = <Type extends "query" | "mutation" | "action">(name: string) => makeFunctionReference<Type>(`connection:${name}`);

/** Runs an Effect at the function's boundary, where a failure becomes a refusal. */
const runSystem = async <A>(effect: Effect.Effect<A, SystemFailure>): Promise<A | Refused> => {
  const result = await Effect.runPromise(Effect.result(effect));
  return Result.isFailure(result) ? refusedBecause(result.failure.message) : result.success;
};

const isRefused = (value: unknown): value is Refused => typeof value === "object" && value !== null && "status" in value && value.status === "refused" && "reason" in value;

const reachIncludes = (reach: ReadonlyArray<string>, part: string): boolean => reach.includes(REACH_EVERYTHING) || reach.includes(part.toLowerCase());

/** A resource type's own operations, by name. */
type OperationsOf<Type> = Type extends { readonly operations: infer Operations } ? Operations : never;

/** The connector of one system, for each of its providers. */
export function defineConnector<const Providers extends ReadonlyArray<ProviderDefinition>, Token>(input: {
  readonly providers: Providers;
  readonly system: ConnectorSystem<Providers, Token>;
}) {
  const { providers, system } = input;
  const types = new Map<string, AnyType>();
  for (const provider of providers) {
    for (const [name, type] of Object.entries(provider.resourceTypes)) {
      if (types.has(name)) throw new Error(`two providers of one connector have the resource type "${name}"`);
      types.set(name, type);
    }
  }

  /** The grant as stored and compared: the id in its one spelling, "*" as it is. */
  const canonicalGrant = (asked: Grant): Grant => {
    const type = types.get(asked.resourceType);
    return type === undefined || asked.instance === EVERY_INSTANCE ? asked : { ...asked, instance: type.canonicalId(asked.instance) };
  };

  /** The opened credential of a connection whose grant was checked, refreshed first if it is due. */
  async function openCredential(ctx: ActionCtx, id: Connection, stored: Infer<typeof sealedConnection>): Promise<{ readonly blob: string } | Refused> {
    let current = stored;
    for (let waits = 0; current.refreshable && current.expiresAt !== null && current.expiresAt - Date.now() < REFRESH_BEFORE_MS; waits += 1) {
      const claim = await ctx.runMutation(ownFunction<"mutation">("beginRefresh"), { connection: id, sealed: current.sealed, now: Date.now() });
      if (claim === "mine") return await refreshed(ctx, id, current);
      if (waits >= REFRESH_WAITS) return refusedBecause("another call is refreshing the connection's credential");
      await new Promise((resolve) => setTimeout(resolve, REFRESH_WAIT_MS));
      const read = await ctx.runQuery(ownFunction<"query">("sealedOf"), { connection: id });
      if (read === null) return refusedBecause("the connection is gone");
      current = read;
    }
    return await openedOf(current);
  }

  async function openedOf(value: Infer<typeof sealedConnection>): Promise<{ readonly blob: string } | Refused> {
    const opened = await open(process.env["CONNECTION_KEY"], value);
    return typeof opened === "string" ? refusedBecause(SEALING_REASONS[opened]) : { blob: opened.plaintext };
  }

  async function refreshed(ctx: ActionCtx, id: Connection, stored: Infer<typeof sealedConnection>): Promise<{ readonly blob: string } | Refused> {
    const previous = await openedOf(stored);
    if (isRefused(previous)) return previous;
    const renewed = await runSystem(system.refresh({ blob: previous.blob }));
    if (isRefused(renewed)) return renewed;
    const sealed = await seal(process.env["CONNECTION_KEY"], renewed.blob);
    if (typeof sealed === "string") return refusedBecause(SEALING_REASONS[sealed]);
    const kept = await ctx.runMutation(ownFunction<"mutation">("reseal"), {
      connection: id, was: stored.sealed, sealed: sealed.sealed, keyVersion: sealed.keyVersion, expiresAt: renewed.expiresAt, refreshable: renewed.refreshable,
    });
    if (kept === "gone") {
      await runSystem(system.end({ token: system.tokenOf(renewed.blob) }));
      return refusedBecause("the connection was replaced or ended while its credential was refreshed");
    }
    return { blob: renewed.blob };
  }

  /** Checks the grant and the reach, then gives the opened token to `run`; what it refuses never reached the system. */
  async function withToken<A>(
    ctx: ActionCtx,
    asked: { readonly connection: Connection; readonly caller: Caller; readonly grant: Grant; readonly reach: string },
    run: (call: SystemCall<Token>, reach: ReadonlyArray<string>) => Effect.Effect<A, SystemFailure>,
  ): Promise<A | Refused> {
    const authorized = await ctx.runQuery(ownFunction<"query">("authorized"), {
      connection: asked.connection, caller: asked.caller, grant: canonicalGrant(asked.grant), reach: asked.reach,
    });
    if (isRefused(authorized)) return authorized;
    const opened = await openCredential(ctx, asked.connection, authorized.connection);
    if (isRefused(opened)) return opened;
    return await runSystem(run({ token: system.tokenOf(opened.blob), ctx, caller: asked.caller }, authorized.reach));
  }

  /** The `connection.ts` module every connector has. */
  const connectionFunctions = {
    /**
     * Stores what connect code brought, exchanged and sealed. `reach` bounds everything the connection can do, whatever
     * a grant names: the installing app sets it to what the organization may act on. One connection per organization
     * and system; another account's connection drops the grants of the one before it.
     */
    connect: action({
      args: { organization: v.string(), reach: v.array(v.string()), blob: v.string() },
      returns: v.union(connected, refused),
      handler: async (ctx, args) => {
        if (args.reach.length === 0) return refusedBecause("the connection reaches nothing");
        // The key is tried first: a credential issued and then not sealed would stay valid with nothing holding it.
        const tried = await seal(process.env["CONNECTION_KEY"], "");
        if (typeof tried === "string") return refusedBecause(SEALING_REASONS[tried]);
        const exchanged = await runSystem(system.exchange({ blob: args.blob }));
        if (isRefused(exchanged)) return exchanged;
        const issuedToken = system.tokenOf(exchanged.credential.blob);
        const abandon = async (reason: string): Promise<Refused> => {
          const ended = await runSystem(system.end({ token: issuedToken }));
          return refusedBecause(isRefused(ended) ? `${reason}; the credential ${system.system} issued couldn't be ended: ${ended.reason}` : reason);
        };
        const sealed = await seal(process.env["CONNECTION_KEY"], exchanged.credential.blob);
        if (typeof sealed === "string") return await abandon(SEALING_REASONS[sealed]);
        const stored = await ctx.runMutation(ownFunction<"mutation">("store"), {
          organization: args.organization, system: system.system, account: exchanged.account, reach: args.reach.map((part) => part.toLowerCase()),
          sealed: sealed.sealed, keyVersion: sealed.keyVersion, expiresAt: exchanged.credential.expiresAt, refreshable: exchanged.credential.refreshable,
        }).catch(() => null);
        if (stored === null) return await abandon("the connection couldn't be stored");
        const answer = { status: "connected" as const, connection: stored.connection, account: exchanged.account };
        if (stored.replaced === null) return answer;
        const previous = await openedOf(stored.replaced);
        if (isRefused(previous)) return { ...answer, previousNotEnded: previous.reason };
        const previousToken = system.tokenOf(previous.blob);
        // The same token stored again is the one now in use.
        if (JSON.stringify(previousToken) === JSON.stringify(issuedToken)) return answer;
        const ended = await runSystem(system.end({ token: previousToken }));
        return isRefused(ended) ? { ...answer, previousNotEnded: ended.reason } : answer;
      },
    }),
    store: internalMutation({
      args: {
        organization: v.string(), system: v.string(), account: v.object({ id: v.string(), name: v.string() }), reach: v.array(v.string()),
        sealed: v.string(), keyVersion: v.number(), expiresAt: v.union(v.number(), v.null()), refreshable: v.boolean(),
      },
      returns: v.object({ connection, replaced: v.union(sealedConnection, v.null()) }),
      handler: async (ctx, args) => {
        const { organization, account, ...held } = args;
        const existing = await ctx.db.query("connections").withIndex("by_organization_and_system", (q) => q.eq("organization", organization).eq("system", args.system)).unique();
        if (existing === null) return { connection: await ctx.db.insert("connections", { ...args, refreshLockedUntil: 0, connectedAt: Date.now() }), replaced: null };
        if (existing.account.id !== account.id) {
          for (const old of await ctx.db.query("grants").withIndex("by_connection_and_holder", (q) => q.eq("connection", existing._id)).collect()) await ctx.db.delete(old._id);
        }
        await ctx.db.patch(existing._id, { ...held, account, refreshLockedUntil: 0, connectedAt: Date.now() });
        return { connection: existing._id, replaced: { sealed: existing.sealed, keyVersion: existing.keyVersion, expiresAt: existing.expiresAt, refreshable: existing.refreshable } };
      },
    }),
    status: query({
      args: { connection },
      returns: v.union(v.object({ status: v.literal("connected"), account: v.object({ id: v.string(), name: v.string() }), expiresAt: v.union(v.number(), v.null()) }), missing),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        const found = id === null ? null : await ctx.db.get(id);
        return found === null ? { status: "missing" as const } : { status: "connected" as const, account: found.account, expiresAt: found.expiresAt };
      },
    }),
    /** The resource types the connector has, with their provider: what a binding may name. */
    types: query({
      args: {},
      returns: v.array(v.object({ provider: v.string(), type: v.string(), permissions: v.array(v.string()) })),
      handler: async () => providers.flatMap((provider) => Object.entries(provider.resourceTypes).map(([type, definition]) => ({ provider: provider.kind, type, permissions: [...definition.permissions] }))),
    }),
    /** Ends the credential at the system, then forgets it and every grant on it. Failing to end it keeps the connection, to be tried again. */
    disconnect: action({
      args: { connection },
      returns: v.union(disconnected, missing, refused),
      handler: async (ctx, args) => {
        const read = await ctx.runQuery(ownFunction<"query">("sealedOf"), { connection: args.connection });
        if (read === null) return { status: "missing" as const };
        const opened = await openedOf(read);
        if (isRefused(opened)) return opened;
        const ended = await runSystem(system.end({ token: system.tokenOf(opened.blob) }));
        if (isRefused(ended)) return ended;
        await ctx.runMutation(ownFunction<"mutation">("forget"), { connection: args.connection });
        return { status: "disconnected" as const };
      },
    }),
    forget: internalMutation({
      args: { connection },
      returns: v.null(),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        if (id === null || await ctx.db.get(id) === null) return null;
        for (const held of await ctx.db.query("grants").withIndex("by_connection_and_holder", (q) => q.eq("connection", id)).collect()) await ctx.db.delete(held._id);
        await ctx.db.delete(id);
        return null;
      },
    }),
    /** Makes `grants` the holder's only grants on the connection. Their resource types and permissions must be the connector's. */
    allow: mutation({
      args: { connection, holder: v.string(), grants: v.array(grant) },
      returns: v.null(),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        if (id === null || await ctx.db.get(id) === null) throw new Error("the connection doesn't exist");
        for (const asked of args.grants) {
          const type = types.get(asked.resourceType);
          if (type === undefined || !type.permissions.includes(asked.permission)) throw new Error(`${system.system} has no permission "${asked.permission}" on "${asked.resourceType}"`);
        }
        for (const held of await ctx.db.query("grants").withIndex("by_connection_and_holder", (q) => q.eq("connection", id).eq("holder", args.holder)).collect()) await ctx.db.delete(held._id);
        for (const asked of args.grants.map(canonicalGrant)) await ctx.db.insert("grants", { connection: id, holder: args.holder, ...asked });
        return null;
      },
    }),
    /** A job's credential for one grant; the connection's own token is never in an answer. */
    issue: action({
      args: { connection, caller, grant, job },
      returns: v.union(issued, unavailable, refused),
      handler: async (ctx, args) => {
        const type = types.get(args.grant.resourceType);
        if (type === undefined) return refusedBecause(`${system.system} has no resource type "${args.grant.resourceType}"`);
        if (args.grant.instance === EVERY_INSTANCE) return refusedBecause("a credential is made for one resource, never every one");
        const id = type.canonicalId(args.grant.instance);
        const answer = await withToken(ctx, { connection: args.connection, caller: args.caller, grant: { ...args.grant, instance: id }, reach: type.reachOf(id) }, (call) =>
          system.issue({ ...call, grant: { ...args.grant, instance: id }, job: args.job }));
        return answer.status === "issued" ? { status: "issued" as const, variables: { ...answer.variables }, expiresAt: answer.expiresAt } : answer;
      },
    }),
    /** What the functions here call on one another. Internal: no installing app can reach them, or the sealed value. */
    authorized: internalQuery({
      args: { connection, caller, grant, reach: v.string() },
      returns: authorizedResult,
      handler: async (ctx, { connection: connectionId, caller: { holder, organization }, grant: asked, reach }) => {
        const id = ctx.db.normalizeId("connections", connectionId);
        const found = id === null ? null : await ctx.db.get(id);
        if (id === null || found === null) return refusedBecause("the connection doesn't exist");
        // The same words as a connection that doesn't exist, so it says nothing about another organization's.
        if (found.organization !== organization) return refusedBecause("the connection doesn't exist");
        if (!reachIncludes(found.reach, reach)) return refusedBecause(`the connection doesn't reach "${reach}"`);
        const held = await ctx.db.query("grants").withIndex("by_connection_and_holder", (q) => q.eq("connection", id).eq("holder", holder)).collect();
        const granted = held.some((one) => one.resourceType === asked.resourceType && one.permission === asked.permission && (one.instance === asked.instance || one.instance === EVERY_INSTANCE));
        if (!granted) return refusedBecause(`${holder} has no grant of "${asked.permission}" on the ${asked.resourceType} "${asked.instance}"`);
        return { status: "allowed" as const, connection: { sealed: found.sealed, keyVersion: found.keyVersion, expiresAt: found.expiresAt, refreshable: found.refreshable }, reach: found.reach };
      },
    }),
    sealedOf: internalQuery({
      args: { connection },
      returns: v.union(sealedConnection, v.null()),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        const found = id === null ? null : await ctx.db.get(id);
        return found === null ? null : { sealed: found.sealed, keyVersion: found.keyVersion, expiresAt: found.expiresAt, refreshable: found.refreshable };
      },
    }),
    /** Whose turn it is to refresh: one caller's until its lock ends, and only if the credential is still the one it read. */
    beginRefresh: internalMutation({
      args: { connection, sealed: v.string(), now: v.number() },
      returns: v.union(v.literal("mine"), v.literal("waiting")),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        const found = id === null ? null : await ctx.db.get(id);
        if (id === null || found === null || found.sealed !== args.sealed || found.refreshLockedUntil > args.now) return "waiting" as const;
        await ctx.db.patch(id, { refreshLockedUntil: args.now + REFRESH_LOCK_MS });
        return "mine" as const;
      },
    }),
    reseal: internalMutation({
      args: { connection, was: v.string(), sealed: v.string(), keyVersion: v.number(), expiresAt: v.union(v.number(), v.null()), refreshable: v.boolean() },
      returns: v.union(v.literal("kept"), v.literal("gone")),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        const found = id === null ? null : await ctx.db.get(id);
        // Another sign-in was stored, or the connection ended, after the refresh read it: the refresh is the old sign-in's.
        if (id === null || found === null || found.sealed !== args.was) return "gone" as const;
        await ctx.db.patch(id, { sealed: args.sealed, keyVersion: args.keyVersion, expiresAt: args.expiresAt, refreshable: args.refreshable, refreshLockedUntil: 0 });
        return "kept" as const;
      },
    }),
  };

  /** A resource type's module: the five functions every type has, and its own operations. */
  function resourceType<const Type extends keyof TypesOf<Providers> & string>(name: Type) {
    const type: AnyType = types.get(name)!;
    const implementation: Record<string, (input: any) => Effect.Effect<any, SystemFailure>> = { ...system.resources[name] };
    const common = { connection, caller };
    /** The system's function of that name, behind the grant and the reach of one id. */
    const call = (ctx: ActionCtx, functionName: string, args: any, asked: { readonly permission: string; readonly instance: string; readonly reach: string }) =>
      withToken(ctx, {
        connection: args.connection, caller: args.caller, grant: { resourceType: name, instance: asked.instance, permission: asked.permission }, reach: asked.reach,
      }, (call) => {
        const { connection: _connection, caller: _caller, ...rest } = args;
        return implementation[functionName]!({ ...rest, ...call });
      });
    const callOnId = (ctx: ActionCtx, functionName: string, args: any, permission: string) => {
      const id = type.canonicalId(args.id);
      return call(ctx, functionName, { ...args, id }, { permission, instance: id, reach: type.reachOf(id) });
    };

    const operations = Object.fromEntries(
      Object.entries<OperationDefinition<any>>(type.operations).map(([operationName, operation]) => [operationName, action({
        args: { ...common, id: v.string(), ...operation.args },
        returns: operation.returns,
        handler: (ctx, args) => callOnId(ctx, operationName, args, operation.requires),
      })]),
    ) as { [Operation in keyof OperationsOf<TypesOf<Providers>[Type]>]: RegisteredAction<"public", any, Promise<any>> };
    return {
      ...operations,
      create: action({
        args: { ...common, spec: type.spec },
        returns: ensuredOf(type.resource),
        handler: async (ctx, args) => {
          const id = type.canonicalId(type.instanceOf(args.spec));
          return await call(ctx, "create", args, { permission: type.requires.create, instance: id, reach: type.reachOf(id) });
        },
      }),
      get: action({
        args: { ...common, id: v.string() },
        returns: v.union(v.object({ status: v.literal("found"), resource: type.resource }), missing, refused),
        handler: (ctx, args) => callOnId(ctx, "get", args, type.requires.get),
      }),
      list: action({
        args: { ...common, parent: type.parent },
        returns: v.union(listedOf(type.resource), refused),
        // A listing shows resources no grant names one by one, so it needs the type's grant on every one of them. What the
        // system lists outside the connection's reach is dropped: a sign-in sees more of its account than that.
        handler: async (ctx, args) => {
          const resources = await withToken(ctx, {
            connection: args.connection, caller: args.caller, grant: { resourceType: name, instance: EVERY_INSTANCE, permission: type.requires.list }, reach: type.reachOfParent(args.parent),
          }, (call, reach) => Effect.map(implementation["list"]!({ parent: args.parent, ...call }), (listed: ReadonlyArray<any>) =>
            listed.filter((resource) => reachIncludes(reach, type.reachOf(type.canonicalId(resource.id))))));
          return isRefused(resources) ? resources : { status: "listed" as const, resources: [...resources] };
        },
      }),
      update: action({
        args: { ...common, id: v.string(), changes: type.changes },
        returns: v.union(ensuredOf(type.resource), missing),
        handler: (ctx, args) => callOnId(ctx, "update", args, type.requires.update),
      }),
      remove: action({
        args: { ...common, id: v.string() },
        returns: v.union(v.object({ status: v.literal("removed") }), missing, personNeeded, refused),
        handler: (ctx, args) => callOnId(ctx, "remove", args, type.requires.remove),
      }),
    };
  }

  return { connection: connectionFunctions, resourceType };
}
