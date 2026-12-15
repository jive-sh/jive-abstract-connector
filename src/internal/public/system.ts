import type { GenericActionCtx } from "convex/server";
import type { Infer } from "convex/values";
import type { Effect } from "effect";
import type { OperationArgs, OperationDefinition, ProviderDefinition, ResourceTypeDefinition, ResourceTypeRef } from "./provider";
import type { caller, connection, grant, job, missing, passkeyApproval, personNeeded, refused, systemRequest } from "./validators";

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
  readonly code?: string;
}

/** A credential as a system issues it; `blob` is only read by that connector's code. */
export interface SystemCredential {
  readonly blob: string;
  readonly expiresAt: number | null;
  readonly refreshable: boolean;
}

/**
 * What a connector's code may use of Convex: its own component's functions, and nothing of the app's. Those include the
 * ones that read and store the sealed credential, so a connector is trusted with it.
 */
export type SystemCtx = Pick<GenericActionCtx<any>, "runQuery" | "runMutation" | "runAction">;

/** What every call of a resource's code gets beside its own arguments. */
export interface SystemCall<Token> {
  readonly token: Token;
  readonly ctx: SystemCtx;
  /** The exact connection authorized for this call. Several connections can share a provider account. */
  readonly connection: Infer<typeof connection>;
  readonly caller: Infer<typeof caller>;
  /**
   * The lasting ids the holder's grants pin this name to, or null when one of them pins none. Where it isn't null, the
   * code answers `missing`, or `refused` where there is no such answer, for a resource of that name whose own lasting
   * id is none of these, before it changes anything.
   */
  readonly immutableIds: ReadonlyArray<string> | null;
  /** Proposal. Recheck two exact grants on this call's own resource without disclosing a credential. */
  readonly currentPins?: (input: { permission: string; immutableId: string; accountId: string }) => Promise<boolean>;
}

type Refused = Infer<typeof refused>;
type PersonNeeded = Infer<typeof personNeeded>;
type PasskeyApproval = Infer<typeof passkeyApproval>;
type Missing = Infer<typeof missing>;

export type SystemEnsured<Resource> =
  | { readonly status: "ready"; readonly resource: Resource }
  | { readonly status: "inProgress"; readonly retryAfterSeconds: number }
  | PersonNeeded
  | PasskeyApproval
  | Refused;

/**
 * One resource type on one system. Each call is already allowed by a grant and inside the connection's reach: the
 * component decides both before this code runs, so it has no check to forget and no way to hand the credential back.
 * Ids are the type's one spelling, with their parts as they were written, and a spec holds the parsed parts.
 */
export type SystemResource<Type extends ResourceTypeDefinition<any, any, any, any, any, any>, Token> = {
  create(input: SystemCall<Token> & { readonly spec: Infer<Type["spec"]> }): Effect.Effect<SystemEnsured<Infer<Type["resource"]>>, SystemFailure>;
  get(input: SystemCall<Token> & OnId): Effect.Effect<{ readonly status: "found"; readonly resource: Infer<Type["resource"]> } | Missing, SystemFailure>;
  list(input: SystemCall<Token> & { readonly parent: Infer<Type["parent"]> }): Effect.Effect<ReadonlyArray<Infer<Type["resource"]>>, SystemFailure>;
  update(input: SystemCall<Token> & OnId & { readonly changes: Infer<Type["changes"]> }): Effect.Effect<SystemEnsured<Infer<Type["resource"]>> | Missing, SystemFailure>;
  remove(input: SystemCall<Token> & OnId): Effect.Effect<{ readonly status: "removed" } | Missing | PersonNeeded | Refused, SystemFailure>;
} & {
  [Operation in keyof Type["operations"]]: (
    input: SystemCall<Token> & OnId & OperationArgs<Type["operations"][Operation]>,
  ) => Effect.Effect<Infer<Type["operations"][Operation] extends OperationDefinition<any> ? Type["operations"][Operation]["returns"] : never>, SystemFailure>;
};

/** The parsed id a call is on. */
interface OnId {
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
}

type UnionToIntersection<U> = (U extends unknown ? (value: U) => void : never) extends (value: infer I) => void ? I : never;

/** Every resource type of several providers, by name. Names are unique across them: `defineConnector` refuses a duplicate. */
export type TypesOf<Providers extends ReadonlyArray<ProviderDefinition>> = UnionToIntersection<Providers[number]["resourceTypes"]>;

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
  exchange(input: { readonly blob: string; readonly requested: ReadonlyArray<ResourceTypeRef> }): Effect.Effect<{
    readonly credential: SystemCredential;
    readonly account: { readonly id: string; readonly name: string };
    /**
     * The resource types the issued credential covers, read from what the system says it granted (GitHub's `scope`
     * answer), never copied from `requested`: a person can approve less than was asked. The component refuses a sign-in
     * that covers less than `requested`.
     */
    readonly covers: ReadonlyArray<ResourceTypeRef>;
  }, SystemFailure>;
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
   * The narrowest credential the system can make for one job and grant, as short-lived as it allows. `unavailable`:
   * the job may hold it, but the system can't make it yet. The connection's own token is never returned.
   */
  issue(input: SystemCall<Token> & { readonly grant: Infer<typeof grant>; readonly job: Infer<typeof job> }): Effect.Effect<
    | { readonly status: "issued"; readonly variables: Readonly<Record<string, string>>; readonly expiresAt: number | null }
    | { readonly status: "unavailable"; readonly reason: string }
    | Refused,
    SystemFailure
  >;
  readonly resources: { readonly [Type in keyof TypesOf<Providers>]: TypesOf<Providers>[Type] extends ResourceTypeDefinition<any, any, any, any, any, any> ? SystemResource<TypesOf<Providers>[Type], Token> : never };
}
