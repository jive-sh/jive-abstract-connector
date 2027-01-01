import {
  actionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type ActionBuilder,
  type DocumentByInfo,
  type GenericActionCtx,
  type GenericDataModel,
  type GenericMutationCtx,
  type GenericQueryCtx,
  type GenericTableInfo,
  type MutationBuilder,
  type OrderedQuery,
  type QueryBuilder,
} from "convex/server";
import { v, type GenericId, type GenericValidator, type Infer } from "convex/values";
import { Array as Arr, Effect, Option, Predicate, Record, Result, Schema, Struct } from "effect";
import {
  connected,
  connection,
  credentialRequest,
  disconnected,
  ensuredOf,
  getSegmentedIdMetadata,
  isSafeId,
  issued,
  listedOf,
  missing,
  operationExecutionOf,
  personNeeded,
  refused,
  resourceEventValidator,
  resourceTypeRef,
  SETUP_ACTION,
  setupArgValidators,
  unavailable,
  type OperationDefinition,
  type ParsedId,
  type ProviderDefinition,
  type ResourceEvent,
  type ResourceTypeDefinition,
  type ResourceTypeRef,
  type SetupDefinition,
  type TypesOf,
} from "jive-abstract-resource-provider";
import {
  accountStatusOf,
  completeSetupStepArgs,
  confirmResourcePickerAnswer,
  confirmResourcePickerArgs,
  connectedAccount,
  passkeySigner,
  pollSetupStepArgs,
  removePickedResourcesAnswer,
  removePickedResourcesArgs,
  setupStepAnswer,
  setupStepFlowAnswer,
  setupStepFlowOutcome,
  startResourcePickerAnswer,
  startResourcePickerArgs,
  startSetupStepArgs,
  type SetupStepFlowAnswer,
  type SetupStepState,
  type StartSetupStepArgs,
} from "./account";
import { answered, conforms, inDeclaredWords, inItsWords, isRefused, refusedBecause, runLocalSystem, runSystem, type NotRan, type Refused } from "./answers";
import { DEFAULT_CONNECTION_OPTION_ID, validateConnectionOptions, type ConnectorConnectionOption } from "./declaration";
import {
  clearGrantsArgs,
  clearGrantsResult,
  connectionConnectArgs,
  connectionExported,
  connectionImportArgs,
  connectionIssueArgs,
  connectionRequestArgs,
  isAtCreationParent,
  pollEventsArgs,
  pollEventsResult,
  providerSchema,
  resolveArgs,
  resolveResult,
  resourceSetupOf,
  serializeConnectionOptions,
  serializedConnectionOption,
  serializeProviderSchemas,
  serializeSetupStepDescriptors,
  webhookReceiveArgs,
  webhookReceiveResult,
} from "./provider-schema";
import {
  canonicalPickedReach,
  encodePickedResource,
  encodeResourcePickerSessionDescriptor,
  MAX_PICKED_RESOURCES,
  mergePickedReach,
  removePickedReach,
  resourcePickerSetupStepDescriptor,
  runResourcePickerConfirm,
  runResourcePickerStart,
  validatePickedResource,
  type PickedResource,
} from "./resource-picker";
import { openCredential, sealCredential, type SealingFailure } from "./sealing";
import { assertValidSetupStepMethods, setupStepAppliesToMethod, setupStepDescriptor } from "./setup-flow";
import { ScopedIssuance } from "./system";
import type {
  ConnectorDataModel,
  ConnectorSystem,
  LocalConnectorSystem,
  SystemCall,
  SystemCredential,
  SystemCtx,
  SystemError,
  SystemJobCredential,
  SystemLocalCall,
} from "./system";

/**
 * A connector's Convex functions. The component keeps every connection sealed under `CONNECTION_KEY`.
 * The installing organization server authorizes callers before invoking the connector; the gate here checks
 * organization ownership, the connection's reach, and the enabled resource type before opening the credential and
 * running the system's code. Ids are parsed or refused, and the system gets the parsed ones (ids.ts). Only issue can
 * return a scoped credential (answers.ts).
 *
 * The connector's files, each function exported under its own name because the functions call one another by it:
 * ```ts
 * // src/component/schema.ts
 * export default defineSchema({ ...connectionTables });
 * // src/component/connection.ts
 * export const request: typeof connector.connection.request = connector.connection.request;
 * export const types = connector.connection.types;
 * // src/component/repositories.ts
 * export const { create, get, list, update, remove, resolve, archiveLink } = connector.resourceType("repository");
 * ```
 */

type Connection = Infer<typeof connection>;
type AnyType = ResourceTypeDefinition;
type AnyIdFormat = AnyType["id"];

type DataModel = ConnectorDataModel;
type ActionCtx = GenericActionCtx<DataModel>;
type ConnectionCtx = Pick<SystemCtx, "runQuery" | "runMutation">;
type ReadCtx = Pick<GenericQueryCtx<DataModel>, "db">;
type StoredConnection = DataModel["connections"]["document"];
type ConnectionId = GenericId<"connections">;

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
type Sealed = Infer<typeof sealedConnection>;

/** What the functions of `connection.ts` that call one another take and answer. */
const accessCheck = v.object({ resourceType: v.string(), reach: v.optional(v.string()) });
// Disconnect and setup steps need ownership. Cleanup checks `target`. Resource calls check `checks` (reach + enabled resource types).
const sealedOfArgs = v.object({ connection, organization: v.string(), target: v.optional(storedTarget), checks: v.optional(v.array(accessCheck)) });
const sealedOfResult = v.union(v.object({ status: v.literal("allowed"), connection: sealedConnection, reach: v.array(v.string()) }), refused);
const storeArgs = v.object({
  organization: v.string(),
  system: v.string(),
  account: v.object({ id: v.string(), name: v.string() }),
  reach: v.array(v.string()),
  sealed: v.string(),
  keyVersion: v.number(),
  expiresAt: v.union(v.number(), v.null()),
  refreshable: v.boolean(),
  uses: v.optional(v.array(connectionUse)),
  resources: v.array(resourceTypeRef),
  method: v.optional(v.string()),
  connectedBy: v.optional(v.string()),
});
type ConnectionMeta = Pick<Infer<typeof storeArgs>, "method" | "connectedBy">;
const storeResult = v.union(v.object({ connection, replaced: v.union(sealedConnection, v.null()) }), refused);
const forgetArgs = v.object({ connection, was: v.string(), organization: v.optional(v.string()) });
const forgetResult = v.union(v.literal("forgotten"), v.literal("replaced"));
const beginRefreshArgs = v.object({ connection, sealed: v.string(), now: v.number() });
const beginRefreshResult = v.union(v.literal("mine"), v.literal("waiting"));
const releaseRefreshArgs = v.object({ connection, sealed: v.string() });
const resealArgs = v.object({
  connection,
  was: v.string(),
  sealed: v.string(),
  keyVersion: v.number(),
  expiresAt: v.union(v.number(), v.null()),
  refreshable: v.boolean(),
});
const resealResult = v.union(v.literal("kept"), v.literal("gone"));
const statusArgs = v.object({ connection, organization: v.string() });
const statusResult = v.union(
  v.object({ status: v.literal("connected"), account: v.object({ id: v.string(), name: v.string() }), expiresAt: v.union(v.number(), v.null()) }),
  missing,
);
const expireSignInArgs = v.object({ connection, was: v.string() });
const setupStepArgs = v.object({ connection, organization: v.string(), step: v.string() });
const addPickedReachArgs = v.object({
  connection,
  organization: v.string(),
  step: v.string(),
  entries: v.array(v.string()),
  maxItems: v.number(),
  ignoresCase: v.boolean(),
});
const addPickedReachResult = v.union(v.object({ status: v.literal("updated"), reach: v.array(v.string()) }), refused);

/** References to functions of the connector's own `connection.ts`, by name. */
const own = {
  sealedOf: makeFunctionReference<"query", Infer<typeof sealedOfArgs>, Infer<typeof sealedOfResult>>("connection:sealedOf"),
  store: makeFunctionReference<"mutation", Infer<typeof storeArgs>, Infer<typeof storeResult>>("connection:store"),
  forget: makeFunctionReference<"mutation", Infer<typeof forgetArgs>, Infer<typeof forgetResult>>("connection:forget"),
  beginRefresh: makeFunctionReference<"mutation", Infer<typeof beginRefreshArgs>, Infer<typeof beginRefreshResult>>("connection:beginRefresh"),
  releaseRefresh: makeFunctionReference<"mutation", Infer<typeof releaseRefreshArgs>, void>("connection:releaseRefresh"),
  reseal: makeFunctionReference<"mutation", Infer<typeof resealArgs>, Infer<typeof resealResult>>("connection:reseal"),
  status: makeFunctionReference<"query", Infer<typeof statusArgs>, Infer<typeof statusResult>>("connection:status"),
  forOrganization: makeFunctionReference<"query", { organization: string }, Array<Infer<typeof connectedAccount>>>("connection:forOrganization"),
  expireSignIn: makeFunctionReference<"mutation", Infer<typeof expireSignInArgs>, void>("connection:expireSignIn"),
  recordSetupStep: makeFunctionReference<"mutation", Infer<typeof setupStepArgs>, void>("connection:recordSetupStep"),
  addPickedReach: makeFunctionReference<"mutation", Infer<typeof addPickedReachArgs>, Infer<typeof addPickedReachResult>>("connection:addPickedReach"),
};

/** What `validator` describes, as a schema, so that a field that takes null is written from an `Option` and no shape is written twice. */
const describedBy = <Shape extends GenericValidator>(validator: Shape) => Schema.declare((value): value is Infer<Shape> => conforms(validator, value));
const encodeExpiry = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(describedBy(v.number())) }));
const encodeNextCursor = Schema.encodeSync(Schema.Struct({ nextCursor: Schema.OptionFromNullOr(describedBy(v.string())) }));
const encodeReplaced = Schema.encodeSync(Schema.Struct({ replaced: Schema.OptionFromNullOr(describedBy(sealedConnection)) }));
const encodeAnswer = Schema.encodeSync(Schema.OptionFromNullOr(Schema.Unknown));
/** An operation that answers nothing answers null, which is what `v.null()` describes. */
const answeredOnWire = (answer: unknown): unknown => encodeAnswer(Option.fromUndefinedOr(answer));

/** A part of a connection's reach: an organization's name, or "*" for all of it. */
const REACH_EVERYTHING = "*";
/** Wildcard target refused by `issue`, since a job credential is made for one resource. */
const EVERY_INSTANCE = "*";

const NO_CONNECTION = "the connection doesn't exist";
const NOTHING_REQUESTED = "a sign-in requests at least one resource type";
const ACCOUNT_ADMISSION_CLOSED = "additional accounts are unavailable until activated for this organization";
const PICKER_WILDCARD_REACH = 'connections using a resource picker cannot use wildcard "*" reach; start with an empty reach []';

const SEALING_REASONS: Readonly<Record<SealingFailure, string>> = {
  keyUnusable: "CONNECTION_KEY isn't a usable key on this component",
  keyVersionDiffers: "the credential is sealed under another version of CONNECTION_KEY",
  unreadable: "the sealed credential can't be opened with CONNECTION_KEY",
};

/** The names every type's functions and calls already use, which an operation may not redefine. */
const TYPE_FUNCTIONS = ["create", "get", "list", "update", "remove", "resolve", SETUP_ACTION];
const CALL_ARGUMENTS = ["id", "parts", "connection", "organization", "reach", "token", "ctx", "spec", "changes", "parent"];

const MAX_OPAQUE_ID_LENGTH = 256;

/** Whether `part` falls within a connection's `reach` (`"*"` reaches every name). Case-insensitive by default. */
export const reachIncludes = (reach: ReadonlyArray<string>, part: string, ignoresCase: boolean = true): boolean =>
  reach.some((entry) => entry === REACH_EVERYTHING || (ignoresCase ? entry.toLowerCase() === part.toLowerCase() : entry === part));

/** Whether an opaque immutable ID is safe to pass through to a resource type implementing `resolve`. */
const isSafeOpaqueId = (id: string): boolean => {
  if (id.length === 0 || id.length > MAX_OPAQUE_ID_LENGTH) return false;
  if (id !== id.trim() || id === "." || id === REACH_EVERYTHING) return false;
  if (id.includes("..") || id.includes("?") || id.includes("#") || id.includes("\\")) return false;
  for (let index = 0; index < id.length; index += 1) {
    const code = id.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
    if (code >= 0x80 && code <= 0x9f) return false;
  }
  return !/\s/.test(id);
};

/** The reach as stored, or none when it isn't one: "*" alone (when `allowWildcard`), names, or empty (when `allowEmpty`). */
const parsedReach = (
  reach: ReadonlyArray<string>,
  options: { readonly allowEmpty: boolean; readonly allowWildcard: boolean; readonly ignoresCase: boolean } = {
    allowEmpty: false,
    allowWildcard: true,
    ignoresCase: true,
  },
): Option.Option<Array<string>> => {
  const parts = options.ignoresCase ? reach.map((part) => part.toLowerCase()) : [...reach];
  if (!options.allowEmpty && parts.length === 0) return Option.none();
  if (parts.some((part) => part === "" || part !== part.trim())) return Option.none();
  if (parts.includes(REACH_EVERYTHING) && (!options.allowWildcard || parts.length > 1)) return Option.none();
  return Option.some(parts);
};

const isSameText = (a: string, b: string): boolean => a === b;
const areSameParts = Record.makeEquivalence<string, string>(isSameText);

/** Whether what a type wrote back reads as the very id that was checked. */
const samePlace = (checked: ParsedId, maybeRead: Option.Option<ParsedId>): boolean =>
  Option.exists(maybeRead, (read) => read.id === checked.id && read.reach === checked.reach && areSameParts(read.parts, checked.parts));

/** A type's own parse, checked again: for what no id may hold, and that its parts make the id and the reach it claims. */
const safe = (format: AnyIdFormat, maybeParsed: Option.Option<ParsedId>): Option.Option<ParsedId> =>
  Option.filter(maybeParsed, (parsed) => isSafeId(parsed) && samePlace(parsed, format.fromParts(parsed.parts)));

/** The id `text` is, or none where the format refuses it. */
const idOf = (format: AnyIdFormat, text: string): Option.Option<ParsedId> => safe(format, format.parseId(text));

const badId = (typeName: string): Refused => refusedBecause(`that is no ${typeName} id`);

const sealedFields = (found: Sealed): Sealed => Struct.pick(found, ["organization", "sealed", "keyVersion", "expiresAt", "refreshable", "shared"]);

/**
 * Whether an operation says what its id names and which arguments are ids. A provider built with
 * jive-abstract-resource-provider before 0.2.0 says so under another name, `authorizeAt`. Read as an operation on a
 * resource, one on a creation parent would take a grant on every resource, so such a provider is no definition at all. That
 * holds with `authorizeOn` beside the old name too: an operation that spreads the defaults has both.
 */
const isIdentified = Schema.is(Schema.Struct({ authorizeOn: Schema.Literals(["resource", "createdIn"]), idArguments: Schema.Array(Schema.Unknown) }));
const saysItsIds = (operation: unknown): boolean => isIdentified(operation) && !Predicate.hasProperty(operation, "authorizeAt");

const areIdentified = (listed: unknown): listed is ReadonlyArray<{ readonly id: string }> =>
  Array.isArray(listed) && listed.every((resource: unknown) => Predicate.hasProperty(resource, "id") && typeof resource.id === "string");

/**
 * What stands for an answer the contract doesn't allow. No shape the component answers with is a text, so it is always
 * refused, whatever the type's own validators take. A malformed answer is never wrapped or passed on in its place: a
 * validator can take what the checks here haven't read.
 */
const NOT_AN_ANSWER = "not an answer";

const decodeScopedIssuance = Schema.decodeUnknownSync(ScopedIssuance);

/** Keep the connector's permission to issue a scoped secret separate from the wire answer. */
const issuedOnWire = (answer: SystemJobCredential) => {
  const validator = v.union(issued, unavailable);
  if (answer.status !== "issued") return { answer, validator };
  const { maybeExpiresAt, ...credential } = Struct.omit(answer, ["allowScopedSecrets"]);
  if (!Option.isOption(maybeExpiresAt) || Predicate.hasProperty(credential, "expiresAt")) {
    return { answer: NOT_AN_ANSWER, validator };
  }
  return {
    answer: { ...credential, ...encodeExpiry({ expiresAt: maybeExpiresAt }) },
    validator,
    ...decodeScopedIssuance(answer),
  };
};

