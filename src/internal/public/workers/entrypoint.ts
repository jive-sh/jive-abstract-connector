import { v, type GenericValidator, type Infer } from "convex/values";
import { Effect, Option, Predicate, Record, Schema, Struct } from "effect";
import {
  ensuredOf,
  issued,
  job,
  listedOf,
  missing,
  personNeeded,
  refused,
  SETUP_ACTION,
  setupArgValidators,
  unavailable,
  type OperationDefinition,
  type ParsedId,
  type ProviderDefinition,
  type ResourceTypeDefinition,
  type ResourceTypeRef,
  type SetupDefinition,
} from "jive-abstract-resource-provider";
import { conforms, isRefused, refusedBecause, type Refused } from "../answers";
import {
  badId,
  DEFAULT_REFRESH_TIMING,
  EVERY_INSTANCE,
  idOf,
  isExpiry,
  isSafeOpaqueId,
  NO_CONNECTION,
  NOT_AN_ANSWER,
  REACH_EVERYTHING,
  reachIncludes,
  requestedOf,
  safe,
  samePlace,
  validateProviders,
  withToken as coreWithToken,
  type CredentialOperations,
  type FinishedAnswer,
  type RefreshTiming,
  type ResourceTypeSummary,
  type TokenExecutionMode,
  type ValidatedProviders,
} from "../core-engine";
import { connectionOptionsOf, validateConnectionOptions, type ConnectorConnectionOption, type ConnectorIdentity } from "../declaration";
import { GATEWAY_KEY_ID_PATTERN, GATEWAY_UUID_PATTERN } from "../gateway/auth";
import type { OrgConnectorMapping } from "../gateway/mapping";
import {
  decodeRpcCallContext,
  encodeConnectorRpcOutcome,
  GATEWAY_STRICT_PARSE_OPTIONS,
  type ConnectorRpcOutcome,
  type ConnectorSideEffects,
  type RpcCallContext,
} from "../gateway/protocol";
import { readBoundedRequestBody, type ConnectorWorkerDispatcher } from "../gateway/rpc-handler";
import type { ConnectionAccessCheck, ConnectionAccessQuery, ConnectionSecretsStore, PasskeySignerClient, RefreshLockCoordinator } from "../ports";
import {
  isAtCreationParent,
  issueGrant,
  resolveResult,
  resourceSetupOf,
  serializeConnectionOptions,
  serializeProviderSchemas,
  type SerializedConnectionOption,
} from "../provider-schema";
import { ScopedIssuance, type OnId, type OnName, type SystemError, type SystemIssueGrant, type SystemJobCredential, type SystemResolveResult } from "../system";
import { WEBHOOK_CONNECTOR_SLUG_PATTERN } from "../webhook-ingress";
import {
  decodeWorkerReadinessResponse,
  encodeWorkerReadinessResponse,
  isValidWorkerReadinessPath,
  WORKER_CONNECTOR_READINESS_PATH,
  type WorkerReadinessResponse,
} from "./manifest";
import type { WorkerPasskeySignerClientOptions } from "./passkey-rpc";
import type { RefreshLockStubResolver } from "./refresh-lock";
import { createWorkerConnectionRuntime } from "./runtime";
import type { WorkerSqlDatabase } from "./secrets-store";

/**
 * Runtime-neutral Cloudflare Workers connector definition, RPC dispatcher (`ConnectorWorkerDispatcher`), and internal
 * Service Binding HTTP `POST /rpc` fetch handler.
 *
 * Bridges authenticated Gateway RPC envelopes to the Workers credential runtime (`createWorkerConnectionRuntime`),
 * preserving legacy `AAD = JSON.stringify([organizationSlug, system])` credential bindings via `mapping.organizationSlug`,
 * enforcing single-flight DO refresh locking, CAS reseal, `SignInExpired` CAS marking + `markSignInExpired` side effects,
 * reach/resource/argument validation, and secret scrubbing.
 */

type OptionalKeys<Fields extends object> = Schema.Struct<{
  readonly [Key in keyof Fields]: Schema.optionalKey<Schema.declare<Fields[Key]>>;
}>["Type"];

/** Default internal Service Binding pathname handled by {@link createWorkerConnectorFetchHandler}. */
export const WORKER_CONNECTOR_RPC_PATH = "/rpc";

export { WORKER_CONNECTOR_READINESS_PATH };

/** Default maximum JSON body size (256 KiB) accepted by {@link createWorkerConnectorFetchHandler}. */
export const WORKER_CONNECTOR_DEFAULT_MAX_BODY_BYTES = 262_144;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const OMITTED_OPERATION_KEYS: ReadonlySet<string> = new Set(["connection", "organization", "id"]);

/** Context passed to local (`mode: "local"`) Cloudflare Worker connector handlers. */
export interface WorkerLocalCall {
  readonly connection: string;
  /** Organization slug matching `mapping.organizationSlug` and legacy `AAD = JSON.stringify([organization, system])`. */
  readonly organization: string;
  /** Authenticated lowercase organization UUID from the Gateway RPC envelope. */
  readonly organizationUuid: string;
  /** Permitted connection reach (lowercased owner names, or `["*"]`). */
  readonly reach: ReadonlyArray<string>;
  readonly context: RpcCallContext;
  readonly passkeySigner: PasskeySignerClient;
}

/** Context passed to external (`mode: "external"`) Cloudflare Worker connector handlers, including the opened token. */
export interface WorkerExternalCall<Token> extends WorkerLocalCall {
  readonly token: Token;
}

/** Handler signature for custom resource operations and `setup` actions. */
export type WorkerOperationHandler<Call> = (input: Call & OnId & { readonly args: Readonly<Record<string, unknown>> }) => Effect.Effect<unknown, SystemError>;

interface WorkerResourceHandlersOptional<Call> {
  readonly create: (input: Call & { readonly spec: unknown }) => Effect.Effect<unknown, SystemError>;
  readonly get: (input: Call & OnId) => Effect.Effect<unknown, SystemError>;
  readonly list: (input: Call & { readonly parent: unknown }) => Effect.Effect<unknown, SystemError>;
  readonly update: (input: Call & OnId & { readonly changes: unknown }) => Effect.Effect<unknown, SystemError>;
  readonly remove: (input: Call & OnId) => Effect.Effect<unknown, SystemError>;
  readonly resolve: (input: Call & OnName) => Effect.Effect<SystemResolveResult, SystemError>;
  readonly setup: WorkerOperationHandler<Call>;
  readonly operations: Readonly<Record<string, WorkerOperationHandler<Call>>>;
}

/** Resource handler registry for one resource type, parameterized by call context shape. */
export interface WorkerResourceHandlersFor<Call> extends OptionalKeys<WorkerResourceHandlersOptional<Call>> {}

/** External-auth resource handler registry for one resource type. */
export type WorkerResourceHandlers<Token> = WorkerResourceHandlersFor<WorkerExternalCall<Token>>;

