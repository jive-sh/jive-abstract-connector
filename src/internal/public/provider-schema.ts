import type { FunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Predicate, Record, Result, Schema } from "effect";
import {
  caller,
  connection,
  credentialRequest,
  getSegmentedIdMetadata,
  importedConnection,
  isWatchableOperation,
  operationExecutionOf,
  refused,
  resourceEventValidator,
  resourceTypeRef,
  serializedEvent,
  serializeEvents,
  serializePropertyValidators,
  serializeSetup,
  serializeValidator,
  type ConnectionApi,
  type ConnectorComponentApi as ProvidersComponentApi,
  type OperationDefinition,
  type ProviderDefinition,
  type ResourceTypeDefinition,
  type SerializedResourceTypeSchema,
  type SetupDefinition,
} from "jive-abstract-resource-provider";
import type { completeSetupStepArgs, connectedAccount, PollSetupStepArgs, setupStepAnswer, SetupStepFlowAnswer, StartSetupStepArgs } from "./account";
import type { ConnectorConnectionOption } from "./declaration";
import { setupStepAppliesToMethod, setupStepDescriptor, type SetupStepDescriptor } from "./setup-flow";
import type { SetupStep } from "./system";

const serializedIdArgument = v.object({
  argument: v.string(),
  resourceType: v.string(),
  permission: v.string(),
});

const serializedObjectField = v.object({
  fieldType: v.any(),
  optional: v.boolean(),
});

const serializedOperation = v.object({
  name: v.string(),
  requires: v.string(),
  authorizeAt: v.optional(v.literal("createdIn")),
  execution: v.optional(v.union(v.literal("action"), v.literal("mutation"), v.literal("query"))),
  watchable: v.optional(v.boolean()),
  idArguments: v.array(serializedIdArgument),
  args: v.record(v.string(), serializedObjectField),
  returns: v.any(),
});

const serializedResourceArgument = v.object({
  argument: v.string(),
  provider: v.string(),
  resourceType: v.string(),
  optional: v.boolean(),
});

const serializedSetup = v.object({
  requires: v.string(),
  authorizeAt: v.optional(v.literal("createdIn")),
  resourceArguments: v.array(serializedResourceArgument),
  args: v.record(v.string(), serializedObjectField),
  returns: v.any(),
});

const serializedResourceType = v.object({
  name: v.string(),
  module: v.string(),
  label: v.string(),
  description: v.string(),
  permissions: v.array(v.string()),
  permissionCapabilities: v.optional(v.record(v.string(), v.array(v.string()))),
  requires: v.object({
    create: v.string(),
    get: v.string(),
    list: v.string(),
    update: v.string(),
    remove: v.string(),
  }),
  spec: v.any(),
  resource: v.any(),
  changes: v.any(),
  parent: v.any(),
  idParts: v.optional(v.array(v.string())),
  setup: v.optional(serializedSetup),
  operations: v.array(serializedOperation),
  events: v.optional(v.array(serializedEvent)),
});

/**
 * Convex validator for one provider entry returned by `connection.schema`.
 *
 * Recursive `ValidatorJSON` leaves (`spec`, `resource`, `changes`, `parent`, `args[*].fieldType`, `returns`) use
 * `v.any()` because Convex validators cannot express recursive types; runtime serialization produces canonical
 * `ValidatorJSON` via `jive-abstract-resource-provider`.
 */
export const providerSchema = v.object({
  provider: v.string(),
  resourceTypes: v.array(serializedResourceType),
});

/** One provider entry returned by `connection.schema`, with its resource types as they cross Convex, which `SerializedResourceTypeSchema` decodes. */
export interface ConnectorProviderSchema {
  readonly provider: string;
  readonly resourceTypes: ReadonlyArray<(typeof SerializedResourceTypeSchema)["Encoded"]>;
}

/** Convex validator for one input field of a connection option, as `connection.options` returns it. */
export const serializedConnectorInput = v.object({
  name: v.string(),
  input: v.union(v.object({ _tag: v.literal("FreeText") }), v.object({ _tag: v.literal("Choice"), options: v.array(v.string()) })),
  label: v.optional(v.string()),
  description: v.optional(v.string()),
  optional: v.optional(v.boolean()),
  secret: v.optional(v.boolean()),
  file: v.optional(v.boolean()),
  multiline: v.optional(v.boolean()),
});

