import { actionGeneric, defineSchema, internalMutationGeneric, internalQueryGeneric, makeFunctionReference, mutationGeneric, queryGeneric, type ActionBuilder, type DataModelFromSchemaDefinition, type GenericActionCtx, type MutationBuilder, type QueryBuilder, type RegisteredAction } from "convex/server";
import { v, type GenericValidator, type Infer } from "convex/values";
import type { Effect } from "effect";
import { answered, isRefused, refusedBecause, runSystem, type Refused } from "./answers";
import { isSafeId, type ParsedId } from "./ids";
import type { OperationDefinition, ProviderDefinition, ResourceTypeDefinition } from "./provider";
import { open, seal, type SealingFailure } from "./sealing";
import { connectionTables } from "./tables";
import type { ConnectorSystem, SystemCall, SystemCredential, SystemFailure, TypesOf } from "./system";
import { caller, connected, connection, disconnected, ensuredOf, grant, issued, job, listedOf, missing, personNeeded, refused, unavailable } from "./validators";

/**
 * A connector's Convex functions. The component keeps every connection sealed under `CONNECTION_KEY` and every grant.
 * Each function checks the caller's organization, the connection's reach and the caller's grant, and only then opens the
 * credential and runs the system's code, so no connector can skip a check. Ids are parsed or refused, and the system
 * gets the parsed ones (ids.ts). Nothing here returns, logs or throws a credential (answers.ts).
 *
 * The connector's files, each function exported under its own name because the functions call one another by it:
 * ```ts
 * // src/component/schema.ts
 * export default defineSchema({ ...connectionTables });
 * // src/component/connection.ts
 * export const { connect, store, status, ofOrganization, types, disconnect, forget, allow, issue, authorized, sealedOf, beginRefresh, reseal } = connector.connection;
 * // src/component/repositories.ts
 * export const { create, get, list, update, remove, archiveLink } = connector.resourceType("repository");
 * ```
 */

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

/** How long one refresh holds its turn: four times what answers.ts lets a call to a system take. */
const REFRESH_LOCK_MS = 120_000;
/** How long before its end a credential is refreshed. */
const REFRESH_BEFORE_MS = 60_000;
const REFRESH_WAIT_MS = 500;
const REFRESH_WAITS = 60;
/** How often a disconnect starts again because the credential it ended was replaced meanwhile. */
const DISCONNECT_TRIES = 5;

/** The credential a call uses: the sealed blob as stored, what it is bound to, and what decides whether it must be refreshed. */
const sealedConnection = v.object({
  organization: v.string(),
  sealed: v.string(),
  keyVersion: v.number(),
  expiresAt: v.union(v.number(), v.null()),
  refreshable: v.boolean(),
});
type Sealed = Infer<typeof sealedConnection>;

const authorizedResult = v.union(
  v.object({ status: v.literal("allowed"), connection: sealedConnection, reach: v.array(v.string()), immutableId: v.union(v.string(), v.null()) }),
  refused,
);

/** A part of a connection's reach: an organization's name, or "*" for all of it. */
const REACH_EVERYTHING = "*";
/** A grant on every resource of a type in the connection's reach. */
const EVERY_INSTANCE = "*";

const NO_CONNECTION = "the connection doesn't exist";

const SEALING_REASONS: Readonly<Record<SealingFailure, string>> = {
  keyUnusable: "CONNECTION_KEY isn't a usable key on this component",
  keyVersionDiffers: "the credential is sealed under another version of CONNECTION_KEY",
  unreadable: "the sealed credential can't be opened with CONNECTION_KEY",
};

/** The names every type's functions and calls already use, which an operation may not redefine. */
const TYPE_FUNCTIONS = ["create", "get", "list", "update", "remove"];
const CALL_ARGUMENTS = ["id", "parts", "connection", "caller", "token", "ctx", "immutableId", "spec", "changes", "parent"];

/** A function reference to a function of the connector's own `connection.ts`, by name. */
const ownFunction = <Type extends "query" | "mutation" | "action">(name: string) => makeFunctionReference<Type>(`connection:${name}`);

const reachIncludes = (reach: ReadonlyArray<string>, part: string): boolean => reach.includes(REACH_EVERYTHING) || reach.includes(part.toLowerCase());