/** Org-local (`mode: "local"`) resource handler registry for one resource type. */
export type WorkerLocalResourceHandlers = WorkerResourceHandlersFor<WorkerLocalCall>;

/** Scoped job credential issuance handler for an external-auth Worker connector. */
export type WorkerIssueHandler<Token> = (
  input: WorkerExternalCall<Token> & { readonly grant: SystemIssueGrant; readonly job: Infer<typeof job> },
) => Effect.Effect<SystemJobCredential, SystemError>;

interface WorkerConnectorDefinitionBaseOptional {
  /** Optional connector identity declaration (used to derive `connectionOptions` when omitted). */
  readonly declaration: ConnectorIdentity;
  /** Optional explicit connection options (overrides `declaration.signIn` when provided). */
  readonly connectionOptions: ReadonlyArray<ConnectorConnectionOption>;
  /** Resource types served by legacy connections stored without `resources_json`. Defaults to all provider types. */
  readonly legacyResources: ReadonlyArray<ResourceTypeRef>;
}

/** Shared metadata fields of a Worker connector definition. */
export interface WorkerConnectorDefinitionBase extends OptionalKeys<WorkerConnectorDefinitionBaseOptional> {
  /** Connector system slug (e.g. `"github"`, `"npm"`). */
  readonly system: string;
  /** Resource provider definitions implemented by this Worker connector. */
  readonly providers: ReadonlyArray<ProviderDefinition>;
}

interface OptionalIssueHandler<Token> extends OptionalKeys<{ readonly issue: WorkerIssueHandler<Token> }> {}

/** External-auth Worker connector definition backed by AES-GCM sealed credentials. */
export interface ExternalWorkerConnectorDefinition<Token> extends WorkerConnectorDefinitionBase, OptionalIssueHandler<Token> {
  readonly mode: "external";
  readonly credentials: CredentialOperations<Token>;
  readonly resources: Readonly<Record<string, WorkerResourceHandlers<Token>>>;
}

/** Org-local Worker connector definition requiring no external credential. */
export interface LocalWorkerConnectorDefinition extends WorkerConnectorDefinitionBase {
  readonly mode: "local";
  readonly resources: Readonly<Record<string, WorkerLocalResourceHandlers>>;
}

/** Runtime-neutral Cloudflare Workers connector configuration supporting external-auth and local modes. */
export type WorkerConnectorDefinition<Token = never> = ExternalWorkerConnectorDefinition<Token> | LocalWorkerConnectorDefinition;

interface WorkerConnectorCommonDepsOptional {
  /** Clock and retry timing overrides (defaults to {@link DEFAULT_REFRESH_TIMING}). */
  readonly timing: RefreshTiming;
}

/** Optional shared dependencies for {@link createWorkerConnectorDispatcher}. */
export interface WorkerConnectorCommonDeps extends OptionalKeys<WorkerConnectorCommonDepsOptional> {}

/** Runtime-backed dependencies that instantiate {@link createWorkerConnectionRuntime} internally. */
export interface WorkerConnectorRuntimeDeps extends WorkerConnectorCommonDeps {
  readonly db: WorkerSqlDatabase;
  readonly resolveRefreshLockStub: RefreshLockStubResolver;
  readonly passkey: WorkerPasskeySignerClientOptions;
}

/** Pre-built host port dependencies (also satisfied structurally by `WorkerConnectionRuntime`). */
export interface WorkerConnectorPortsDeps extends WorkerConnectorCommonDeps {
  readonly secretsStore: ConnectionSecretsStore;
  readonly refreshLock: RefreshLockCoordinator;
  readonly passkeySigner: PasskeySignerClient;
}

/** Dependencies accepted by {@link createWorkerConnectorDispatcher}. */
export type WorkerConnectorDispatcherDeps = WorkerConnectorRuntimeDeps | WorkerConnectorPortsDeps;

interface WorkerConnectorReadinessConfigOptional {
  /** Internal Service Binding pathname for readiness/version probes. Defaults to `"/readiness"`. */
  readonly path: string;
}

/** Readiness/version probe configuration served alongside `/rpc` by {@link createWorkerConnectorFetchHandler}. */
export interface WorkerConnectorReadinessConfig extends OptionalKeys<WorkerConnectorReadinessConfigOptional> {
  /** Deployed connector package version reported in `{ ok: true, version, connector }`. */
  readonly version: string;
  /** Connector slug reported in `{ ok: true, version, connector }`. */
  readonly connector: string;
}

interface WorkerConnectorFetchHandlerDepsOptional {
  /** Internal Service Binding pathname for RPC dispatch. Defaults to `"/rpc"`. */
  readonly expectedPath: string;
  /** Maximum JSON body size in bytes for RPC dispatch. Defaults to `262_144` (256 KiB). */
  readonly maxBodyBytes: number;
  /** Optional readiness/version probe served on `path` (default `"/readiness"`) without touching RPC auth or storage. */
  readonly readiness: WorkerConnectorReadinessConfig;
}

/** Optional configuration for {@link createWorkerConnectorFetchHandler}. */
export interface WorkerConnectorFetchHandlerDeps extends OptionalKeys<WorkerConnectorFetchHandlerDepsOptional> {}

/** Validated Worker connector handle returned by {@link defineWorkerConnector}. */
export interface DefinedWorkerConnector<Token> {
  readonly definition: WorkerConnectorDefinition<Token>;
  readonly validatedProviders: ValidatedProviders;
  readonly connectionOptions: ReadonlyArray<SerializedConnectionOption>;
  readonly createDispatcher: (deps: WorkerConnectorDispatcherDeps) => ConnectorWorkerDispatcher;
  readonly createFetchHandler: (
    deps: WorkerConnectorDispatcherDeps,
    maybeFetchDeps: Option.Option<WorkerConnectorFetchHandlerDeps>,
  ) => (request: Request) => Promise<Response>;
}

/** Returns an empty {@link ConnectorSideEffects} record. */
export function emptySideEffects(): ConnectorSideEffects {
  return {
    projectionDeltas: [],
    events: [],
    markSignInExpired: Option.none(),
    recordSetupSteps: [],
  };
}

const okOutcome = (result: unknown, sideEffects: ConnectorSideEffects = emptySideEffects()): ConnectorRpcOutcome => ({
  status: "ok",
  result,
  sideEffects,
});

const refusedOutcome = (reason: string, sideEffects: ConnectorSideEffects = emptySideEffects()): ConnectorRpcOutcome => ({
  status: "refused",
  reason,
  sideEffects,
});

const encodeNullableUnknown: (maybeValue: Option.Option<unknown>) => unknown = Schema.encodeSync(Schema.OptionFromNullOr(Schema.Unknown));
const decodeScopedIssuance = Schema.decodeUnknownSync(ScopedIssuance);

const answeredOnWire = (answer: unknown): unknown => encodeNullableUnknown(Option.fromUndefinedOr(answer));