/** Convex validator for one connection option returned by `connection.options`. */
export const serializedConnectionOption = v.object({
  id: v.string(),
  label: v.string(),
  description: v.string(),
  canonicalType: v.optional(v.string()),
  instructions: v.optional(v.string()),
  signInHost: v.optional(v.string()),
  deviceCodeHasUserCode: v.optional(v.boolean()),
  inputs: v.array(serializedConnectorInput),
  steps: v.array(v.object({ kind: v.union(v.literal("device-code"), v.literal("oauth-pkce"), v.literal("done")) })),
  setupSteps: v.optional(v.array(setupStepDescriptor)),
});

export type SerializedConnectionOption = Infer<typeof serializedConnectionOption>;

export const connectionConnectArgs = v.object({
  organization: v.string(),
  reach: v.array(v.string()),
  blob: v.string(),
  requested: v.array(resourceTypeRef),
  method: v.optional(v.string()),
});

export const connectionImportArgs = v.object({ ...importedConnection.fields, method: v.optional(v.string()) });

/** Arguments for `connection.request`, including the optional connection option `method` ID. */
export const connectionRequestArgs = v.object({
  requested: v.array(resourceTypeRef),
  replacing: v.optional(v.object({ connection, organization: v.string() })),
  method: v.optional(v.string()),
});

/** Arguments for `events.receive` (inbound webhook delivery routed to this organization's connector). */
export const webhookReceiveArgs = v.object({
  organization: v.string(),
  headers: v.record(v.string(), v.string()),
  body: v.string(),
  connectionId: v.optional(connection),
  secret: v.optional(v.string()),
});

/** Result returned by `events.receive`. */
export const webhookReceiveResult = v.union(
  v.object({ status: v.literal("received"), events: v.array(resourceEventValidator) }),
  v.object({ status: v.literal("ignored"), reason: v.string() }),
  refused,
);

/** Arguments for `events.poll` (pull-based event polling using an authorized organization connection). */
export const pollEventsArgs = v.object({
  connection,
  caller,
  cursor: v.optional(v.string()),
});

/** Result returned by `events.poll`. */
export const pollEventsResult = v.union(
  v.object({
    status: v.literal("polled"),
    events: v.array(resourceEventValidator),
    nextCursor: v.union(v.string(), v.null()),
    hasMore: v.boolean(),
  }),
  refused,
);

/** Serializes a connector's declared `SetupStep` definitions into plain Convex-safe `SetupStepDescriptor` records. */
export function serializeSetupStepDescriptors<Token>(setupSteps: ReadonlyArray<SetupStep<Token>>): Array<SetupStepDescriptor> {
  return setupSteps.map((declared): SetupStepDescriptor => {
    const maybeMethods = Option.fromUndefinedOr(declared.methods);
    const methodsField = Option.match(maybeMethods, { onNone: () => ({}), onSome: (methods) => ({ methods: [...methods] }) });
    if (declared._tag === "OrganizationPasskey") {
      return {
        _tag: declared._tag,
        step: declared.step,
        rpId: declared.rpId,
        ...methodsField,
      };
    }
    const maybeHost = Option.fromUndefinedOr(declared.host);
    const hasAutomate = Option.isSome(Option.fromUndefinedOr(declared.automate));
    return {
      _tag: declared._tag,
      step: declared.step,
      ...Option.match(maybeHost, { onNone: () => ({}), onSome: (host) => ({ host }) }),
      ...(hasAutomate ? { canAutomate: true } : {}),
      ...methodsField,
    };
  });
}

function cloneSetupStepDescriptor(step: SetupStepDescriptor): SetupStepDescriptor {
  const maybeMethods = Option.fromUndefinedOr(step.methods);
  const methodsField = Option.match(maybeMethods, { onNone: () => ({}), onSome: (methods) => ({ methods: [...methods] }) });
  if (step._tag === "OrganizationPasskey") {
    return { _tag: step._tag, step: step.step, rpId: step.rpId, ...methodsField };
  }
  return {
    _tag: step._tag,
    step: step.step,
    ...Record.getSomes({ host: Option.fromUndefinedOr(step.host) }),
    ...Record.getSomes({ canAutomate: Option.fromUndefinedOr(step.canAutomate) }),
    ...methodsField,
  };
}

