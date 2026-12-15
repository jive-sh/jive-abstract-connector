import type { FunctionReference } from "convex/server";
import type { GenericValidator, Infer, ObjectType, PropertyValidators, VObject } from "convex/values";
import type { IdFormat, ParsedId } from "./ids";
import type { TypesOf } from "./system";
import type { caller, connected, connection, credentialRequest, ensuredOf, exportedConnection, getRefusal, grant, importedConnection, issued, job, listedOf, missing, offer, personNeeded, refused, resourceTypeRef, unavailable } from "./validators";

/**
 * A provider: one kind of outside system (a git host), with its resource types (an organization, a repository). A
 * provider abstract declares one with Convex validators, and it is the single source of what its connectors implement.
 */

/** A value the type's functions take or answer, as a Convex object validator. */
export type Shape = VObject<any, any, any, any>;

export interface ResourceTypeDefinition<Spec extends Shape = Shape, Resource extends Shape = Shape, Changes extends Shape = Shape, Parent extends Shape = Shape, Permission extends string = string, Operations extends Readonly<Record<string, OperationDefinition<Permission>>> = Readonly<Record<string, OperationDefinition<Permission>>>> {
  /** The component's module for the type, plural: "repositories". A module is a file, so it is a JavaScript identifier. */
  readonly module: string;
  /** What a person sees the type called, plural, on a connector's page: "Repositories". */
  readonly label: string;
  /** One line under the label saying what the type is: "Git repositories in the account's organizations". */
  readonly description: string;
  readonly spec: Spec;
  readonly resource: Resource;
  readonly changes: Changes;
  readonly parent: Parent;
  /** How an id is written, as a grant and every call name it: "acme/site" for a repository. */
  readonly id: IdFormat<any>;
  /**
   * What `create` is decided on: the id the resource will have, or the one it is made in where it has none before it
   * exists. `read` takes it from the spec's own fields, and `write` puts the parsed parts back, which is the spec the
   * system gets. The gate checks both against `id`, the format that id has.
   */
  readonly createdIn: {
    readonly id: IdFormat<any>;
    read(spec: Infer<Spec>): ParsedId | null;
    write(spec: Infer<Spec>, parsed: ParsedId<any>): Infer<Spec>;
  };
  /** The part of the reach a listing under a parent is in; "everything" for a listing of all the system shows. */
  readonly listedIn: {
    /** Null where a listing is of everything. */
    readonly id: IdFormat<any> | null;
    read(parent: Infer<Parent>): ParsedId | null | "everything";
    write(parent: Infer<Parent>, parsed: ParsedId<any>): Infer<Parent>;
  };
  /** The id the resource has once changed: `update` needs its permission and reach for that one too. */
  idAfter(parsed: ParsedId<any>, changes: Infer<Changes>): ParsedId | null | "unchanged";
  /** The permissions a grant may name. */
  readonly permissions: ReadonlyArray<Permission>;
  /** Which permission each function needs: the grant the component checks before any call to the system. */
  readonly requires: {
    readonly create: Permission;
    readonly get: Permission;
    readonly list: Permission;
    readonly update: Permission;
    readonly remove: Permission;
  };
  /** The type's own functions, beyond the five every type has. */
  readonly operations: Operations;
}

/** A function of a resource type that is none of `create`, `get`, `list`, `update` and `remove`. */
export interface OperationDefinition<Permission extends string = string> {
  /** The operation's arguments beside `id`, which every operation takes. */
  readonly args: PropertyValidators;
  readonly returns: GenericValidator;
  readonly requires: Permission;
  /** Treat `id` as the creation parent and require a grant naming that exact parent. Defaults to the resource id. */
  readonly authorizeAt?: "createdIn";
  /** The arguments that are ids, of this type or another: each needs its own permission, and the reach, as `id` does. */
  readonly idArguments?: ReadonlyArray<{ readonly argument: string; readonly resourceType: string; readonly permission: string }>;
}

export interface ProviderDefinition {
  /** The provider's name, e.g. "git-host", which a workflow names its resources by (`{ provider, type }`). */
  readonly kind: string;
  readonly resourceTypes: Readonly<Record<string, ResourceTypeDefinition<any, any, any, any, any, any>>>;
}

/** Declares a provider, keeping the exact validators so the contract types come out of them. */
export const defineProvider = <const Definition extends ProviderDefinition>(definition: Definition): Definition => definition;

/** Declares one of a provider's resource types, with its functions typed by its spec, parent and changes. */
export const defineResourceType = <Spec extends Shape, Resource extends Shape, Changes extends Shape, Parent extends Shape, const Permission extends string, const Operations extends Readonly<Record<string, OperationDefinition<Permission>>>, const Module extends string>(
  type: ResourceTypeDefinition<Spec, Resource, Changes, Parent, Permission, Operations> & { readonly module: Module },
): ResourceTypeDefinition<Spec, Resource, Changes, Parent, Permission, Operations> & { readonly module: Module } => type;

/** An operation's own arguments by name, as its handler gets them. */
export type OperationArgs<Operation extends OperationDefinition<any>> = ObjectType<Operation["args"]>;

type Args = Record<string, any>;
type Action<Name extends string | undefined, TArgs extends Args, Returns> = FunctionReference<"action", "internal", TArgs, Returns, Name>;
type Mutation<Name extends string | undefined, TArgs extends Args, Returns> = FunctionReference<"mutation", "internal", TArgs, Returns, Name>;
type Query<Name extends string | undefined, TArgs extends Args, Returns> = FunctionReference<"query", "internal", TArgs, Returns, Name>;
type Connection = Infer<typeof connection>;
/** One resource type of one provider, as a sign-in requests it and a connection enables it. */
export type ResourceTypeRef = Infer<typeof resourceTypeRef>;
type Caller = Infer<typeof caller>;