const ensuredOnWire = (answer: unknown): unknown => {
  if (!Predicate.isObject(answer) || !Predicate.hasProperty(answer, "status") || answer.status !== "passkeyApproval") return answer;
  const { maybePasskeyId, ...rest } = { maybePasskeyId: NOT_AN_ANSWER, ...answer };
  if (!Option.isOption(maybePasskeyId) || Predicate.hasProperty(rest, "passkeyId")) return NOT_AN_ANSWER;
  return Option.match(maybePasskeyId, { onNone: () => rest, onSome: (passkeyId) => ({ ...rest, passkeyId }) });
};

const issuedOnWire = (answer: SystemJobCredential) => {
  const validator = v.union(issued, unavailable);
  if (answer.status !== "issued") return { answer, validator };
  const { maybeExpiresAt, ...credential } = Struct.omit(answer, ["allowScopedSecrets"]);
  if (!isExpiry(maybeExpiresAt) || Predicate.hasProperty(credential, "expiresAt")) {
    return { answer: NOT_AN_ANSWER, validator };
  }
  return {
    answer: { ...credential, expiresAt: encodeNullableUnknown(maybeExpiresAt) },
    validator,
    ...decodeScopedIssuance(answer),
  };
};

const areIdentified = (listed: unknown): listed is ReadonlyArray<{ readonly id: string }> =>
  Array.isArray(listed) && listed.every((resource: unknown) => Predicate.hasProperty(resource, "id") && typeof resource.id === "string");

const omitKeys = (record: Readonly<Record<string, unknown>>, keys: ReadonlySet<string>): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!keys.has(key)) {
      result[key] = value;
    }
  }
  return result;
};

const readStringArg = (args: Readonly<Record<string, unknown>>, key: string): Option.Option<string> => {
  return Option.filter(Record.get(args, key), Predicate.isString);
};

const readNonBlankStringArg = (args: Readonly<Record<string, unknown>>, key: string): Option.Option<string> => {
  return Option.filter(readStringArg(args, key), (value) => value.trim().length > 0);
};

const resolveConnectionId = (context: RpcCallContext, args: Readonly<Record<string, unknown>>): Option.Option<string> => {
  const maybeContextConnection = context.connection;
  const maybeArgConnection = readNonBlankStringArg(args, "connection");
  if (Option.isSome(maybeContextConnection) && Option.isSome(maybeArgConnection) && maybeContextConnection.value !== maybeArgConnection.value) {
    return Option.none();
  }
  return Option.orElse(maybeContextConnection, () => maybeArgConnection);
};

interface ValidatedWorkerDefinition {
  readonly validatedProviders: ValidatedProviders;
  readonly legacyResources: ReadonlyArray<ResourceTypeRef>;
  readonly providerSchemas: ReturnType<typeof serializeProviderSchemas>;
  readonly resourceTypesSummary: ReadonlyArray<ResourceTypeSummary>;
  readonly serializedOptions: ReadonlyArray<SerializedConnectionOption>;
}

function validateWorkerDefinition<Token>(definition: WorkerConnectorDefinition<Token>): ValidatedWorkerDefinition {
  if (definition.system.trim().length === 0) {
    throw new Error("worker connector system must be a non-empty string");
  }
  const validatedProviders = validateProviders(definition.providers);
  const maybeDeclaredOptions = Option.fromUndefinedOr(definition.connectionOptions);
  const maybeDeclaration = Option.fromUndefinedOr(definition.declaration);
  const rawConnectionOptions: ReadonlyArray<ConnectorConnectionOption> = Option.match(maybeDeclaredOptions, {
    onSome: (options) => options,
    onNone: () =>
      Option.match(maybeDeclaration, {
        onNone: () => [],
        onSome: (declaration) => connectionOptionsOf(declaration.signIn),
      }),
  });
  if (Option.isSome(maybeDeclaredOptions) || rawConnectionOptions.length > 0) {
    const checked = validateConnectionOptions(rawConnectionOptions);
    if (!checked.valid) {
      throw new Error(`invalid connectionOptions for ${definition.system}: ${checked.reason}`);
    }
  }
  const maybeExplicitLegacy = Option.fromUndefinedOr(definition.legacyResources);
  const allResources: ReadonlyArray<ResourceTypeRef> = validatedProviders.resourceTypes.map(({ provider, resourceType }) => ({ provider, resourceType }));
  let legacyResources: ReadonlyArray<ResourceTypeRef>;
  if (Option.isNone(maybeExplicitLegacy)) {
    legacyResources = allResources;
  } else {
    const checkedLegacy = requestedOf(definition.system, validatedProviders.resourceTypes, maybeExplicitLegacy.value);
    if (isRefused(checkedLegacy)) {
      throw new Error(`invalid legacyResources for ${definition.system}: ${checkedLegacy.reason}`);
    }
    legacyResources = checkedLegacy;
  }

  const providerSchemas = serializeProviderSchemas(definition.providers);
  const resourceTypesSummary: ReadonlyArray<ResourceTypeSummary> = validatedProviders.resourceTypes.map((summary) => ({
    provider: summary.provider,
    resourceType: summary.resourceType,
    label: summary.label,
    description: summary.description,
    permissions: [...summary.permissions],
  }));
  const serializedOptions = serializeConnectionOptions(rawConnectionOptions);
  return { validatedProviders, legacyResources, providerSchemas, resourceTypesSummary, serializedOptions };
}

type ResolvedTarget = { readonly kind: "parsed"; readonly parsed: ParsedId } | { readonly kind: "opaque"; readonly id: string };

const parseTargetId = (type: ResourceTypeDefinition, hasResolve: boolean, atParent: boolean, rawId: string): Option.Option<ResolvedTarget> => {
  const maybeParsed = idOf(atParent ? type.createdIn.id : type.id, rawId);
  if (Option.isSome(maybeParsed)) return Option.some({ kind: "parsed", parsed: maybeParsed.value });
  if (!atParent && hasResolve && isSafeOpaqueId(rawId)) return Option.some({ kind: "opaque", id: rawId });
  return Option.none();
};

const accessCheckOf = (resourceType: string, target: ResolvedTarget): ConnectionAccessCheck => {
  if (target.kind === "parsed") {
    return { resourceType, maybeReach: Option.some(target.parsed.reach) };
  }
  return { resourceType, maybeReach: Option.none() };
};

const idFieldsOf = (target: ResolvedTarget): OnId => {
  if (target.kind === "parsed") {
    return { id: target.parsed.id, parts: target.parsed.parts };
  }
  return { id: target.id, parts: {} };
};