/** Serializes a connector's declared connection options for `connection.options`, attaching matching setup step descriptors per option. */
export function serializeConnectionOptions(
  options: ReadonlyArray<ConnectorConnectionOption>,
  setupSteps: ReadonlyArray<SetupStepDescriptor> = [],
): Array<SerializedConnectionOption> {
  return options.map((option) => {
    const { id, label, description, declaration } = option;
    const matchingSteps = setupSteps.filter((step) => setupStepAppliesToMethod(step, Option.some(id))).map(cloneSetupStepDescriptor);
    return {
      id,
      label,
      description,
      ...Record.getSomes({
        canonicalType: Option.fromUndefinedOr(option.canonicalType),
        instructions: Option.fromUndefinedOr(declaration.instructions),
        signInHost: Option.fromUndefinedOr(declaration.signInHost),
      }),
      ...Record.getSomes({
        deviceCodeHasUserCode: Option.fromUndefinedOr(declaration.deviceCodeHasUserCode),
      }),
      inputs: declaration.inputs.map((entry) => ({
        name: entry.name,
        input: entry.input._tag === "Choice" ? { _tag: "Choice" as const, options: [...entry.input.options] } : { _tag: "FreeText" as const },
        ...Record.getSomes({
          label: Option.fromUndefinedOr(entry.label),
          description: Option.fromUndefinedOr(entry.description),
        }),
        ...Record.getSomes({
          optional: Option.fromUndefinedOr(entry.optional),
          secret: Option.fromUndefinedOr(entry.secret),
          file: Option.fromUndefinedOr(entry.file),
          multiline: Option.fromUndefinedOr(entry.multiline),
        }),
      })),
      steps: declaration.steps.map(({ kind }) => ({ kind })),
      ...(matchingSteps.length > 0 ? { setupSteps: matchingSteps } : {}),
    };
  });
}

type OptionalSetupStepsApi<Name extends ComponentPath> = Schema.Struct<{
  readonly setupSteps: Schema.optionalKey<
    Schema.declare<FunctionReference<"query", "internal", ConnectionApi<Name>["types"]["_args"], Array<SetupStepDescriptor>, Name>>
  >;
}>["Type"];

/**
 * `ConnectionApi` (from `jive-abstract-resource-provider`) as this abstract's connectors implement it: `schema`, the
 * read-only query for dynamic CLI and app discovery, which takes no arguments, as `types` does; `options`, the read-only
 * query returning declared connection options; optional `setupSteps`, returning declared setup step descriptors; `request`,
 * accepting an optional `method` option ID; `forOrganization` with each account's status and setup steps; and the functions
 * the organization's server completes a step and gives its passkey signer with. Each uses `Infer` of its validator so the
 * function reference matches what `convex codegen` emits in `_generated/component.ts`.
 */
export type ConnectorConnectionApi<Name extends ComponentPath = ComponentPath> = Omit<
  ConnectionApi<Name>,
  "connect" | "importSealed" | "forOrganization" | "offers" | "request"
> & {
  connect: FunctionReference<"action", "internal", Infer<typeof connectionConnectArgs>, ConnectionApi<Name>["connect"]["_returnType"], Name>;
  importSealed: FunctionReference<"action", "internal", Infer<typeof connectionImportArgs>, ConnectionApi<Name>["importSealed"]["_returnType"], Name>;
  request: FunctionReference<"query", "internal", Infer<typeof connectionRequestArgs>, Infer<typeof credentialRequest> | Infer<typeof refused>, Name>;
  schema: FunctionReference<"query", "internal", ConnectionApi<Name>["types"]["_args"], Array<Infer<typeof providerSchema>>, Name>;
  options: FunctionReference<"query", "internal", ConnectionApi<Name>["types"]["_args"], Array<SerializedConnectionOption>, Name>;
  forOrganization: FunctionReference<"query", "internal", { organization: string }, Array<Infer<typeof connectedAccount>>, Name>;
  configurePasskeySigner: FunctionReference<"mutation", "internal", { key: string; organization: string; signer: string }, NothingAnswered, Name>;
  completeSetupStep: FunctionReference<"action", "internal", Infer<typeof completeSetupStepArgs>, Infer<typeof setupStepAnswer>, Name>;
  startSetupStep: FunctionReference<"action", "internal", StartSetupStepArgs, SetupStepFlowAnswer, Name>;
  pollSetupStep: FunctionReference<"action", "internal", PollSetupStepArgs, SetupStepFlowAnswer, Name>;
} & OptionalSetupStepsApi<Name>;

