import { actionGeneric, defineSchema, internalMutationGeneric, internalQueryGeneric, makeFunctionReference, mutationGeneric, queryGeneric, type ActionBuilder, type DataModelFromSchemaDefinition, type GenericActionCtx, type GenericMutationCtx, type GenericQueryCtx, type MutationBuilder, type QueryBuilder, type RegisteredAction } from "convex/server";
import { v, type GenericValidator, type Infer } from "convex/values";
import { Effect } from "effect";
import { answered, conforms, inDeclaredWords, inItsWords, isRefused, refusedBecause, runSystem, type Refused } from "./answers";
import { isSafeId, type IdFormat, type ParsedId } from "./ids";
import type { OperationDefinition, ProviderDefinition, ResourceTypeDefinition, ResourceTypeRef } from "./provider";
import { open, seal, type SealingFailure } from "./sealing";
import { connectionTables } from "./tables";
import type { ConnectorSystem, SystemCall, SystemCredential, SystemCtx, SystemFailure, TypesOf } from "./system";
import { caller, connected, connection, credentialRequest, disconnected, ensuredOf, exportedConnection, getRefusal, grant, importedConnection, issued, job, listedOf, missing, offer, personNeeded, refused, resourceTypeRef, unavailable } from "./validators";

/**
 * A connector's Convex functions. The component keeps every connection sealed under `CONNECTION_KEY` and every grant.
 * The gate checks the caller's organization, the connection's reach, the caller's grant and the enabled resource type
 * before opening the credential and running the system's code. Ids are parsed or refused, and the system gets the
 * parsed ones (ids.ts). Nothing here returns, logs or throws a credential (answers.ts).
 *
 * The connector's files, each function exported under its own name because the functions call one another by it:
 * ```ts
 * // src/component/schema.ts
 * export default defineSchema({ ...connectionTables });
 * // src/component/connection.ts
 * export const request: typeof connector.connection.request = connector.connection.request;
 * export const offers = connector.connection.offers;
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
type ConnectionCtx = Pick<SystemCtx, "runQuery" | "runMutation">;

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
  shared: v.optional(v.literal(true)),
});
const connectionUse = v.object({ organization: v.string(), reach: v.array(v.string()) });
const storedTarget = v.object({ resourceType: v.string(), id: v.string() });
type ConnectionUse = Infer<typeof connectionUse>;
const replacement = v.object({ organization: v.string(), connection, accountId: v.string() });
type Replacement = Infer<typeof replacement>;
type Sealed = Infer<typeof sealedConnection>;

const authorizedResult = v.union(
  v.object({ status: v.literal("allowed"), connection: sealedConnection, reach: v.array(v.string()), immutableIds: v.union(v.array(v.string()), v.null()) }),
  getRefusal,
);
const accessDenied = (reason: string): Infer<typeof getRefusal> => ({ status: "refused", reason, code: "accessDenied" });

/** A part of a connection's reach: an organization's name, or "*" for all of it. */
const REACH_EVERYTHING = "*";
/** A grant on every resource of a type in the connection's reach. */
const EVERY_INSTANCE = "*";

const NO_CONNECTION = "the connection doesn't exist";
const NOTHING_REQUESTED = "a sign-in requests at least one resource type";
const ACCOUNT_ADMISSION_CLOSED = "additional accounts are unavailable until activated for this organization";

const SEALING_REASONS: Readonly<Record<SealingFailure, string>> = {
  keyUnusable: "CONNECTION_KEY isn't a usable key on this component",
  keyVersionDiffers: "the credential is sealed under another version of CONNECTION_KEY",
  unreadable: "the sealed credential can't be opened with CONNECTION_KEY",
};

/** The names every type's functions and calls already use, which an operation may not redefine. */
const TYPE_FUNCTIONS = ["create", "get", "list", "update", "remove"];
const CALL_ARGUMENTS = ["id", "parts", "connection", "caller", "token", "ctx", "immutableIds", "currentPins", "spec", "changes", "parent"];

/** A function reference to a function of the connector's own `connection.ts`, by name. */
const ownFunction = <Type extends "query" | "mutation" | "action">(name: string) => makeFunctionReference<Type>(`connection:${name}`);

const reachIncludes = (reach: ReadonlyArray<string>, part: string): boolean => reach.includes(REACH_EVERYTHING) || reach.includes(part.toLowerCase());

/** The reach as stored, or null when it isn't one: "*" alone, or names. */
const parsedReach = (reach: ReadonlyArray<string>): Array<string> | null => {
  const parts = reach.map((part) => part.toLowerCase());
  if (parts.length === 0 || parts.some((part) => part === "" || part !== part.trim())) return null;
  return parts.includes(REACH_EVERYTHING) && parts.length > 1 ? null : parts;
};

const sameParts = (a: ParsedId, b: ParsedId): boolean => {
  const names = Object.keys(a.parts);
  return names.length === Object.keys(b.parts).length && names.every((name) => a.parts[name] === b.parts[name]);
};

/** A type's own parse, checked again: for what no id may hold, and that its parts make the id and the reach it claims. */
const safe = (format: IdFormat<any> | null, parsed: ParsedId | null): ParsedId | null => {
  if (parsed === null || format === null || !isSafeId(parsed)) return null;
  const again = format.ofParts(parsed.parts);
  return again !== null && again.id === parsed.id && again.reach === parsed.reach && sameParts(again, parsed) ? parsed : null;
};

/** Whether what a type wrote back reads as the very id that was checked. */
const samePlace = (checked: ParsedId, read: ParsedId | null | "everything"): boolean =>
  read !== null && read !== "everything" && read.id === checked.id && read.reach === checked.reach && sameParts(read, checked);

/** An operation's argument holds one id's text, so it is a string or an optional one. */
const isTextArgument = (validator: unknown): boolean => typeof validator === "object" && validator !== null && "kind" in validator && validator.kind === "string";

const badId = (typeName: string): Refused => refusedBecause(`that is no ${typeName} id`);

const sealedFields = (found: Sealed): Sealed => ({
  organization: found.organization, sealed: found.sealed, keyVersion: found.keyVersion, expiresAt: found.expiresAt, refreshable: found.refreshable,
  ...(found.shared === true ? { shared: true as const } : {}),
});

/** A resource type's own operations, by name. */
type OperationsOf<Type> = Type extends { readonly operations: infer Operations } ? Operations : never;

/** What one call needs allowed: the permission on an id (or on every one) in a part of the reach. */
interface Asked {
  readonly resourceType: string;
  readonly instance: string;
  /** Whether the instance is a resource's id or the id of the place one is created in. */
  readonly names: "resource" | "createdIn" | "every";
  readonly namedOnly?: boolean;
  readonly permission: string;
  readonly reach: string;
}