function outOfReachResource(type: ResourceTypeDefinition, operation: string, answer: unknown, reached: ReadonlyArray<string>): Option.Option<Refused> {
  if (operation !== "get" && operation !== "update") return Option.none();
  if (!Predicate.isObject(answer) || !Predicate.hasProperty(answer, "status")) return Option.none();
  const expectedStatus = operation === "get" ? "found" : "ready";
  if (answer.status !== expectedStatus || !Predicate.hasProperty(answer, "resource")) return Option.none();
  const { resource } = answer;
  if (!Predicate.isObject(resource) || !Predicate.hasProperty(resource, "id") || typeof resource.id !== "string") return Option.none();
  return Option.flatMap(idOf(type.id, resource.id), (parsed) => {
    if (reachIncludes(reached, parsed.reach)) return Option.none();
    return Option.some(refusedBecause(`the connection doesn't reach "${parsed.reach}"`));
  });
}

const wireAnswer = (operation: string, answer: unknown): unknown => {
  if (operation === "create" || operation === "update") return ensuredOnWire(answer);
  if (operation === SETUP_ACTION) return answeredOnWire(ensuredOnWire(answer));
  return answeredOnWire(answer);
};

interface ResolvedListing {
  readonly parent: unknown;
  readonly reach: string;
}

function listingOf(type: ResourceTypeDefinition, asked: unknown): Option.Option<ResolvedListing> {
  const { listedIn } = type;
  if (listedIn === "everything") return Option.some({ parent: asked, reach: REACH_EVERYTHING });
  return Option.flatMap(safe(listedIn.id, listedIn.readId(asked)), (place) => {
    const parent: unknown = listedIn.write(asked, place);
    if (samePlace(place, listedIn.readId(parent))) {
      return Option.some({ parent, reach: place.reach });
    }
    return Option.none();
  });
}

interface ScopedCallInput<Token> {
  readonly local: WorkerLocalCall;
  readonly maybeToken: Option.Option<Token>;
}

/**
 * Creates a {@link ConnectorWorkerDispatcher} executing Gateway RPC requests against a Cloudflare Workers connector
 * runtime (`createWorkerConnectionRuntime` or pre-built ports).
 */