/** What a function that answers nothing answers with, as codegen writes it. */
type NothingAnswered = Infer<ReturnType<typeof v.null>>;

/** The component a function reference is in, as Convex types it. */
type ComponentPath = FunctionReference<"query">["_componentPath"];

/** Optional `events` module exported by connectors that receive webhooks or poll inbound events (`connector.events`). */
export type ConnectorEventsApi<Name extends ComponentPath = ComponentPath> = {
  receive: FunctionReference<"action", "internal", Infer<typeof webhookReceiveArgs>, Infer<typeof webhookReceiveResult>, Name>;
  poll: FunctionReference<"action", "internal", Infer<typeof pollEventsArgs>, Infer<typeof pollEventsResult>, Name>;
};

/**
 * What the build checks a connector's generated `ComponentApi` against: the resource functions of each provider it
 * declares, and this abstract's own connection functions.
 */
export type ConnectorComponentApi<Providers extends ReadonlyArray<ProviderDefinition>, Name extends ComponentPath = ComponentPath> = Omit<
  ProvidersComponentApi<Providers, Name>,
  "connection"
> & { connection: ConnectorConnectionApi<Name> };

function unwrap<T>(result: Result.Result<T, string>): T {
  if (Result.isFailure(result)) throw new Error(result.failure);
  return result.success;
}

/** Whether an operation or `setup` contract's `id` is the place its resource is created in, rather than the resource. */
export const isAtCreationParent = ({ authorizeOn }: Pick<OperationDefinition, "authorizeOn">): boolean => authorizeOn === "createdIn";

/** Reads a resource type's optional `setup` contract, tolerating providers built before `0.3.1` whose types omit the property. */
export function resourceSetupOf(path: string, type: ResourceTypeDefinition): Option.Option<SetupDefinition> {
  const maybeField = Option.fromUndefinedOr(type.setup);
  if (Option.isNone(maybeField)) return Option.none();
  if (!Option.isOption(maybeField.value)) throw new Error(`${path}.setup must be an Option<SetupDefinition>`);
  return maybeField.value;
}

function serializeSetupDefinition(path: string, type: ResourceTypeDefinition, setup: SetupDefinition): Infer<typeof serializedSetup> {
  if (!type.permissions.includes(setup.requires)) {
    throw new Error(`${path}.setup.requires names ${JSON.stringify(setup.requires)}, which is not in ${path}.permissions (${type.permissions.join(", ")})`);
  }
  const serialized = unwrap(serializeSetup(setup, `${path}.setup`));
  return {
    requires: serialized.requires,
    ...Option.match(serialized.authorizeAt, { onNone: () => ({}), onSome: (authorizeAt) => ({ authorizeAt }) }),
    resourceArguments: serialized.resourceArguments.map(({ argument, provider, resourceType, optional }) => ({
      argument,
      provider,
      resourceType,
      optional,
    })),
    args: { ...serialized.args },
    returns: serialized.returns,
  };
}

function serializeOperation(path: string, operationName: string, operation: OperationDefinition): Infer<typeof serializedOperation> {
  const opPath = `${path}.operations.${operationName}`;
  if (
    Predicate.hasProperty(operation, "execution") &&
    operation.execution !== "action" &&
    operation.execution !== "mutation" &&
    operation.execution !== "query"
  ) {
    throw new Error(`${opPath}.execution must be "action", "mutation", or "query"`);
  }
  const execution = operationExecutionOf(operation);
  if (Predicate.hasProperty(operation, "watchable")) {
    if (typeof operation.watchable !== "boolean") {
      throw new Error(`${opPath}.watchable must be a boolean`);
    }
    if (execution !== "query") {
      throw new Error(`${opPath}.watchable is only allowed when execution is "query"`);
    }
  }
  return {
    name: operationName,
    requires: operation.requires,
    ...(isAtCreationParent(operation) ? { authorizeAt: "createdIn" as const } : {}),
    ...(execution === "action" ? {} : { execution }),
    ...(isWatchableOperation(operation) ? { watchable: true } : {}),
    idArguments: operation.idArguments.map(({ argument, resourceType, permission }) => ({
      argument,
      resourceType,
      permission,
    })),
    args: unwrap(serializePropertyValidators(operation.args, `${opPath}.args`)),
    returns: unwrap(serializeValidator(operation.returns, `${opPath}.returns`)),
  };
}

