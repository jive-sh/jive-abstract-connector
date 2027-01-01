import type { DataModelFromSchemaDefinition, GenericActionCtx, GenericDataModel, GenericMutationCtx, GenericQueryCtx, SchemaDefinition } from "convex/server";
import type { Infer } from "convex/values";
import { Schema, type Effect, type Option } from "effect";
import type {
  connection,
  job,
  missing,
  OperationArgs,
  OperationDefinition,
  passkeyApproval,
  personNeeded,
  ProviderDefinition,
  refused,
  ResourceEvent,
  ResourceTypeRef,
  SetupArgs,
  SetupDefinition,
  systemRequest,
  TypesOf,
} from "jive-abstract-resource-provider";
import type { SetupStepFlowOutcome } from "./account";
import type { connectionTables } from "./tables";

export type { TypesOf };

/** The base Convex DataModel every connector component has from spreading `connectionTables`. */
export type ConnectorDataModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof connectionTables, true>>;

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

/**
 * The system said it no longer accepts this sign-in, so nothing works until a person signs in again. Only that answer is
 * this failure, as each connector reads it from its own system. A timeout, a rate limit, an outage, a missing permission
 * or an answer the connector can't read is a `SystemFailure`. The account reads as expired until a new sign-in or a
 * renewal, unless the credential was already replaced.
 */
export interface SignInExpired {
  readonly _tag: "SignInExpired";
}

export const signInExpired: SignInExpired = { _tag: "SignInExpired" };

/** Why a call made with a connection's credential failed. */
export type SystemError = SystemFailure | SignInExpired;

/** A credential as a system issues it; `blob` is only read by that connector's code. */
export interface SystemCredential {
  readonly blob: string;
  /** Milliseconds since the epoch; none for one that doesn't end. */
  readonly maybeExpiresAt: Option.Option<number>;
  readonly refreshable: boolean;
}

/**
 * What a connector's code may use of Convex in actions: its own component's functions, and nothing of the app's. Those
 * include the ones that read and store the sealed credential, so a connector is trusted with it.
 */
export type SystemCtx = Pick<GenericActionCtx<GenericDataModel>, "runQuery" | "runMutation" | "runAction">;

/** What an `execution: "mutation"` operation receives of Convex: ACID database reads/writes, scheduler, and storage (no `fetch`). */
export type SystemMutationCtx<DataModel extends GenericDataModel = ConnectorDataModel> = GenericMutationCtx<DataModel>;

/** What an `execution: "query"` operation receives of Convex: deterministic read-only database and storage access (eligible for reactive subscriptions). */
export type SystemQueryCtx<DataModel extends GenericDataModel = ConnectorDataModel> = GenericQueryCtx<DataModel>;

/** What every call of an org-local (`auth: "none"`) action handler gets beside its own arguments (no external token). */
export interface SystemLocalCall {
  readonly ctx: SystemCtx;
  /** The exact connection serving this call. */
  readonly connection: Infer<typeof connection>;
  /** The organization that owns or uses `connection`. */
  readonly organization: string;
  /** The connection's permitted reach (lowercased owner names, or `["*"]` for all). */
  readonly reach: ReadonlyArray<string>;
}

/** What every call of an `execution: "mutation"` operation gets beside its own arguments. */
export interface SystemMutationCall<DataModel extends GenericDataModel = ConnectorDataModel> {
  readonly ctx: SystemMutationCtx<DataModel>;
  readonly connection: Infer<typeof connection>;
  readonly organization: string;
  readonly reach: ReadonlyArray<string>;
}

/** What every call of an `execution: "query"` operation gets beside its own arguments. */
export interface SystemQueryCall<DataModel extends GenericDataModel = ConnectorDataModel> {
  readonly ctx: SystemQueryCtx<DataModel>;
  readonly connection: Infer<typeof connection>;
  readonly organization: string;
  readonly reach: ReadonlyArray<string>;
}