export function createWorkerConnectorDispatcher<Token>(
  definition: WorkerConnectorDefinition<Token>,
  deps: WorkerConnectorDispatcherDeps,
): ConnectorWorkerDispatcher {
  const validated = validateWorkerDefinition(definition);
  const { validatedProviders, legacyResources, providerSchemas, resourceTypesSummary, serializedOptions } = validated;
  const maybeTiming = Option.fromUndefinedOr(deps.timing);
  const timing = Option.getOrElse(maybeTiming, () => DEFAULT_REFRESH_TIMING);

  let baseSecretsStore: ConnectionSecretsStore;
  let refreshLock: RefreshLockCoordinator;
  let passkeySigner: PasskeySignerClient;
  if ("db" in deps) {
    const runtime = createWorkerConnectionRuntime({
      db: deps.db,
      resolveRefreshLockStub: deps.resolveRefreshLockStub,
      passkey: deps.passkey,
      system: definition.system,
      legacyResources,
      providers: validatedProviders,
      ...Option.match(maybeTiming, { onNone: () => ({}), onSome: (overrideTiming) => ({ timing: overrideTiming }) }),
    });
    baseSecretsStore = runtime.secretsStore;
    refreshLock = runtime.refreshLock;
    passkeySigner = runtime.passkeySigner;
  } else {
    baseSecretsStore = deps.secretsStore;
    refreshLock = deps.refreshLock;
    passkeySigner = deps.passkeySigner;
  }

  const hasResolveFor = (resourceTypeName: string): boolean => {
    if (definition.mode === "local") {
      const maybeHandlers = Record.get(definition.resources, resourceTypeName);
      return Option.exists(maybeHandlers, (handlers) => Option.isSome(Option.fromUndefinedOr(handlers.resolve)));
    }
    const maybeHandlers = Record.get(definition.resources, resourceTypeName);
    return Option.exists(maybeHandlers, (handlers) => Option.isSome(Option.fromUndefinedOr(handlers.resolve)));
  };

  async function runScoped<Answer, Shape extends GenericValidator>(input: {
    readonly context: RpcCallContext;
    readonly mapping: OrgConnectorMapping;
    readonly query: ConnectionAccessQuery;
    readonly doing: string;
    readonly run: (call: ScopedCallInput<Token>) => Effect.Effect<Answer, SystemError>;
    readonly finish: (answer: Answer, reach: ReadonlyArray<string>) => FinishedAnswer<Shape>;
  }): Promise<ConnectorRpcOutcome> {
    let maybeSignInExpiredAt = Option.none<number>();
    const observedSecretsStore: ConnectionSecretsStore = {
      readAllowed: (query) => baseSecretsStore.readAllowed(query),
      reseal: (resealInput) => baseSecretsStore.reseal(resealInput),
      expireSignIn: async (expireInput) => {
        maybeSignInExpiredAt = Option.some(timing.now());
        await baseSecretsStore.expireSignIn(expireInput);
      },
    };
    let mode: TokenExecutionMode<Token>;
    if (definition.mode === "local") {
      mode = { kind: "local" };
    } else {
      mode = { kind: "external", credentials: definition.credentials };
    }
    const makeLocalCall = (reach: ReadonlyArray<string>): WorkerLocalCall => ({
      connection: input.query.connection,
      organization: input.mapping.organizationSlug,
      organizationUuid: input.mapping.organizationUuid,
      reach,
      context: input.context,
      passkeySigner,
    });
    const answer = await coreWithToken(
      {
        mode,
        secretsStore: observedSecretsStore,
        refreshLock,
        query: input.query,
        doing: input.doing,
        runLocal: (reach) => input.run({ local: makeLocalCall(reach), maybeToken: Option.none() }),
        runExternal: ({ token, reach }) => input.run({ local: makeLocalCall(reach), maybeToken: Option.some(token) }),
        finish: input.finish,
      },
      timing,
    );
    const sideEffects: ConnectorSideEffects = {
      projectionDeltas: [],
      events: [],
      markSignInExpired: Option.map(maybeSignInExpiredAt, (observedAt) => ({
        connection: input.query.connection,
        organization: input.mapping.organizationUuid,
        observedAt,
      })),
      recordSetupSteps: [],
    };
    if (isRefused(answer)) {
      return refusedOutcome(answer.reason, sideEffects);
    }
    return okOutcome(answer, sideEffects);
  }

  async function dispatchIssue(context: RpcCallContext, args: Readonly<Record<string, unknown>>, mapping: OrgConnectorMapping): Promise<ConnectorRpcOutcome> {
    const maybeConnection = resolveConnectionId(context, args);
    if (Option.isNone(maybeConnection)) {
      return refusedOutcome(NO_CONNECTION);
    }
    const connection = maybeConnection.value;
    const maybeRawGrant = Record.get(args, "grant");
    if (Option.isNone(maybeRawGrant) || !conforms(issueGrant, maybeRawGrant.value)) {
      return refusedOutcome("issue requires a valid grant");
    }
    const maybeRawJob = Record.get(args, "job");
    if (Option.isNone(maybeRawJob) || !conforms(job, maybeRawJob.value)) {
      return refusedOutcome("issue requires a valid job");
    }
    const grant = maybeRawGrant.value;
    const jobValue = maybeRawJob.value;
    const maybeType = validatedProviders.typeNamed(grant.resourceType);
    if (Option.isNone(maybeType)) {
      return refusedOutcome(`${definition.system} has no resource type of that name`);
    }
    if (!maybeType.value.permissions.includes(grant.permission)) {
      return refusedOutcome(`${definition.system} has no permission "${grant.permission}" on "${grant.resourceType}"`);
    }
    if (grant.instance === EVERY_INSTANCE) {
      return refusedOutcome("a credential is made for one resource, never every one");
    }
    const maybeParsed = idOf(maybeType.value.id, grant.instance);
    if (Option.isNone(maybeParsed)) {
      return refusedOutcome(badId(grant.resourceType).reason);
    }
    const parsed = maybeParsed.value;
    const query: ConnectionAccessQuery = {
      connection,
      organization: mapping.organizationSlug,
      maybeTarget: Option.none(),
      checks: [{ resourceType: grant.resourceType, maybeReach: Option.some(parsed.reach) }],
    };
    if (definition.mode === "local") {
      const allowed = await baseSecretsStore.readAllowed(query);
      if (isRefused(allowed)) return refusedOutcome(allowed.reason);
      return okOutcome({ status: "unavailable", reason: `${definition.system} is an org-local connector and issues no external job credentials` });
    }
    const maybeIssueHandler = Option.fromUndefinedOr(definition.issue);
    if (Option.isNone(maybeIssueHandler)) {
      const allowed = await baseSecretsStore.readAllowed(query);
      if (isRefused(allowed)) return refusedOutcome(allowed.reason);
      return okOutcome({ status: "unavailable", reason: `${definition.system} does not issue scoped job credentials` });
    }
    const issueHandler = maybeIssueHandler.value;
    return await runScoped({
      context,
      mapping,
      query,
      doing: "making the credential",
      run: ({ local, maybeToken }) => {
        if (Option.isNone(maybeToken)) {
          return Effect.fail({ _tag: "SystemFailure", message: "missing credential token", maybeCode: Option.none() });
        }
        return issueHandler({
          ...local,
          token: maybeToken.value,
          grant: { resourceType: grant.resourceType, permission: grant.permission, instance: parsed.id },
          job: jobValue,
        });
      },
      finish: issuedOnWire,
    });
  }

  async function dispatchResource<Call>(input: {
    readonly context: RpcCallContext;
    readonly args: Readonly<Record<string, unknown>>;
    readonly mapping: OrgConnectorMapping;
    readonly resourceType: string;
    readonly operation: string;
    readonly type: ResourceTypeDefinition;
    readonly handlers: WorkerResourceHandlersFor<Call>;
    readonly buildCall: (call: ScopedCallInput<Token>) => Option.Option<Call>;
  }): Promise<ConnectorRpcOutcome> {
    const { context, args, mapping, resourceType, operation, type, handlers, buildCall } = input;
    const maybeConnection = resolveConnectionId(context, args);
    if (Option.isNone(maybeConnection)) {
      return refusedOutcome(NO_CONNECTION);
    }
    const connection = maybeConnection.value;
    const maybeResolveHandler = Option.fromUndefinedOr(handlers.resolve);
    const hasResolve = Option.isSome(maybeResolveHandler);
    const doing = `${operation} on the ${resourceType}`;

    const makeQuery = (checks: ReadonlyArray<ConnectionAccessCheck>): ConnectionAccessQuery => ({
      connection,
      organization: mapping.organizationSlug,
      maybeTarget: Option.none(),
      checks,
    });

    const invokeWithCall = <ResultValue>(
      runWith: (call: Call) => Effect.Effect<ResultValue, SystemError>,
    ): ((call: ScopedCallInput<Token>) => Effect.Effect<ResultValue, SystemError>) => {
      return (call) => {
        const maybeResolvedCall = buildCall(call);
        if (Option.isNone(maybeResolvedCall)) {
          return Effect.fail({ _tag: "SystemFailure", message: "missing credential token", maybeCode: Option.none() });
        }
        return runWith(maybeResolvedCall.value);
      };
    };

    const finishStandard =
      <Shape extends GenericValidator>(validator: Shape) =>
      (answer: unknown, reached: ReadonlyArray<string>): FinishedAnswer<Shape> => {
        const maybeOutOfReach = outOfReachResource(type, operation, answer, reached);
        if (Option.isSome(maybeOutOfReach)) return { answer: maybeOutOfReach.value, validator: refused };
        return { answer: wireAnswer(operation, answer), validator };
      };

    if (operation === "get") {
      const maybeHandler = Option.fromUndefinedOr(handlers.get);
      if (Option.isNone(maybeHandler)) return refusedOutcome(`${definition.system} can't get a ${resourceType}`);
      const maybeRawId = readStringArg(args, "id");
      if (Option.isNone(maybeRawId)) return refusedOutcome(badId(resourceType).reason);
      const maybeTarget = parseTargetId(type, hasResolve, false, maybeRawId.value);
      if (Option.isNone(maybeTarget)) return refusedOutcome(badId(resourceType).reason);
      const target = maybeTarget.value;
      const validator = v.union(v.object({ status: v.literal("found"), resource: type.resource }), missing);
      return await runScoped({
        context,
        mapping,
        query: makeQuery([accessCheckOf(resourceType, target)]),
        doing,
        run: invokeWithCall((call) => maybeHandler.value({ ...call, ...idFieldsOf(target) })),
        finish: finishStandard(validator),
      });
    }

    if (operation === "list") {
      const maybeHandler = Option.fromUndefinedOr(handlers.list);
      if (Option.isNone(maybeHandler)) return refusedOutcome(`${definition.system} can't list ${resourceType}`);
      const maybeRawParent = Record.get(args, "parent");
      if (Option.isNone(maybeRawParent) || !conforms(type.parent, maybeRawParent.value)) {
        return refusedOutcome(badId(resourceType).reason);
      }
      const maybeListing = listingOf(type, maybeRawParent.value);
      if (Option.isNone(maybeListing)) return refusedOutcome(badId(resourceType).reason);
      const { parent, reach } = maybeListing.value;
      return await runScoped({
        context,
        mapping,
        query: makeQuery([{ resourceType, maybeReach: Option.some(reach) }]),
        doing: `list of ${type.module}`,
        run: invokeWithCall((call) => maybeHandler.value({ ...call, parent })),
        finish: (listed, reached) => {
          const withinReach = ({ id }: { readonly id: string }) => Option.exists(idOf(type.id, id), (parsed) => reachIncludes(reached, parsed.reach));
          return {
            answer: areIdentified(listed) ? { status: "listed", resources: listed.filter(withinReach) } : NOT_AN_ANSWER,
            validator: listedOf(type.resource),
          };
        },
      });
    }

    if (operation === "create") {
      const maybeHandler = Option.fromUndefinedOr(handlers.create);
      if (Option.isNone(maybeHandler)) return refusedOutcome(`${definition.system} can't create a ${resourceType}`);
      const maybeRawSpec = Record.get(args, "spec");
      if (Option.isNone(maybeRawSpec) || !conforms(type.spec, maybeRawSpec.value)) {
        return refusedOutcome(badId(resourceType).reason);
      }
      const maybeParsed = safe(type.createdIn.id, type.createdIn.readId(maybeRawSpec.value));
      if (Option.isNone(maybeParsed)) return refusedOutcome(badId(resourceType).reason);
      const parsed = maybeParsed.value;
      const spec: unknown = type.createdIn.write(maybeRawSpec.value, parsed);
      if (!samePlace(parsed, type.createdIn.readId(spec))) return refusedOutcome(badId(resourceType).reason);
      return await runScoped({
        context,
        mapping,
        query: makeQuery([{ resourceType, maybeReach: Option.some(parsed.reach) }]),
        doing,
        run: invokeWithCall((call) => maybeHandler.value({ ...call, spec })),
        finish: finishStandard(ensuredOf(type.resource)),
      });
    }

    if (operation === "update") {
      const maybeHandler = Option.fromUndefinedOr(handlers.update);
      if (Option.isNone(maybeHandler)) return refusedOutcome(`${definition.system} can't update a ${resourceType}`);
      const maybeRawId = readStringArg(args, "id");
      if (Option.isNone(maybeRawId)) return refusedOutcome(badId(resourceType).reason);
      const maybeRawChanges = Record.get(args, "changes");
      if (Option.isNone(maybeRawChanges) || !conforms(type.changes, maybeRawChanges.value)) {
        return refusedOutcome(`invalid changes for ${resourceType}`);
      }
      const maybeTarget = parseTargetId(type, hasResolve, false, maybeRawId.value);
      if (Option.isNone(maybeTarget)) return refusedOutcome(badId(resourceType).reason);
      const target = maybeTarget.value;
      const checks: Array<ConnectionAccessCheck> = [accessCheckOf(resourceType, target)];
      if (target.kind === "parsed") {
        const maybeAfter = type.idAfterChanges(target.parsed, maybeRawChanges.value);
        if (maybeAfter !== "unchanged") {
          const maybeRenamed = safe(type.id, maybeAfter);
          if (Option.isNone(maybeRenamed)) return refusedOutcome(badId(resourceType).reason);
          checks.push({ resourceType, maybeReach: Option.some(maybeRenamed.value.reach) });
        }
      }
      return await runScoped({
        context,
        mapping,
        query: makeQuery(checks),
        doing,
        run: invokeWithCall((call) => maybeHandler.value({ ...call, ...idFieldsOf(target), changes: maybeRawChanges.value })),
        finish: finishStandard(v.union(ensuredOf(type.resource), missing)),
      });
    }

    if (operation === "remove") {
      const maybeHandler = Option.fromUndefinedOr(handlers.remove);
      if (Option.isNone(maybeHandler)) return refusedOutcome(`${definition.system} can't remove a ${resourceType}`);
      const maybeRawId = readStringArg(args, "id");
      if (Option.isNone(maybeRawId)) return refusedOutcome(badId(resourceType).reason);
      const maybeTarget = parseTargetId(type, hasResolve, false, maybeRawId.value);
      if (Option.isNone(maybeTarget)) return refusedOutcome(badId(resourceType).reason);
      const target = maybeTarget.value;
      const validator = v.union(v.object({ status: v.literal("removed") }), missing, personNeeded);
      return await runScoped({
        context,
        mapping,
        query: makeQuery([accessCheckOf(resourceType, target)]),
        doing,
        run: invokeWithCall((call) => maybeHandler.value({ ...call, ...idFieldsOf(target) })),
        finish: finishStandard(validator),
      });
    }

    if (operation === "resolve") {
      const maybeRawName = readStringArg(args, "name");
      if (Option.isNone(maybeRawName)) return refusedOutcome(badId(resourceType).reason);
      const maybeParsed = idOf(type.id, maybeRawName.value);
      if (Option.isNone(maybeParsed)) return refusedOutcome(badId(resourceType).reason);
      const parsed = maybeParsed.value;
      const query = makeQuery([{ resourceType, maybeReach: Option.some(parsed.reach) }]);
      if (Option.isNone(maybeResolveHandler)) {
        const allowed = await baseSecretsStore.readAllowed(query);
        if (isRefused(allowed)) return refusedOutcome(allowed.reason);
        return okOutcome({ status: "resolved", immutableId: parsed.id });
      }
      return await runScoped({
        context,
        mapping,
        query,
        doing,
        run: invokeWithCall((call) => maybeResolveHandler.value({ ...call, name: parsed.id, parts: parsed.parts })),
        finish: (answer) => ({ answer, validator: resolveResult }),
      });
    }

    if (operation === SETUP_ACTION) {
      const maybeSetup = resourceSetupOf(resourceType, type);
      if (Option.isNone(maybeSetup)) return refusedOutcome(`${resourceType} does not declare a setup action`);
      const maybeHandler = Option.fromUndefinedOr(handlers.setup);
      if (Option.isNone(maybeHandler)) return refusedOutcome(`${definition.system} can't setup a ${resourceType}`);
      const setup: SetupDefinition = maybeSetup.value;
      const maybeRawId = readStringArg(args, "id");
      if (Option.isNone(maybeRawId)) return refusedOutcome(badId(resourceType).reason);
      const given = omitKeys(args, OMITTED_OPERATION_KEYS);
      if (!conforms(v.object(setupArgValidators(setup)), given)) {
        return refusedOutcome(`invalid arguments for setup on ${resourceType}`);
      }
      const maybeTarget = parseTargetId(type, hasResolve, isAtCreationParent(setup), maybeRawId.value);
      if (Option.isNone(maybeTarget)) return refusedOutcome(badId(resourceType).reason);
      const target = maybeTarget.value;
      return await runScoped({
        context,
        mapping,
        query: makeQuery([accessCheckOf(resourceType, target)]),
        doing,
        run: invokeWithCall((call) => maybeHandler.value({ ...call, ...idFieldsOf(target), args: given })),
        finish: finishStandard(setup.returns),
      });
    }

    const maybeDeclaredOperation: Option.Option<OperationDefinition> = Record.get(type.operations, operation);
    if (Option.isNone(maybeDeclaredOperation)) {
      return refusedOutcome(`${definition.system} has no operation "${operation}" on "${resourceType}"`);
    }
    const maybeOperationHandler = Option.flatMap(Option.fromUndefinedOr(handlers.operations), (operations) => Record.get(operations, operation));
    if (Option.isNone(maybeOperationHandler)) {
      return refusedOutcome(`${definition.system} can't ${operation} a ${resourceType}`);
    }
    const declaredOperation = maybeDeclaredOperation.value;
    const maybeRawId = readStringArg(args, "id");
    if (Option.isNone(maybeRawId)) return refusedOutcome(badId(resourceType).reason);
    const given = omitKeys(args, OMITTED_OPERATION_KEYS);
    if (!conforms(v.object(declaredOperation.args), given)) {
      return refusedOutcome(`invalid arguments for ${operation} on ${resourceType}`);
    }

    const otherChecks: Array<ConnectionAccessCheck> = [];
    for (const { argument, resourceType: argumentType } of declaredOperation.idArguments) {
      const maybeValue = Record.get(given, argument);
      if (Option.isNone(maybeValue)) continue;
      const maybeArgType = validatedProviders.typeNamed(argumentType);
      const maybeText = Option.filter(maybeValue, Predicate.isString);
      if (Option.isNone(maybeArgType) || Option.isNone(maybeText)) {
        return refusedOutcome(badId(argumentType).reason);
      }
      const maybeParsed = idOf(maybeArgType.value.id, maybeText.value);
      if (Option.isSome(maybeParsed)) {
        given[argument] = maybeParsed.value.id;
        otherChecks.push({ resourceType: argumentType, maybeReach: Option.some(maybeParsed.value.reach) });
      } else if (hasResolveFor(argumentType) && isSafeOpaqueId(maybeText.value)) {
        given[argument] = maybeText.value;
        otherChecks.push({ resourceType: argumentType, maybeReach: Option.none() });
      } else {
        return refusedOutcome(badId(argumentType).reason);
      }
    }

    const maybeTarget = parseTargetId(type, hasResolve, isAtCreationParent(declaredOperation), maybeRawId.value);
    if (Option.isNone(maybeTarget)) return refusedOutcome(badId(resourceType).reason);
    const target = maybeTarget.value;
    return await runScoped({
      context,
      mapping,
      query: makeQuery([accessCheckOf(resourceType, target), ...otherChecks]),
      doing,
      run: invokeWithCall((call) => maybeOperationHandler.value({ ...call, ...idFieldsOf(target), args: given })),
      finish: finishStandard(declaredOperation.returns),
    });
  }

  return {
    dispatch: async (context, args, mapping) => {
      if (!mapping.active || context.organization !== mapping.organizationUuid) {
        return refusedOutcome(NO_CONNECTION);
      }
      if (context.connector !== definition.system || mapping.connector !== definition.system) {
        return refusedOutcome(`connector "${context.connector}" does not match worker system "${definition.system}"`);
      }

      const { target } = context;
      if (target.kind === "connection") {
        if (target.action === "schema") {
          return okOutcome({
            system: definition.system,
            providers: providerSchemas,
            resourceTypes: resourceTypesSummary,
            connectionOptions: serializedOptions,
          });
        }
        if (target.action === "types") {
          return okOutcome(resourceTypesSummary);
        }
        if (target.action === "options") {
          return okOutcome(serializedOptions);
        }
        if (target.action === "issue") {
          return await dispatchIssue(context, args, mapping);
        }
        return refusedOutcome(`connection action "${target.action}" is not supported by ${definition.system}`);
      }

      if (target.kind === "resource") {
        const maybeType = validatedProviders.typeNamed(target.resourceType);
        if (Option.isNone(maybeType)) {
          return refusedOutcome(`${definition.system} has no resource type "${target.resourceType}"`);
        }
        if (definition.mode === "local") {
          const maybeHandlers = Record.get(definition.resources, target.resourceType);
          if (Option.isNone(maybeHandlers)) {
            return refusedOutcome(`${definition.system} has no handlers for "${target.resourceType}"`);
          }
          return await dispatchResource({
            context,
            args,
            mapping,
            resourceType: target.resourceType,
            operation: target.operation,
            type: maybeType.value,
            handlers: maybeHandlers.value,
            buildCall: ({ local }) => Option.some(local),
          });
        }
        const maybeHandlers = Record.get(definition.resources, target.resourceType);
        if (Option.isNone(maybeHandlers)) {
          return refusedOutcome(`${definition.system} has no handlers for "${target.resourceType}"`);
        }
        return await dispatchResource({
          context,
          args,
          mapping,
          resourceType: target.resourceType,
          operation: target.operation,
          type: maybeType.value,
          handlers: maybeHandlers.value,
          buildCall: ({ local, maybeToken }) => Option.map(maybeToken, (token) => ({ ...local, token })),
        });
      }

      return refusedOutcome(`events action "${target.action}" is not supported by ${definition.system}`);
    },
  };
}

