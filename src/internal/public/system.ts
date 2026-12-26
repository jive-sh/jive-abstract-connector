import type { GenericActionCtx, GenericDataModel } from "convex/server";
import type { Infer } from "convex/values";
import type { Effect, Option } from "effect";
import type {
  caller,
  connection,
  grant,
  job,
  missing,
  OperationArgs,
  passkeyApproval,
  personNeeded,
  ProviderDefinition,
  refused,
  ResourceTypeRef,
  systemRequest,
  TypesOf,
} from "jive-abstract-resource-provider";

export type { TypesOf };

/** What a sign-in asks the outside system for, in its own terms. */
export type SystemRequest = Infer<typeof systemRequest>;

/** The outside system failed or refused. `message` says what, and never carries a credential. */
export interface SystemFailure {
  readonly _tag: "SystemFailure";
  readonly message: string;
  /**
   * Why, as one of the connector's own `refusals`. Exchanging and refreshing answer only those words and never
   * `message`: the component can't know the token a system just issued, so it can't look for it there.
   */
  readonly maybeCode: Option.Option<string>;
}

/** A credential as a system issues it; `blob` is only read by that connector's code. */
export interface SystemCredential {
  readonly blob: string;
  /** Milliseconds since the epoch; none for one that doesn't end. */
  readonly maybeExpiresAt: Option.Option<number>;
  readonly refreshable: boolean;
}

/**
 * What a connector's code may use of Convex: its own component's functions, and nothing of the app's. Those include the
 * ones that read and store the sealed credential, so a connector is trusted with it.
 */
export type SystemCtx = Pick<GenericActionCtx<GenericDataModel>, "runQuery" | "runMutation" | "runAction">;

/** What every call of a resource's code gets beside its own arguments. */
export interface SystemCall<Token> {
  readonly token: Token;
  readonly ctx: SystemCtx;
  /** The exact connection authorized for this call. Several connections can share a provider account. */
  readonly connection: Infer<typeof connection>;
  readonly caller: Infer<typeof caller>;
  /**
   * The lasting ids the holder's grants pin this name to, or none when one of them pins no id. Where there are some, the
   * code answers `missing`, or `refused` where there is no such answer, for a resource of that name whose own lasting
   * id is not among them, before it changes anything.
   */
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}

type Refused = Infer<typeof refused>;
type PersonNeeded = Infer<typeof personNeeded>;
/** `maybePasskeyId` is none while the organization still has to register a passkey for `rpId`. */
export type SystemPasskeyApproval = Omit<Infer<typeof passkeyApproval>, "passkeyId"> & { readonly maybePasskeyId: Option.Option<string> };
type Missing = Infer<typeof missing>;

export type SystemEnsured<Resource> =
  | { readonly status: "ready"; readonly resource: Resource }
  | { readonly status: "inProgress"; readonly retryAfterSeconds: number }
  | PersonNeeded
  | SystemPasskeyApproval
  | Refused;

/** What an operation answers: nothing where its definition returns `v.null()`. */
type OperationAnswer<Returns> = Returns extends NonNullable<Returns> ? Returns : void;

/**
 * A credential made for one job. `unavailable`: the job may hold it, but the system can't make it yet. An end is none only
 * for a credential the system itself says has none.
 */
export type SystemJobCredential =
  | { readonly status: "issued"; readonly variables: Readonly<Record<string, string>>; readonly maybeExpiresAt: Option.Option<number> }
  | { readonly status: "unavailable"; readonly reason: string }
  | Refused;

/**
 * One resource type on one system. Each call is already allowed by a grant and inside the connection's reach: the
 * component decides both before this code runs, so it has no check to forget and no way to hand the credential back.
 * Ids are the type's one spelling, with their parts as they were written, and a spec holds the parsed parts.
 *
 * Each is a property rather than a method, so a function that expects anything a call doesn't have, such as a field an
 * earlier version named otherwise, fails to compile.
 */