/** What a create or an update answered, as the component answers with it: a passkey none is known for is left out. */
const ensuredOnWire = (answer: unknown): unknown => {
  if (!Predicate.isObject(answer) || !Predicate.hasProperty(answer, "status") || answer.status !== "passkeyApproval") return answer;
  const { maybePasskeyId, ...rest } = { maybePasskeyId: NOT_AN_ANSWER, ...answer };
  if (!Option.isOption(maybePasskeyId) || Predicate.hasProperty(rest, "passkeyId")) return NOT_AN_ANSWER;
  return Option.match(maybePasskeyId, { onNone: () => rest, onSome: (passkeyId) => ({ ...rest, passkeyId }) });
};

/** Whether one sign-in serves several organizations, each with a reach of its own. */
const isShared = (found: Pick<StoredConnection, "shared">): boolean => Option.contains(Option.fromUndefinedOr(found.shared), true);

/** Whether the system said it no longer accepts the connection's sign-in. */
const isExpired = (found: StoredConnection): boolean => Option.contains(Option.fromUndefinedOr(found.signInExpired), true);

/** What is stored of a connection the system accepts again: all of it but the mark of an expired sign-in. */
const accepted = (found: StoredConnection) => Struct.omit(found, ["_id", "_creationTime", "signInExpired"]);

/**
 * The most rows `everyRow` answers with, and so the most organizations one sign-in serves: a quarter of the 32,000 documents
 * one Convex transaction may read.
 */
export const MOST_ROWS = 8000;

/**
 * Every row of an index range, or none where it holds more than `MOST_ROWS`. For a read that decides who keeps or loses
 * access: a list cut short at a fixed count is never taken for the whole one, so past the limit the call is refused.
 */
const everyRow = async <Table extends GenericTableInfo>(query: OrderedQuery<Table>): Promise<Option.Option<Array<DocumentByInfo<Table>>>> => {
  const rows = await query.take(MOST_ROWS + 1);
  return rows.length > MOST_ROWS ? Option.none() : Option.some(rows);
};

/** Why a call `everyRow` couldn't read whole did nothing. */
const tooManyToRead = (what: string): string => `there are more than ${MOST_ROWS} ${what}, too many to read at once, so nothing was done`;

/** A resource type's own operations, by name. */
type OperationsOf<Type> = Type extends { readonly operations: infer Operations } ? Operations : never;

/** A resource type's optional `setup` contract, when narrowed from a concrete definition. */
type SetupOf<Type> = Type extends { readonly setup: Option.Option<infer Setup extends SetupDefinition> } ? Setup : never;

/** Adds `setup` to a resource type's exported functions when the definition declares a concrete `setup` contract. */
type WithOptionalSetup<Type, SetupAction, Base> = [SetupOf<Type>] extends [never]
  ? Base
  : SetupOf<Type> extends infer Setup extends SetupDefinition
    ? SetupDefinition extends Setup
      ? Base
      : Base & { readonly setup: SetupAction }
    : Base;

/** What one call checks on a connection: the resource type it uses and the part of the reach it acts in. */
type AccessCheck = Infer<typeof accessCheck>;

const isLocalSystem = <Providers extends ReadonlyArray<ProviderDefinition>, Token, CustomDataModel extends GenericDataModel>(
  system: ConnectorSystem<Providers, Token, CustomDataModel> | LocalConnectorSystem<Providers, CustomDataModel>,
): system is LocalConnectorSystem<Providers, CustomDataModel> => Predicate.hasProperty(system, "auth") && system.auth === "none";

type LegacyMethod = (account: { readonly id: string; readonly name: string }) => Option.Option<string>;

type WithLegacyMethod<Input> =
  | Input
  | (Input & {
      /** Infers the option for a connection stored without one. Return None when its account is ambiguous. */
      readonly legacyMethod: LegacyMethod;
    });

/** Builds a connector's Convex functions for either an external-auth or org-local (`auth: "none"`) system. */
function buildConnector<
  const Providers extends ReadonlyArray<ProviderDefinition>,
  Token = never,
  CustomDataModel extends GenericDataModel = ConnectorDataModel,