type WireArgs<T> = { -readonly [Field in keyof T]: T[Field] };

/** What every function of a resource type takes and answers. `caller` is who asks: its grant is checked first. */
export type ResourceTypeApi<Type extends ResourceTypeDefinition<any, any, any, any, any, any>, Name extends string | undefined> = {
  create: Action<Name, { connection: Connection; caller: Caller; spec: Infer<Type["spec"]> }, Infer<ReturnType<typeof ensuredOf<Type["resource"]>>>>;
  get: Action<Name, { connection: Connection; caller: Caller; id: string }, { status: "found"; resource: Infer<Type["resource"]> } | Infer<typeof missing> | Infer<typeof getRefusal>>;
  list: Action<Name, { connection: Connection; caller: Caller; parent: Infer<Type["parent"]> }, Infer<ReturnType<typeof listedOf<Type["resource"]>>> | Infer<typeof refused>>;
  update: Action<Name, { connection: Connection; caller: Caller; id: string; changes: Infer<Type["changes"]> }, Infer<ReturnType<typeof ensuredOf<Type["resource"]>>> | Infer<typeof missing>>;
  remove: Action<Name, { connection: Connection; caller: Caller; id: string }, { status: "removed" } | Infer<typeof missing> | Infer<typeof personNeeded> | Infer<typeof refused>>;
} & {
  [Operation in keyof Type["operations"]]: Action<Name, WireArgs<{ connection: Connection; caller: Caller; id: string } & OperationArgs<Type["operations"][Operation]>>, Infer<Type["operations"][Operation]["returns"]> | Infer<typeof refused>>;
};

/**
 * The connection module every connector has. The component keeps each connection sealed and every grant, and no
 * function answers with what it seals. A credential reaches a connection only through `connect` (from connect code by
 * way of the server), and leaves it only for the outside system the connector acts on.
 */
export type ConnectionApi<Name extends string | undefined> = {
  /** Exchanges a sign-in that asked the system for `requested`, and refuses one whose credential doesn't cover it. */
  connect: Action<Name, { organization: string; reach: Array<string>; blob: string; requested: Array<ResourceTypeRef> }, Infer<typeof connected> | Infer<typeof refused>>;
  /** What the system is asked for to cover `requested`, and what the credential it issues can do, before any sign-in. */
  request: Query<Name, { requested: Array<ResourceTypeRef>; replacing?: { connection: Connection; organization: string } }, Infer<typeof credentialRequest> | Infer<typeof refused>>;
  /** Every resource type a sign-in may request, with the words a connector's page shows for it. */
  offers: Query<Name, {}, Array<Infer<typeof offer>>>;
  status: Query<Name, { connection: Connection; organization: string }, { status: "connected"; account: { id: string; name: string }; expiresAt: number | null } | Infer<typeof missing>>;
  disconnect: Action<Name, { connection: Connection; organization: string; forgetUnreadable?: boolean }, { status: "disconnected"; notEnded?: string } | Infer<typeof refused> | Infer<typeof missing>>;
  ofOrganization: Query<Name, { organization: string }, { status: "connected"; connection: Connection } | Infer<typeof missing> | Infer<typeof refused>>;
  /** `resources`: the resource types the connection's sign-in requested, which are the only ones its functions serve. */
  forOrganization: Query<Name, { organization: string }, Array<{ connection: Connection; account: { id: string; name: string }; expiresAt: number | null; resources: Array<ResourceTypeRef> }>>;
  types: Query<Name, {}, Array<{ provider: string; type: string; permissions: Array<string> }>>;
  /** A connection as it is sealed, for `importSealed` into another connector component of the same server. */
  exportSealed: Query<Name, { connection: Connection; organization: string }, Infer<typeof exportedConnection> | null>;
  /** Stores a connection another connector component sealed, re-sealed for this one; the credential stays in component code. */
  importSealed: Action<Name, Infer<typeof importedConnection>, Infer<typeof connected> | Infer<typeof refused>>;
  /** Replaces every grant of one holder. */
  allow: Mutation<Name, { connection: Connection; organization: string; holder: string; grants: Array<Infer<typeof grant>> }, null>;
  /** Makes a credential for one job and one grant, or refuses; the token itself never leaves. */
  issue: Action<Name, { connection: Connection; caller: Caller; grant: Infer<typeof grant>; job: Infer<typeof job> }, Infer<typeof issued> | Infer<typeof unavailable> | Infer<typeof refused>>;
};

type AnyResourceType = ProviderDefinition["resourceTypes"][string];
type ResourceModules<Types, Name extends string | undefined> = {
  [Type in keyof Types as Types[Type] extends AnyResourceType ? Types[Type]["module"] : never]:
    Types[Type] extends AnyResourceType ? ResourceTypeApi<Types[Type], Name> : never;
};

/** A provider's contract: what the build checks a connector's generated `ComponentApi` against. */
export type ProviderComponentApi<Provider extends ProviderDefinition, Name extends string | undefined = string | undefined> =
  { connection: ConnectionApi<Name> } & ResourceModules<Provider["resourceTypes"], Name>;

/** The generated component API must implement the contract of each provider the connector declares. */
export type ConnectorComponentApi<Providers extends ReadonlyArray<ProviderDefinition>, Name extends string | undefined = string | undefined> =
  { connection: ConnectionApi<Name> } & ResourceModules<TypesOf<Providers>, Name>;

/** The resource type of that name, or null. */
export const resourceTypeNamed = (provider: ProviderDefinition, name: string): ResourceTypeDefinition<any, any, any, any, any, any> | null => provider.resourceTypes[name] ?? null;