/**
 * Validates a Cloudflare Workers connector definition eagerly and returns factory helpers to build its
 * {@link ConnectorWorkerDispatcher} and Service Binding HTTP `POST /rpc` fetch handler.
 */
export function defineWorkerConnector<Token>(definition: WorkerConnectorDefinition<Token>): DefinedWorkerConnector<Token> {
  const validated = validateWorkerDefinition(definition);
  return {
    definition,
    validatedProviders: validated.validatedProviders,
    connectionOptions: validated.serializedOptions,
    createDispatcher: (deps) => createWorkerConnectorDispatcher(definition, deps),
    createFetchHandler: (deps, maybeFetchDeps) => {
      const fetchDeps = Option.getOrElse(maybeFetchDeps, (): WorkerConnectorFetchHandlerDeps => ({}));
      return createWorkerConnectorFetchHandler(createWorkerConnectorDispatcher(definition, deps), fetchDeps);
    },
  };
}

const isValidHttpsCallbackUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    const isHttps = parsed.protocol === "https:";
    const hasHost = parsed.hostname.length > 0;
    const noCredentials = parsed.username === "" && parsed.password === "";
    return isHttps && hasHost && noCredentials;
  } catch {
    return false;
  }
};

const makeStringFilter = (predicate: (value: string) => boolean, message: string) =>
  Schema.makeFilter<string>((value) => {
    if (predicate(value)) return true;
    return message;
  });