/** What every call of an external-auth action handler gets beside its own arguments. */
export interface SystemCall<Token> extends SystemLocalCall {
  readonly token: Token;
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

/** What a `setup` action answers: nothing where its definition returns `v.null()`, and `SystemPasskeyApproval` where it may ask for passkey approval. */
type SetupAnswer<Returns> = Returns extends NonNullable<Returns> ? (Returns extends Infer<typeof passkeyApproval> ? SystemPasskeyApproval : Returns) : void;

type SetupOf<Type extends AnyResourceType> = Type["setup"] extends Option.Option<infer Setup extends SetupDefinition> ? Setup : never;

type WithSystemSetup<Type extends AnyResourceType, ActionCall, Base> = [SetupOf<Type>] extends [never]
  ? Base
  : SetupOf<Type> extends infer Setup extends SetupDefinition
    ? SetupDefinition extends Setup
      ? Base
      : Base & {
          readonly setup: (input: ActionCall & OnId & SetupArgs<Setup>) => Effect.Effect<SetupAnswer<Infer<Setup["returns"]>>, SystemError>;
        }
    : Base;

type OperationHandlerCall<Operation extends OperationDefinition, ActionCall, DataModel extends GenericDataModel> = Operation extends {
  readonly execution: "mutation";
}
  ? SystemMutationCall<DataModel>
  : Operation extends { readonly execution: "query" }
    ? SystemQueryCall<DataModel>
    : ActionCall;

/** Only name variables whose entire value is a secret already scoped to the single requested resource. */
export const ScopedIssuance = Schema.Struct({ allowScopedSecrets: Schema.optionalKey(Schema.Array(Schema.String)) });

/** The single resource and permission a scoped job credential is requested for. */
export interface SystemIssueGrant {
  readonly resourceType: string;
  readonly instance: string;
  readonly permission: string;
}

/**
 * A credential made for one job. `unavailable`: the job may hold it, but the system can't make it yet. An end is none only
 * for a credential the system itself says has none.
 */
export type SystemJobCredential =
  | ({
      readonly status: "issued";
      readonly variables: Readonly<Record<string, string>>;
      readonly maybeExpiresAt: Option.Option<number>;
    } & typeof ScopedIssuance.Type)
  | { readonly status: "unavailable"; readonly reason: string }
  | Refused;

/** What a resource type's optional `resolve` handler receives: the canonical human-readable name and its parsed parts. */
export interface OnName {
  readonly name: string;
  readonly parts: Readonly<Record<string, string>>;
}

/** Result returned by a resource type's optional `resolve` handler. */
export type SystemResolveResult = { readonly status: "resolved"; readonly immutableId: string } | { readonly status: "not_found" };

interface ResolveHandler<ActionCall> {
  /**
   * Optional resolver from canonical human-readable resource name (e.g. `"owner/repo"`) to the outside system's lasting
   * immutable ID (e.g. GitHub's numeric repository ID). When omitted, `resolve` returns `parsed.id` directly after
   * connection/reach checks. When provided, `get`, `update`, `remove`, and resource-level operations also accept opaque
   * immutable IDs that don't match the human-readable `id` format.
   */
  readonly resolve: (input: ActionCall & OnName) => Effect.Effect<SystemResolveResult, SystemError>;
}

type StandardResourceHandlers<Type extends AnyResourceType, ActionCall> = {
  readonly create: (input: ActionCall & { readonly spec: Infer<Type["spec"]> }) => Effect.Effect<SystemEnsured<Infer<Type["resource"]>>, SystemError>;
  readonly get: (input: ActionCall & OnId) => Effect.Effect<{ readonly status: "found"; readonly resource: Infer<Type["resource"]> } | Missing, SystemError>;
  readonly list: (input: ActionCall & { readonly parent: Infer<Type["parent"]> }) => Effect.Effect<ReadonlyArray<Infer<Type["resource"]>>, SystemError>;
  readonly update: (
    input: ActionCall & OnId & { readonly changes: Infer<Type["changes"]> },
  ) => Effect.Effect<SystemEnsured<Infer<Type["resource"]>> | Missing, SystemError>;
  readonly remove: (input: ActionCall & OnId) => Effect.Effect<{ readonly status: "removed" } | Missing | PersonNeeded | Refused, SystemError>;
};

type OperationResourceHandlers<Type extends AnyResourceType, ActionCall, DataModel extends GenericDataModel> = {
  [Operation in keyof Type["operations"]]: (
    input: OperationHandlerCall<Type["operations"][Operation], ActionCall, DataModel> & OnId & OperationArgs<Type["operations"][Operation]>,
  ) => Effect.Effect<OperationAnswer<Infer<Type["operations"][Operation]["returns"]>>, SystemError>;
};

type ResourceHandlers<Type extends AnyResourceType, ActionCall, DataModel extends GenericDataModel> = WithSystemSetup<
  Type,
  ActionCall,
  StandardResourceHandlers<Type, ActionCall> & OptionalKeys<ResolveHandler<ActionCall>> & OperationResourceHandlers<Type, ActionCall, DataModel>
>;

/**
 * One resource type on one external-auth system. The organization server authorizes callers before invoking the
 * connector; the component verifies organization ownership, connection reach, enabled resource types, and safe ID
 * parsing before this code runs, and ensures no credential leaves. Ids are the type's one spelling, with their parts as
 * they were written, and a spec holds the parsed parts.
 *
 * Each is a property rather than a method, so a function that expects anything a call doesn't have, such as a field an
 * earlier version named otherwise, fails to compile.
 */
export type SystemResource<Type extends AnyResourceType, Token, DataModel extends GenericDataModel = ConnectorDataModel> = ResourceHandlers<
  Type,
  SystemCall<Token>,
  DataModel
>;

/** One resource type on an org-local (`auth: "none"`) connector system, with no external credential token. */
export type LocalSystemResource<Type extends AnyResourceType, DataModel extends GenericDataModel = ConnectorDataModel> = ResourceHandlers<
  Type,
  SystemLocalCall,
  DataModel
>;

/** Any provider's resource type, whatever its validators. */
type AnyResourceType = ProviderDefinition["resourceTypes"][string];

interface SetupStepInput<Token> {
  readonly token: Token;
  readonly ctx: SystemCtx;
  readonly connection: Infer<typeof connection>;
  readonly organization: string;
  readonly account: { readonly id: string; readonly name: string };
}

interface SetupStepMethods {
  /** Connection option IDs (methods) this setup step applies to. When omitted, the step applies to all connection methods. */
  readonly methods: ReadonlyArray<string>;
}

/**
 * A step a person takes after the sign-in before the account is ready: adding the organization's passkey to the account
 * at the system's site, `rpId`, which the connector's identity also lists in `passkeySites`. The component keeps when
 * each organization completed it.
 */
export interface OrganizationPasskeySetupStep<Token> extends OptionalKeys<SetupStepMethods> {
  readonly _tag: "OrganizationPasskey";
  /** Its name in the account's status, unique in the connector: "passkey". */
  readonly step: string;
  readonly rpId: string;
  /** What the person does, and the system's page for it where the account has one. Pure. */
  guide(input: { readonly organization: string; readonly account: { readonly id: string; readonly name: string } }): {
    readonly instructions: string;
    readonly maybeUrl: Option.Option<string>;
  };
  /**
   * Succeeds only when the system itself shows the step is done, never on the person's word. A failure's message says
   * what is missing, and the step stays incomplete. It must change nothing at the system.
   */
  prove(input: SetupStepInput<Token>): Effect.Effect<void, SystemError>;
}

interface SshKeySetupInput<Token> extends SetupStepInput<Token> {
  readonly sshPublicKey: string;
}

/**
 * The connector binds a public request id to this account, organization and key. It verifies the approving account,
 * uses and discards temporary permission inside the connector, and answers completed only once the key is installed.
 * Only public instructions may appear in a waiting reply. Failures use the connector's declared refusal codes.
 */
export interface OrganizationSshKeyAutomation<Token> {
  start(input: SshKeySetupInput<Token>): Effect.Effect<SetupStepFlowOutcome, SystemError>;
  poll(input: SshKeySetupInput<Token> & { readonly requestId: string }): Effect.Effect<SetupStepFlowOutcome, SystemError>;
}

/** The organization supplies the public key for both manual proof and optional one-shot setup. */
export interface OrganizationSshKeySetupStep<Token> extends OptionalKeys<
  { readonly automate: OrganizationSshKeyAutomation<Token>; readonly host: string } & SetupStepMethods
> {
  readonly _tag: "OrganizationSshKey";
  /** Its name in the account's status, unique in the connector: "sshKey". */
  readonly step: string;
  /** What the person does, the title to give the key, and the system's page for it where the account has one. Pure. */
  guide(input: { readonly organization: string; readonly account: { readonly id: string; readonly name: string } }): {
    readonly keyTitle: string;
    readonly instructions: string;
    readonly maybeUrl: Option.Option<string>;
  };
  /**
   * Succeeds only when the system itself shows `sshPublicKey` is registered as required, never on the person's word. A
   * failure's message says what is missing, and the step stays incomplete. It must change nothing at the system.
   */
  prove(input: SshKeySetupInput<Token>): Effect.Effect<void, SystemError>;
}

/** A step a person takes after signing in before the account is ready. */
export type SetupStep<Token> = OrganizationPasskeySetupStep<Token> | OrganizationSshKeySetupStep<Token>;

/** The parsed id a call is on. */
export interface OnId {
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
}

/**
 * Input passed to `ConnectorSystem.receiveWebhook`. The connector itself verifies any symmetric HMAC signature using
 * `maybeSecret` or its own component config/storage, and normalizes the delivery into declared `ResourceEvent`s.
 */
export interface SystemWebhookInput {
  readonly ctx: SystemCtx;
  readonly organization: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly maybeConnectionId: Option.Option<string>;
  readonly maybeSecret: Option.Option<string>;
}

/** Result returned by `ConnectorSystem.receiveWebhook`. */
export type SystemWebhookResult =
  { readonly status: "received"; readonly events: ReadonlyArray<ResourceEvent> } | { readonly status: "ignored"; readonly reason: string } | Refused;

/** Result returned by `ConnectorSystem.pollEvents`. */
export type SystemPollEventsResult =
  | {
      readonly status: "polled";
      readonly events: ReadonlyArray<ResourceEvent>;
      readonly maybeNextCursor: Option.Option<string>;
    }
  | {
      readonly status: "polled";
      readonly events: ReadonlyArray<ResourceEvent>;
      readonly maybeNextCursor: Option.Option<string>;
      readonly hasMore: boolean;
    }
  | Refused;

interface BeforeEndHandler<Token> {
  /** Disconnect waits for cleanup with the open credential. A cleanup failure must never prevent revocation. */
  readonly beforeEnd: (input: Pick<SystemCall<Token>, "ctx" | "connection" | "token">) => Effect.Effect<void, SystemFailure>;
}

interface CoversOfHandler {
  /**
   * Optional pure inspector returning the resource types strictly covered by the credential's already-granted scopes or
   * permissions, decoded solely from `blob` (no network call). Used by `connection.enableResources` to enable newly
   * added resource types on an existing connection without OAuth re-auth. When omitted, `connection.enableResources`
   * fails closed to `reauthRequired`.
   */
  readonly coversOf: (input: { readonly blob: string; readonly maybeMethod: Option.Option<string> }) => ReadonlyArray<ResourceTypeRef>;
}

interface ReceiveWebhookHandler {
  /**
   * Optional inbound webhook receiver invoked by `events.receive`. Verifies provider-specific symmetric signatures (e.g.
   * HMAC-SHA256) inside the organization's own connector and normalizes deliveries into declared `ResourceEvent`s.
   */
  readonly receiveWebhook: (input: SystemWebhookInput) => Effect.Effect<SystemWebhookResult, SystemError>;
}

interface PollEventsHandler<PollCall> {
  /**
   * Optional inbound event poller invoked by `events.poll`. Polls the outside system starting from `maybeCursor` and
   * returns normalized declared `ResourceEvent`s plus the next cursor.
   */
  readonly pollEvents: (input: PollCall & { readonly maybeCursor: Option.Option<string> }) => Effect.Effect<SystemPollEventsResult, SystemError>;
}

/** Static optional-key helper using Effect `Schema.optionalKey` so `ConnectorSystem` stays an interface with optional handlers. */
type OptionalKeys<Fields extends object> = Schema.Struct<{
  readonly [Key in keyof Fields]: Schema.optionalKey<Schema.declare<Fields[Key]>>;
}>["Type"];

type EventHandlers<PollCall> = ReceiveWebhookHandler & PollEventsHandler<PollCall>;

/**
 * Everything a connector is for one system: one account, one credential, whose `Token` only this code sees, the
 * resource types of each provider it implements, and optional `receiveWebhook` / `pollEvents` inbound event handlers.
 */
export interface ConnectorSystem<
  Providers extends ReadonlyArray<ProviderDefinition>,
  Token,
  DataModel extends GenericDataModel = ConnectorDataModel,
> extends OptionalKeys<EventHandlers<SystemCall<Token>> & BeforeEndHandler<Token> & CoversOfHandler> {
  /** The system's name, as a connection records it: "github". */
  readonly system: string;
  /**
   * Turns what connect code brought (an OAuth code, or a token the person's browser saw) into the credential the
   * component seals, and whose account it is. A one-time code is exchanged here, so a token first exists inside the
   * component.
   */
  exchange(input: {
    readonly blob: string;
    readonly requested: ReadonlyArray<ResourceTypeRef>;
    readonly organization: string;
    readonly maybeMethod: Option.Option<string>;
  }): Effect.Effect<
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
   * For multi-option connectors, `maybeMethod` holds the validated connection option ID.
   */
  credentialFor(input: { readonly requested: ReadonlyArray<ResourceTypeRef>; readonly maybeMethod: Option.Option<string> }): {
    readonly request: SystemRequest;
    readonly warning: string;
  };
  /**
   * The resource types a connection stored before requested resources (by a 0.9.0 connector) covers: every type the
   * system's old fixed sign-in asked for. Such a connection serves exactly these.
   */
  readonly legacyResources: ReadonlyArray<ResourceTypeRef>;
  /** Ends the credential at the system, so a disconnected one is useless; never any other of the person's. */
  end(input: { readonly token: Token }): Effect.Effect<void, SystemFailure>;
  /**
   * What a person still does after signing in; [] when the sign-in is all of it. An account is `SetupIncomplete` until
   * every step is proven.
   */
  readonly setupSteps: ReadonlyArray<SetupStep<Token>>;
  /**
   * Renews a refreshable credential. Never called for one that isn't. The answer is stored before anyone uses it.
   * `SignInExpired` when the system no longer accepts the credential it renews with.
   */
  refresh(input: { readonly blob: string }): Effect.Effect<SystemCredential, SystemError>;
  /** The token the system's own calls use, out of the sealed credential's blob. */
  tokenOf(blob: string): Token;
  /** The reasons connecting and refreshing may be refused for, by code, in words that hold nothing of anyone's. */
  readonly refusals: Readonly<Record<string, string>>;
  /** Each secret text in the token, including those that may be issued for one resource. */
  secretsOf(token: Token): ReadonlyArray<string>;
  /**
   * The narrowest credential the system can make for one job and grant, as short-lived as it allows. Only when the
   * stored credential is already scoped to that resource may `allowScopedSecrets` name variables that return it verbatim.
   */
  readonly issue: (
    input: SystemCall<Token> & { readonly grant: SystemIssueGrant; readonly job: Infer<typeof job> },
  ) => Effect.Effect<SystemJobCredential, SystemError>;
  readonly resources: {
    readonly [Type in keyof TypesOf<Providers>]: TypesOf<Providers>[Type] extends AnyResourceType
      ? SystemResource<TypesOf<Providers>[Type], Token, DataModel>
      : never;
  };
}

/**
 * An org-local connector system (`auth: "none"`): stores all state in its own Convex component tables and requires no
 * external account, OAuth/API credential, or `CONNECTION_KEY` sealing. Organization ownership, reach checks, enabled
 * resource types, and return-value validation remain enforced on every call.
 */
export interface LocalConnectorSystem<
  Providers extends ReadonlyArray<ProviderDefinition>,
  DataModel extends GenericDataModel = ConnectorDataModel,
> extends OptionalKeys<EventHandlers<SystemLocalCall>> {
  readonly auth: "none";
  /** The system's name, as a connection records it: "workpool-convex". */
  readonly system: string;
  readonly resources: {
    readonly [Type in keyof TypesOf<Providers>]: TypesOf<Providers>[Type] extends AnyResourceType
      ? LocalSystemResource<TypesOf<Providers>[Type], DataModel>
      : never;
  };
}