function readOwnField(value: unknown, key: string): Option.Option<unknown> {
  return Predicate.isObject(value) ? Option.flatMap(Record.get(value, key), Option.fromUndefinedOr) : Option.none();
}

function serializePermissionCapabilities(path: string, type: ResourceTypeDefinition): Option.Option<Record<string, Array<string>>> {
  const maybeRaw = readOwnField(type, "permissionCapabilities");
  if (Option.isNone(maybeRaw)) return Option.none();
  const raw = maybeRaw.value;
  if (!Predicate.isObject(raw) || Array.isArray(raw)) {
    throw new Error(`${path}.permissionCapabilities must be a record mapping permissions to non-empty string arrays`);
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) return Option.none();
  const result: Record<string, Array<string>> = {};
  for (const [permission, capabilities] of entries) {
    if (!type.permissions.includes(permission)) {
      throw new Error(
        `${path}.permissionCapabilities names permission ${JSON.stringify(permission)}, which is not in ${path}.permissions (${type.permissions.join(", ")})`,
      );
    }
    if (!Array.isArray(capabilities) || capabilities.length === 0) {
      throw new Error(`${path}.permissionCapabilities.${permission} must be a non-empty array of non-blank strings`);
    }
    const normalized: Array<string> = [];
    for (const capability of capabilities) {
      if (typeof capability !== "string" || capability.trim().length === 0) {
        throw new Error(`${path}.permissionCapabilities.${permission} must contain only non-blank strings`);
      }
      normalized.push(capability);
    }
    result[permission] = normalized;
  }
  return Option.some(result);
}

function serializeResourceType(providerKind: string, typeName: string, type: ResourceTypeDefinition): Infer<typeof serializedResourceType> {
  const path = `${providerKind}.resourceTypes.${typeName}`;
  const maybeIdMetadata = getSegmentedIdMetadata(type.id);
  const maybePermissionCapabilities = serializePermissionCapabilities(path, type);
  const maybeSetup = resourceSetupOf(path, type);
  const maybeEvents = Option.filter(Option.fromUndefinedOr(type.events), (events) => Object.keys(events).length > 0);
  return {
    name: typeName,
    module: type.module,
    label: type.label,
    description: type.description,
    permissions: [...type.permissions],
    ...Option.match(maybePermissionCapabilities, {
      onNone: () => ({}),
      onSome: (permissionCapabilities) => ({ permissionCapabilities }),
    }),
    requires: {
      create: type.requires.create,
      get: type.requires.get,
      list: type.requires.list,
      update: type.requires.update,
      remove: type.requires.remove,
    },
    spec: unwrap(serializeValidator(type.spec, `${path}.spec`)),
    resource: unwrap(serializeValidator(type.resource, `${path}.resource`)),
    changes: unwrap(serializeValidator(type.changes, `${path}.changes`)),
    parent: unwrap(serializeValidator(type.parent, `${path}.parent`)),
    ...Option.match(maybeIdMetadata, { onNone: () => ({}), onSome: ({ parts }) => ({ idParts: parts.map((part) => part.name) }) }),
    ...Option.match(maybeSetup, { onNone: () => ({}), onSome: (setup) => ({ setup: serializeSetupDefinition(path, type, setup) }) }),
    operations: Object.entries(type.operations).map(([operationName, operation]) => serializeOperation(path, operationName, operation)),
    ...Option.match(maybeEvents, {
      onNone: () => ({}),
      onSome: (events) => ({ events: [...unwrap(serializeEvents(events, `${path}.events`))] }),
    }),
  };
}

/** Serializes every provider and resource type of a connector for `connection.schema`. */
export function serializeProviderSchemas(providers: ReadonlyArray<ProviderDefinition>): Array<Infer<typeof providerSchema>> {
  return providers.map((provider) => ({
    provider: provider.kind,
    resourceTypes: Object.entries<ResourceTypeDefinition>(provider.resourceTypes).map(([typeName, type]) =>
      serializeResourceType(provider.kind, typeName, type),
    ),
  }));
}