const makeNumberFilter = (predicate: (value: number) => boolean, message: string) =>
  Schema.makeFilter<number>((value) => {
    if (predicate(value)) return true;
    return message;
  });

const NonBlankStringSchema = Schema.String.check(makeStringFilter((value) => value.trim().length > 0, "must be a non-empty string"));
const FiniteNumberSchema = Schema.Number.check(makeNumberFilter((value) => Number.isFinite(value), "must be a finite number"));
const OrganizationUuidSchema = Schema.String.check(makeStringFilter((value) => GATEWAY_UUID_PATTERN.test(value), "organizationUuid must be a lowercase UUID"));
const ConnectorSlugSchema = Schema.String.check(
  makeStringFilter((value) => WEBHOOK_CONNECTOR_SLUG_PATTERN.test(value), "connector must be a valid connector slug"),
);
const CallbackKeyIdSchema = Schema.String.check(makeStringFilter((value) => GATEWAY_KEY_ID_PATTERN.test(value), "callbackKeyId must be a valid key ID"));
const CallbackUrlSchema = Schema.String.check(makeStringFilter(isValidHttpsCallbackUrl, "callbackUrl must be a valid https:// URL"));

const OrgConnectorMappingSchema = Schema.Struct({
  organizationUuid: OrganizationUuidSchema,
  organizationSlug: NonBlankStringSchema,
  connector: ConnectorSlugSchema,
  active: Schema.Boolean,
  callbackUrl: CallbackUrlSchema,
  callbackKeyId: CallbackKeyIdSchema,
  callbackSecretRef: NonBlankStringSchema,
  createdAt: FiniteNumberSchema,
  updatedAt: FiniteNumberSchema,
});