export type SystemResource<Type extends AnyResourceType, Token> = {
  readonly create: (input: SystemCall<Token> & { readonly spec: Infer<Type["spec"]> }) => Effect.Effect<SystemEnsured<Infer<Type["resource"]>>, SystemFailure>;
  readonly get: (
    input: SystemCall<Token> & OnId,
  ) => Effect.Effect<{ readonly status: "found"; readonly resource: Infer<Type["resource"]> } | Missing, SystemFailure>;
  readonly list: (
    input: SystemCall<Token> & { readonly parent: Infer<Type["parent"]> },
  ) => Effect.Effect<ReadonlyArray<Infer<Type["resource"]>>, SystemFailure>;
  readonly update: (
    input: SystemCall<Token> & OnId & { readonly changes: Infer<Type["changes"]> },
  ) => Effect.Effect<SystemEnsured<Infer<Type["resource"]>> | Missing, SystemFailure>;
  readonly remove: (input: SystemCall<Token> & OnId) => Effect.Effect<{ readonly status: "removed" } | Missing | PersonNeeded | Refused, SystemFailure>;
} & {
  [Operation in keyof Type["operations"]]: (
    input: SystemCall<Token> & OnId & OperationArgs<Type["operations"][Operation]>,
  ) => Effect.Effect<OperationAnswer<Infer<Type["operations"][Operation]["returns"]>>, SystemFailure>;
};

/** Any provider's resource type, whatever its validators. */
type AnyResourceType = ProviderDefinition["resourceTypes"][string];

/** The parsed id a call is on. */
interface OnId {
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
}

/**
 * Everything a connector is for one system: one account, one credential, whose `Token` only this code sees, and the
 * resource types of each provider it implements.
 */
export interface ConnectorSystem<Providers extends ReadonlyArray<ProviderDefinition>, Token> {
  /** The system's name, as a connection records it: "github". */
  readonly system: string;
  /**
   * Turns what connect code brought (an OAuth code, or a token the person's browser saw) into the credential the
   * component seals, and whose account it is. A one-time code is exchanged here, so a token first exists inside the
   * component.
   */
  exchange(input: { readonly blob: string; readonly requested: ReadonlyArray<ResourceTypeRef> }): Effect.Effect<
    {
      readonly credential: SystemCredential;
      readonly account: { readonly id: string; readonly name: string };
      /**
       * The resource types the issued credential covers, read from what the system says it granted (GitHub's `scope`
       * answer), never copied from `requested`: a person can approve less than was asked. The component refuses a sign-in
       * that covers less than `requested`.
       */
      readonly covers: ReadonlyArray<ResourceTypeRef>;
    },
    SystemFailure
  >;
  /**
   * What the system must be asked for so its credential covers `requested`, and a plain-language `warning` of what that
   * credential can do. Pure: it runs before any sign-in starts, for the connector's page and for the sign-in itself.
   */
  credentialFor(input: { readonly requested: ReadonlyArray<ResourceTypeRef> }): { readonly request: SystemRequest; readonly warning: string };
  /**
   * The resource types a connection stored before requested resources (by a 0.9.0 connector) covers: every type the
   * system's old fixed sign-in asked for. Such a connection serves exactly these.
   */
  readonly legacyResources: ReadonlyArray<ResourceTypeRef>;
  /** Ends the credential at the system, so a disconnected one is useless; never any other of the person's. */
  end(input: { readonly token: Token }): Effect.Effect<void, SystemFailure>;
  /** Renews a refreshable credential. Never called for one that isn't. The answer is stored before anyone uses it. */
  refresh(input: { readonly blob: string }): Effect.Effect<SystemCredential, SystemFailure>;
  /** The token the system's own calls use, out of the sealed credential's blob. */
  tokenOf(blob: string): Token;
  /** The reasons connecting and refreshing may be refused for, by code, in words that hold nothing of anyone's. */
  readonly refusals: Readonly<Record<string, string>>;
  /** Each secret text in the token: an answer that holds one is refused, whatever put it there. */
  secretsOf(token: Token): ReadonlyArray<string>;
  /**
   * The narrowest credential the system can make for one job and grant, as short-lived as it allows. The connection's own
   * token is never returned.
   */
  readonly issue: (
    input: SystemCall<Token> & { readonly grant: Infer<typeof grant>; readonly job: Infer<typeof job> },
  ) => Effect.Effect<SystemJobCredential, SystemFailure>;
  readonly resources: {
    readonly [Type in keyof TypesOf<Providers>]: TypesOf<Providers>[Type] extends AnyResourceType ? SystemResource<TypesOf<Providers>[Type], Token> : never;
  };
}