>(input: {
  readonly providers: Providers;
  readonly system: ConnectorSystem<Providers, Token, CustomDataModel> | LocalConnectorSystem<Providers, CustomDataModel>;
  readonly maybeConnectionOptions: Option.Option<ReadonlyArray<ConnectorConnectionOption>>;
  readonly maybeLegacyMethod: Option.Option<LegacyMethod>;
  /** Whether each organization stays at its incumbent connection until the installing app activates additional accounts. */
  readonly requireAccountActivation: () => boolean;
}) {
  const { providers, system, maybeConnectionOptions } = input;
  const declaredConnectionOptions: ReadonlyArray<ConnectorConnectionOption> = Option.match(maybeConnectionOptions, {
    onNone: () => [],
    onSome: (options) => {
      const checked = validateConnectionOptions(options);
      if (!checked.valid) throw new Error(`invalid connectionOptions for ${system.system}: ${checked.reason}`);
      return options;
    },
  });
  const optionIds = declaredConnectionOptions.map(({ id }) => id);
  const maybeOnlyMethod = optionIds.length === 1 ? Arr.head(optionIds) : Option.none<string>();
  const methodOf = (found: StoredConnection) =>
    Option.orElse(Option.fromUndefinedOr(found.method), () =>
      Option.match(input.maybeLegacyMethod, { onNone: () => maybeOnlyMethod, onSome: (legacyMethod) => legacyMethod(found.account) }),
    );
  const setupSteps = isLocalSystem(system) ? [] : system.setupSteps;
  if (new Set(setupSteps.map(({ step }) => step)).size !== setupSteps.length) throw new Error("two setup steps of one connector have the same name");
  for (const declared of setupSteps) {
    const maybeMethods = Option.fromUndefinedOr(declared.methods);
    if (Option.isSome(maybeMethods)) {
      assertValidSetupStepMethods(declared.step, maybeMethods.value);
      if (optionIds.length > 0) {
        for (const method of maybeMethods.value) {
          if (!optionIds.includes(method)) {
            throw new Error(`the setup step "${declared.step}" references unknown connection option "${method}"; valid options: ${optionIds.join(", ")}`);
          }
        }
      }
    }
  }
  const serializedSetupStepDescriptors = serializeSetupStepDescriptors(setupSteps);
  const serializedOptions = serializeConnectionOptions(declaredConnectionOptions, serializedSetupStepDescriptors);
  const refusals = isLocalSystem(system) ? {} : system.refusals;
  const types = new Map<string, AnyType>();
  const typeByProviderAndName = new Map<string, AnyType>();
  const typeNamed = (name: string): Option.Option<AnyType> => Option.fromUndefinedOr(types.get(name));
  for (const provider of providers) {
    for (const [name, type] of Object.entries<AnyType>(provider.resourceTypes)) {
      if (types.has(name)) throw new Error(`two providers of one connector have the resource type "${name}"`);
      typeByProviderAndName.set(`${provider.kind}\0${name}`, type);
      for (const [operationName, operation] of Object.entries(type.operations)) {
        if (!saysItsIds(operation))
          throw new Error(
            `the operation "${operationName}" of "${name}" doesn't say what its id names (authorizeOn) and which arguments are ids (idArguments): build its provider with jive-abstract-resource-provider 0.2.0 or later`,
          );
        if (TYPE_FUNCTIONS.includes(operationName)) throw new Error(`the operation "${operationName}" of "${name}" has the name of a function every type has`);
        if (
          Predicate.hasProperty(operation, "execution") &&
          operation.execution !== "action" &&
          operation.execution !== "mutation" &&
          operation.execution !== "query"
        ) {
          throw new Error(`the operation "${operationName}" of "${name}" has invalid execution: expected "action", "mutation", or "query"`);
        }
        const execution = operationExecutionOf(operation);
        if (Predicate.hasProperty(operation, "watchable")) {
          if (typeof operation.watchable !== "boolean") {
            throw new Error(`the operation "${operationName}" of "${name}" has non-boolean watchable`);
          }
          if (execution !== "query") {
            throw new Error(`the operation "${operationName}" of "${name}" sets watchable, which is only allowed when execution is "query"`);
          }
        }
        for (const argument of Object.keys(operation.args)) {
          if (argument === "spec" && isAtCreationParent(operation)) continue;
          if (CALL_ARGUMENTS.includes(argument))
            throw new Error(`the operation "${operationName}" of "${name}" has an argument named "${argument}", which every call has`);
        }
      }
      types.set(name, type);
    }
  }
  for (const declared of setupSteps) {
    if (declared._tag !== "ResourcePicker") continue;
    if (!types.has(declared.resourceType)) {
      throw new Error(`the setup step "${declared.step}" references unknown resource type "${declared.resourceType}"`);
    }
    resourcePickerSetupStepDescriptor(declared);
    const maybeMaxItems = Option.fromUndefinedOr(declared.maxItems);
    if (Option.isSome(maybeMaxItems)) {
      if (!Number.isInteger(maybeMaxItems.value) || maybeMaxItems.value < 1 || maybeMaxItems.value > MAX_PICKED_RESOURCES) {
        throw new Error(
          `the setup step "${declared.step}" maxItems must be an integer between 1 and ${MAX_PICKED_RESOURCES} (got ${String(maybeMaxItems.value)})`,
        );
      }
    }
  }
  const typeIgnoresCase = (type: AnyType): boolean =>
    Option.match(getSegmentedIdMetadata(type.id), {
      onNone: () => true,
      onSome: ({ ignoresCase }) => ignoresCase,
    });
  const parsedReachOf = (format: AnyIdFormat, parsed: ParsedId): string =>
    Option.match(getSegmentedIdMetadata(format), {
      onNone: () => parsed.reach,
      onSome: (meta) => (meta.ignoresCase ? parsed.reach : Option.getOrElse(Record.get(parsed.parts, meta.reach), () => parsed.reach)),
    });
  const ignoresCaseForType = (resourceType: string): boolean => Option.match(typeNamed(resourceType), { onNone: () => true, onSome: typeIgnoresCase });
  const anyTypeCaseSensitive = [...types.values()].some((type) => !typeIgnoresCase(type));
  const hasResourcePickerFor = (maybeMethod: Option.Option<string>): boolean => {
    const maybeEffective = Option.orElse(maybeMethod, () => maybeOnlyMethod);
    return setupSteps.some((declared) => declared._tag === "ResourcePicker" && setupStepAppliesToMethod(declared, maybeEffective));
  };
  for (const [name, type] of types) {
    for (const [operationName, operation] of Object.entries(type.operations)) {
      const idArguments = new Set<string>();
      for (const { argument, resourceType: argumentType, permission } of operation.idArguments) {
        if (idArguments.has(argument)) throw new Error(`the operation "${operationName}" declares the id argument "${argument}" more than once`);
        idArguments.add(argument);
        // It holds one id's text, so it is a string or an optional one.
        if (!Option.exists(Record.get(operation.args, argument), (validator) => validator.kind === "string"))
          throw new Error(`the operation "${operationName}" of "${name}" has no text argument "${argument}"`);
        if (!Option.exists(typeNamed(argumentType), (type) => type.permissions.includes(permission)))
          throw new Error(`the argument "${argument}" of "${operationName}" is of no resource type with the permission "${permission}"`);
      }
    }
  }
  /** Each resource type a sign-in may request, in the providers' order: the single list every other list here follows. */
  const resourceTypes: ReadonlyArray<{
    readonly provider: string;
    readonly resourceType: string;
    readonly label: string;
    readonly description: string;
    readonly permissions: ReadonlyArray<string>;
  }> = providers.flatMap((provider) =>
    Object.entries<AnyType>(provider.resourceTypes).map(([resourceType, type]) => ({
      provider: provider.kind,
      resourceType,
      label: type.label,
      description: type.description,
      permissions: [...type.permissions],
    })),
  );
  /** Serialized providers and resource types with Convex validator JSON, served by `connection.schema`. */
  const providerSchemas = serializeProviderSchemas(providers);
  const hasResourceType = (asked: ResourceTypeRef): boolean =>
    resourceTypes.some((one) => one.provider === asked.provider && one.resourceType === asked.resourceType);
  /** A resource type's metadata by its name alone: names are unique across providers. */
  const resourceTypeNamed = (resourceType: string) => Arr.findFirst(resourceTypes, (one) => one.resourceType === resourceType);
  /** A resource type as a person is shown it. */
  const labelOf = (resourceType: string): string => Option.match(resourceTypeNamed(resourceType), { onNone: () => resourceType, onSome: ({ label }) => label });

  /** The requested types, in providers' order: refused when empty, when one isn't provided, or when one is asked twice. */
  const requestedOf = (requested: ReadonlyArray<ResourceTypeRef>): Array<ResourceTypeRef> | Refused => {
    if (requested.length === 0) return refusedBecause(NOTHING_REQUESTED);
    const maybeUnknown = Arr.findFirst(requested, (asked) => !hasResourceType(asked));
    if (Option.isSome(maybeUnknown))
      return refusedBecause(`${system.system} provides no resource type "${maybeUnknown.value.resourceType}" of "${maybeUnknown.value.provider}"`);
    const chosen = resourceTypes.filter((one) => requested.some((asked) => asked.provider === one.provider && asked.resourceType === one.resourceType));
    if (chosen.length !== requested.length) return refusedBecause("a resource type is requested more than once");
    return chosen.map(({ provider, resourceType }) => ({ provider, resourceType }));
  };

  const legacyResources = isLocalSystem(system)
    ? resourceTypes.map(({ provider, resourceType }) => ({ provider, resourceType }))
    : requestedOf(system.legacyResources);
  if (isRefused(legacyResources)) throw new Error(`the system's legacyResources aren't resource types its connector provides: ${legacyResources.reason}`);

  /** The resource types a stored connection serves. */
  const enabledOf = (found: StoredConnection): ReadonlyArray<ResourceTypeRef> =>
    Option.getOrElse(Option.fromUndefinedOr(found.resources), () => legacyResources);

  const enables = (found: StoredConnection, resourceType: string): boolean =>
    Option.exists(resourceTypeNamed(resourceType), ({ provider }) =>
      enabledOf(found).some((one) => one.provider === provider && one.resourceType === resourceType),
    );

  /** Whether the connection enables the recorded resource's type and reaches its id, which is written as the type writes it. */
  const serves = (found: StoredConnection, reach: ReadonlyArray<string>, { resourceType, id }: Infer<typeof storedTarget>): boolean =>
    enables(found, resourceType) &&
    Option.exists(typeNamed(resourceType), (type) =>
      Option.exists(idOf(type.id, id), (parsed) => parsed.id === id && reachIncludes(reach, parsedReachOf(type.id, parsed), typeIgnoresCase(type))),
    );

  /** Resolves an optional `method` argument against declared connection options, or refuses naming valid option IDs. */
  const resolvedMethodOf = (maybeMethod: Option.Option<string>): Option.Option<string> | Refused => {
    if (declaredConnectionOptions.length === 0) {
      if (Option.isNone(maybeMethod) || maybeMethod.value === DEFAULT_CONNECTION_OPTION_ID) return Option.none();
      return refusedBecause(`${system.system} does not support connection option "${maybeMethod.value}"`);
    }
    if (declaredConnectionOptions.length === 1) {
      const only = Option.getOrThrow(Arr.head(optionIds));
      if (Option.isNone(maybeMethod) || maybeMethod.value === only) return Option.some(only);
      return refusedBecause(`${system.system} has no connection option "${maybeMethod.value}"; valid options: ${only}`);
    }
    if (Option.isNone(maybeMethod)) {
      return refusedBecause(`${system.system} requires a connection option (method); valid options: ${optionIds.join(", ")}`);
    }
    if (!optionIds.includes(maybeMethod.value)) {
      return refusedBecause(`${system.system} has no connection option "${maybeMethod.value}"; valid options: ${optionIds.join(", ")}`);
    }
    return maybeMethod;
  };

  /** What the system is asked for to cover `requested`, checked: the system's code is a connector's, so its answer is checked before use. */
  const request = (
    requested: ReadonlyArray<ResourceTypeRef>,
    maybeMethod: Option.Option<string> = Option.none(),
  ): Infer<typeof credentialRequest> | Refused => {
    const chosen = requestedOf(requested);
    if (isRefused(chosen)) return chosen;
    const method = resolvedMethodOf(maybeMethod);
    if (isRefused(method)) return method;
    if (isLocalSystem(system)) {
      return {
        status: "ready" as const,
        request: { scopes: [], parameters: {} },
        warning: `${system.system} runs inside this organization's Convex deployment and requires no external credentials.`,
      };
    }
    try {
      const { request: asked, warning } = system.credentialFor({ requested: chosen, maybeMethod: method });
      const answer = { status: "ready" as const, request: asked, warning };
      return conforms(credentialRequest, answer) ? answer : refusedBecause(`${system.system} gave no request for those resource types`);
    } catch {
      return refusedBecause(`${system.system} gave no request for those resource types`);
    }
  };

  const bindingOf = (organization: string): string => JSON.stringify([organization, system.system]);
  const maybeConnectionKey = () => Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);
  const sealedFor = (organization: string, blob: string) => sealCredential(maybeConnectionKey(), blob, bindingOf(organization));

  /** The whole blob is protected even when the connector reports only individual secrets inside it. */
  interface Opened {
    readonly blob: string;
    readonly token: Token;
    readonly tokenSecrets: ReadonlyArray<string>;
    readonly secrets: ReadonlyArray<string>;
  }

  /** The token of a blob. A connector's own parsing throws with the blob in its words, so nothing of it gets out. */
  const openedBlob = (blob: string): Opened | Refused => {
    if (isLocalSystem(system)) return refusedBecause(`${system.system} is an org-local connector with no external credential`);
    try {
      const token = system.tokenOf(blob);
      const tokenSecrets = [...system.secretsOf(token)];
      return { blob, token, tokenSecrets, secrets: [blob, ...tokenSecrets] };
    } catch {
      return refusedBecause("the credential can't be read");
    }
  };

  async function openedOf(value: Sealed): Promise<Opened | Refused> {
    const opened = await openCredential(maybeConnectionKey(), value, bindingOf(value.organization));
    return typeof opened === "string" ? refusedBecause(SEALING_REASONS[opened]) : openedBlob(opened.plaintext);
  }

  /** Ends a sign-in at the system. A refusal says why it couldn't, and the credential may still be valid. */
  const end = async (opened: Opened): Promise<Option.Option<Refused>> => {
    if (isLocalSystem(system)) return Option.none();
    const ended = await runSystem("ending the sign-in", inItsWords("ending the sign-in", opened.secrets), () => system.end({ token: opened.token }));
    return ended.ok ? Option.none() : Option.some(ended.refusal);
  };

  /** An end that is a time, or none for a credential that has none. */
  const isExpiry = (value: unknown): value is Option.Option<number> => Option.isOption(value) && (Option.isNone(value) || Number.isFinite(value.value));

  const hasBlob = (value: unknown): value is { readonly blob: string } => Predicate.hasProperty(value, "blob") && typeof value.blob === "string";

  const isCredential = (value: unknown): value is SystemCredential =>
    hasBlob(value) &&
    Predicate.hasProperty(value, "maybeExpiresAt") &&
    isExpiry(value.maybeExpiresAt) &&
    Predicate.hasProperty(value, "refreshable") &&
    typeof value.refreshable === "boolean";

  /** A usable blob can still have invalid metadata. End it before refusing to store the credential. */
  const endMalformedCredential = async (value: unknown): Promise<void> => {
    if (!hasBlob(value)) return;
    const opened = openedBlob(value.blob);
    if (!isRefused(opened)) await end(opened);
  };

  /**
   * The refusal of a call that used `used`. When the system no longer accepts that sign-in, the account is marked
   * expired first, unless another credential was stored since the call read it.
   */
  async function refusalOf(ctx: ConnectionCtx, id: Connection, used: Sealed, ran: NotRan): Promise<Refused> {
    if (ran.signInExpired) await ctx.runMutation(own.expireSignIn, { connection: id, was: used.sealed });
    return ran.refusal;
  }

  /** Renews a credential whose turn this call has, and stores it before anyone uses it. A refusal says why it couldn't. */
  async function refresh(ctx: ConnectionCtx, id: Connection, stored: Sealed): Promise<Option.Option<Refused>> {
    const refreshed = await refreshOrRefuse(ctx, id, stored);
    if (refreshed === "stored") return Option.none();
    // Nothing else will move the connection on, so the next call may try at once.
    await ctx.runMutation(own.releaseRefresh, { connection: id, sealed: stored.sealed }).catch(() => {});
    return Option.some(refreshed);
  }

  async function refreshOrRefuse(ctx: ConnectionCtx, id: Connection, stored: Sealed): Promise<"stored" | Refused> {
    if (isLocalSystem(system)) return refusedBecause(`${system.system} is an org-local connector with no external credential`);
    const previous = await openedOf(stored);
    if (isRefused(previous)) return previous;
    const ran = await runSystem("refreshing the sign-in", inDeclaredWords("refreshing the sign-in", refusals), () => system.refresh({ blob: previous.blob }));
    if (!ran.ok) return await refusalOf(ctx, id, stored, ran);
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
    const kept = await ctx
      .runMutation(own.reseal, {
        connection: id,
        was: stored.sealed,
        sealed: sealed.sealed,
        keyVersion: sealed.keyVersion,
        ...encodeExpiry({ expiresAt: renewed.maybeExpiresAt }),
        refreshable: renewed.refreshable,
      })
      .catch(() => "unstored" as const);
    if (kept === "unstored") return await abandon("the refreshed credential couldn't be stored");
    return kept === "kept" ? "stored" : await abandon("the connection was replaced or ended while its credential was refreshed");
  }

  type Allowed = Extract<Infer<typeof sealedOfResult>, { status: "allowed" }>;
  type AccessRequest = { readonly connection: Connection; readonly organization: string; readonly checks: ReadonlyArray<AccessCheck> };

  /** Shared connection, reach, and enabled-resource check over `ctx.db`: used by `connection.sealedOf`, actions, mutations, and queries. */
  async function checkConnectionAccess(ctx: ReadCtx, args: Infer<typeof sealedOfArgs>): Promise<Infer<typeof sealedOfResult>> {
    const maybeConnection = await connectionOf(ctx, args.connection, args.organization);
    // The same words for another organization's connection as for none, so it says nothing about theirs.
    if (Option.isNone(maybeConnection)) return refusedBecause(NO_CONNECTION);
    const { found, reach: permittedReach } = maybeConnection.value;
    const maybeTarget = Option.fromUndefinedOr(args.target);
    if (Option.exists(maybeTarget, (target) => !serves(found, permittedReach, target))) return refusedBecause(NO_CONNECTION);
    const checks = Option.getOrElse(Option.fromUndefinedOr(args.checks), () => []);
    for (const check of checks) {
      const maybeReach = Option.fromUndefinedOr(check.reach);
      if (Option.isSome(maybeReach) && !reachIncludes(permittedReach, maybeReach.value, ignoresCaseForType(check.resourceType))) {
        return refusedBecause(`the connection doesn't reach "${maybeReach.value}"`);
      }
      if (!enables(found, check.resourceType)) return refusedBecause(`${labelOf(check.resourceType)} isn't enabled on this connection`);
    }
    return { status: "allowed" as const, connection: sealedFields(found), reach: permittedReach };
  }

  /** Repeat the same ownership, reach, and enabled-resource checks after every wait and refresh before opening the credential. */
  async function openCurrent<A extends { readonly connection: Sealed }>({
    ctx,
    connection,
    read,
  }: {
    readonly ctx: ConnectionCtx;
    readonly connection: Connection;
    readonly read: () => Promise<A | Refused>;
  }): Promise<{ readonly opened: Opened; readonly allowed: A } | Refused> {
    let refreshedOnce = false;
    for (let waits = 0; ; waits += 1) {
      const allowed = await read();
      if (isRefused(allowed)) return allowed;
      const { refreshable, sealed } = allowed.connection;
      const lasts = Option.match(Option.fromNullOr(allowed.connection.expiresAt), {
        onNone: () => true,
        onSome: (expiresAt) => expiresAt - Date.now() >= REFRESH_BEFORE_MS,
      });
      if (refreshedOnce || !refreshable || lasts) {
        const opened = await openedOf(allowed.connection);
        return isRefused(opened) ? opened : { opened, allowed };
      }
      const claim = await ctx.runMutation(own.beginRefresh, { connection, sealed, now: Date.now() });
      if (claim === "mine") {
        const maybeFailed = await refresh(ctx, connection, allowed.connection);
        if (Option.isSome(maybeFailed)) return maybeFailed.value;
        refreshedOnce = true;
      } else {
        if (waits >= REFRESH_WAITS) return refusedBecause("another call is refreshing the connection's credential");
        await new Promise((resolve) => setTimeout(resolve, REFRESH_WAIT_MS));
      }
    }
  }

  /** The credential of a connection the organization may use. */
  const storedOf = (ctx: ConnectionCtx, asked: Infer<typeof sealedOfArgs>): Promise<Allowed | Refused> => ctx.runQuery(own.sealedOf, asked);

  /**
   * For connector-owned cleanup of a recorded resource. The provider must verify the stored
   * resource identity and ownership before use. Never register this method as a component function.
   */
  async function maintainStoredResource(
    ctx: ConnectionCtx,
    { connection, organization, resourceType, id }: { readonly connection: Connection; readonly organization: string } & Infer<typeof storedTarget>,
    run: (input: { readonly token: Token }) => Effect.Effect<void, SystemError>,
  ): Promise<{ readonly status: "maintained" } | Refused> {
    if (isLocalSystem(system)) return refusedBecause(`${system.system} is an org-local connector with no external credential`);
    const current = await openCurrent({
      ctx,
      connection,
      read: () => storedOf(ctx, { connection, organization, target: { resourceType, id } }),
    });
    if (isRefused(current)) return current;
    const doing = "maintaining a stored resource";
    const ran = await runSystem(doing, inDeclaredWords(doing, refusals), () => run({ token: current.opened.token }));
    if (!ran.ok) return await refusalOf(ctx, connection, current.allowed.connection, ran);
    return Predicate.isUndefined(ran.value) ? { status: "maintained" } : refusedBecause(`${doing} gave an unexpected answer`);
  }

  type WithAnswer<Shape extends GenericValidator> = { readonly answer: unknown; readonly validator: Shape | typeof refused };
  type Finished<Shape extends GenericValidator> = WithAnswer<Shape> & typeof ScopedIssuance.Type;

  /**
   * Checks organization ownership, reach, and enabled resource types for `asked`, then gives the opened token (or local
   * call context for `auth: "none"`) to `run`; what it refuses never reached the system.
   */
  async function withToken<Answer, Shape extends GenericValidator>(
    ctx: ActionCtx,
    asked: AccessRequest,
    doing: string,
    run: (call: SystemCall<Token> | SystemLocalCall) => Effect.Effect<Answer, SystemError>,
    finish: (answer: Answer, reach: ReadonlyArray<string>) => Finished<Shape>,
  ): Promise<Infer<Shape> | Refused> {
    const accessArgs = { connection: asked.connection, organization: asked.organization, checks: [...asked.checks] };
    if (isLocalSystem(system)) {
      const allowed = await storedOf(ctx, accessArgs);
      if (isRefused(allowed)) return allowed;
      const localCall: SystemLocalCall = { ctx, connection: asked.connection, organization: asked.organization, reach: allowed.reach };
      const ran = await runSystem(doing, inItsWords(doing, []), () => run(localCall));
      if (!ran.ok) return ran.refusal;
      try {
        if (isRefused(ran.value)) return answered(doing, refused, [], refusedBecause(ran.value.reason));
        const finished = finish(ran.value, allowed.reach);
        return answered(doing, finished.validator, [], finished.answer);
      } catch {
        return refusedBecause(`${doing} gave an answer that can't be returned`);
      }
    }
    const current = await openCurrent({ ctx, connection: asked.connection, read: () => storedOf(ctx, accessArgs) });
    if (isRefused(current)) return current;
    const {
      allowed,
      opened: { token, secrets },
    } = current;
    const externalCall: SystemCall<Token> = { token, ctx, connection: asked.connection, organization: asked.organization, reach: allowed.reach };
    const ran = await runSystem(doing, inItsWords(doing, secrets), () => run(externalCall));
    if (!ran.ok) return await refusalOf(ctx, asked.connection, allowed.connection, ran);
    try {
      // A refusal the system answers with is built anew, so nothing else it put there goes with it.
      if (isRefused(ran.value)) return answered(doing, refused, secrets, refusedBecause(ran.value.reason));
      const finished = finish(ran.value, allowed.reach);
      return answered(doing, finished.validator, secrets, finished.answer, {
        names: Option.getOrElse(Option.fromUndefinedOr(finished.allowScopedSecrets), () => []),
        tokenSecrets: current.opened.tokenSecrets,
      });
    } catch {
      return refusedBecause(`${doing} gave an answer that can't be returned`);
    }
  }

  /** The connection an id's text names, or none: text that is no id of one, or one that is gone. */
  async function connectionNamed(ctx: ReadCtx, text: Connection): Promise<Option.Option<StoredConnection>> {
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("connections", text));
    return Option.isNone(maybeId) ? Option.none() : Option.fromNullOr(await ctx.db.get(maybeId.value));
  }

  /** The connection an id's text names and the part of it `organization` may use, or none where it may use none of it. */
  async function connectionOf(
    ctx: ReadCtx,
    text: Connection,
    organization: string,
  ): Promise<Option.Option<{ readonly found: StoredConnection; readonly reach: Array<string> }>> {
    const maybeFound = await connectionNamed(ctx, text);
    if (Option.isNone(maybeFound)) return Option.none();
    const found = maybeFound.value;
    return Option.map(await reachOf(ctx, found, organization), (reach) => ({ found, reach }));
  }

  const useOfConnection = async (ctx: ReadCtx, organization: string, connectionId: ConnectionId) =>
    Option.fromNullOr(
      await ctx.db
        .query("connectionUses")
        .withIndex("by_organization_system_and_connection", (q) =>
          q.eq("organization", organization).eq("system", system.system).eq("connection", connectionId),
        )
        .unique(),
    );

  const MAX_CONNECTION_ROWS = 256;
  const DELETE_BATCH = 256;

  /**
   * Every connection the organization may use: what decides whether another account may attach to it, and what it is shown
   * to choose and disconnect from. Throws where there are too many to read whole, so a mutation that asks changes nothing.
   */
  async function connectionsOf(ctx: ReadCtx, organization: string): Promise<Array<StoredConnection>> {
    const [maybeDirect, maybeUses] = await Promise.all([
      everyRow(ctx.db.query("connections").withIndex("by_organization_and_system", (q) => q.eq("organization", organization).eq("system", system.system))),
      everyRow(ctx.db.query("connectionUses").withIndex("by_organization_and_system", (q) => q.eq("organization", organization).eq("system", system.system))),
    ]);
    if (Option.isNone(maybeDirect) || Option.isNone(maybeUses)) throw new Error(tooManyToRead("connections this organization may use"));
    const shared = await Promise.all(maybeUses.value.map(async ({ connection }) => Option.fromNullOr(await ctx.db.get(connection))));
    const notShared = maybeDirect.value.filter((found) => !isShared(found));
    return [...notShared, ...Arr.getSomes(shared).filter((found) => isShared(found) && found.system === system.system)];
  }

  /** The part of the connection's reach `organization` may use; none for a connection that isn't its own and doesn't serve it. */
  async function reachOf(ctx: ReadCtx, found: StoredConnection, organization: string): Promise<Option.Option<Array<string>>> {
    if (!isShared(found)) return found.organization === organization ? Option.some(found.reach) : Option.none();
    return Option.map(await useOfConnection(ctx, organization, found._id), ({ reach }) => reach);
  }

  const signerOf = async (ctx: ReadCtx, organization: string) =>
    Option.fromNullOr(
      await ctx.db
        .query("passkeySigners")
        .withIndex("by_organization", (q) => q.eq("organization", organization))
        .unique(),
    );

  const completedStepsOf = (ctx: ReadCtx, id: ConnectionId, organization: string) =>
    ctx.db
      .query("completedSetupSteps")
      .withIndex("by_connection_and_organization", (q) => q.eq("connection", id).eq("organization", organization))
      .take(MAX_CONNECTION_ROWS);

  const stepNamed = (step: string) => Arr.findFirst(setupSteps, (declared) => declared.step === step);

  /** Each step the system declares that applies to this account's connection method, as this organization has it. */
  async function setupOf(ctx: ReadCtx, found: StoredConnection, organization: string, maybeMethod: Option.Option<string>): Promise<Array<SetupStepState>> {
    if (setupSteps.length === 0) return [];
    const applicableSteps = setupSteps.filter((declared) => setupStepAppliesToMethod(declared, maybeMethod));
    if (applicableSteps.length === 0) return [];
    const needsPasskeySigner = applicableSteps.some((declared) => declared._tag === "OrganizationPasskey");
    const needsReach = applicableSteps.some((declared) => declared._tag === "ResourcePicker");
    const [maybeSigner, completed, maybeOrgReach] = await Promise.all([
      needsPasskeySigner ? signerOf(ctx, organization) : Promise.resolve(Option.none()),
      completedStepsOf(ctx, found._id, organization),
      needsReach ? reachOf(ctx, found, organization) : Promise.resolve(Option.none<Array<string>>()),
    ]);
    return applicableSteps.map((declared): SetupStepState => {
      const maybeDone = Arr.findFirst(completed, (one) => one.step === declared.step);
      const done = Option.match(maybeDone, { onNone: () => ({}), onSome: ({ completedAt }) => ({ completedAt }) });
      if (declared._tag === "OrganizationPasskey") {
        const { instructions, maybeUrl } = declared.guide({ organization, account: found.account });
        return {
          _tag: declared._tag,
          step: declared.step,
          rpId: declared.rpId,
          instructions,
          signerConfigured: Option.isSome(maybeSigner),
          ...Option.match(maybeUrl, { onNone: () => ({}), onSome: (url) => ({ url }) }),
          ...done,
        };
      }
      if (declared._tag === "ResourcePicker") {
        const pickedCount = Option.match(maybeOrgReach, {
          onNone: () => 0,
          onSome: (reach) => reach.filter((entry) => entry !== REACH_EVERYTHING).length,
        });
        return {
          _tag: declared._tag,
          step: declared.step,
          resourceType: declared.resourceType,
          label: declared.label,
          instructions: declared.instructions,
          authorization: declared.authorization,
          pickedCount,
          ...done,
        };
      }
      const { keyTitle, instructions, maybeUrl } = declared.guide({ organization, account: found.account });
      return {
        _tag: declared._tag,
        step: declared.step,
        keyTitle,
        instructions,
        ...(Option.isSome(Option.fromUndefinedOr(declared.automate)) ? { canAutomate: true } : {}),
        ...Option.match(maybeUrl, { onNone: () => ({}), onSome: (url) => ({ url }) }),
        ...done,
      };
    });
  }

  const admissionOf = async (ctx: ReadCtx, organization: string) =>
    Option.fromNullOr(
      await ctx.db
        .query("accountAdmission")
        .withIndex("by_organization_and_system", (q) => q.eq("organization", organization).eq("system", system.system))
        .unique(),
    );

  async function rememberIncumbent(ctx: GenericMutationCtx<DataModel>, organization: string, incumbent: ConnectionId) {
    if (Option.isNone(await admissionOf(ctx, organization))) {
      await ctx.db.insert("accountAdmission", { organization, system: system.system, incumbent, active: false });
    }
  }

  async function mayAttach(ctx: GenericMutationCtx<DataModel>, organization: string, maybeCurrent: Option.Option<StoredConnection>): Promise<boolean> {
    const maybeAdmission = await admissionOf(ctx, organization);
    if (Option.exists(maybeAdmission, ({ active }) => active)) return true;
    const attached = await connectionsOf(ctx, organization);
    if (Option.exists(maybeCurrent, (current) => attached.some(({ _id }) => _id === current._id))) return true;
    if (attached.length > 0) return false;
    return Option.match(maybeAdmission, {
      onNone: () => true,
      onSome: (admission) => Option.exists(maybeCurrent, (current) => Option.contains(Option.fromUndefinedOr(admission.incumbent), current._id)),
    });
  }

  /**
   * Removes every completed setup step on the connection for `maybeOrganization`, or all of them when none is named.
   */
  async function removeHeld(ctx: GenericMutationCtx<DataModel>, id: ConnectionId, maybeOrganization: Option.Option<string>) {
    for (;;) {
      const steps = Option.isSome(maybeOrganization)
        ? await ctx.db
            .query("completedSetupSteps")
            .withIndex("by_connection_and_organization", (q) => q.eq("connection", id).eq("organization", maybeOrganization.value))
            .take(DELETE_BATCH)
        : await ctx.db
            .query("completedSetupSteps")
            .withIndex("by_connection_and_organization", (q) => q.eq("connection", id))
            .take(DELETE_BATCH);
      for (const step of steps) await ctx.db.delete(step._id);
      if (steps.length < DELETE_BATCH) break;
    }
  }

  const normalizedConnectedBy = (maybeConnectedBy: Option.Option<string>): Result.Result<Option.Option<string>, Refused> => {
    if (Option.isNone(maybeConnectedBy)) return Result.succeed(Option.none());
    const trimmed = maybeConnectedBy.value.trim();
    return trimmed.length === 0 ? Result.fail(refusedBecause("connectedBy must be a non-empty string")) : Result.succeed(Option.some(trimmed));
  };

  async function connect(
    ctx: ActionCtx,
    args: ConnectionMeta & {
      readonly organization: string;
      readonly reach: ReadonlyArray<string>;
      readonly blob: string;
      readonly requested: ReadonlyArray<ResourceTypeRef>;
      readonly maybeUses: Option.Option<ReadonlyArray<ConnectionUse>>;
    },
  ) {
    const requested = requestedOf(args.requested);
    if (isRefused(requested)) return requested;
    const checkedConnectedBy = normalizedConnectedBy(Option.fromUndefinedOr(args.connectedBy));
    if (Result.isFailure(checkedConnectedBy)) return checkedConnectedBy.failure;
    const connectedByField = Option.match(checkedConnectedBy.success, { onNone: () => ({}), onSome: (value) => ({ connectedBy: value }) });
    if (isLocalSystem(system)) {
      const account = { id: args.organization, name: args.organization };
      const stored = await ctx
        .runMutation(own.store, {
          organization: args.organization,
          system: system.system,
          account,
          reach: [...args.reach],
          resources: [...requested],
          ...Struct.pick(args, ["method"]),
          ...connectedByField,
          ...Option.match(args.maybeUses, { onNone: () => ({}), onSome: (uses) => ({ uses: [...uses] }) }),
          sealed: `auth:none:${crypto.randomUUID()}`,
          keyVersion: 0,
          ...encodeExpiry({ expiresAt: Option.none() }),
          refreshable: false,
        })
        .catch(() => "unstored" as const);
      if (stored === "unstored") return refusedBecause("the connection couldn't be stored");
      if (isRefused(stored)) return stored;
      return { status: "connected" as const, connection: stored.connection, account };
    }
    // The key is tried first: a credential issued and then not sealed would stay valid with nothing holding it.
    const tried = await sealedFor(args.organization, "");
    if (typeof tried === "string") return refusedBecause(SEALING_REASONS[tried]);
    const ran = await runSystem("connecting", inDeclaredWords("connecting", refusals), () =>
      system.exchange({ blob: args.blob, requested, organization: args.organization, maybeMethod: Option.fromUndefinedOr(args.method) }),
    );
    if (!ran.ok) return ran.refusal;
    const exchanged = ran.value;
    if (!Predicate.isObject(exchanged)) return refusedBecause("connecting gave no credential");
    if (!isCredential(exchanged.credential)) {
      await endMalformedCredential(exchanged.credential);
      return refusedBecause("connecting gave no credential");
    }
    const issuedNow = openedBlob(exchanged.credential.blob);
    if (isRefused(issuedNow)) return issuedNow;
    const abandon = async (reason: string): Promise<Refused> => {
      const maybeNotEnded = await end(issuedNow);
      return refusedBecause(
        Option.match(maybeNotEnded, {
          onNone: () => reason,
          onSome: (notEnded) => `${reason}; the credential ${system.system} issued couldn't be ended: ${notEnded.reason}`,
        }),
      );
    };
    const account = answered("connecting", connected.fields.account, [args.blob, ...issuedNow.secrets], exchanged.account);
    if (isRefused(account)) return await abandon(account.reason);
    const covers = answered("connecting", v.array(resourceTypeRef), [args.blob, ...issuedNow.secrets], exchanged.covers);
    if (isRefused(covers)) return await abandon(covers.reason);
    const uncovered = requested.filter((asked) => !covers.some((one) => one.provider === asked.provider && one.resourceType === asked.resourceType));
    if (uncovered.length > 0) {
      return await abandon(`the credential ${system.system} issued doesn't cover ${uncovered.map((asked) => labelOf(asked.resourceType)).join(", ")}`);
    }
    return await keep(ctx, {
      organization: args.organization,
      reach: args.reach,
      maybeUses: args.maybeUses,
      ...Struct.pick(args, ["method"]),
      ...connectedByField,
      account,
      resources: requested,
      opened: issuedNow,
      maybeExpiresAt: exchanged.credential.maybeExpiresAt,
      refreshable: exchanged.credential.refreshable,
      abandon,
    });
  }

  /**
   * Seals and stores an opened credential, then ends the one it replaced. `abandon` is what a failure does with the
   * credential: a sign-in ends the one the system just issued, and an import leaves it to the connector it came from.
   */
  async function keep(
    ctx: ActionCtx,
    args: ConnectionMeta & {
      readonly organization: string;
      readonly reach: ReadonlyArray<string>;
      readonly maybeUses: Option.Option<ReadonlyArray<ConnectionUse>>;
      readonly account: { readonly id: string; readonly name: string };
      readonly resources: ReadonlyArray<ResourceTypeRef>;
      readonly opened: Opened;
      readonly maybeExpiresAt: Option.Option<number>;
      readonly refreshable: boolean;
      readonly abandon: (reason: string) => Promise<Refused>;
    },
  ) {
    const { abandon, opened } = args;
    const sealed = await sealedFor(args.organization, opened.blob);
    if (typeof sealed === "string") return await abandon(SEALING_REASONS[sealed]);
    const stored = await ctx
      .runMutation(own.store, {
        organization: args.organization,
        system: system.system,
        account: args.account,
        reach: [...args.reach],
        resources: [...args.resources],
        ...Struct.pick(args, ["method", "connectedBy"]),
        ...Option.match(args.maybeUses, { onNone: () => ({}), onSome: (uses) => ({ uses: [...uses] }) }),
        sealed: sealed.sealed,
        keyVersion: sealed.keyVersion,
        ...encodeExpiry({ expiresAt: args.maybeExpiresAt }),
        refreshable: args.refreshable,
      })
      .catch(() => "unstored" as const);
    if (stored === "unstored") return await abandon("the connection couldn't be stored");
    if (isRefused(stored)) return await abandon(stored.reason);
    const answer = { status: "connected" as const, connection: stored.connection, account: args.account };
    const maybeReplaced = Option.fromNullOr(stored.replaced);
    if (Option.isNone(maybeReplaced)) return answer;
    const previous = await openedOf(maybeReplaced.value);
    if (isRefused(previous)) return { ...answer, previousNotEnded: previous.reason };
    // The same token stored again is the one now in use.
    if (JSON.stringify(previous.token) === JSON.stringify(opened.token)) return answer;
    return Option.match(await end(previous), { onNone: () => answer, onSome: (notEnded) => ({ ...answer, previousNotEnded: notEnded.reason }) });
  }

  /**
   * Reads a list of organizations a shared sign-in serves, or refuses it. One serves at most `MOST_ROWS`, so that the
   * organizations it serves can always be read whole and any of them taken off it.
   */
  const usesOf = (asked: ReadonlyArray<ConnectionUse>, pickerBacked: boolean): Array<ConnectionUse> | Refused => {
    if (asked.length > MOST_ROWS) return refusedBecause(`a sign-in serves at most ${MOST_ROWS} organizations`);
    const uses: ConnectionUse[] = [];
    const seen = new Set<string>();
    for (const use of asked) {
      const maybeReach = parsedReach(use.reach, { allowEmpty: pickerBacked, allowWildcard: false, ignoresCase: !anyTypeCaseSensitive });
      if (pickerBacked && use.reach.includes(REACH_EVERYTHING)) return refusedBecause(PICKER_WILDCARD_REACH);
      if (!use.organization || seen.has(use.organization) || Option.isNone(maybeReach)) {
        return refusedBecause("the sign-in needs distinct organizations with a named reach");
      }
      seen.add(use.organization);
      uses.push({ organization: use.organization, reach: maybeReach.value });
    }
    return uses.length === 0 ? refusedBecause("the sign-in needs an owner and at least one organization") : uses;
  };

  type AutomationRequest = "start" | { readonly requestId: string };

  function runSetupStep(ctx: ActionCtx, args: StartSetupStepArgs, operation: "prove"): Promise<Infer<typeof setupStepAnswer>>;
  function runSetupStep(ctx: ActionCtx, args: StartSetupStepArgs, operation: AutomationRequest): Promise<SetupStepFlowAnswer>;
  async function runSetupStep(ctx: ActionCtx, args: StartSetupStepArgs, operation: "prove" | AutomationRequest): Promise<SetupStepFlowAnswer> {
    const { connection: id, organization, step } = args;
    const maybeStep = stepNamed(step);
    if (Option.isNone(maybeStep)) return refusedBecause(`${system.system} has no setup step "${step}"`);
    const declared = maybeStep.value;
    if (declared._tag === "ResourcePicker") {
      return refusedBecause("use startResourcePicker and confirmResourcePicker for resource picker setup steps");
    }
    const maybeAutomate = declared._tag === "OrganizationSshKey" ? Option.fromUndefinedOr(declared.automate) : Option.none();
    if (operation !== "prove" && Option.isNone(maybeAutomate)) {
      return refusedBecause(`the setup step "${step}" does not support automated setup`);
    }
    const maybeSshPublicKey = Option.filter(Option.fromUndefinedOr(args.sshPublicKey), (key) => key.trim() !== "");
    if (declared._tag === "OrganizationSshKey" && Option.isNone(maybeSshPublicKey)) {
      return refusedBecause("this setup step requires the organization's SSH public key");
    }
    const found = await ctx.runQuery(own.status, { connection: id, organization });
    if (found.status !== "connected") return found;
    if (Option.isSome(Option.fromUndefinedOr(declared.methods))) {
      const accounts = await ctx.runQuery(own.forOrganization, { organization });
      const maybeAccount = Arr.findFirst(accounts, (one) => one.connection === id);
      if (Option.isNone(maybeAccount)) return { status: "missing" };
      if (!setupStepAppliesToMethod(declared, Option.fromUndefinedOr(maybeAccount.value.method))) {
        return refusedBecause(`the setup step "${step}" does not apply to this connection`);
      }
    }
    const current = await openCurrent({ ctx, connection: id, read: () => storedOf(ctx, { connection: id, organization }) });
    if (isRefused(current)) return current;
    const { token, secrets } = current.opened;
    const input = { token, ctx, connection: id, organization, account: found.account };
    if (operation === "prove") {
      const doing = "checking the setup step";
      const ran = await runSystem(doing, inItsWords(doing, secrets), () =>
        declared._tag === "OrganizationPasskey" ? declared.prove(input) : declared.prove({ ...input, sshPublicKey: Option.getOrThrow(maybeSshPublicKey) }),
      );
      if (!ran.ok) return await refusalOf(ctx, id, current.allowed.connection, ran);
    } else {
      const doing = "automating the setup step";
      const automate = Option.getOrThrow(maybeAutomate);
      const call = { ...input, sshPublicKey: Option.getOrThrow(maybeSshPublicKey) };
      // A temporary credential is unknown to secretsOf. Never relay a provider's error text or an unchecked result.
      const ran = await runSystem(doing, inDeclaredWords(doing, refusals), () =>
        Effect.map(operation === "start" ? automate.start(call) : automate.poll({ ...call, requestId: operation.requestId }), (outcome) =>
          answered(doing, setupStepFlowOutcome, secrets, outcome),
        ),
      );
      if (!ran.ok) return await refusalOf(ctx, id, current.allowed.connection, ran);
      if (ran.value.status !== "completed") return ran.value;
    }
    await ctx.runMutation(own.recordSetupStep, { connection: id, organization, step });
    return { status: "completed" };
  }

  /** The `connection.ts` module every connector has. */
  const connectionFunctions = {
    /** Exchanges and seals the sign-in for one organization. */
    connect: action({
      args: connectionConnectArgs.fields,
      returns: v.union(connected, refused),
      handler: async (ctx, args) => {
        const pickerBacked = hasResourcePickerFor(Option.fromUndefinedOr(args.method));
        const maybeReach = parsedReach(args.reach, { allowEmpty: pickerBacked, allowWildcard: !pickerBacked, ignoresCase: !anyTypeCaseSensitive });
        if (Option.isNone(maybeReach)) {
          if (pickerBacked && args.reach.includes(REACH_EVERYTHING)) return refusedBecause(PICKER_WILDCARD_REACH);
          return refusedBecause("the connection's reach is empty or isn't a list of names");
        }
        return await connect(ctx, { ...args, reach: maybeReach.value, maybeUses: Option.none() });
      },
    }),
    /** One sign-in for an account, serving only the organizations and reach the installing app authorizes. */
    connectShared: action({
      args: { owner: v.string(), uses: v.array(connectionUse), ...Struct.pick(connectionConnectArgs.fields, ["blob", "requested", "method", "connectedBy"]) },
      returns: v.union(connected, refused),
      handler: async (ctx, args) => {
        const pickerBacked = hasResourcePickerFor(Option.fromUndefinedOr(args.method));
        const uses = usesOf(args.uses, pickerBacked);
        if (isRefused(uses)) return uses;
        if (!args.owner) return refusedBecause("the sign-in needs an owner and at least one organization");
        return await connect(ctx, {
          organization: `account:${args.owner}`,
          reach: [],
          ...Struct.pick(args, ["blob", "requested", "method", "connectedBy"]),
          maybeUses: Option.some(uses),
        });
      },
    }),
    /**
     * What a new sign-in for `requested` asks the system for, and its warning. With `replacing`, the connection a new
     * sign-in of the same account replaces, the warning also names each resource type that connection enables and
     * `requested` leaves out, which stops working once the new credential is stored.
     */
    request: query({
      args: connectionRequestArgs.fields,
      returns: v.union(credentialRequest, refused),
      handler: async (ctx, args) => {
        const { requested } = args;
        const maybeReplacing = Option.fromUndefinedOr(args.replacing);
        const maybeMethod = Option.fromUndefinedOr(args.method);
        const asked = request(requested, maybeMethod);
        if (isRefused(asked) || Option.isNone(maybeReplacing)) return asked;
        const maybeConnection = await connectionOf(ctx, maybeReplacing.value.connection, maybeReplacing.value.organization);
        if (Option.isNone(maybeConnection)) return refusedBecause(NO_CONNECTION);

        const enabled = enabledOf(maybeConnection.value.found);
        const dropped = resourceTypes
          .filter(
            ({ provider, resourceType }) =>
              enabled.some((one) => one.provider === provider && one.resourceType === resourceType) &&
              !requested.some((one) => one.provider === provider && one.resourceType === resourceType),
          )
          .map(({ label }) => label);
        if (dropped.length === 0) return asked;

        const labels = new Intl.ListFormat("en", { type: "conjunction" }).format(dropped);
        return { ...asked, warning: `${asked.warning} If you replace this sign-in, you’ll lose access to ${labels}.` };
      },
    }),
    store: internalMutation({
      args: storeArgs.fields,
      returns: storeResult,
      handler: async (ctx, args) => {
        const { organization, account } = args;
        const maybeUses = Option.fromUndefinedOr(args.uses);
        if (args.system !== system.system) return refusedBecause("the connection belongs to another system");
        const shared = Option.isSome(maybeUses);
        const maybeExisting = Option.fromNullOr(
          await ctx.db
            .query("connections")
            .withIndex("by_owner_system_and_account", (q) => q.eq("organization", organization).eq("system", args.system).eq("account.id", account.id))
            .unique(),
        );
        if (Option.exists(maybeExisting, (existing) => isShared(existing) !== shared)) throw new Error("a different sign-in uses that name");
        // Read whole before anything is written: an organization past a cut would keep its use and setup steps.
        const maybePrevious =
          Option.isSome(maybeUses) && Option.isSome(maybeExisting)
            ? await everyRow(ctx.db.query("connectionUses").withIndex("by_connection", (q) => q.eq("connection", maybeExisting.value._id)))
            : Option.some<Array<DataModel["connectionUses"]["document"]>>([]);
        if (Option.isNone(maybePrevious)) return refusedBecause(tooManyToRead("organizations on this sign-in"));
        const requiresActivation = input.requireAccountActivation();
        const organizations = Option.match(maybeUses, { onNone: () => [organization], onSome: (uses) => uses.map((use) => use.organization) });
        if (requiresActivation) {
          for (const served of organizations) {
            if (!(await mayAttach(ctx, served, maybeExisting))) return refusedBecause(ACCOUNT_ADMISSION_CLOSED);
          }
        }
        const stored = { ...Struct.omit(args, ["organization", "uses"]), refreshLockedUntil: 0, connectedAt: Date.now() };
        const id = Option.isSome(maybeExisting)
          ? maybeExisting.value._id
          : await ctx.db.insert("connections", { ...stored, organization, ...(shared ? { shared: true as const } : {}) });
        if (Option.isSome(maybeExisting)) await ctx.db.replace(id, { ...Struct.omit(accepted(maybeExisting.value), ["method", "connectedBy"]), ...stored });
        if (requiresActivation) {
          for (const served of organizations) await rememberIncumbent(ctx, served, id);
        }
        if (Option.isSome(maybeUses)) {
          const uses = maybeUses.value;
          const previous = maybePrevious.value;
          // Every organization taken off loses its use and setup steps in this one transaction. Where that is more
          // than one Convex transaction may do, Convex refuses the whole call, and nothing changes.
          const served = new Set(uses.map((use) => use.organization));
          for (const old of previous) {
            if (served.has(old.organization)) continue;
            if (requiresActivation) await rememberIncumbent(ctx, old.organization, id);
            await ctx.db.delete(old._id);
            await removeHeld(ctx, id, Option.some(old.organization));
          }
          const previousOf = new Map(previous.map((old) => [old.organization, old]));
          for (const use of uses) {
            const maybeOld = Option.fromUndefinedOr(previousOf.get(use.organization));
            if (Option.isNone(maybeOld)) await ctx.db.insert("connectionUses", { ...use, connection: id, system: system.system });
            else await ctx.db.patch(maybeOld.value._id, { reach: use.reach });
          }
        }
        return { connection: id, ...encodeReplaced({ replaced: Option.map(maybeExisting, sealedFields) }) };
      },
    }),
    /** The installing app opens admission after reconciling its legacy resource pins. */
    activateAdditionalAccounts: mutation({
      args: { organization: v.string() },
      returns: v.null(),
      handler: async (ctx, { organization }) => {
        const maybeAdmission = await admissionOf(ctx, organization);
        if (Option.isNone(maybeAdmission)) {
          await ctx.db.insert("accountAdmission", { organization, system: system.system, active: true });
        } else if (!maybeAdmission.value.active) {
          await ctx.db.patch(maybeAdmission.value._id, { active: true });
        }
      },
    }),
    additionalAccountsActive: query({
      args: { organization: v.string() },
      returns: v.boolean(),
      handler: async (ctx, { organization }) => Option.exists(await admissionOf(ctx, organization), ({ active }) => active),
    }),
    status: query({
      args: statusArgs.fields,
      returns: statusResult,
      handler: async (ctx, args) =>
        Option.match(await connectionOf(ctx, args.connection, args.organization), {
          onNone: () => ({ status: "missing" as const }),
          onSome: ({ found }) => ({ status: "connected" as const, ...Struct.pick(found, ["account", "expiresAt"]) }),
        }),
    }),
    /** Only callers that can identify one connection may continue without an explicit connection id. */
    ofOrganization: query({
      args: { organization: v.string() },
      returns: v.union(v.object({ status: v.literal("connected"), connection }), missing, refused),
      handler: async (ctx, { organization }) => {
        const found = await connectionsOf(ctx, organization);
        if (found.length > 1) return refusedBecause("more than one connection is available; select a connection");
        return Option.match(Arr.head(found), {
          onNone: () => ({ status: "missing" as const }),
          onSome: ({ _id }) => ({ status: "connected" as const, connection: _id }),
        });
      },
    }),
    /** Accounts the organization may use, each with its status and setup steps, without opening the credential. */
    forOrganization: query({
      args: { organization: v.string() },
      returns: v.array(connectedAccount),
      handler: async (ctx, { organization }) => {
        const listed = (await connectionsOf(ctx, organization)).map(async (found) => {
          const maybeMethod = methodOf(found);
          const maybeConnectedBy = Option.fromUndefinedOr(found.connectedBy);
          const setup = await setupOf(ctx, found, organization, maybeMethod);
          return {
            connection: found._id,
            ...Struct.pick(found, ["account", "expiresAt"]),
            ...Option.match(maybeMethod, { onNone: () => ({}), onSome: (method) => ({ method }) }),
            ...Option.match(maybeConnectedBy, { onNone: () => ({}), onSome: (connectedBy) => ({ connectedBy }) }),
            resources: [...enabledOf(found)],
            status: accountStatusOf({ signInExpired: isExpired(found), setup }),
            setup,
          };
        });
        return await Promise.all(listed);
      },
    }),
    /** The resource types the connector has, with their provider: what a binding may name. */
    types: query({
      args: {},
      returns: v.array(v.object({ provider: v.string(), type: v.string(), permissions: v.array(v.string()) })),
      handler: async () => resourceTypes.map(({ provider, resourceType, permissions }) => ({ provider, type: resourceType, permissions: [...permissions] })),
    }),
    /** The providers and serialized resource-type schemas the connector implements, for dynamic CLI and app discovery. */
    schema: query({
      args: {},
      returns: v.array(providerSchema),
      handler: async () => providerSchemas,
    }),
    /** The connection options the connector declares (empty for single-option legacy or org-local connectors). */
    options: query({
      args: {},
      returns: v.array(serializedConnectionOption),
      handler: async () => serializedOptions,
    }),
    /** The setup steps the connector declares across its connection methods, for dynamic UI and CLI flow discovery. */
    setupSteps: query({
      args: {},
      returns: v.array(setupStepDescriptor),
      handler: async () => serializedSetupStepDescriptors,
    }),
    /** Ends the credential at the system, then forgets it and its setup steps. Failing to end it keeps the connection, to be tried again. */
    disconnect: action({
      // `forgetUnreadable`: its owner's word to forget one whose credential can't be opened, told it may still be valid.
      args: { connection, organization: v.string(), forgetUnreadable: v.optional(v.boolean()) },
      returns: v.union(disconnected, missing, refused),
      handler: async (ctx, args) => {
        for (let tries = 0; tries < DISCONNECT_TRIES; tries += 1) {
          const access = await ctx.runQuery(own.sealedOf, { connection: args.connection, organization: args.organization });
          if (isRefused(access)) return { status: "missing" as const };
          const read = access.connection;
          if (isShared(read)) {
            const detached = await ctx.runMutation(own.forget, { connection: args.connection, was: read.sealed, organization: args.organization });
            if (detached === "replaced") continue;
            return { status: "disconnected" as const };
          }
          if (isLocalSystem(system)) {
            if ((await ctx.runMutation(own.forget, { connection: args.connection, was: read.sealed })) === "forgotten")
              return { status: "disconnected" as const };
            continue;
          }
          const opened = await openedOf(read);
          if (isRefused(opened)) {
            if (!Option.contains(Option.fromUndefinedOr(args.forgetUnreadable), true)) return opened;
            if ((await ctx.runMutation(own.forget, { connection: args.connection, was: read.sealed })) === "replaced") continue;
            return { status: "disconnected" as const, notEnded: opened.reason };
          }
          const maybeBeforeEnd = Option.fromUndefinedOr(system.beforeEnd);
          if (Option.isSome(maybeBeforeEnd)) {
            const cleanup = { ctx, connection: args.connection, token: opened.token };
            // Cleanup is best effort. Never relay a failure that could contain a connector's own secrets.
            await runSystem(
              "cleaning up the connection",
              () => "connection cleanup failed",
              () => maybeBeforeEnd.value.call(system, cleanup),
            );
          }
          const maybeNotEnded = await end(opened);
          if (Option.isSome(maybeNotEnded)) return maybeNotEnded.value;
          // Another sign-in stored meanwhile is still valid, so it is ended before it is forgotten.
          if ((await ctx.runMutation(own.forget, { connection: args.connection, was: read.sealed })) === "forgotten")
            return { status: "disconnected" as const };
        }
        return refusedBecause("the connection kept being replaced while it was ended");
      },
    }),
    forget: internalMutation({
      args: forgetArgs.fields,
      returns: forgetResult,
      handler: async (ctx, args) => {
        const maybeFound = await connectionNamed(ctx, args.connection);
        if (Option.isNone(maybeFound)) return "forgotten" as const;
        const found = maybeFound.value;
        const id = found._id;
        if (found.sealed !== args.was) return "replaced" as const;
        if (isShared(found)) {
          const maybeOrganization = Option.fromUndefinedOr(args.organization);
          if (Option.isNone(maybeOrganization)) return "replaced" as const;
          const organization = maybeOrganization.value;
          const maybeUse = await useOfConnection(ctx, organization, id);
          if (Option.isSome(maybeUse)) {
            if (input.requireAccountActivation()) await rememberIncumbent(ctx, organization, id);
            await ctx.db.delete(maybeUse.value._id);
            await removeHeld(ctx, id, Option.some(organization));
          }
          return "forgotten" as const;
        }
        if (input.requireAccountActivation()) await rememberIncumbent(ctx, found.organization, id);
        await removeHeld(ctx, id, Option.none());
        await ctx.db.delete(id);
        return "forgotten" as const;
      },
    }),
    /** Drains legacy rows from the deprecated `grants` table in bounded batches before a later release removes the table. */
    clearGrants: mutation({
      args: clearGrantsArgs.fields,
      returns: clearGrantsResult,
      handler: async (ctx, args) => {
        const requested = Option.getOrElse(Option.fromUndefinedOr(args.limit), () => 256);
        const batchSize = Number.isFinite(requested) ? Math.min(512, Math.max(1, Math.floor(requested))) : 256;
        const rows = await ctx.db
          .query("grants")
          .withIndex("by_creation_time")
          .take(batchSize + 1);
        const toDelete = rows.slice(0, batchSize);
        for (const row of toDelete) await ctx.db.delete(row._id);
        return { deleted: toDelete.length, done: rows.length <= batchSize };
      },
    }),
    /** A job's credential for one resource grant. */
    issue: action({
      args: connectionIssueArgs.fields,
      returns: v.union(issued, unavailable, refused),
      handler: async (ctx, args) => {
        const { resourceType, instance, permission } = args.grant;
        const maybeType = typeNamed(resourceType);
        if (Option.isNone(maybeType)) return refusedBecause(`${system.system} has no resource type of that name`);
        if (!maybeType.value.permissions.includes(permission)) {
          return refusedBecause(`${system.system} has no permission "${permission}" on "${resourceType}"`);
        }
        if (instance === EVERY_INSTANCE) return refusedBecause("a credential is made for one resource, never every one");
        const maybeParsed = idOf(maybeType.value.id, instance);
        if (Option.isNone(maybeParsed)) return badId(resourceType);
        const parsed = maybeParsed.value;
        const asked: AccessRequest = {
          connection: args.connection,
          organization: args.organization,
          checks: [{ resourceType, reach: parsedReachOf(maybeType.value.id, parsed) }],
        };
        if (isLocalSystem(system)) {
          const allowed = await storedOf(ctx, { connection: asked.connection, organization: asked.organization, checks: [...asked.checks] });
          if (isRefused(allowed)) return allowed;
          return { status: "unavailable" as const, reason: `${system.system} is an org-local connector and issues no external job credentials` };
        }
        const runIssue = (call: SystemCall<Token> | SystemLocalCall): Effect.Effect<SystemJobCredential, SystemError> => {
          if (!Predicate.hasProperty(call, "token")) {
            return Effect.fail({ _tag: "SystemFailure", message: "missing token", maybeCode: Option.none() });
          }
          return system.issue({ ...call, grant: { resourceType, permission, instance: parsed.id }, job: args.job });
        };
        return await withToken(ctx, asked, "making the credential", runIssue, issuedOnWire);
      },
    }),
    /** What the functions here call on one another. Internal: no installing app can reach them, or the sealed value. */
    sealedOf: internalQuery({
      args: sealedOfArgs.fields,
      returns: sealedOfResult,
      handler: (ctx, args) => checkConnectionAccess(ctx, args),
    }),
    /**
     * A connection as it is sealed, for the installing app to import into another connector component of the same
     * server (`importSealed`). The value stays sealed under CONNECTION_KEY and bound to this system: no plaintext leaves.
     */
    exportSealed: query({
      args: { connection, organization: v.string() },
      returns: v.union(connectionExported, v.null()),
      handler: async (ctx, args) => {
        const maybeConnection = await connectionOf(ctx, args.connection, args.organization);
        if (Option.isNone(maybeConnection)) return;
        const { found } = maybeConnection.value;
        const maybeConnectedBy = Option.fromUndefinedOr(found.connectedBy);
        const exported = {
          ...Struct.pick(found, ["organization", "system", "sealed", "keyVersion", "expiresAt", "refreshable", "account", "reach"]),
          ...Option.match(maybeConnectedBy, { onNone: () => ({}), onSome: (connectedBy) => ({ connectedBy }) }),
          resources: [...enabledOf(found)],
        };
        if (!isShared(found)) return exported;
        // The import serves only the organizations listed here, so a cut list would take the rest off its copy.
        const maybeUses = await everyRow(ctx.db.query("connectionUses").withIndex("by_connection", (q) => q.eq("connection", found._id)));
        if (Option.isNone(maybeUses)) throw new Error(tooManyToRead("organizations on this sign-in"));
        return { ...exported, uses: maybeUses.value.map(({ organization, reach }) => ({ organization, reach })) };
      },
    }),
    /**
     * Stores a connection `fromSystem`'s component sealed under the same CONNECTION_KEY, re-sealed bound to this system,
     * serving `resources`. The credential is opened only here. A failure leaves it valid, since the other component
     * still holds it; storing it over this account's earlier connection ends that one, as a sign-in does.
     */
    importSealed: action({
      args: connectionImportArgs.fields,
      returns: v.union(connected, refused),
      handler: async (ctx, args) => {
        if (isLocalSystem(system)) return refusedBecause(`${system.system} is an org-local connector and cannot import sealed external credentials`);
        const resources = requestedOf(args.resources);
        if (isRefused(resources)) return resources;
        const checkedConnectedBy = normalizedConnectedBy(Option.fromUndefinedOr(args.connectedBy));
        if (Result.isFailure(checkedConnectedBy)) return checkedConnectedBy.failure;
        const pickerBacked = hasResourcePickerFor(Option.fromUndefinedOr(args.method));
        const maybeAsked = Option.fromUndefinedOr(args.uses);
        const uses = Option.isSome(maybeAsked) ? usesOf(maybeAsked.value, pickerBacked) : [];
        if (isRefused(uses)) return uses;
        const maybeUses = Option.map(maybeAsked, () => uses);
        // A shared sign-in has no reach of its own: each organization it serves has one.
        const maybeReach = Option.isSome(maybeUses)
          ? Option.some([])
          : parsedReach(args.reach, { allowEmpty: pickerBacked, allowWildcard: !pickerBacked, ignoresCase: !anyTypeCaseSensitive });
        if (Option.isNone(maybeReach)) {
          if (pickerBacked && args.reach.includes(REACH_EVERYTHING)) return refusedBecause(PICKER_WILDCARD_REACH);
          return refusedBecause("the connection's reach is empty or isn't a list of names");
        }
        const opened = await openCredential(
          maybeConnectionKey(),
          { sealed: args.sealed, keyVersion: args.keyVersion },
          JSON.stringify([args.organization, args.fromSystem]),
        );
        if (typeof opened === "string") return refusedBecause(SEALING_REASONS[opened]);
        const credential = openedBlob(opened.plaintext);
        if (isRefused(credential)) return credential;
        const account = answered("importing", connected.fields.account, credential.secrets, args.account);
        if (isRefused(account)) return account;
        const maybeExpiresAt = Option.fromNullOr(args.expiresAt);
        if (!isExpiry(maybeExpiresAt)) return refusedBecause("the credential's expiry isn't a time");
        return await keep(ctx, {
          organization: args.organization,
          reach: maybeReach.value,
          maybeUses,
          ...Struct.pick(args, ["method"]),
          ...Option.match(checkedConnectedBy.success, { onNone: () => ({}), onSome: (value) => ({ connectedBy: value }) }),
          account,
          resources,
          opened: credential,
          maybeExpiresAt,
          refreshable: args.refreshable,
          abandon: async (reason) => refusedBecause(reason),
        });
      },
    }),
    /** Whose turn it is to refresh: one caller's until its lock ends, and only if the credential is still the one it read. */
    beginRefresh: internalMutation({
      args: beginRefreshArgs.fields,
      returns: beginRefreshResult,
      handler: async (ctx, args) => {
        const maybeFound = Option.filter(
          await connectionNamed(ctx, args.connection),
          (found) => found.sealed === args.sealed && found.refreshLockedUntil <= args.now,
        );
        if (Option.isNone(maybeFound)) return "waiting" as const;
        await ctx.db.patch(maybeFound.value._id, { refreshLockedUntil: args.now + REFRESH_LOCK_MS });
        return "mine" as const;
      },
    }),
    /** Gives up a turn to refresh that came to nothing, if the credential is still the one it was for. */
    releaseRefresh: internalMutation({
      args: releaseRefreshArgs.fields,
      returns: v.null(),
      handler: async (ctx, args) => {
        const maybeFound = Option.filter(await connectionNamed(ctx, args.connection), (found) => found.sealed === args.sealed);
        if (Option.isSome(maybeFound)) await ctx.db.patch(maybeFound.value._id, { refreshLockedUntil: 0 });
      },
    }),
    reseal: internalMutation({
      args: resealArgs.fields,
      returns: resealResult,
      handler: async (ctx, args) => {
        // Another sign-in was stored, or the connection ended, after the refresh read it: the refresh is the old sign-in's.
        const maybeFound = Option.filter(await connectionNamed(ctx, args.connection), (found) => found.sealed === args.was);
        if (Option.isNone(maybeFound)) return "gone" as const;
        // The system just renewed it, so it accepts the sign-in.
        const found = maybeFound.value;
        const renewed = Struct.pick(args, ["sealed", "keyVersion", "expiresAt", "refreshable"]);
        await ctx.db.replace(found._id, { ...accepted(found), ...renewed, refreshLockedUntil: 0 });
        return "kept" as const;
      },
    }),
    /** Marks an account's sign-in expired, if the credential the system refused is still the stored one. */
    expireSignIn: internalMutation({
      args: expireSignInArgs.fields,
      returns: v.null(),
      handler: async (ctx, args) => {
        // A late answer about an older credential says nothing of the sign-in or renewal stored since.
        const maybeFound = Option.filter(await connectionNamed(ctx, args.connection), (found) => found.sealed === args.was);
        if (Option.isSome(maybeFound)) await ctx.db.patch(maybeFound.value._id, { signInExpired: true });
      },
    }),
    /**
     * Completes a setup step of one of the organization's accounts, once the system itself shows it is done. The
     * installing server decides who may ask.
     */
    completeSetupStep: action({
      args: completeSetupStepArgs.fields,
      returns: setupStepAnswer,
      handler: (ctx, args) => runSetupStep(ctx, args, "prove"),
    }),
    startSetupStep: action({
      args: startSetupStepArgs.fields,
      returns: setupStepFlowAnswer,
      handler: (ctx, args) => runSetupStep(ctx, args, "start"),
    }),
    pollSetupStep: action({
      args: pollSetupStepArgs.fields,
      returns: setupStepFlowAnswer,
      handler: (ctx, args) => runSetupStep(ctx, args, { requestId: args.requestId }),
    }),
    /** Keeps when a step was proven, automated or completed by the connector's own use of the account (passkeys.ts). */
    recordSetupStep: internalMutation({
      args: setupStepArgs.fields,
      returns: v.null(),
      handler: async (ctx, { connection: connectionId, organization, step }) => {
        const maybeConnection = await connectionOf(ctx, connectionId, organization);
        const maybeStep = stepNamed(step);
        if (Option.isNone(maybeConnection) || Option.isNone(maybeStep)) return;
        if (!setupStepAppliesToMethod(maybeStep.value, methodOf(maybeConnection.value.found))) return;
        const id = maybeConnection.value.found._id;
        const isDone = (await completedStepsOf(ctx, id, organization)).some((one) => one.step === step);
        if (!isDone) await ctx.db.insert("completedSetupSteps", { connection: id, organization, step, completedAt: Date.now() });
      },
    }),
    /** Starts a vendor resource-picker setup step, enforcing `"connected-user-only"` authorization before opening any credential. */
    startResourcePicker: action({
      args: startResourcePickerArgs.fields,
      returns: startResourcePickerAnswer,
      handler: async (ctx, args) => {
        const { connection: id, organization, step } = args;
        const maybeStep = stepNamed(step);
        if (Option.isNone(maybeStep)) return refusedBecause(`${system.system} has no setup step "${step}"`);
        if (maybeStep.value._tag !== "ResourcePicker") return refusedBecause(`the setup step "${step}" is not a resource picker step`);
        const declared = maybeStep.value;
        const accounts = await ctx.runQuery(own.forOrganization, { organization });
        const maybeAccount = Arr.findFirst(accounts, (one) => one.connection === id);
        if (Option.isNone(maybeAccount)) return { status: "missing" as const };
        const account = maybeAccount.value;
        if (!setupStepAppliesToMethod(declared, Option.fromUndefinedOr(account.method))) {
          return refusedBecause(`the setup step "${step}" does not apply to this connection`);
        }
        if (declared.authorization === "connected-user-only") {
          const maybeConnectedBy = Option.fromUndefinedOr(account.connectedBy);
          if (Option.isNone(maybeConnectedBy)) {
            return refusedBecause(`this connection has no recorded user; reconnect this account before running resource picker step "${step}"`);
          }
          const maybeActor = Option.filter(Option.fromUndefinedOr(args.actor), (value) => value.trim().length > 0);
          if (Option.isNone(maybeActor) || maybeActor.value.trim() !== maybeConnectedBy.value) {
            return refusedBecause(`only the user who connected this account may run resource picker step "${step}"`);
          }
        }
        const current = await openCurrent({ ctx, connection: id, read: () => storedOf(ctx, { connection: id, organization }) });
        if (isRefused(current)) return current;
        const ran = await runResourcePickerStart({
          step: declared,
          input: {
            token: current.opened.token,
            connection: id,
            organization,
            account: account.account,
            currentReach: current.allowed.reach,
          },
          tokenSecrets: current.opened.secrets,
        });
        if (!ran.ok) return await refusalOf(ctx, id, current.allowed.connection, ran);
        const encoded = encodeResourcePickerSessionDescriptor(ran.value);
        return { status: "ready" as const, session: { ...encoded, allowedKinds: [...encoded.allowedKinds] } };
      },
    }),
    /**
     * Confirms a person's picker selection, validates every confirmed ID against the target resource type's ID format,
     * and additively appends the derived reach entries (never removing prior picks).
     */
    confirmResourcePicker: action({
      args: confirmResourcePickerArgs.fields,
      returns: confirmResourcePickerAnswer,
      handler: async (ctx, args) => {
        const { connection: id, organization, step } = args;
        const maybeStep = stepNamed(step);
        if (Option.isNone(maybeStep)) return refusedBecause(`${system.system} has no setup step "${step}"`);
        if (maybeStep.value._tag !== "ResourcePicker") return refusedBecause(`the setup step "${step}" is not a resource picker step`);
        const declared = maybeStep.value;
        const maybeTargetType = typeNamed(declared.resourceType);
        if (Option.isNone(maybeTargetType)) return refusedBecause(`${system.system} has no resource type "${declared.resourceType}"`);
        const targetType = maybeTargetType.value;
        const decodedPicked: Array<PickedResource> = [];
        for (const rawItem of args.picked) {
          const checked = validatePickedResource(rawItem);
          if (Result.isFailure(checked)) return refusedBecause(`invalid picked resource: ${checked.failure}`);
          decodedPicked.push(checked.success);
        }
        if (decodedPicked.length === 0) return refusedBecause("at least one resource must be selected");
        const accounts = await ctx.runQuery(own.forOrganization, { organization });
        const maybeAccount = Arr.findFirst(accounts, (one) => one.connection === id);
        if (Option.isNone(maybeAccount)) return { status: "missing" as const };
        const account = maybeAccount.value;
        if (!setupStepAppliesToMethod(declared, Option.fromUndefinedOr(account.method))) {
          return refusedBecause(`the setup step "${step}" does not apply to this connection`);
        }
        if (declared.authorization === "connected-user-only") {
          const maybeConnectedBy = Option.fromUndefinedOr(account.connectedBy);
          if (Option.isNone(maybeConnectedBy)) {
            return refusedBecause(`this connection has no recorded user; reconnect this account before running resource picker step "${step}"`);
          }
          const maybeActor = Option.filter(Option.fromUndefinedOr(args.actor), (value) => value.trim().length > 0);
          if (Option.isNone(maybeActor) || maybeActor.value.trim() !== maybeConnectedBy.value) {
            return refusedBecause(`only the user who connected this account may run resource picker step "${step}"`);
          }
        }
        const current = await openCurrent({ ctx, connection: id, read: () => storedOf(ctx, { connection: id, organization }) });
        if (isRefused(current)) return current;
        const ignoresCase = typeIgnoresCase(targetType);
        const maxItems = Option.getOrElse(Option.fromUndefinedOr(declared.maxItems), () => MAX_PICKED_RESOURCES);
        const ran = await runResourcePickerConfirm(
          {
            step: declared,
            input: {
              token: current.opened.token,
              connection: id,
              organization,
              account: account.account,
              currentReach: current.allowed.reach,
              picked: decodedPicked,
            },
            tokenSecrets: current.opened.secrets,
          },
          { maxItems, ignoresCase },
        );
        if (!ran.ok) return await refusalOf(ctx, id, current.allowed.connection, ran);
        const reachPicks: Array<PickedResource> = [];
        for (const item of ran.value.picked) {
          const maybeParsed = idOf(targetType.id, item.id);
          if (Option.isNone(maybeParsed)) return badId(declared.resourceType);
          reachPicks.push({ ...item, id: parsedReachOf(targetType.id, maybeParsed.value) });
        }
        const checkedAdded = canonicalPickedReach(reachPicks, { maxItems, ignoresCase });
        if (Result.isFailure(checkedAdded)) return refusedBecause(checkedAdded.failure);
        const checkedMerged = mergePickedReach(current.allowed.reach, reachPicks, "add", { maxItems, ignoresCase });
        if (Result.isFailure(checkedMerged)) return refusedBecause(checkedMerged.failure);
        const updated = await ctx.runMutation(own.addPickedReach, {
          connection: id,
          organization,
          step,
          entries: [...checkedAdded.success],
          maxItems,
          ignoresCase,
        });
        if (isRefused(updated)) return updated;
        return {
          status: "confirmed" as const,
          picked: ran.value.picked.map((item) => encodePickedResource(item)),
          addedReach: [...checkedAdded.success],
          reach: updated.reach,
        };
      },
    }),
    /**
     * Explicitly removes specific picked resource IDs from a connection's narrowed `reach`. Strictly narrows access
     * and never mints a browser token, so organization servers (after checking bindings) may invoke it for any
     * authorized organization admin or the connected user.
     */
    removePickedResources: mutation({
      args: removePickedResourcesArgs.fields,
      returns: removePickedResourcesAnswer,
      handler: async (ctx, { connection: connectionId, organization, step, ids }) => {
        const maybeStep = stepNamed(step);
        if (Option.isNone(maybeStep)) return refusedBecause(`${system.system} has no setup step "${step}"`);
        if (maybeStep.value._tag !== "ResourcePicker") return refusedBecause(`the setup step "${step}" is not a resource picker step`);
        const declared = maybeStep.value;
        const maybeConnection = await connectionOf(ctx, connectionId, organization);
        if (Option.isNone(maybeConnection)) return { status: "missing" as const };
        const { found, reach: currentReach } = maybeConnection.value;
        if (!setupStepAppliesToMethod(declared, methodOf(found))) {
          return refusedBecause(`the setup step "${step}" does not apply to this connection`);
        }
        const maybeTargetType = typeNamed(declared.resourceType);
        if (Option.isNone(maybeTargetType)) return refusedBecause(`${system.system} has no resource type "${declared.resourceType}"`);
        const ignoresCase = typeIgnoresCase(maybeTargetType.value);
        const removedResult = removePickedReach(currentReach, ids, { ignoresCase });
        if (Result.isFailure(removedResult)) return refusedBecause(removedResult.failure);
        const updatedReach = [...removedResult.success];
        if (isShared(found)) {
          const maybeUse = await useOfConnection(ctx, organization, found._id);
          if (Option.isNone(maybeUse)) return { status: "missing" as const };
          await ctx.db.patch(maybeUse.value._id, { reach: updatedReach });
        } else {
          await ctx.db.patch(found._id, { reach: updatedReach });
        }
        if (updatedReach.length === 0) {
          const completed = await completedStepsOf(ctx, found._id, organization);
          for (const done of completed) {
            if (done.step === step) await ctx.db.delete(done._id);
          }
        }
        return { status: "removed" as const, reach: updatedReach };
      },
    }),
    /** Atomically appends newly confirmed picker reach entries to a connection without ever removing prior picks. */
    addPickedReach: internalMutation({
      args: addPickedReachArgs.fields,
      returns: addPickedReachResult,
      handler: async (ctx, { connection: connectionId, organization, step, entries, maxItems, ignoresCase }) => {
        const maybeConnection = await connectionOf(ctx, connectionId, organization);
        if (Option.isNone(maybeConnection)) return refusedBecause(NO_CONNECTION);
        const { found, reach: currentReach } = maybeConnection.value;
        const maybeStep = stepNamed(step);
        if (Option.isNone(maybeStep) || maybeStep.value._tag !== "ResourcePicker") {
          return refusedBecause(`${system.system} has no resource picker setup step "${step}"`);
        }
        if (!setupStepAppliesToMethod(maybeStep.value, methodOf(found))) {
          return refusedBecause(`the setup step "${step}" does not apply to this connection`);
        }
        const nextPicked: ReadonlyArray<PickedResource> = entries.map((id) => ({
          id,
          label: id,
          maybeUrl: Option.none(),
          maybeKind: Option.none(),
        }));
        const mergedResult = mergePickedReach(currentReach, nextPicked, "add", { maxItems, ignoresCase });
        if (Result.isFailure(mergedResult)) return refusedBecause(mergedResult.failure);
        const nextReach = [...mergedResult.success];
        if (isShared(found)) {
          const maybeUse = await useOfConnection(ctx, organization, found._id);
          if (Option.isNone(maybeUse)) return refusedBecause(NO_CONNECTION);
          await ctx.db.patch(maybeUse.value._id, { reach: nextReach });
        } else {
          await ctx.db.patch(found._id, { reach: nextReach });
        }
        const isDone = (await completedStepsOf(ctx, found._id, organization)).some((one) => one.step === step);
        if (!isDone) await ctx.db.insert("completedSetupSteps", { connection: found._id, organization, step, completedAt: Date.now() });
        return { status: "updated" as const, reach: nextReach };
      },
    }),
    /** The organization's server gives this connector its passkey signer and the connector's own key to it, replacing any before. */
    configurePasskeySigner: mutation({
      args: { organization: v.string(), signer: v.string(), key: v.string() },
      returns: v.null(),
      handler: async (ctx, { organization, signer, key }) => {
        const maybeHeld = await signerOf(ctx, organization);
        if (Option.isNone(maybeHeld)) await ctx.db.insert("passkeySigners", { organization, signer, key });
        else await ctx.db.patch(maybeHeld.value._id, { signer, key });
      },
    }),
    /** The signer and key for the connector's own code (passkeys.ts); no installing app can reach it. */
    passkeySignerOf: internalQuery({
      args: { organization: v.string() },
      returns: passkeySigner,
      handler: async (ctx, { organization }) => {
        const maybeHeld = await signerOf(ctx, organization);
        if (Option.isNone(maybeHeld)) return;
        return Struct.pick(maybeHeld.value, ["signer", "key"]);
      },
    }),
  };

  /** The system's own functions of one resource type, each called with what `ConnectorSystem` / `LocalConnectorSystem` says it takes. */
  type SystemFunctions = Readonly<Record<string, (input: Readonly<Record<string, unknown>>) => Effect.Effect<unknown, SystemError>>>;
  const isSystemFunctions = (value: unknown): value is SystemFunctions => Predicate.isObject(value) && Object.values(value).every(Predicate.isFunction);

  const hasResolveFor = (resourceTypeName: string): boolean => {
    const resources: Readonly<Record<string, unknown>> = system.resources;
    const maybeEntry = Record.get(resources, resourceTypeName);
    if (Option.isNone(maybeEntry) || !Predicate.isObject(maybeEntry.value)) return false;
    return Predicate.hasProperty(maybeEntry.value, "resolve") && Predicate.isFunction(maybeEntry.value.resolve);
  };

  /** The standard functions every resource type has, and the type's own operations by name. */
  function functionsOf(name: keyof TypesOf<Providers> & string) {
    const type = Option.getOrThrowWith(typeNamed(name), () => new Error(`no provider has the resource type "${name}"`));
    const implementation: unknown = { ...system.resources[name] };
    if (!isSystemFunctions(implementation)) throw new Error(`${system.system} has something other than functions for "${name}"`);
    const systemFunction = (functionName: string) =>
      Option.getOrThrowWith(Record.get(implementation, functionName), () => new Error(`${system.system} can't ${functionName} a ${name}`));
    const maybeResolveHandler = Record.get(implementation, "resolve");
    const hasResolve = Option.isSome(maybeResolveHandler);
    const common = { connection, organization: v.string() };
    const foundResult = v.object({ status: v.literal("found"), resource: type.resource });
    const ensured = ensuredOf(type.resource);

    const onResourceWith = (resourceType: string, format: AnyIdFormat, parsed: ParsedId): AccessCheck => ({
      resourceType,
      reach: parsedReachOf(format, parsed),
    });
    const onResource = (resourceType: string, parsed: ParsedId): AccessCheck => ({
      resourceType,
      reach: Option.match(typeNamed(resourceType), { onNone: () => parsed.reach, onSome: (found) => parsedReachOf(found.id, parsed) }),
    });
    /** The connection and organization a call acts under. */
    type Named = { readonly connection: Connection; readonly organization: string };
    type ResolvedTarget = { readonly kind: "parsed"; readonly parsed: ParsedId } | { readonly kind: "opaque"; readonly id: string };
    const parseTargetId = (atParent: boolean, rawId: string): Option.Option<ResolvedTarget> => {
      const maybeParsed = idOf(atParent ? type.createdIn.id : type.id, rawId);
      if (Option.isSome(maybeParsed)) return Option.some({ kind: "parsed", parsed: maybeParsed.value });
      if (!atParent && hasResolve && isSafeOpaqueId(rawId)) return Option.some({ kind: "opaque", id: rawId });
      return Option.none();
    };
    const accessCheckOf = (resourceType: string, target: ResolvedTarget, atParent: boolean): AccessCheck =>
      target.kind === "parsed" ? onResourceWith(resourceType, atParent ? type.createdIn.id : type.id, target.parsed) : { resourceType };
    const idFieldsOf = (target: ResolvedTarget): { readonly id: string; readonly parts: Readonly<Record<string, string>> } =>
      target.kind === "parsed" ? { id: target.parsed.id, parts: target.parsed.parts } : { id: target.id, parts: {} };
    const ignoresCase = typeIgnoresCase(type);
    const outOfReachResource = (functionName: string, answer: unknown, reached: ReadonlyArray<string>): Option.Option<Refused> => {
      if (functionName !== "get" && functionName !== "update") return Option.none();
      if (!Predicate.isObject(answer) || !Predicate.hasProperty(answer, "status")) return Option.none();
      const expectedStatus = functionName === "get" ? "found" : "ready";
      if (answer.status !== expectedStatus || !Predicate.hasProperty(answer, "resource")) return Option.none();
      const { resource } = answer;
      if (!Predicate.isObject(resource) || !Predicate.hasProperty(resource, "id") || typeof resource.id !== "string") return Option.none();
      return Option.flatMap(idOf(type.id, resource.id), (parsed) => {
        const targetReach = parsedReachOf(type.id, parsed);
        if (reachIncludes(reached, targetReach, ignoresCase)) return Option.none();
        return Option.some(refusedBecause(`the connection doesn't reach "${targetReach}"`));
      });
    };
    const wireAnswer = (functionName: string, answer: unknown): unknown => {
      if (functionName === "create" || functionName === "update") return ensuredOnWire(answer);
      if (functionName === SETUP_ACTION) return answeredOnWire(ensuredOnWire(answer));
      return answeredOnWire(answer);
    };

    /** The system's function of that name on one id, behind every connection, reach, and enabled-resource check. */
    const call = <Shape extends GenericValidator>(
      ctx: ActionCtx,
      args: Named,
      functionName: string,
      checks: ReadonlyArray<AccessCheck>,
      given: Readonly<Record<string, unknown>>,
      validator: Shape,
    ) => {
      const asked: AccessRequest = { connection: args.connection, organization: args.organization, checks };
      const runCall = (systemCall: SystemCall<Token> | SystemLocalCall) => systemFunction(functionName)({ ...given, ...systemCall });
      const finishCall = (answer: unknown, reached: ReadonlyArray<string>): Finished<Shape> => {
        const maybeOutOfReach = outOfReachResource(functionName, answer, reached);
        if (Option.isSome(maybeOutOfReach)) return { answer: maybeOutOfReach.value, validator: refused };
        return { answer: wireAnswer(functionName, answer), validator };
      };
      return withToken<unknown, Shape>(ctx, asked, `${functionName} on the ${name}`, runCall, finishCall);
    };

    /** `alsoOn`: what else the call checks, given its own id, or none where it names something that is no id. */
    const onId = async <Shape extends GenericValidator>(
      ctx: ActionCtx,
      args: Named & { readonly id: string },
      functionName: string,
      { atParent }: { readonly atParent: boolean },
      given: Readonly<Record<string, unknown>>,
      validator: Shape,
      alsoOn: (parsed: ParsedId) => Option.Option<ReadonlyArray<AccessCheck>>,
    ) => {
      const maybeTarget = parseTargetId(atParent, args.id);
      if (Option.isNone(maybeTarget)) return badId(name);
      const target = maybeTarget.value;
      const maybeAlso = target.kind === "parsed" ? alsoOn(target.parsed) : Option.some<ReadonlyArray<AccessCheck>>([]);
      if (Option.isNone(maybeAlso)) return badId(name);
      const checks = [accessCheckOf(name, target, atParent), ...maybeAlso.value];
      return await call(ctx, args, functionName, checks, { ...given, ...idFieldsOf(target) }, validator);
    };
    const nothingElse = () => Option.some([]);

    /** What a listing under `asked` is given and the part of the reach it needs, or none where `asked` names no place. */
    const listingOf = (asked: unknown): Option.Option<{ readonly parent: unknown; readonly reach: string }> => {
      const { listedIn } = type;
      if (listedIn === "everything") return Option.some({ parent: asked, reach: REACH_EVERYTHING });
      return Option.flatMap(safe(listedIn.id, listedIn.readId(asked)), (place) => {
        const parent: unknown = listedIn.write(asked, place);
        return samePlace(place, listedIn.readId(parent)) ? Option.some({ parent, reach: parsedReachOf(listedIn.id, place) }) : Option.none();
      });
    };

    type OperationCall = {
      readonly id: string;
      readonly parts: Readonly<Record<string, string>>;
      readonly given: Record<string, unknown>;
      readonly checks: ReadonlyArray<AccessCheck>;
    };

    /** Parses primary and secondary ids of a custom operation and builds every connection reach/resource check it requires. */
    const resolveOperationCall = (
      operation: OperationDefinition,
      args: Named & { readonly id: string } & Readonly<Record<string, unknown>>,
    ): OperationCall | Refused => {
      const given: Record<string, unknown> = Struct.omit(args, ["connection", "organization", "id"]);
      const otherIds: Array<AccessCheck> = [];
      for (const { argument, resourceType: argumentType } of operation.idArguments) {
        const maybeText = Option.fromUndefinedOr(given[argument]);
        if (Option.isNone(maybeText)) continue;
        const maybeNamed = Option.all({ type: typeNamed(argumentType), text: Option.filter(maybeText, Predicate.isString) });
        if (Option.isNone(maybeNamed)) return badId(argumentType);
        const maybeParsed = idOf(maybeNamed.value.type.id, maybeNamed.value.text);
        if (Option.isSome(maybeParsed)) {
          given[argument] = maybeParsed.value.id;
          otherIds.push(onResource(argumentType, maybeParsed.value));
        } else if (hasResolveFor(argumentType) && isSafeOpaqueId(maybeNamed.value.text)) {
          given[argument] = maybeNamed.value.text;
          otherIds.push({ resourceType: argumentType });
        } else {
          return badId(argumentType);
        }
      }
      const atParent = isAtCreationParent(operation);
      const maybeTarget = parseTargetId(atParent, args.id);
      if (Option.isNone(maybeTarget)) return badId(name);
      const target = maybeTarget.value;
      const checks = [accessCheckOf(name, target, atParent), ...otherIds];
      return { ...idFieldsOf(target), given, checks };
    };

    /** Executes a Convex-native `mutation` or `query` operation after enforcing organization, reach, and enabled-resource checks directly on `ctx.db`. */
    const runDirectOperation = async (
      ctx: ReadCtx,
      operation: OperationDefinition,
      operationName: string,
      args: Named & { readonly id: string } & Readonly<Record<string, unknown>>,
    ) => {
      const resolved = resolveOperationCall(operation, args);
      if (isRefused(resolved)) return resolved;
      const allowed = await checkConnectionAccess(ctx, { connection: args.connection, organization: args.organization, checks: [...resolved.checks] });
      if (isRefused(allowed)) return allowed;
      const doing = `${operationName} on the ${name}`;
      const ran = await runLocalSystem(doing, inItsWords(doing, []), () =>
        systemFunction(operationName)({
          ...resolved.given,
          id: resolved.id,
          parts: resolved.parts,
          ctx,
          connection: args.connection,
          organization: args.organization,
          reach: allowed.reach,
        }),
      );
      if (!ran.ok) return ran.refusal;
      try {
        if (isRefused(ran.value)) return answered(doing, refused, [], refusedBecause(ran.value.reason));
        return answered(doing, operation.returns, [], wireAnswer(operationName, ran.value));
      } catch {
        return refusedBecause(`${doing} gave an answer that can't be returned`);
      }
    };

    const actionOperation = (operation: OperationDefinition, operationName: string) =>
      action({
        args: { ...common, id: v.string(), ...operation.args },
        returns: v.union(operation.returns, refused),
        handler: async (ctx, args) => {
          const resolved = resolveOperationCall(operation, args);
          if (isRefused(resolved)) return resolved;
          return await call(ctx, args, operationName, resolved.checks, { ...resolved.given, id: resolved.id, parts: resolved.parts }, operation.returns);
        },
      });

    const mutationOperation = (operation: OperationDefinition, operationName: string) =>
      mutation({
        args: { ...common, id: v.string(), ...operation.args },
        returns: v.union(operation.returns, refused),
        handler: async (ctx, args) => await runDirectOperation(ctx, operation, operationName, args),
      });

    const queryOperation = (operation: OperationDefinition, operationName: string) =>
      query({
        args: { ...common, id: v.string(), ...operation.args },
        returns: v.union(operation.returns, refused),
        handler: async (ctx, args) => await runDirectOperation(ctx, operation, operationName, args),
      });

    const operationFunction = (operation: OperationDefinition, operationName: string) => {
      switch (operationExecutionOf(operation)) {
        case "mutation":
          return mutationOperation(operation, operationName);
        case "query":
          return queryOperation(operation, operationName);
        case "action":
          return actionOperation(operation, operationName);
      }
    };

    const standard = {
      create: action({
        args: { ...common, spec: type.spec },
        returns: ensured,
        handler: async (ctx, args) => {
          const maybeParsed = safe(type.createdIn.id, type.createdIn.readId(args.spec));
          if (Option.isNone(maybeParsed)) return badId(name);
          const parsed = maybeParsed.value;
          const spec: unknown = type.createdIn.write(args.spec, parsed);
          if (!samePlace(parsed, type.createdIn.readId(spec))) return badId(name);
          return await call(ctx, args, "create", [onResourceWith(name, type.createdIn.id, parsed)], { spec }, ensured);
        },
      }),
      get: action({
        args: { ...common, id: v.string() },
        returns: v.union(foundResult, missing, refused),
        handler: (ctx, args) => onId(ctx, args, "get", { atParent: false }, {}, v.union(foundResult, missing), nothingElse),
      }),
      list: action({
        args: { ...common, parent: type.parent },
        returns: v.union(listedOf(type.resource), refused),
        // What the system lists outside the connection's reach is dropped: a sign-in sees more of its account than that.
        handler: async (ctx, args) => {
          const maybeListing = listingOf(args.parent);
          if (Option.isNone(maybeListing)) return badId(name);
          const { parent, reach } = maybeListing.value;
          const asked: AccessRequest = { connection: args.connection, organization: args.organization, checks: [{ resourceType: name, reach }] };
          const runList = (systemCall: SystemCall<Token> | SystemLocalCall) => systemFunction("list")({ parent, ...systemCall });
          const finishList = (listed: unknown, reached: ReadonlyArray<string>) => {
            const withinReach = ({ id }: { readonly id: string }) =>
              Option.exists(idOf(type.id, id), (parsed) => reachIncludes(reached, parsedReachOf(type.id, parsed), ignoresCase));
            // The reach is read from each resource's id, so nothing is shown of an answer that isn't a list of resources with ids.
            return {
              answer: areIdentified(listed) ? { status: "listed", resources: listed.filter(withinReach) } : NOT_AN_ANSWER,
              validator: listedOf(type.resource),
            };
          };
          return await withToken(ctx, asked, `list of ${type.module}`, runList, finishList);
        },
      }),
      update: action({
        args: { ...common, id: v.string(), changes: type.changes },
        returns: v.union(ensured, missing),
        // A change that renames or moves the resource needs the reach for what it becomes, too.
        handler: (ctx, args) => {
          const onRename = (parsed: ParsedId) => {
            const maybeAfter = type.idAfterChanges(parsed, args.changes);
            if (maybeAfter === "unchanged") return nothingElse();
            return Option.map(safe(type.id, maybeAfter), (renamed) => [onResource(name, renamed)]);
          };
          return onId(ctx, args, "update", { atParent: false }, { changes: args.changes }, v.union(ensured, missing), onRename);
        },
      }),
      remove: action({
        args: { ...common, id: v.string() },
        returns: v.union(v.object({ status: v.literal("removed") }), missing, personNeeded, refused),
        handler: (ctx, args) => {
          const result = v.union(v.object({ status: v.literal("removed") }), missing, personNeeded);
          return onId(ctx, args, "remove", { atParent: false }, {}, result, nothingElse);
        },
      }),
      resolve: action({
        args: resolveArgs.fields,
        returns: v.union(resolveResult, refused),
        handler: async (ctx, args) => {
          const maybeParsed = idOf(type.id, args.name);
          if (Option.isNone(maybeParsed)) return badId(name);
          const parsed = maybeParsed.value;
          const checks: ReadonlyArray<AccessCheck> = [onResource(name, parsed)];
          if (Option.isNone(maybeResolveHandler)) {
            const allowed = await storedOf(ctx, { connection: args.connection, organization: args.organization, checks: [...checks] });
            if (isRefused(allowed)) return allowed;
            return { status: "resolved" as const, immutableId: parsed.id };
          }
          const asked: AccessRequest = { connection: args.connection, organization: args.organization, checks };
          const runResolve = (systemCall: SystemCall<Token> | SystemLocalCall) =>
            maybeResolveHandler.value({ ...systemCall, name: parsed.id, parts: parsed.parts });
          const finishResolve = (answer: unknown) => ({ answer, validator: resolveResult });
          return await withToken(ctx, asked, `resolve on the ${name}`, runResolve, finishResolve);
        },
      }),
    };
    const setupFunction = (setup: SetupDefinition) =>
      action({
        args: { ...common, id: v.string(), ...setupArgValidators(setup) },
        returns: v.union(setup.returns, refused),
        handler: async (ctx, args) => {
          const given: Record<string, unknown> = Struct.omit(args, ["connection", "organization", "id"]);
          return await onId(ctx, args, SETUP_ACTION, { atParent: isAtCreationParent(setup) }, given, setup.returns, nothingElse);
        },
      });

    const maybeSetup = resourceSetupOf(name, type);
    return {
      standard,
      operations: Record.map(type.operations, operationFunction),
      maybeSetup: Option.map(maybeSetup, setupFunction),
      kinds: { action: actionOperation, mutation: mutationOperation, query: queryOperation },
    };
  }
  type Functions = ReturnType<typeof functionsOf>;
  type SetupAction = Functions["maybeSetup"] extends Option.Option<infer Action> ? Action : never;
  type ActionOperation = ReturnType<Functions["kinds"]["action"]>;
  type MutationOperation = ReturnType<Functions["kinds"]["mutation"]>;
  type QueryOperation = ReturnType<Functions["kinds"]["query"]>;
  type OperationRegistered<Operation> = Operation extends { readonly execution: "mutation" }
    ? MutationOperation
    : Operation extends { readonly execution: "query" }
      ? QueryOperation
      : ActionOperation;

  /**
   * A resource type's module: the five functions every type has, optional `setup`, and its own operations (compiled as
   * Convex actions, mutations, or queries matching each operation's `execution`). The types are looked up by name, which
   * TypeScript can't follow to a type's own operations, so the signature a connector sees names them.
   */
  function resourceType<const Type extends keyof TypesOf<Providers> & string>(
    name: Type,
  ): WithOptionalSetup<
    TypesOf<Providers>[Type],
    SetupAction,
    {
      readonly [Operation in keyof OperationsOf<TypesOf<Providers>[Type]>]: OperationRegistered<OperationsOf<TypesOf<Providers>[Type]>[Operation]>;
    } & Functions["standard"]
  >;
  function resourceType(name: keyof TypesOf<Providers> & string) {
    const { standard, operations, maybeSetup } = functionsOf(name);
    return { ...operations, ...Option.match(maybeSetup, { onNone: () => ({}), onSome: (setup) => ({ setup }) }), ...standard };
  }

  /**
   * Validates every emitted `ResourceEvent` against the connector's declared `providers`:
   * - `(provider, resourceType, eventType)` must be declared on `resourceType.events`
   * - `instance` must parse cleanly against `resourceType.id` (canonicalized to `parsed.id`)
   * - `payload` must satisfy the declared `EventDefinition.payload` Convex validator
   */
  const validateEmittedEvents = (rawEvents: unknown): Array<ResourceEvent> | Refused => {
    if (!Array.isArray(rawEvents)) return refusedBecause("events must be an array");
    const validated: Array<ResourceEvent> = [];
    for (const rawEvent of rawEvents) {
      if (!conforms(resourceEventValidator, rawEvent)) {
        return refusedBecause("emitted event does not match the ResourceEvent contract");
      }
      if (rawEvent.eventId.trim().length === 0) {
        return refusedBecause("emitted event must have a non-empty eventId");
      }
      if (!Number.isFinite(rawEvent.occurredAt)) {
        return refusedBecause("emitted event must have a finite occurredAt timestamp");
      }
      const maybeType = Option.fromUndefinedOr(typeByProviderAndName.get(`${rawEvent.provider}\0${rawEvent.resourceType}`));
      if (Option.isNone(maybeType)) {
        return refusedBecause(`undeclared event resource type "${rawEvent.provider}.${rawEvent.resourceType}"`);
      }
      const type = maybeType.value;
      const maybeEventDef = Option.flatMap(Option.fromUndefinedOr(type.events), Record.get(rawEvent.eventType));
      if (Option.isNone(maybeEventDef)) {
        return refusedBecause(`undeclared event "${rawEvent.eventType}" on "${rawEvent.provider}.${rawEvent.resourceType}"`);
      }
      const maybeParsed = idOf(type.id, rawEvent.instance);
      if (Option.isNone(maybeParsed)) {
        return refusedBecause(`invalid ${rawEvent.resourceType} instance id for event "${rawEvent.eventType}"`);
      }
      if (!conforms(maybeEventDef.value.payload, rawEvent.payload)) {
        return refusedBecause(`invalid payload for event "${rawEvent.eventType}" on "${rawEvent.provider}.${rawEvent.resourceType}"`);
      }
      validated.push({ ...rawEvent, instance: maybeParsed.value.id });
    }
    return validated;
  };

  /** Optional inbound event functions (`events.receive` and `events.poll`), schema-validated and secret-scrubbed. */
  const eventFunctions = {
    receive: action({
      args: webhookReceiveArgs.fields,
      returns: webhookReceiveResult,
      handler: async (ctx, args) => {
        const maybeReceiveWebhook = Predicate.hasProperty(system, "receiveWebhook") ? Option.fromUndefinedOr(system.receiveWebhook) : Option.none();
        if (Option.isNone(maybeReceiveWebhook)) {
          return refusedBecause(`${system.system} does not support webhook event reception`);
        }
        const maybeConnectionId = Option.fromUndefinedOr(args.connectionId);
        const maybeSecret = Option.fromUndefinedOr(args.secret);
        const secrets: Array<string> = Option.isSome(maybeSecret) ? [maybeSecret.value] : [];
        let maybeStoredConnection = Option.none<Sealed>();
        if (!isLocalSystem(system) && Option.isSome(maybeConnectionId)) {
          const stored = await storedOf(ctx, { connection: maybeConnectionId.value, organization: args.organization });
          if (!isRefused(stored)) {
            maybeStoredConnection = Option.some(stored.connection);
            const opened = await openedOf(stored.connection);
            if (!isRefused(opened)) secrets.push(...opened.secrets);
          }
        }
        const doing = "receiving webhook event";
        const ran = await runSystem(doing, inItsWords(doing, secrets), () =>
          maybeReceiveWebhook.value({
            ctx,
            organization: args.organization,
            headers: args.headers,
            body: args.body,
            maybeConnectionId,
            maybeSecret,
          }),
        );
        if (!ran.ok) {
          if (Option.isSome(maybeConnectionId) && Option.isSome(maybeStoredConnection)) {
            return await refusalOf(ctx, maybeConnectionId.value, maybeStoredConnection.value, ran);
          }
          return ran.refusal;
        }
        try {
          const result = ran.value;
          if (isRefused(result)) return answered(doing, refused, secrets, refusedBecause(result.reason));
          if (!Predicate.isObject(result) || !Predicate.hasProperty(result, "status")) {
            return refusedBecause(`${doing} gave an answer that can't be returned`);
          }
          if (result.status === "ignored") {
            return answered(doing, webhookReceiveResult, secrets, result);
          }
          if (result.status === "received" && Predicate.hasProperty(result, "events")) {
            const validated = validateEmittedEvents(result.events);
            if (isRefused(validated)) return answered(doing, refused, secrets, validated);
            return answered(doing, webhookReceiveResult, secrets, { status: "received", events: validated });
          }
          return refusedBecause(`${doing} gave an answer that can't be returned`);
        } catch {
          return refusedBecause(`${doing} gave an answer that can't be returned`);
        }
      },
    }),
    poll: action({
      args: pollEventsArgs.fields,
      returns: pollEventsResult,
      handler: async (ctx, args) => {
        const maybeCursor = Option.fromUndefinedOr(args.cursor);
        const doing = "polling events";
        const finishPoll = (result: unknown, secrets: ReadonlyArray<string>): Infer<typeof pollEventsResult> => {
          try {
            if (isRefused(result)) return answered(doing, refused, secrets, refusedBecause(result.reason));
            if (
              !Predicate.isObject(result) ||
              !Predicate.hasProperty(result, "status") ||
              result.status !== "polled" ||
              !Predicate.hasProperty(result, "events") ||
              !Predicate.hasProperty(result, "maybeNextCursor") ||
              !Option.isOption(result.maybeNextCursor) ||
              Predicate.hasProperty(result, "nextCursor")
            ) {
              return refusedBecause(`${doing} gave an answer that can't be returned`);
            }
            const maybeNextCursor = Option.match(result.maybeNextCursor, {
              onNone: () => Option.some(Option.none<string>()),
              onSome: (cursor) => (typeof cursor === "string" ? Option.some(Option.some(cursor)) : Option.none()),
            });
            if (Option.isNone(maybeNextCursor)) return refusedBecause(`${doing} gave an answer that can't be returned`);
            const maybeRawHasMore = Predicate.hasProperty(result, "hasMore") ? Option.fromUndefinedOr(result.hasMore) : Option.none();
            const maybeHasMore = Option.match(maybeRawHasMore, {
              onNone: () => Option.some(false),
              onSome: (value) => (typeof value === "boolean" ? Option.some(value) : Option.none()),
            });
            if (Option.isNone(maybeHasMore)) return refusedBecause(`${doing} gave an answer that can't be returned`);
            const validated = validateEmittedEvents(result.events);
            if (isRefused(validated)) return answered(doing, refused, secrets, validated);
            return answered(doing, pollEventsResult, secrets, {
              status: "polled",
              events: validated,
              ...encodeNextCursor({ nextCursor: maybeNextCursor.value }),
              hasMore: maybeHasMore.value,
            });
          } catch {
            return refusedBecause(`${doing} gave an answer that can't be returned`);
          }
        };

        if (isLocalSystem(system)) {
          const maybeLocalPoll = Predicate.hasProperty(system, "pollEvents") ? Option.fromUndefinedOr(system.pollEvents) : Option.none();
          if (Option.isNone(maybeLocalPoll)) return refusedBecause(`${system.system} does not support event polling`);
          const stored = await storedOf(ctx, { connection: args.connection, organization: args.organization });
          if (isRefused(stored)) return stored;
          const pollInput = { ctx, connection: args.connection, organization: args.organization, reach: stored.reach, maybeCursor };
          const ran = await runSystem(doing, inItsWords(doing, []), () => maybeLocalPoll.value(pollInput));
          if (!ran.ok) return ran.refusal;
          return finishPoll(ran.value, []);
        }

        const maybeExternalPoll = Predicate.hasProperty(system, "pollEvents") ? Option.fromUndefinedOr(system.pollEvents) : Option.none();
        if (Option.isNone(maybeExternalPoll)) return refusedBecause(`${system.system} does not support event polling`);
        const current = await openCurrent({
          ctx,
          connection: args.connection,
          read: () => storedOf(ctx, { connection: args.connection, organization: args.organization }),
        });
        if (isRefused(current)) return current;
        const {
          allowed,
          opened: { token, secrets },
        } = current;
        const pollInput = { token, ctx, connection: args.connection, organization: args.organization, reach: allowed.reach, maybeCursor };
        const ran = await runSystem(doing, inItsWords(doing, secrets), () => maybeExternalPoll.value(pollInput));
        if (!ran.ok) return await refusalOf(ctx, args.connection, allowed.connection, ran);
        return finishPoll(ran.value, secrets);
      },
    }),
  };

  return {
    /** The providers the connector implements: what the build checks the component's functions against. */
    providers,
    /** What the system is asked for to cover `requested`, as `connection.request` answers it; for a connector's own sign-in code. */
    request,
    maintainStoredResource,
    connection: connectionFunctions,
    events: eventFunctions,
    resourceType,
  };
}