const WorkerRpcRequestEnvelopeSchema = Schema.Struct({
  context: Schema.Unknown,
  args: Schema.Record(Schema.String, Schema.Unknown),
  mapping: OrgConnectorMappingSchema,
});

const decodeWorkerRpcEnvelope = Schema.decodeUnknownSync(WorkerRpcRequestEnvelopeSchema, GATEWAY_STRICT_PARSE_OPTIONS);

const parseJsonUnknown = (text: string): unknown => JSON.parse(text);

const parseUrlPathname = (url: string): Option.Option<string> => {
  try {
    return Option.some(new URL(url).pathname);
  } catch {
    return Option.none();
  }
};

type ParsedJsonBody = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

const parseUtf8JsonBody = (bytes: Uint8Array): ParsedJsonBody => {
  try {
    const bodyText = utf8Decoder.decode(bytes);
    return { ok: true, value: parseJsonUnknown(bodyText) };
  } catch {
    return { ok: false };
  }
};

const isJsonContentType = (headers: Headers): boolean => {
  const maybeContentType = Option.fromNullOr(headers.get("content-type"));
  if (Option.isNone(maybeContentType)) {
    return false;
  }
  const rawMediaType = Option.getOrElse(Option.fromUndefinedOr(maybeContentType.value.split(";")[0]), () => "");
  return rawMediaType.trim().toLowerCase() === "application/json";
};

const jsonResponse = (status: number, body: unknown, extraHeaders: Readonly<Record<string, string>> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });

interface DecodedWorkerRpcCall {
  readonly context: RpcCallContext;
  readonly args: Readonly<Record<string, unknown>>;
  readonly mapping: OrgConnectorMapping;
}

const tryDecodeWorkerRpcCall = (rawJson: unknown): Option.Option<DecodedWorkerRpcCall> => {
  try {
    const envelope = decodeWorkerRpcEnvelope(rawJson);
    const context = decodeRpcCallContext(envelope.context);
    return Option.some({ context, args: envelope.args, mapping: envelope.mapping });
  } catch {
    return Option.none();
  }
};

interface ResolvedWorkerReadiness {
  readonly path: string;
  readonly payload: WorkerReadinessResponse;
}

const resolveWorkerReadiness = (
  maybeReadiness: Option.Option<WorkerConnectorReadinessConfig>,
  expectedRpcPath: string,
): Option.Option<ResolvedWorkerReadiness> =>
  Option.map(maybeReadiness, (config) => {
    const path = Option.getOrElse(Option.fromUndefinedOr(config.path), () => WORKER_CONNECTOR_READINESS_PATH);
    if (!isValidWorkerReadinessPath(path)) {
      throw new Error(`invalid worker readiness path ${JSON.stringify(path)}`);
    }
    if (path === expectedRpcPath) {
      throw new Error(`worker readiness path ${JSON.stringify(path)} must not collide with RPC path ${JSON.stringify(expectedRpcPath)}`);
    }
    const payload = encodeWorkerReadinessResponse(decodeWorkerReadinessResponse({ ok: true, version: config.version, connector: config.connector }));
    return { path, payload };
  });

/**
 * Wraps a {@link ConnectorWorkerDispatcher} behind an internal Service Binding HTTP `POST /rpc` handler ready for
 * Cloudflare Worker `export default { fetch }`, with an optional secret-free readiness/version probe endpoint.
 */
export function createWorkerConnectorFetchHandler(
  dispatcher: ConnectorWorkerDispatcher,
  deps: WorkerConnectorFetchHandlerDeps = {},
): (request: Request) => Promise<Response> {
  const expectedPath = Option.getOrElse(Option.fromUndefinedOr(deps.expectedPath), () => WORKER_CONNECTOR_RPC_PATH);
  const maxBodyBytes = Option.getOrElse(Option.fromUndefinedOr(deps.maxBodyBytes), () => WORKER_CONNECTOR_DEFAULT_MAX_BODY_BYTES);
  const maybeReadiness = resolveWorkerReadiness(Option.fromUndefinedOr(deps.readiness), expectedPath);

  return async (request: Request): Promise<Response> => {
    const maybePathname = parseUrlPathname(request.url);
    if (Option.isNone(maybePathname)) {
      return jsonResponse(400, { error: "invalid_url" });
    }
    const pathname = maybePathname.value;
    const method = request.method.toUpperCase();

    if (Option.isSome(maybeReadiness) && pathname === maybeReadiness.value.path) {
      if (method !== "GET" && method !== "POST") {
        return jsonResponse(405, { error: "method_not_allowed" }, { Allow: "GET, POST" });
      }
      return jsonResponse(200, maybeReadiness.value.payload, { "Cache-Control": "no-store" });
    }

    if (pathname !== expectedPath) {
      return jsonResponse(404, { error: "not_found" });
    }

    if (method !== "POST") {
      return jsonResponse(405, { error: "method_not_allowed" }, { Allow: "POST" });
    }

    if (!isJsonContentType(request.headers)) {
      return jsonResponse(415, { error: "unsupported_media_type" });
    }

    const bodyResult = await readBoundedRequestBody(request, maxBodyBytes);
    if (bodyResult.status === "invalid_content_length") {
      return jsonResponse(400, { error: "invalid_content_length" });
    }
    if (bodyResult.status === "too_large") {
      return jsonResponse(413, { error: "payload_too_large" });
    }

    const parsedBody = parseUtf8JsonBody(bodyResult.bytes);
    if (!parsedBody.ok) {
      return jsonResponse(400, { error: "invalid_json" });
    }

    const maybeDecoded = tryDecodeWorkerRpcCall(parsedBody.value);
    if (Option.isNone(maybeDecoded)) {
      return jsonResponse(400, { error: "invalid_request" });
    }
    const { context, args, mapping } = maybeDecoded.value;

    let outcome: ConnectorRpcOutcome;
    try {
      outcome = await dispatcher.dispatch(context, args, mapping);
    } catch {
      const failedOutcome: ConnectorRpcOutcome = {
        status: "failed",
        code: "internal_error",
        message: "Connector worker execution failed",
        retryable: true,
        sideEffects: emptySideEffects(),
      };
      return jsonResponse(500, encodeConnectorRpcOutcome(failedOutcome));
    }

    return jsonResponse(200, encodeConnectorRpcOutcome(outcome));
  };
}