/** The connector of one system, for each of its providers. */
export function defineConnector<const Providers extends ReadonlyArray<ProviderDefinition>, Token>(input: {
  readonly providers: Providers;
  readonly system: ConnectorSystem<Providers, Token>;
  /** Keeps each organization at its incumbent connection until the installing app activates additional accounts. */
  readonly requireAccountActivation?: () => boolean;
}) {
  const { providers, system } = input;
  const types = new Map<string, AnyType>();
  for (const provider of providers) {
    for (const [name, type] of Object.entries(provider.resourceTypes)) {
      if (types.has(name)) throw new Error(`two providers of one connector have the resource type "${name}"`);
      for (const [operationName, operation] of Object.entries<OperationDefinition>(type.operations)) {
        if (TYPE_FUNCTIONS.includes(operationName)) throw new Error(`the operation "${operationName}" of "${name}" has the name of a function every type has`);
        for (const argument of Object.keys(operation.args)) {
          if (argument === "spec" && operation.authorizeAt === "createdIn") continue;
          if (CALL_ARGUMENTS.includes(argument)) throw new Error(`the operation "${operationName}" of "${name}" has an argument named "${argument}", which every call has`);
        }
      }
      types.set(name, type);
    }
  }
  for (const [name, type] of types) {
    for (const [operationName, operation] of Object.entries<OperationDefinition>(type.operations)) {
      const idArguments = new Set<string>();
      for (const { argument, resourceType: argumentType, permission } of operation.idArguments ?? []) {
        if (idArguments.has(argument)) throw new Error(`the operation "${operationName}" declares the id argument "${argument}" more than once`);
        idArguments.add(argument);
        if (!Object.hasOwn(operation.args, argument) || !isTextArgument(operation.args[argument])) throw new Error(`the operation "${operationName}" of "${name}" has no text argument "${argument}"`);
        if (types.get(argumentType)?.permissions.includes(permission) !== true) throw new Error(`the argument "${argument}" of "${operationName}" is of no resource type with the permission "${permission}"`);
      }
    }
  }
  /** Each resource type a sign-in may request, in the providers' order: the single list every other list here follows. */
  const offers: ReadonlyArray<Infer<typeof offer>> = providers.flatMap((provider) => Object.entries(provider.resourceTypes).map(([resourceType, type]) => ({
    provider: provider.kind, resourceType, label: type.label, description: type.description, permissions: [...type.permissions],
  })));
  const offerOf = (asked: ResourceTypeRef): Infer<typeof offer> | undefined =>
    offers.find((one) => one.provider === asked.provider && one.resourceType === asked.resourceType);
  /** The provider each resource type belongs to; names are unique across providers. */
  const providerOf = new Map(offers.map((one) => [one.resourceType, one.provider]));

  /** The requested types, in offers order: refused when empty, when one isn't offered, or when one is asked twice. */
  const requestedOf = (requested: ReadonlyArray<ResourceTypeRef>): Array<ResourceTypeRef> | Refused => {
    if (requested.length === 0) return refusedBecause(NOTHING_REQUESTED);
    const unknown = requested.find((asked) => offerOf(asked) === undefined);
    if (unknown !== undefined) return refusedBecause(`${system.system} offers no resource type "${unknown.resourceType}" of "${unknown.provider}"`);
    const chosen = offers.filter((one) => requested.some((asked) => asked.provider === one.provider && asked.resourceType === one.resourceType));
    if (chosen.length !== requested.length) return refusedBecause("a resource type is requested more than once");
    return chosen.map(({ provider, resourceType }) => ({ provider, resourceType }));
  };

  const legacyResources = requestedOf(system.legacyResources);
  if (isRefused(legacyResources)) throw new Error(`the system's legacyResources aren't resource types its connector offers: ${legacyResources.reason}`);

  /** The resource types a stored connection serves. */
  const enabledOf = (found: { readonly resources?: ReadonlyArray<ResourceTypeRef> }): ReadonlyArray<ResourceTypeRef> => found.resources ?? legacyResources;

  const enables = (found: DataModel["connections"]["document"], resourceType: string) =>
    enabledOf(found).some((one) => one.provider === providerOf.get(resourceType) && one.resourceType === resourceType);

  /** What the system is asked for to cover `requested`, checked: the system's code is a connector's, so its answer is checked before use. */
  const request = (requested: ReadonlyArray<ResourceTypeRef>): Infer<typeof credentialRequest> | Refused => {
    const chosen = requestedOf(requested);
    if (isRefused(chosen)) return chosen;
    try {
      const { request: asked, warning } = system.credentialFor({ requested: chosen });
      const answer = { status: "ready" as const, request: asked, warning };
      return conforms(credentialRequest, answer) ? answer : refusedBecause(`${system.system} gave no request for those resource types`);
    } catch {
      return refusedBecause(`${system.system} gave no request for those resource types`);
    }
  };

  /** A type whose two formats are one has one kind of id, so a grant on it covers creating it. */
  const createdNames = (type: AnyType): "resource" | "createdIn" => type.createdIn.id === type.id ? "resource" : "createdIn";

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

  /** Ends a sign-in at the system; a refusal when it couldn't. */
  const end = async (opened: Opened): Promise<Refused | null> => {
    const ended = await runSystem("ending the sign-in", inItsWords("ending the sign-in", opened.secrets), () => system.end({ token: opened.token }));
    return ended.ok ? null : ended.refusal;
  };

  const isCredential = (value: unknown): value is SystemCredential =>
    typeof value === "object" && value !== null && "blob" in value && typeof value.blob === "string"
    && "expiresAt" in value && (value.expiresAt === null || (typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt))) && "refreshable" in value && typeof value.refreshable === "boolean";

  /** A usable blob can still have invalid metadata. End it before refusing to store the credential. */
  const endMalformedCredential = async (value: unknown): Promise<void> => {
    if (typeof value !== "object" || value === null || !("blob" in value) || typeof value.blob !== "string") return;
    const opened = openedBlob(value.blob);
    if (!isRefused(opened)) await end(opened);
  };

  /** Renews a credential whose turn this call has, and stores it before anyone uses it. Null once stored. */
  async function refresh(ctx: ConnectionCtx, id: Connection, stored: Sealed): Promise<Refused | null> {
    const failed = await refreshOrFail(ctx, id, stored);
    // Nothing else will move the connection on, so the next call may try at once.
    if (failed !== null) await ctx.runMutation(ownFunction<"mutation">("releaseRefresh"), { connection: id, sealed: stored.sealed }).catch(() => null);
    return failed;
  }

  async function refreshOrFail(ctx: ConnectionCtx, id: Connection, stored: Sealed): Promise<Refused | null> {
    const previous = await openedOf(stored);
    if (isRefused(previous)) return previous;
    const ran = await runSystem("refreshing the sign-in", inDeclaredWords("refreshing the sign-in", system.refusals), () => system.refresh({ blob: previous.blob }));
    if (!ran.ok) return ran.refusal;
    const renewed = ran.value;
    if (!isCredential(renewed)) {
      await endMalformedCredential(renewed);
      return refusedBecause("refreshing the sign-in gave no credential");
    }
    const abandon = async (reason: string): Promise<Refused> => {
      const opened = openedBlob(renewed.blob);
      if (!isRefused(opened)) await end(opened);
      return refusedBecause(reason);
    };
    const sealed = await sealedFor(stored.organization, renewed.blob);
    if (typeof sealed === "string") return await abandon(SEALING_REASONS[sealed]);
    const kept = await ctx.runMutation(ownFunction<"mutation">("reseal"), {
      connection: id, was: stored.sealed, sealed: sealed.sealed, keyVersion: sealed.keyVersion, expiresAt: renewed.expiresAt, refreshable: renewed.refreshable,
    }).catch(() => "unstored" as const);
    if (kept === "unstored") return await abandon("the refreshed credential couldn't be stored");
    return kept === "kept" ? null : await abandon("the connection was replaced or ended while its credential was refreshed");
  }

  type Allowed = Extract<Infer<typeof authorizedResult>, { status: "allowed" }>;
  type GrantRequest = { readonly connection: Connection; readonly caller: Caller; readonly all: ReadonlyArray<Asked>; readonly reportAccessDenied?: boolean };

  const authorizationOf = ({ asked, one }: { asked: GrantRequest; one: Asked }) => ({
    connection: asked.connection, caller: asked.caller, grant: { resourceType: one.resourceType, instance: one.instance, permission: one.permission },
    names: one.names, reach: one.reach, namedOnly: one.namedOnly === true,
  });

  async function authorizedForCall(ctx: ConnectionCtx, asked: GrantRequest): Promise<Infer<typeof authorizedResult>> {
    let allowed: Allowed | null = null;
    for (const one of asked.all) {
      const answer: Infer<typeof authorizedResult> = await ctx.runQuery(ownFunction<"query">("authorized"), authorizationOf({ asked, one }));
      if (answer.status === "refused") return answer;
      // The first is the call's own id; the rest are what else it touches. All must have been read off one credential.
      if (allowed !== null && allowed.connection.sealed !== answer.connection.sealed) return refusedBecause("the connection was replaced during the call");
      // The system compares a pin with the resource the call is on, so a pin on anything else would be met by name alone.
      if (allowed !== null && answer.immutableIds !== null) return refusedBecause(`${asked.caller.holder}'s grant on "${one.instance}" pins one resource, which this call can't compare`);
      allowed ??= answer;
    }
    return allowed ?? refusedBecause("nothing was asked for");
  }

  /** Repeat the same ownership or grant checks after every wait and refresh before opening the credential. */
  async function openCurrent<A extends { readonly connection: Sealed }>({ ctx, connection, read }: {
    readonly ctx: ConnectionCtx;
    readonly connection: Connection;
    readonly read: () => Promise<A | Infer<typeof getRefusal>>;
  }): Promise<{ readonly opened: Opened; readonly allowed: A } | Infer<typeof getRefusal>> {
    let refreshedOnce = false;
    for (let waits = 0; ; waits += 1) {
      const allowed = await read();
      if (isRefused(allowed)) return allowed;
      const { expiresAt, refreshable, sealed } = allowed.connection;
      if (refreshedOnce || !refreshable || expiresAt === null || expiresAt - Date.now() >= REFRESH_BEFORE_MS) {
        const opened = await openedOf(allowed.connection);
        return isRefused(opened) ? opened : { opened, allowed };
      }
      const claim = await ctx.runMutation(ownFunction<"mutation">("beginRefresh"), { connection, sealed, now: Date.now() });
      if (claim === "mine") {
        const failed = await refresh(ctx, connection, allowed.connection);
        if (failed !== null) return failed;
        refreshedOnce = true;
      } else {
        if (waits >= REFRESH_WAITS) return refusedBecause("another call is refreshing the connection's credential");
        await new Promise((resolve) => setTimeout(resolve, REFRESH_WAIT_MS));
      }
    }
  }

  /**
   * For connector-owned cleanup of a recorded resource after its grant ends. The provider must verify the stored
   * resource identity and ownership before use. Never register this method as a component function.
   */
  async function withStoredConnection(
    ctx: ConnectionCtx,
    { connection, organization, resourceType, id }: { readonly connection: Connection; readonly organization: string } & Infer<typeof storedTarget>,
    run: (input: { readonly token: Token }) => Effect.Effect<null, SystemFailure>,
  ): Promise<null | Refused> {
    const current = await openCurrent({
      ctx, connection,
      read: async () => {
        const stored: Sealed | null = await ctx.runQuery(ownFunction<"query">("sealedOf"), { connection, organization, target: { resourceType, id } });
        return stored === null ? refusedBecause(NO_CONNECTION) : { connection: stored };
      },
    });
    if (isRefused(current)) return current;
    const doing = "maintaining a stored resource";
    const ran = await runSystem(doing, inDeclaredWords(doing, system.refusals), () => run({ token: current.opened.token }));
    if (!ran.ok) return ran.refusal;
    return ran.value === null ? null : refusedBecause(`${doing} gave an unexpected answer`);
  }

  /** Checks every grant and reach of `asked`, then gives the opened token to `run`; what it refuses never reached the system. */
  async function withToken<A>(
    ctx: ActionCtx,
    asked: GrantRequest,
    doing: string,
    run: (call: SystemCall<Token>) => Effect.Effect<A, SystemFailure>,
    finish: (answer: A, reach: ReadonlyArray<string>) => { readonly answer: unknown; readonly validator: GenericValidator },
  ): Promise<any> {
    const current = await openCurrent({ ctx, connection: asked.connection, read: () => authorizedForCall(ctx, asked) });
    // Only get declares a coded refusal.
    if (isRefused(current)) return asked.reportAccessDenied ? current : refusedBecause(current.reason);
    const { allowed, opened: { token, secrets } } = current;
    const currentPins: NonNullable<SystemCall<Token>["currentPins"]> = async (pins) => {
      const [one] = asked.all;
      if (!one || one.names !== "resource" || !pins.immutableId || !pins.accountId ||
          !allowed.immutableIds?.includes(pins.immutableId)) return false;
      const live: Infer<typeof authorizedResult> = await ctx.runQuery(ownFunction<"query">("authorized"), {
        ...authorizationOf({ asked, one }), pins,
      });
      return live.status === "allowed" && live.connection.sealed === allowed.connection.sealed &&
        live.connection.keyVersion === allowed.connection.keyVersion &&
        (live.connection.expiresAt === null || live.connection.expiresAt > Date.now());
    };
    const ran = await runSystem(doing, inItsWords(doing, secrets), () => run({
      token, ctx, connection: asked.connection, caller: asked.caller, immutableIds: allowed.immutableIds, currentPins,
    }));
    if (!ran.ok) return ran.refusal;
    try {
      // A refusal the system answers with is built anew, so nothing else it put there goes with it.
      if (isRefused(ran.value)) return answered(doing, refused, secrets, refusedBecause(ran.value.reason));
      const finished = finish(ran.value, allowed.reach);
      return answered(doing, finished.validator, secrets, finished.answer);
    } catch {
      return refusedBecause(`${doing} gave an answer that can't be returned`);
    }
  }

  const useOfConnection = (ctx: Pick<GenericQueryCtx<DataModel>, "db">, organization: string, connectionId: DataModel["connections"]["document"]["_id"]) =>
    ctx.db.query("connectionUses").withIndex("by_organization_system_and_connection", (q) =>
      q.eq("organization", organization).eq("system", system.system).eq("connection", connectionId)).unique();

  async function connectionsOf(ctx: Pick<GenericQueryCtx<DataModel>, "db">, organization: string) {
    const [direct, uses] = await Promise.all([
      ctx.db.query("connections").withIndex("by_organization_and_system", (q) =>
        q.eq("organization", organization).eq("system", system.system)).collect(),
      ctx.db.query("connectionUses").withIndex("by_organization_and_system", (q) =>
        q.eq("organization", organization).eq("system", system.system)).collect(),
    ]);
    const shared = await Promise.all(uses.map(({ connection }) => ctx.db.get(connection)));
    return [
      ...direct.filter((found) => found.shared !== true),
      ...shared.filter((found): found is NonNullable<typeof found> => found?.shared === true && found.system === system.system),
    ];
  }

  async function reachOf(ctx: Pick<GenericQueryCtx<DataModel>, "db">, found: DataModel["connections"]["document"], organization: string) {
    if (found.shared !== true) return found.organization === organization ? found.reach : null;
    return (await useOfConnection(ctx, organization, found._id))?.reach ?? null;
  }

  const admissionOf = (ctx: Pick<GenericQueryCtx<DataModel>, "db">, organization: string) =>
    ctx.db.query("accountAdmission").withIndex("by_organization_and_system", (q) =>
      q.eq("organization", organization).eq("system", system.system)).unique();

  async function rememberIncumbent(ctx: GenericMutationCtx<DataModel>, organization: string, incumbent: DataModel["connections"]["document"]["_id"]) {
    if (await admissionOf(ctx, organization) === null) {
      await ctx.db.insert("accountAdmission", { organization, system: system.system, incumbent, active: false });
    }
  }

  async function mayAttach(ctx: GenericMutationCtx<DataModel>, organization: string, current: DataModel["connections"]["document"] | null) {
    const admission = await admissionOf(ctx, organization);
    if (admission?.active === true) return true;
    const attached = await connectionsOf(ctx, organization);
    if (current !== null && attached.some(({ _id }) => _id === current._id)) return true;
    return attached.length === 0 && (admission === null || (current !== null && admission.incumbent === current._id));
  }

  async function removeGrants(ctx: GenericMutationCtx<DataModel>, id: DataModel["connections"]["document"]["_id"], organization?: string) {
    const grants = await ctx.db.query("grants").withIndex("by_connection_and_holder", (q) => q.eq("connection", id)).collect();
    for (const grant of grants) if (organization === undefined || grant.organization === organization) await ctx.db.delete(grant._id);
  }

  async function connect(ctx: ActionCtx, args: {
    organization: string; reach: string[]; blob: string; requested: ReadonlyArray<ResourceTypeRef>; uses?: ConnectionUse[];
    replacing?: Replacement;
  }) {
    const requested = requestedOf(args.requested);
    if (isRefused(requested)) return requested;
    // The key is tried first: a credential issued and then not sealed would stay valid with nothing holding it.
    const tried = await sealedFor(args.organization, "");
    if (typeof tried === "string") return refusedBecause(SEALING_REASONS[tried]);
    const ran = await runSystem("connecting", inDeclaredWords("connecting", system.refusals), () => system.exchange({ blob: args.blob, requested }));
    if (!ran.ok) return ran.refusal;
    const exchanged = ran.value;
    if (typeof exchanged !== "object" || exchanged === null) return refusedBecause("connecting gave no credential");
    if (!isCredential(exchanged.credential)) {
      await endMalformedCredential(exchanged.credential);
      return refusedBecause("connecting gave no credential");
    }
    const issuedNow = openedBlob(exchanged.credential.blob);
    if (isRefused(issuedNow)) return issuedNow;
    const abandon = async (reason: string): Promise<Refused> => {
      const ended = await end(issuedNow);
      return refusedBecause(ended !== null ? `${reason}; the credential ${system.system} issued couldn't be ended: ${ended.reason}` : reason);
    };
    const account = answered("connecting", connected.fields.account, [args.blob, ...issuedNow.secrets], exchanged.account);
    if (isRefused(account)) return await abandon(account.reason);
    const covers = answered("connecting", v.array(resourceTypeRef), [args.blob, ...issuedNow.secrets], exchanged.covers);
    if (isRefused(covers)) return await abandon(covers.reason);
    const uncovered = requested.filter((asked) => !covers.some((one) => one.provider === asked.provider && one.resourceType === asked.resourceType));
    if (uncovered.length > 0) {
      return await abandon(`the credential ${system.system} issued doesn't cover ${uncovered.map((asked) => offerOf(asked)!.label).join(", ")}`);
    }
    return await keep(ctx, {
      organization: args.organization, reach: args.reach, uses: args.uses, account, resources: requested, opened: issuedNow,
      ...(args.replacing === undefined ? {} : { replacing: args.replacing }),
      expiresAt: exchanged.credential.expiresAt, refreshable: exchanged.credential.refreshable, abandon,
    });
  }

  /**
   * Seals and stores an opened credential, then ends the one it replaced. `abandon` is what a failure does with the
   * credential: a sign-in ends the one the system just issued, and an import leaves it to the connector it came from.
   */
  async function keep(ctx: ActionCtx, args: {
    readonly organization: string; readonly reach: ReadonlyArray<string>; readonly uses: ReadonlyArray<ConnectionUse> | undefined;
    readonly replacing?: Replacement;
    readonly account: { readonly id: string; readonly name: string }; readonly resources: ReadonlyArray<ResourceTypeRef>; readonly opened: Opened;
    readonly expiresAt: number | null; readonly refreshable: boolean; readonly abandon: (reason: string) => Promise<Refused>;
  }) {
    const { abandon, opened } = args;
    const sealed = await sealedFor(args.organization, opened.blob);
    if (typeof sealed === "string") return await abandon(SEALING_REASONS[sealed]);
    const stored = await ctx.runMutation(ownFunction<"mutation">("store"), {
      organization: args.organization, system: system.system, account: args.account, reach: [...args.reach], resources: [...args.resources],
      ...(args.uses === undefined ? {} : { uses: [...args.uses] }),
      ...(args.replacing === undefined ? {} : { replacing: args.replacing }),
      sealed: sealed.sealed, keyVersion: sealed.keyVersion, expiresAt: args.expiresAt, refreshable: args.refreshable,
    }).catch(() => null);
    if (stored === null) return await abandon("the connection couldn't be stored");
    if (isRefused(stored)) return await abandon(stored.reason);
    const answer = { status: "connected" as const, connection: stored.connection, account: args.account };
    if (stored.replaced === null) return answer;
    const previous = await openedOf(stored.replaced);
    if (isRefused(previous)) return { ...answer, previousNotEnded: previous.reason };
    // The same token stored again is the one now in use.
    if (JSON.stringify(previous.token) === JSON.stringify(opened.token)) return answer;
    const ended = await end(previous);
    return ended !== null ? { ...answer, previousNotEnded: ended.reason } : answer;
  }

  /** Reads a list of organizations a shared sign-in serves, or refuses it. */
  const usesOf = (asked: ReadonlyArray<ConnectionUse>): Array<ConnectionUse> | Refused => {
    const uses: ConnectionUse[] = [];
    const seen = new Set<string>();
    for (const use of asked) {
      const reach = parsedReach(use.reach);
      if (!use.organization || seen.has(use.organization) || reach === null || reach.includes(REACH_EVERYTHING)) {
        return refusedBecause("the sign-in needs distinct organizations with a named reach");
      }
      seen.add(use.organization);
      uses.push({ organization: use.organization, reach });
    }
    return uses.length === 0 ? refusedBecause("the sign-in needs an owner and at least one organization") : uses;
  };

  /** The `connection.ts` module every connector has. */
  const connectionFunctions = {
    /** Exchanges and seals the sign-in for one organization. */
    connect: action({
      args: { organization: v.string(), reach: v.array(v.string()), blob: v.string(), requested: v.array(resourceTypeRef) },
      returns: v.union(connected, refused),
      handler: async (ctx, args) => {
        const reach = parsedReach(args.reach);
        if (reach === null) return refusedBecause("the connection's reach is empty or isn't a list of names");
        return await connect(ctx, { ...args, reach });
      },
    }),
    /** Opt-in device flows pin the attachment without changing the common connection.connect contract. */
    reconnect: action({
      args: { organization: v.string(), reach: v.array(v.string()), blob: v.string(), requested: v.array(resourceTypeRef), replacing: replacement },
      returns: v.union(connected, refused),
      handler: async (ctx, args) => {
        const reach = parsedReach(args.reach);
        if (reach === null) return refusedBecause("the connection's reach is empty or isn't a list of names");
        return await connect(ctx, { ...args, reach });
      },
    }),
    /** One sign-in for an account, serving only the organizations and reach the installing app authorizes. */
    connectShared: action({
      args: { owner: v.string(), uses: v.array(connectionUse), blob: v.string(), requested: v.array(resourceTypeRef), replacing: v.optional(replacement) },
      returns: v.union(connected, refused),
      handler: async (ctx, args) => {
        const uses = usesOf(args.uses);
        if (isRefused(uses)) return uses;
        if (!args.owner) return refusedBecause("the sign-in needs an owner and at least one organization");
        return await connect(ctx, {
          organization: `account:${args.owner}`, reach: [], blob: args.blob, requested: args.requested, uses,
          ...(args.replacing === undefined ? {} : { replacing: args.replacing }),
        });
      },
    }),
    /**
     * What a new sign-in for `requested` asks the system for, and its warning. With `replacing`, the connection a new
     * sign-in of the same account replaces, the warning also names each resource type that connection enables and
     * `requested` leaves out, which stops working once the new credential is stored.
     */
    request: query({
      args: { requested: v.array(resourceTypeRef), replacing: v.optional(v.object({ connection, organization: v.string() })) },
      returns: v.union(credentialRequest, refused),
      handler: async (ctx, { requested, replacing }) => {
        const asked = request(requested);
        if (isRefused(asked) || replacing === undefined) return asked;
        const id = ctx.db.normalizeId("connections", replacing.connection);
        const found = id === null ? null : await ctx.db.get(id);
        if (found === null || await reachOf(ctx, found, replacing.organization) === null) return refusedBecause(NO_CONNECTION);

        const enabled = enabledOf(found);
        const dropped = offers
          .filter(({ provider, resourceType }) =>
            enabled.some((one) => one.provider === provider && one.resourceType === resourceType) &&
            !requested.some((one) => one.provider === provider && one.resourceType === resourceType))
          .map(({ label }) => label);
        if (dropped.length === 0) return asked;

        const labels = new Intl.ListFormat("en", { type: "conjunction" }).format(dropped);
        return { ...asked, warning: `${asked.warning} If you replace this sign-in, you’ll lose access to ${labels}.` };
      },
    }),
    offers: query({
      args: {},
      returns: v.array(offer),
      handler: async () => offers.map((one) => ({ ...one, permissions: [...one.permissions] })),
    }),
    store: internalMutation({
      args: {
        organization: v.string(), system: v.string(), account: v.object({ id: v.string(), name: v.string() }), reach: v.array(v.string()),
        sealed: v.string(), keyVersion: v.number(), expiresAt: v.union(v.number(), v.null()), refreshable: v.boolean(),
        uses: v.optional(v.array(connectionUse)), resources: v.array(resourceTypeRef), replacing: v.optional(replacement),
      },
      returns: v.union(v.object({ connection, replaced: v.union(sealedConnection, v.null()) }), refused),
      handler: async (ctx, args) => {
        const { organization, account, uses, replacing, ...held } = args;
        if (args.system !== system.system) return refusedBecause("the connection belongs to another system");
        const shared = uses !== undefined;
        const existing = await ctx.db.query("connections").withIndex("by_owner_system_and_account", (q) =>
          q.eq("organization", organization).eq("system", args.system).eq("account.id", account.id)).unique();
        if (existing !== null && (existing.shared === true) !== shared) throw new Error("a different sign-in uses that name");
        const requiresActivation = input.requireAccountActivation?.() === true;
        const organizations = uses?.map((use) => use.organization) ?? [organization];
        // The exchange may have outlived the attachment. Never turn a replacement into a new connection.
        if (replacing !== undefined && (!replacing.accountId.trim() || account.id !== replacing.accountId ||
            existing === null || existing._id !== replacing.connection || !organizations.includes(replacing.organization) ||
            await reachOf(ctx, existing, replacing.organization) === null)) {
          return refusedBecause("The selected connector account did not match.");
        }
        if (requiresActivation) {
          for (const served of organizations) {
            if (!await mayAttach(ctx, served, existing)) return refusedBecause(ACCOUNT_ADMISSION_CLOSED);
          }
        }
        const stored = { ...held, account, refreshLockedUntil: 0, connectedAt: Date.now() };
        const id = existing?._id ?? await ctx.db.insert("connections", { ...stored, organization, ...(shared ? { shared: true as const } : {}) });
        if (existing !== null) await ctx.db.patch(id, stored);
        if (requiresActivation) {
          for (const served of organizations) await rememberIncumbent(ctx, served, id);
        }
        if (uses !== undefined) {
          const previous = await ctx.db.query("connectionUses").withIndex("by_connection", (q) => q.eq("connection", id)).collect();
          for (const old of previous) {
            if (uses.some((use) => use.organization === old.organization)) continue;
            if (requiresActivation) await rememberIncumbent(ctx, old.organization, id);
            await ctx.db.delete(old._id);
            await removeGrants(ctx, id, old.organization);
          }
          for (const use of uses) {
            const old = previous.find((one) => one.organization === use.organization);
            if (old === undefined) await ctx.db.insert("connectionUses", { ...use, connection: id, system: system.system });
            else await ctx.db.patch(old._id, { reach: use.reach });
          }
        }
        return { connection: id, replaced: existing === null ? null : sealedFields(existing) };
      },
    }),
    /** The installing app opens admission after reconciling its legacy resource pins. */
    activateAdditionalAccounts: mutation({
      args: { organization: v.string() },
      returns: v.null(),
      handler: async (ctx, { organization }) => {
        const admission = await admissionOf(ctx, organization);
        if (admission === null) {
          await ctx.db.insert("accountAdmission", { organization, system: system.system, active: true });
        } else if (!admission.active) {
          await ctx.db.patch(admission._id, { active: true });
        }
        return null;
      },
    }),
    additionalAccountsActive: query({
      args: { organization: v.string() },
      returns: v.boolean(),
      handler: async (ctx, { organization }) => (await admissionOf(ctx, organization))?.active === true,
    }),
    status: query({
      args: { connection, organization: v.string() },
      returns: v.union(v.object({ status: v.literal("connected"), account: v.object({ id: v.string(), name: v.string() }), expiresAt: v.union(v.number(), v.null()) }), missing),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        const found = id === null ? null : await ctx.db.get(id);
        return found === null || await reachOf(ctx, found, args.organization) === null ? { status: "missing" as const } : { status: "connected" as const, account: found.account, expiresAt: found.expiresAt };
      },
    }),
    /** Only callers that can identify one connection may continue without an explicit connection id. */
    ofOrganization: query({
      args: { organization: v.string() },
      returns: v.union(v.object({ status: v.literal("connected"), connection }), missing, refused),
      handler: async (ctx, { organization }) => {
        const found = await connectionsOf(ctx, organization);
        if (found.length > 1) return refusedBecause("more than one connection is available; select a connection");
        const only = found[0];
        return only === undefined ? { status: "missing" as const } : { status: "connected" as const, connection: only._id };
      },
    }),
    /** Accounts the organization may use, without opening the credential or collecting grants. */
    forOrganization: query({
      args: { organization: v.string() },
      returns: v.array(v.object({ connection, account: v.object({ id: v.string(), name: v.string() }), expiresAt: v.union(v.number(), v.null()), resources: v.array(resourceTypeRef) })),
      handler: async (ctx, { organization }) => (await connectionsOf(ctx, organization)).map((found) => ({
        connection: found._id, account: found.account, expiresAt: found.expiresAt, resources: [...enabledOf(found)],
      })),
    }),
    /** The resource types the connector has, with their provider: what a binding may name. */
    types: query({
      args: {},
      returns: v.array(v.object({ provider: v.string(), type: v.string(), permissions: v.array(v.string()) })),
      handler: async () => offers.map(({ provider, resourceType, permissions }) => ({ provider, type: resourceType, permissions: [...permissions] })),
    }),
    /** Ends the credential at the system, then forgets it and every grant on it. Failing to end it keeps the connection, to be tried again. */
    disconnect: action({
      // `forgetUnreadable`: its owner's word to forget one whose credential can't be opened, told it may still be valid.
      args: { connection, organization: v.string(), forgetUnreadable: v.optional(v.boolean()) },
      returns: v.union(disconnected, missing, refused),
      handler: async (ctx, args) => {
        for (let tries = 0; tries < DISCONNECT_TRIES; tries += 1) {
          const read = await ctx.runQuery(ownFunction<"query">("sealedOf"), { connection: args.connection, organization: args.organization });
          if (read === null) return { status: "missing" as const };
          if (read.shared === true) {
            const detached = await ctx.runMutation(ownFunction<"mutation">("forget"), { connection: args.connection, was: read.sealed, organization: args.organization });
            if (detached === "replaced") continue;
            return { status: "disconnected" as const };
          }
          const opened = await openedOf(read);
          if (isRefused(opened)) {
            if (args.forgetUnreadable !== true) return opened;
            if (await ctx.runMutation(ownFunction<"mutation">("forget"), { connection: args.connection, was: read.sealed }) === "replaced") continue;
            return { status: "disconnected" as const, notEnded: opened.reason };
          }
          const ended = await end(opened);
          if (ended !== null) return ended;
          // Another sign-in stored meanwhile is still valid, so it is ended before it is forgotten.
          if (await ctx.runMutation(ownFunction<"mutation">("forget"), { connection: args.connection, was: read.sealed }) === "forgotten") return { status: "disconnected" as const };
        }
        return refusedBecause("the connection kept being replaced while it was ended");
      },
    }),
    forget: internalMutation({
      args: { connection, was: v.string(), organization: v.optional(v.string()) },
      returns: v.union(v.literal("forgotten"), v.literal("replaced")),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        const found = id === null ? null : await ctx.db.get(id);
        if (id === null || found === null) return "forgotten" as const;
        if (found.sealed !== args.was) return "replaced" as const;
        if (found.shared === true) {
          if (args.organization === undefined) return "replaced" as const;
          const use = await useOfConnection(ctx, args.organization, id);
          if (use?.connection === id) {
            if (input.requireAccountActivation?.() === true) await rememberIncumbent(ctx, args.organization, id);
            await ctx.db.delete(use._id);
            await removeGrants(ctx, id, args.organization);
          }
          return "forgotten" as const;
        }
        if (input.requireAccountActivation?.() === true) await rememberIncumbent(ctx, found.organization, id);
        await removeGrants(ctx, id);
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
        if (id === null || found === null || await reachOf(ctx, found, args.organization) === null) throw new Error(NO_CONNECTION);
        const canonical = args.grants.map((asked): Grant & { readonly names: Asked["names"] } => {
          const type = types.get(asked.resourceType);
          if (type === undefined || !type.permissions.includes(asked.permission)) throw new Error(`${system.system} has no permission "${asked.permission}" on "${asked.resourceType}"`);
          if (asked.instance === EVERY_INSTANCE) {
            if (asked.immutableId !== undefined) throw new Error("a grant on every resource names no one of them");
            return { ...asked, names: "every" };
          }
          const resource = safe(type.id, type.id.parse(asked.instance));
          const place = type.createdIn.id === type.id ? null : safe(type.createdIn.id, type.createdIn.id.parse(asked.instance));
          if (resource !== null && place !== null) throw new Error(`"${asked.instance}" could be a ${asked.resourceType} or the place one is created in`);
          if (resource !== null) return { ...asked, instance: resource.id, names: "resource" };
          if (place === null) throw new Error(`a grant names something that is no ${asked.resourceType} id`);
          if (asked.immutableId !== undefined) throw new Error("a grant to create names no resource to pin");
          return { ...asked, instance: place.id, names: "createdIn" };
        });
        const organization = found.shared === true ? args.organization : undefined;
        for (const held of await ctx.db.query("grants").withIndex("by_connection_and_holder", (q) => q.eq("connection", id).eq("holder", args.holder)).collect()) {
          if (held.organization === organization) await ctx.db.delete(held._id);
        }
        for (const one of canonical) await ctx.db.insert("grants", { connection: id, holder: args.holder, ...one, ...(organization === undefined ? {} : { organization }) });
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
        const parsed = safe(type.id, type.id.parse(args.grant.instance));
        if (parsed === null) return badId(args.grant.resourceType);
        const { resourceType, permission } = args.grant;
        return await withToken(ctx, { connection: args.connection, caller: args.caller, all: [{ resourceType, instance: parsed.id, names: "resource", permission, reach: parsed.reach }] }, "making the credential",
          (call) => system.issue({ ...call, grant: { resourceType, permission, instance: parsed.id }, job: args.job }),
          (answer) => ({ answer, validator: v.union(issued, unavailable) }));
      },
    }),
    /** What the functions here call on one another. Internal: no installing app can reach them, or the sealed value. */
    authorized: internalQuery({
      args: {
        connection, caller, grant, names: v.union(v.literal("resource"), v.literal("createdIn"), v.literal("every")), reach: v.string(),
        namedOnly: v.optional(v.boolean()),
        pins: v.optional(v.object({ permission: v.string(), immutableId: v.string(), accountId: v.string() })),
      },
      returns: authorizedResult,
      handler: async (ctx, { connection: connectionId, caller: { holder, organization }, grant: asked, names, reach, namedOnly = false, pins }) => {
        const id = ctx.db.normalizeId("connections", connectionId);
        const found = id === null ? null : await ctx.db.get(id);
        // The same words for another organization's connection as for none, so it says nothing about theirs.
        if (id === null || found === null) return refusedBecause(NO_CONNECTION);
        const permittedReach = await reachOf(ctx, found, organization);
        if (permittedReach === null) return refusedBecause(NO_CONNECTION);
        if (!reachIncludes(permittedReach, reach)) return accessDenied(`the connection doesn't reach "${reach}"`);
        const held = await ctx.db.query("grants").withIndex("by_connection_and_holder", (q) => q.eq("connection", id).eq("holder", holder)).collect();
        const matching = (permission: string) => held.filter((one) =>
          one.organization === (found.shared === true ? organization : undefined)
          && one.resourceType === asked.resourceType && one.permission === permission
          && (one.names === "every" ? !namedOnly : one.names === names && one.instance === asked.instance));
        const granted = matching(asked.permission);
        if (pins) {
          const exact = (grants: typeof granted) => grants.length === 1 && grants[0]?.names === "resource" &&
            grants[0].immutableId === pins.immutableId;
          if (names !== "resource" || !pins.immutableId || found.account.id !== pins.accountId ||
              !exact(granted) || !exact(matching(pins.permission))) return accessDenied("The pinned grants are unavailable.");
        }
        if (granted.length === 0) return accessDenied(`${holder} has no grant of "${asked.permission}" on the ${asked.resourceType} "${asked.instance}"`);
        if (!enables(found, asked.resourceType)) {
          const provider = providerOf.get(asked.resourceType);
          return refusedBecause(`${offerOf({ provider: provider ?? "", resourceType: asked.resourceType })?.label ?? asked.resourceType} isn't enabled on this connection`);
        }
        // A grant that pins the system's own id holds for that resource only; one that doesn't holds for whatever has the name.
        const unpinned = granted.some((one) => one.immutableId === undefined);
        return { status: "allowed" as const, connection: sealedFields(found), reach: permittedReach, immutableIds: unpinned ? null : granted.flatMap((one) => one.immutableId ?? []) };
      },
    }),
    sealedOf: internalQuery({
      // Disconnect needs only ownership. Cleanup also needs current consent for the recorded resource.
      args: { connection, organization: v.string(), target: v.optional(storedTarget) },
      returns: v.union(sealedConnection, v.null()),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        const found = id === null ? null : await ctx.db.get(id);
        if (found === null) return null;
        const reach = await reachOf(ctx, found, args.organization);
        if (reach === null) return null;
        if (args.target !== undefined) {
          const { resourceType, id: targetId } = args.target;
          const type = types.get(resourceType);
          if (type === undefined || !enables(found, resourceType)) return null;
          const parsed = safe(type.id, type.id.parse(targetId));
          if (parsed === null || parsed.id !== targetId || !reachIncludes(reach, parsed.reach)) return null;
        }
        return sealedFields(found);
      },
    }),
    /**
     * A connection as it is sealed, for the installing app to import into another connector component of the same
     * server (`importSealed`). The value stays sealed under CONNECTION_KEY and bound to this system: no plaintext leaves.
     */
    exportSealed: query({
      args: { connection, organization: v.string() },
      returns: v.union(exportedConnection, v.null()),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        const found = id === null ? null : await ctx.db.get(id);
        if (id === null || found === null || await reachOf(ctx, found, args.organization) === null) return null;
        const uses = found.shared === true
          ? (await ctx.db.query("connectionUses").withIndex("by_connection", (q) => q.eq("connection", id)).collect()).map(({ organization, reach }) => ({ organization, reach }))
          : undefined;
        return {
          organization: found.organization, system: found.system, sealed: found.sealed, keyVersion: found.keyVersion,
          expiresAt: found.expiresAt, refreshable: found.refreshable, account: found.account, reach: found.reach,
          ...(uses === undefined ? {} : { uses }), resources: [...enabledOf(found)],
        };
      },
    }),
    /**
     * Stores a connection `fromSystem`'s component sealed under the same CONNECTION_KEY, re-sealed bound to this system,
     * serving `resources`. The credential is opened only here. A failure leaves it valid, since the other component
     * still holds it; storing it over this account's earlier connection ends that one, as a sign-in does.
     */
    importSealed: action({
      args: importedConnection.fields,
      returns: v.union(connected, refused),
      handler: async (ctx, args) => {
        const resources = requestedOf(args.resources);
        if (isRefused(resources)) return resources;
        const uses = args.uses === undefined ? undefined : usesOf(args.uses);
        if (uses !== undefined && isRefused(uses)) return uses;
        const reach = uses === undefined ? parsedReach(args.reach) : [];
        if (reach === null) return refusedBecause("the connection's reach is empty or isn't a list of names");
        const opened = await open(process.env["CONNECTION_KEY"], { sealed: args.sealed, keyVersion: args.keyVersion }, JSON.stringify([args.organization, args.fromSystem]));
        if (typeof opened === "string") return refusedBecause(SEALING_REASONS[opened]);
        const credential = openedBlob(opened.plaintext);
        if (isRefused(credential)) return credential;
        const account = answered("importing", connected.fields.account, credential.secrets, args.account);
        if (isRefused(account)) return account;
        if (args.expiresAt !== null && !Number.isFinite(args.expiresAt)) return refusedBecause("the credential's expiry isn't a time");
        return await keep(ctx, {
          organization: args.organization, reach, uses, account, resources, opened: credential,
          expiresAt: args.expiresAt, refreshable: args.refreshable, abandon: async (reason) => refusedBecause(reason),
        });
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
    /** Gives up a turn to refresh that came to nothing, if the credential is still the one it was for. */
    releaseRefresh: internalMutation({
      args: { connection, sealed: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        const id = ctx.db.normalizeId("connections", args.connection);
        const found = id === null ? null : await ctx.db.get(id);
        if (id !== null && found !== null && found.sealed === args.sealed) await ctx.db.patch(id, { refreshLockedUntil: 0 });
        return null;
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

  /**
   * Proposed in-component provider hook, never a registered action. A resource grant cannot authorize an
   * account change. For a sign-in hook the installing organization must recheck consent for this exact account.
   */
  async function useProviderConnection<Answer extends GenericValidator>(hook: {
    readonly ctx: SystemCtx;
    readonly connection: Connection;
    readonly caller: Caller;
    readonly resourceType: keyof TypesOf<Providers> & string;
    readonly access:
      | { readonly kind: "resource"; readonly id: string; readonly immutableId: string; readonly permission: string }
      | { readonly kind: "onConnect"; readonly authorized: (accountId: string) => Promise<boolean> };
    readonly returns: Answer;
    readonly run: (input: {
      readonly token: Token; readonly accountId: string; readonly current: Effect.Effect<boolean>;
    }) => Effect.Effect<Infer<Answer>, SystemFailure>;
  }): Promise<Infer<Answer> | Refused | { status: "authorizationRequired" }> {
    const { ctx, connection, caller, resourceType, access } = hook;
    const denied = { status: "authorizationRequired" as const };
    const doing = "using the connected account";
    const read = (): Promise<Infer<typeof exportedConnection> | null> =>
      ctx.runQuery(ownFunction<"query">("exportSealed"), { connection, organization: caller.organization });
    try {
      const original = await read();
      const type = types.get(resourceType);
      if (original === null || original.system !== system.system || !type || !original.account.id || !caller.holder || !caller.organization) return denied;
      const accountId = original.account.id;
      const current = (live: Sealed) => live.sealed === original.sealed && live.organization === original.organization &&
        live.keyVersion === original.keyVersion && (live.expiresAt === null || live.expiresAt > Date.now());
      const authorized = async (): Promise<boolean> => {
        if (access.kind === "resource") {
          const parsed = safe(type.id, type.id.parse(access.id));
          if (parsed === null || !access.immutableId || !type.permissions.includes(access.permission)) return false;
          const allowed: Infer<typeof authorizedResult> = await ctx.runQuery(ownFunction<"query">("authorized"), {
            connection, caller, names: "resource", reach: parsed.reach,
            grant: { resourceType, permission: access.permission, instance: parsed.id },
          });
          return allowed.status === "allowed" && current(allowed.connection) &&
            (allowed.immutableIds === null || allowed.immutableIds.includes(access.immutableId));
        }
        const live = await read();
        return live !== null && live.system === system.system && current(live) && live.account.id === accountId &&
          live.resources.some((one) => one.provider === providerOf.get(resourceType) && one.resourceType === resourceType) &&
          await access.authorized(accountId);
      };
      if (!await authorized()) return denied;
      const opened = await openedOf(original);
      if (isRefused(opened)) return opened;
      const ran = await runSystem(doing, () => "The connected account could not be verified.", () =>
        hook.run({ token: opened.token, accountId, current: Effect.promise(authorized) }));
      if (!ran.ok) return ran.refusal;
      if (!await authorized()) return denied;
      return answered(doing, hook.returns, opened.secrets, ran.value);
    } catch {
      return refusedBecause("The connected account could not be verified.");
    }
  }

  /** A resource type's module: the five functions every type has, and its own operations. */
  function resourceType<const Type extends keyof TypesOf<Providers> & string>(name: Type) {
    const type: AnyType = types.get(name)!;
    const implementation: Record<string, (input: any) => Effect.Effect<any, SystemFailure>> = { ...system.resources[name] };
    const common = { connection, caller };
    const foundResult = v.object({ status: v.literal("found"), resource: type.resource });
    const ensured = ensuredOf(type.resource);

    const onResource = (resourceType: string, permission: string, parsed: ParsedId): Asked => ({ resourceType, permission, instance: parsed.id, names: "resource", reach: parsed.reach });
    /** The system's function of that name on one id, behind every check of `all`. */
    const call = (ctx: ActionCtx, args: { readonly connection: Connection; readonly caller: Caller }, functionName: string, all: ReadonlyArray<Asked>, own: object, validator: GenericValidator) =>
      withToken(ctx, { connection: args.connection, caller: args.caller, all, reportAccessDenied: functionName === "get" }, `${functionName} on the ${name}`,
        (systemCall) => implementation[functionName]!({ ...own, ...systemCall }),
        (answer) => ({ answer, validator }));

    const onId = async (
      ctx: ActionCtx, args: any, functionName: string,
      { requires, authorizeAt }: Pick<OperationDefinition, "requires" | "authorizeAt">,
      own: object, validator: GenericValidator,
      alsoOn: (parsed: ParsedId) => ReadonlyArray<Asked | null> = () => [],
    ) => {
      const atParent = authorizeAt === "createdIn";
      const format = atParent ? type.createdIn.id : type.id;
      const parsed = safe(format, format.parse(args.id));
      if (parsed === null) return badId(name);
      const also = alsoOn(parsed);
      if (also.some((one) => one === null)) return badId(name);
      const primary = onResource(name, requires, parsed);
      const all = [atParent ? { ...primary, names: createdNames(type), namedOnly: true } : primary, ...also.flatMap((one) => one ?? [])];
      return await call(ctx, args, functionName, all, { ...own, id: parsed.id, parts: parsed.parts }, validator);
    };

    const operations = Object.fromEntries(
      Object.entries<OperationDefinition<any>>(type.operations).map(([operationName, operation]) => [operationName, action({
        args: { ...common, id: v.string(), ...operation.args },
        returns: v.union(operation.returns, refused),
        handler: (ctx, args: any) => {
          const { connection: _connection, caller: _caller, id: _id, ...own } = args;
          const otherIds: Array<Asked> = [];
          for (const { argument, resourceType: argumentType, permission } of operation.idArguments ?? []) {
            if (args[argument] === undefined) continue;
            const format = types.get(argumentType)!.id;
            const parsed = safe(format, format.parse(args[argument]));
            if (parsed === null) return Promise.resolve(badId(argumentType));
            own[argument] = parsed.id;
            otherIds.push(onResource(argumentType, permission, parsed));
          }
          return onId(ctx, args, operationName, operation, own, operation.returns, () => otherIds);
        },
      })]),
    ) as { [Operation in keyof OperationsOf<TypesOf<Providers>[Type]>]: RegisteredAction<"public", any, Promise<any>> };

    return {
      ...operations,
      create: action({
        args: { ...common, spec: type.spec },
        returns: ensured,
        handler: async (ctx, args: any) => {
          const parsed = safe(type.createdIn.id, type.createdIn.read(args.spec));
          if (parsed === null) return badId(name);
          const spec = type.createdIn.write(args.spec, parsed);
          if (!samePlace(parsed, type.createdIn.read(spec))) return badId(name);
          return await call(ctx, args, "create", [{ ...onResource(name, type.requires.create, parsed), names: createdNames(type) }], { spec }, ensured);
        },
      }),
      get: action({
        args: { ...common, id: v.string() },
        returns: v.union(foundResult, missing, getRefusal),
        handler: (ctx, args: any) => onId(ctx, args, "get", { requires: type.requires.get }, {}, v.union(foundResult, missing)),
      }),
      list: action({
        args: { ...common, parent: type.parent },
        returns: v.union(listedOf(type.resource), refused),
        // A listing shows resources no grant names one by one, so it needs the type's grant on every one of them. What the
        // system lists outside the connection's reach is dropped: a sign-in sees more of its account than that.
        handler: async (ctx, args: any) => {
          const within = type.listedIn.read(args.parent);
          const place = within === "everything" ? null : safe(type.listedIn.id, within);
          if (within !== "everything" && place === null) return badId(name);
          const parent = place === null ? args.parent : type.listedIn.write(args.parent, place);
          if (place !== null && !samePlace(place, type.listedIn.read(parent))) return badId(name);
          const reach = place === null ? REACH_EVERYTHING : place.reach;
          return await withToken(ctx, { connection: args.connection, caller: args.caller, all: [{ resourceType: name, instance: EVERY_INSTANCE, names: "every", permission: type.requires.list, reach }] }, `list of ${type.module}`,
            (systemCall) => implementation["list"]!({ parent, ...systemCall }),
            (listed: ReadonlyArray<any>, reached) => ({
              answer: {
                status: "listed" as const,
                resources: listed.filter((resource) => {
                  const parsed = safe(type.id, type.id.parse(resource.id));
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
        handler: (ctx, args: any) => onId(ctx, args, "update", { requires: type.requires.update }, { changes: args.changes }, v.union(ensured, missing), (parsed) => {
          const after = type.idAfter(parsed, args.changes);
          if (after === "unchanged") return [];
          const renamed = safe(type.id, after);
          return [renamed === null ? null : onResource(name, type.requires.update, renamed)];
        }),
      }),
      remove: action({
        args: { ...common, id: v.string() },
        returns: v.union(v.object({ status: v.literal("removed") }), missing, personNeeded, refused),
        handler: (ctx, args: any) => onId(ctx, args, "remove", { requires: type.requires.remove }, {}, v.union(v.object({ status: v.literal("removed") }), missing, personNeeded)),
      }),
    };
  }

  return {
    /** The providers the connector implements: what the build checks the component's functions against. */
    providers,
    offers,
    /** What the system is asked for to cover `requested`, as `connection.request` answers it; for a connector's own sign-in code. */
    request,
    withStoredConnection,
    connection: connectionFunctions,
    useProviderConnection,
    resourceType,
  };
}