/** The connector of one system, for each of its providers. Supports both external-auth and org-local (`auth: "none"`) systems. */
export function defineConnector<
  const Providers extends ReadonlyArray<ProviderDefinition>,
  Token,
  CustomDataModel extends GenericDataModel = ConnectorDataModel,
>(
  input: WithLegacyMethod<{
    readonly providers: Providers;
    readonly system: ConnectorSystem<Providers, Token, CustomDataModel>;
    /** Whether each organization stays at its incumbent connection until the installing app activates additional accounts. */
    readonly requireAccountActivation: () => boolean;
  }>,
): ReturnType<typeof buildConnector<Providers, Token, CustomDataModel>>;
export function defineConnector<
  const Providers extends ReadonlyArray<ProviderDefinition>,
  Token,
  CustomDataModel extends GenericDataModel = ConnectorDataModel,
>(
  input: WithLegacyMethod<{
    readonly providers: Providers;
    readonly system: ConnectorSystem<Providers, Token, CustomDataModel>;
    /** Named connection options this connector supports (e.g. `connectionOptionsOf(identity.signIn)`). */
    readonly connectionOptions: ReadonlyArray<ConnectorConnectionOption>;
    /** Whether each organization stays at its incumbent connection until the installing app activates additional accounts. */
    readonly requireAccountActivation: () => boolean;
  }>,
): ReturnType<typeof buildConnector<Providers, Token, CustomDataModel>>;
export function defineConnector<
  const Providers extends ReadonlyArray<ProviderDefinition>,
  Token = never,
  CustomDataModel extends GenericDataModel = ConnectorDataModel,
