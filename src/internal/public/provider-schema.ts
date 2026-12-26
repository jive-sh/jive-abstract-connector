import type { FunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Result } from "effect";
import {
  readSegmentedIdMetadata,
  serializePropertyValidators,
  serializeValidator,
  type ConnectionApi,
  type OperationDefinition,
  type ProviderDefinition,
  type ResourceTypeDefinition,
  type SerializedOperation,
  type SerializedResourceType,
} from "jive-abstract-resource-provider";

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
  idArguments: v.array(serializedIdArgument),
  args: v.record(v.string(), serializedObjectField),
  returns: v.any(),
});

const serializedResourceType = v.object({
  name: v.string(),
  module: v.string(),
  label: v.string(),
  description: v.string(),
  permissions: v.array(v.string()),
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
  operations: v.array(serializedOperation),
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

/** One provider entry returned by `connection.schema`, with typed `SerializedResourceType` entries. */
export interface ConnectorProviderSchema {
  readonly provider: string;
  readonly resourceTypes: ReadonlyArray<SerializedResourceType>;
}

/**
 * Additive extension of `ConnectionApi` (from `jive-abstract-resource-provider@0.1.0`) adding the read-only `schema`
 * query for dynamic CLI and app discovery. Uses `Infer<typeof providerSchema>` so the function reference matches what
 * `convex codegen` emits in `_generated/component.ts`.
 */
export type ConnectorConnectionApi<Name extends string | undefined = string | undefined> =
  ConnectionApi<Name> & {
    schema: FunctionReference<"query", "internal", {}, Array<Infer<typeof providerSchema>>, Name>;
  };

function unwrap<T>(result: Result.Result<T, string>): T {
  if (Result.isFailure(result)) throw new Error(result.failure);
  return result.success;
}

function serializeOperation(
  path: string,
  operationName: string,
  operation: OperationDefinition<any>,
): SerializedOperation {
  const opPath = `${path}.operations.${operationName}`;
  return {
    name: operationName,
    requires: operation.requires,
    ...(operation.authorizeAt === "createdIn" ? { authorizeAt: "createdIn" as const } : {}),
    idArguments: (operation.idArguments ?? []).map(({ argument, resourceType, permission }) => ({
      argument,
      resourceType,
      permission,
    })),
    args: unwrap(serializePropertyValidators(operation.args, `${opPath}.args`)),
    returns: unwrap(serializeValidator(operation.returns, `${opPath}.returns`)),
  };
}

function serializeResourceType(
  providerKind: string,
  typeName: string,
  type: ResourceTypeDefinition<any, any, any, any, any, any>,
): SerializedResourceType {
  const path = `${providerKind}.resourceTypes.${typeName}`;
  const idMetadata = readSegmentedIdMetadata(type.id);
  return {
    name: typeName,
    module: type.module,
    label: type.label,
    description: type.description,
    permissions: [...type.permissions],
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
    ...(idMetadata !== undefined ? { idParts: idMetadata.parts.map((part) => part.name) } : {}),
    operations: Object.entries<OperationDefinition<any>>(type.operations).map(([operationName, operation]) =>
      serializeOperation(path, operationName, operation),
    ),
  };
}

/** Serializes every provider and resource type of a connector for `connection.schema`. */
export function serializeProviderSchemas(
  providers: ReadonlyArray<ProviderDefinition>,
): Array<ConnectorProviderSchema> {
  return providers.map((provider) => ({
    provider: provider.kind,
    resourceTypes: Object.entries(provider.resourceTypes).map(([typeName, type]) =>
      serializeResourceType(provider.kind, typeName, type),
    ),
  }));
}