/** The reach as stored, or null when it isn't one: "*" alone, or names. */
const parsedReach = (reach: ReadonlyArray<string>): Array<string> | null => {
  const parts = reach.map((part) => part.toLowerCase());
  if (parts.length === 0 || parts.some((part) => part === "" || part !== part.trim())) return null;
  return parts.includes(REACH_EVERYTHING) && parts.length > 1 ? null : parts;
};

/** A type's own parse, checked again for what no id may hold. */
const safe = (parsed: ParsedId | null): ParsedId | null => parsed !== null && isSafeId(parsed) ? parsed : null;

const badId = (typeName: string): Refused => refusedBecause(`that is no ${typeName} id`);

const sealedFields = (found: Sealed): Sealed => ({
  organization: found.organization, sealed: found.sealed, keyVersion: found.keyVersion, expiresAt: found.expiresAt, refreshable: found.refreshable,
});

/** A resource type's own operations, by name. */
type OperationsOf<Type> = Type extends { readonly operations: infer Operations } ? Operations : never;

/** What one call needs allowed: the permission on an id (or on every one) in a part of the reach. */
interface Asked {
  readonly instance: string;
  readonly permission: string;
  readonly reach: string;
}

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
      for (const [operationName, operation] of Object.entries<OperationDefinition>(type.operations)) {
        if (TYPE_FUNCTIONS.includes(operationName)) throw new Error(`the operation "${operationName}" of "${name}" has the name of a function every type has`);
        for (const argument of Object.keys(operation.args)) {
          if (CALL_ARGUMENTS.includes(argument)) throw new Error(`the operation "${operationName}" of "${name}" has an argument named "${argument}", which every call has`);
        }
        for (const argument of operation.idArguments ?? []) {
          if (!Object.hasOwn(operation.args, argument)) throw new Error(`the operation "${operationName}" of "${name}" has no argument "${argument}"`);
        }
      }
      types.set(name, type);
    }
  }

  const bindingOf = (organization: string): string => JSON.stringify([organization, system.system]);
  const sealedFor = (organization: string, blob: string) => seal(process.env["CONNECTION_KEY"], blob, bindingOf(organization));

  /** An opened credential: the token the system's calls use, and what no answer may hold. */
  interface Opened {
    readonly blob: string;
    readonly token: Token;
    readonly secrets: ReadonlyArray<string>;
  }

  /** The token of a blob. A connector's own parsing throws with the blob in its words, so nothing of it gets out. */
  const openedBlob = (blob: string): Opened | Refused => {
    try {
      const token = system.tokenOf(blob);
      return { blob, token, secrets: [blob, ...system.secretsOf(token)] };
    } catch {
      return refusedBecause("the credential can't be read");
    }
  };

  async function openedOf(value: Sealed): Promise<Opened | Refused> {
    const opened = await open(process.env["CONNECTION_KEY"], value, bindingOf(value.organization));
    return typeof opened === "string" ? refusedBecause(SEALING_REASONS[opened]) : openedBlob(opened.plaintext);
  }

  const end = (opened: Opened): Promise<void | Refused> => runSystem("ending the sign-in", () => opened.secrets, () => system.end({ token: opened.token }));

  const isCredential = (value: unknown): value is SystemCredential =>
    typeof value === "object" && value !== null && "blob" in value && typeof value.blob === "string"
    && "expiresAt" in value && (value.expiresAt === null || typeof value.expiresAt === "number") && "refreshable" in value && typeof value.refreshable === "boolean";

  /** Renews a credential whose turn this call has, and stores it before anyone uses it. Null once stored. */
  async function refresh(ctx: ActionCtx, id: Connection, stored: Sealed): Promise<Refused | null> {
    const previous = await openedOf(stored);
    if (isRefused(previous)) return previous;
    const renewed = await runSystem("refreshing the sign-in", () => previous.secrets, () => system.refresh({ blob: previous.blob }));
    if (isRefused(renewed)) return renewed;
    if (!isCredential(renewed)) return refusedBecause("refreshing the sign-in gave no credential");
    const abandon = async (reason: string): Promise<Refused> => {
      const opened = openedBlob(renewed.blob);
      if (!isRefused(opened)) await end(opened);
      return refusedBecause(reason);
    };
    const sealed = await sealedFor(stored.organization, renewed.blob);
    if (typeof sealed === "string") return await abandon(SEALING_REASONS[sealed]);
    const kept = await ctx.runMutation(ownFunction<"mutation">("reseal"), {
      connection: id, was: stored.sealed, sealed: sealed.sealed, keyVersion: sealed.keyVersion, expiresAt: renewed.expiresAt, refreshable: renewed.refreshable,
    });
    return kept === "kept" ? null : await abandon("the connection was replaced or ended while its credential was refreshed");
  }

  /**
   * Opens the credential of a connection for a caller allowed all of `asked`. Whatever it waited for, a refresh of its
   * own included, it asks again before opening: a connection may have become another account's meanwhile.
   */
  async function allowedOpened(
    ctx: ActionCtx,
    asked: { readonly connection: Connection; readonly caller: Caller; readonly resourceType: string; readonly all: ReadonlyArray<Asked> },
  ): Promise<{ readonly opened: Opened; readonly reach: ReadonlyArray<string>; readonly immutableId: string | null } | Refused> {
    let refreshedOnce = false;
    for (let waits = 0; ; waits += 1) {
      let allowed: Extract<Infer<typeof authorizedResult>, { status: "allowed" }> | null = null;
      for (const one of asked.all) {
        const answer: Infer<typeof authorizedResult> = await ctx.runQuery(ownFunction<"query">("authorized"), {
          connection: asked.connection, caller: asked.caller, grant: { resourceType: asked.resourceType, instance: one.instance, permission: one.permission }, reach: one.reach,
        });
        if (answer.status === "refused") return answer;
        // The first is the call's own id; the rest are what else it touches. All must have been read off one credential.
        if (allowed !== null && allowed.connection.sealed !== answer.connection.sealed) return refusedBecause("the connection was replaced during the call");
        allowed ??= answer;
      }
      if (allowed === null) return refusedBecause("nothing was asked for");
      const { expiresAt, refreshable, sealed } = allowed.connection;
      if (refreshedOnce || !refreshable || expiresAt === null || expiresAt - Date.now() >= REFRESH_BEFORE_MS) {
        const opened = await openedOf(allowed.connection);
        return isRefused(opened) ? opened : { opened, reach: allowed.reach, immutableId: allowed.immutableId };
      }
      const claim = await ctx.runMutation(ownFunction<"mutation">("beginRefresh"), { connection: asked.connection, sealed, now: Date.now() });
      if (claim === "mine") {
        const failed = await refresh(ctx, asked.connection, allowed.connection);
        if (failed !== null) return failed;
        refreshedOnce = true;
      } else {
        if (waits >= REFRESH_WAITS) return refusedBecause("another call is refreshing the connection's credential");
        await new Promise((resolve) => setTimeout(resolve, REFRESH_WAIT_MS));
      }
    }
  }

  /** Checks every grant and reach of `asked`, then gives the opened token to `run`; what it refuses never reached the system. */
  async function withToken<A>(
    ctx: ActionCtx,
    asked: { readonly connection: Connection; readonly caller: Caller; readonly resourceType: string; readonly all: ReadonlyArray<Asked> },
    doing: string,
    run: (call: SystemCall<Token>) => Effect.Effect<A, SystemFailure>,
    finish: (answer: A, reach: ReadonlyArray<string>) => { readonly answer: unknown; readonly validator: GenericValidator },
  ): Promise<any> {
    const allowed = await allowedOpened(ctx, asked);
    if (isRefused(allowed)) return allowed;
    const { token, secrets } = allowed.opened;
    const answer = await runSystem(doing, () => secrets, () => run({ token, ctx, caller: asked.caller, immutableId: allowed.immutableId }));
    if (isRefused(answer)) return answered(doing, refused, secrets, answer);
    try {
      const finished = finish(answer, allowed.reach);
      return answered(doing, finished.validator, secrets, finished.answer);
    } catch {
      return refusedBecause(`${doing} gave an answer that can't be returned`);
    }
  }

  const connectionIn = (found: { readonly organization: string } | null, organization: string): boolean => found !== null && found.organization === organization;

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
        const reach = parsedReach(args.reach);
        if (reach === null) return refusedBecause("the connection's reach is empty or isn't a list of names");
        // The key is tried first: a credential issued and then not sealed would stay valid with nothing holding it.
        const tried = await sealedFor(args.organization, "");
        if (typeof tried === "string") return refusedBecause(SEALING_REASONS[tried]);
        const exchanged = await runSystem("connecting", () => [args.blob], () => system.exchange({ blob: args.blob }));
        if (isRefused(exchanged)) return exchanged;
        if (!isCredential(exchanged.credential)) return refusedBecause("connecting gave no credential");
        const issuedNow = openedBlob(exchanged.credential.blob);
        if (isRefused(issuedNow)) return issuedNow;
        const abandon = async (reason: string): Promise<Refused> => {
          const ended = await end(issuedNow);
          return refusedBecause(isRefused(ended) ? `${reason}; the credential ${system.system} issued couldn't be ended: ${ended.reason}` : reason);
        };
        const account = answered("connecting", connected.fields.account, [args.blob, ...issuedNow.secrets], exchanged.account);
        if (isRefused(account)) return await abandon(account.reason);
        const sealed = await sealedFor(args.organization, issuedNow.blob);
        if (typeof sealed === "string") return await abandon(SEALING_REASONS[sealed]);
        const stored = await ctx.runMutation(ownFunction<"mutation">("store"), {
          organization: args.organization, system: system.system, account, reach,
          sealed: sealed.sealed, keyVersion: sealed.keyVersion, expiresAt: exchanged.credential.expiresAt, refreshable: exchanged.credential.refreshable,
        }).catch(() => null);
        if (stored === null) return await abandon("the connection couldn't be stored");
        const answer = { status: "connected" as const, connection: stored.connection, account };
        if (stored.replaced === null) return answer;
        const previous = await openedOf(stored.replaced);
        if (isRefused(previous)) return { ...answer, previousNotEnded: previous.reason };
        // The same token stored again is the one now in use.
        if (JSON.stringify(previous.token) === JSON.stringify(issuedNow.token)) return answer;
        const ended = await end(previous);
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
        return { connection: existing._id, replaced: sealedFields(existing) };
      },
    }),
    status: query({
      args: { connection, organization: v.string() },
      returns: v.union(v.object({ status: v.literal("connected"), account: v.object({ id: v.string(), name: v.string() }), expiresAt: v.union(v.number(), v.null()) }), missing),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        const found = id === null ? null : await ctx.db.get(id);
        return found === null || !connectionIn(found, args.organization) ? { status: "missing" as const } : { status: "connected" as const, account: found.account, expiresAt: found.expiresAt };
      },
    }),
    /** The organization's connection, which `status` and every call name by its id. */
    ofOrganization: query({
      args: { organization: v.string() },
      returns: v.union(v.object({ status: v.literal("connected"), connection }), missing),
      handler: async (ctx, args) => {
        const found = await ctx.db.query("connections").withIndex("by_organization_and_system", (q) => q.eq("organization", args.organization).eq("system", system.system)).unique();
        return found === null ? { status: "missing" as const } : { status: "connected" as const, connection: found._id };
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
      args: { connection, organization: v.string() },
      returns: v.union(disconnected, missing, refused),
      handler: async (ctx, args) => {
        for (let tries = 0; tries < DISCONNECT_TRIES; tries += 1) {
          const read = await ctx.runQuery(ownFunction<"query">("sealedOf"), { connection: args.connection, organization: args.organization });
          if (read === null) return { status: "missing" as const };
          const opened = await openedOf(read);
          if (isRefused(opened)) return opened;
          const ended = await end(opened);
          if (isRefused(ended)) return ended;
          // Another sign-in stored meanwhile is still valid, so it is ended before it is forgotten.
          if (await ctx.runMutation(ownFunction<"mutation">("forget"), { connection: args.connection, was: read.sealed }) === "forgotten") return { status: "disconnected" as const };
        }
        return refusedBecause("the connection kept being replaced while it was ended");
      },
    }),
    forget: internalMutation({
      args: { connection, was: v.string() },
      returns: v.union(v.literal("forgotten"), v.literal("replaced")),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        const found = id === null ? null : await ctx.db.get(id);
        if (id === null || found === null) return "forgotten" as const;
        if (found.sealed !== args.was) return "replaced" as const;
        for (const held of await ctx.db.query("grants").withIndex("by_connection_and_holder", (q) => q.eq("connection", id)).collect()) await ctx.db.delete(held._id);
        await ctx.db.delete(id);
        return "forgotten" as const;
      },
    }),
    /** Makes `grants` the holder's only grants on the connection. Their types, permissions and ids must be the connector's. */
    allow: mutation({
      args: { connection, organization: v.string(), holder: v.string(), grants: v.array(grant) },
      returns: v.null(),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        const found = id === null ? null : await ctx.db.get(id);
        if (id === null || !connectionIn(found, args.organization)) throw new Error(NO_CONNECTION);
        const canonical = args.grants.map((asked): Grant => {
          const type = types.get(asked.resourceType);
          if (type === undefined || !type.permissions.includes(asked.permission)) throw new Error(`${system.system} has no permission "${asked.permission}" on "${asked.resourceType}"`);
          if (asked.instance === EVERY_INSTANCE) {
            if (asked.immutableId !== undefined) throw new Error("a grant on every resource names no one of them");
            return asked;
          }
          const parsed = safe(type.id.parse(asked.instance)) ?? safe(type.createdIn.parse(asked.instance));
          if (parsed === null) throw new Error(`a grant names something that is no ${asked.resourceType} id`);
          return { ...asked, instance: parsed.id };
        });
        for (const held of await ctx.db.query("grants").withIndex("by_connection_and_holder", (q) => q.eq("connection", id).eq("holder", args.holder)).collect()) await ctx.db.delete(held._id);
        for (const one of canonical) await ctx.db.insert("grants", { connection: id, holder: args.holder, ...one });
        return null;
      },
    }),
    /** A job's credential for one grant; the connection's own token is never in an answer. */
    issue: action({
      args: { connection, caller, grant, job },
      returns: v.union(issued, unavailable, refused),
      handler: async (ctx, args) => {
        const type = types.get(args.grant.resourceType);
        if (type === undefined) return refusedBecause(`${system.system} has no resource type of that name`);
        if (args.grant.instance === EVERY_INSTANCE) return refusedBecause("a credential is made for one resource, never every one");
        const parsed = safe(type.id.parse(args.grant.instance));
        if (parsed === null) return badId(args.grant.resourceType);
        const { resourceType, permission } = args.grant;
        return await withToken(ctx, { connection: args.connection, caller: args.caller, resourceType, all: [{ instance: parsed.id, permission, reach: parsed.reach }] }, "making the credential",
          (call) => system.issue({ ...call, grant: { resourceType, permission, instance: parsed.id }, job: args.job }),
          (answer) => ({ answer, validator: v.union(issued, unavailable) }));
      },
    }),
    /** What the functions here call on one another. Internal: no installing app can reach them, or the sealed value. */
    authorized: internalQuery({
      args: { connection, caller, grant, reach: v.string() },
      returns: authorizedResult,
      handler: async (ctx, { connection: connectionId, caller: { holder, organization }, grant: asked, reach }) => {
        const id = ctx.db.normalizeId("connections", connectionId);
        const found = id === null ? null : await ctx.db.get(id);
        // The same words for another organization's connection as for none, so it says nothing about theirs.
        if (id === null || found === null || !connectionIn(found, organization)) return refusedBecause(NO_CONNECTION);
        if (!reachIncludes(found.reach, reach)) return refusedBecause(`the connection doesn't reach "${reach}"`);
        const held = await ctx.db.query("grants").withIndex("by_connection_and_holder", (q) => q.eq("connection", id).eq("holder", holder)).collect();
        const granted = held.filter((one) => one.resourceType === asked.resourceType && one.permission === asked.permission && (one.instance === asked.instance || one.instance === EVERY_INSTANCE));
        if (granted.length === 0) return refusedBecause(`${holder} has no grant of "${asked.permission}" on the ${asked.resourceType} "${asked.instance}"`);
        // A grant that pins the system's own id holds for that resource only; one that doesn't holds for whatever has the name.
        const unpinned = granted.some((one) => one.immutableId === undefined);
        return { status: "allowed" as const, connection: sealedFields(found), reach: found.reach, immutableId: unpinned ? null : granted[0]!.immutableId ?? null };
      },
    }),
    sealedOf: internalQuery({
      args: { connection, organization: v.string() },
      returns: v.union(sealedConnection, v.null()),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        const found = id === null ? null : await ctx.db.get(id);
        return found === null || !connectionIn(found, args.organization) ? null : sealedFields(found);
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
    const foundResult = v.object({ status: v.literal("found"), resource: type.resource });
    const ensured = ensuredOf(type.resource);

    /** The system's function of that name on one id, behind every check of `all`. */
    const call = (ctx: ActionCtx, args: { readonly connection: Connection; readonly caller: Caller }, functionName: string, all: ReadonlyArray<Asked>, own: object, validator: GenericValidator) =>
      withToken(ctx, { connection: args.connection, caller: args.caller, resourceType: name, all }, `${functionName} on the ${name}`,
        (systemCall) => implementation[functionName]!({ ...own, ...systemCall }),
        (answer) => ({ answer, validator }));

    const onId = async (ctx: ActionCtx, args: any, functionName: string, permission: string, own: object, validator: GenericValidator, alsoOn: (parsed: ParsedId) => ReadonlyArray<ParsedId | null> = () => []) => {
      const parsed = safe(type.id.parse(args.id));
      if (parsed === null) return badId(name);
      const also = alsoOn(parsed).map(safe);
      if (also.some((one) => one === null)) return badId(name);
      const all = [parsed, ...also.flatMap((one) => one === null ? [] : [one])].map(({ id, reach }) => ({ instance: id, permission, reach }));
      return await call(ctx, args, functionName, all, { ...own, id: parsed.id, parts: parsed.parts }, validator);
    };

    const operations = Object.fromEntries(
      Object.entries<OperationDefinition<any>>(type.operations).map(([operationName, operation]) => [operationName, action({
        args: { ...common, id: v.string(), ...operation.args },
        returns: v.union(operation.returns, refused),
        handler: (ctx, args: any) => {
          const { connection: _connection, caller: _caller, id: _id, ...own } = args;
          return onId(ctx, args, operationName, operation.requires, own, operation.returns, () => (operation.idArguments ?? []).filter((argument) => args[argument] !== undefined).map((argument) => type.id.parse(args[argument])));
        },
      })]),
    ) as { [Operation in keyof OperationsOf<TypesOf<Providers>[Type]>]: RegisteredAction<"public", any, Promise<any>> };

    return {
      ...operations,
      create: action({
        args: { ...common, spec: type.spec },
        returns: ensured,
        handler: async (ctx, args: any) => {
          const parsed = safe(type.createdIn.read(args.spec));
          if (parsed === null) return badId(name);
          return await call(ctx, args, "create", [{ instance: parsed.id, permission: type.requires.create, reach: parsed.reach }], { spec: type.createdIn.write(args.spec, parsed) }, ensured);
        },
      }),
      get: action({
        args: { ...common, id: v.string() },
        returns: v.union(foundResult, missing, refused),
        handler: (ctx, args: any) => onId(ctx, args, "get", type.requires.get, {}, v.union(foundResult, missing)),
      }),
      list: action({
        args: { ...common, parent: type.parent },
        returns: v.union(listedOf(type.resource), refused),
        // A listing shows resources no grant names one by one, so it needs the type's grant on every one of them. What the
        // system lists outside the connection's reach is dropped: a sign-in sees more of its account than that.
        handler: async (ctx, args: any) => {
          const within = type.listedIn.read(args.parent);
          const reach = within === "everything" ? REACH_EVERYTHING : safe(within)?.reach;
          if (reach === undefined) return badId(name);
          return await withToken(ctx, { connection: args.connection, caller: args.caller, resourceType: name, all: [{ instance: EVERY_INSTANCE, permission: type.requires.list, reach }] }, `list of ${type.module}`,
            (systemCall) => implementation["list"]!({ parent: within === "everything" || within === null ? args.parent : type.listedIn.write(args.parent, within), ...systemCall }),
            (listed: ReadonlyArray<any>, reached) => ({
              answer: {
                status: "listed" as const,
                resources: listed.filter((resource) => {
                  const parsed = safe(type.id.parse(resource.id));
                  return parsed !== null && reachIncludes(reached, parsed.reach);
                }),
              },
              validator: listedOf(type.resource),
            }));
        },
      }),
      update: action({
        args: { ...common, id: v.string(), changes: type.changes },
        returns: v.union(ensured, missing),
        // A change that renames or moves the resource needs the permission and the reach for what it becomes, too.
        handler: (ctx, args: any) => onId(ctx, args, "update", type.requires.update, { changes: args.changes }, v.union(ensured, missing), (parsed) => {
          const after = type.idAfter(parsed, args.changes);
          return after === "unchanged" ? [] : [after];
        }),
      }),
      remove: action({
        args: { ...common, id: v.string() },
        returns: v.union(v.object({ status: v.literal("removed") }), missing, personNeeded, refused),
        handler: (ctx, args: any) => onId(ctx, args, "remove", type.requires.remove, {}, v.union(v.object({ status: v.literal("removed") }), missing, personNeeded)),
      }),
    };
  }

  return { connection: connectionFunctions, resourceType };
}