>(input: {
  readonly providers: Providers;
  readonly system: LocalConnectorSystem<Providers, CustomDataModel>;
  /** Whether each organization stays at its incumbent connection until the installing app activates additional accounts. */
  readonly requireAccountActivation: () => boolean;
}): ReturnType<typeof buildConnector<Providers, Token, CustomDataModel>>;
export function defineConnector<
  const Providers extends ReadonlyArray<ProviderDefinition>,
  Token = never,
  CustomDataModel extends GenericDataModel = ConnectorDataModel,
>(
  input: WithLegacyMethod<
    | {
        readonly providers: Providers;
        readonly system: ConnectorSystem<Providers, Token, CustomDataModel> | LocalConnectorSystem<Providers, CustomDataModel>;
        readonly requireAccountActivation: () => boolean;
      }
    | {
        readonly providers: Providers;
        readonly system: ConnectorSystem<Providers, Token, CustomDataModel>;
        readonly connectionOptions: ReadonlyArray<ConnectorConnectionOption>;
        readonly requireAccountActivation: () => boolean;
      }
  >,
) {
  return buildConnector({
    providers: input.providers,
    system: input.system,
    maybeLegacyMethod: "legacyMethod" in input ? Option.some(input.legacyMethod) : Option.none(),
    maybeConnectionOptions: "connectionOptions" in input ? Option.some(input.connectionOptions) : Option.none(),
    requireAccountActivation: input.requireAccountActivation,
  });
}
