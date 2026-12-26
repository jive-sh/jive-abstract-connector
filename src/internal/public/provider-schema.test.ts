import { describe, expect, test } from "bun:test";
import { v } from "convex/values";
import { Array as Arr, Effect, Option, Result, Schema, Struct, flow, pipe } from "effect";
import * as resourceProvider from "jive-abstract-resource-provider";
import * as connectorPackage from "../../index";
import { type Backend, query, startBackend } from "../../testing/backend";
import { failure, sampleHost, sampleSystem, untyped } from "../../testing/sample/system";

const schemaOf = async (t: Backend) =>
  Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ provider: Schema.String, resourceTypes: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) })))(
    await t.query(query("connection:schema"), {}),
  );

/** A provider's manifest as its package.json holds it, which is how `connection.schema` answers with it too. */
const published = flow(
  Result.getOrThrow<resourceProvider.ResourceProviderManifest, unknown>,
  Schema.encodeSync(resourceProvider.ResourceProviderManifestSchema),
);

describe("jive-abstract-resource-provider's compatibility and re-exports", () => {
  test("re-exports provider, id, validator, and serializer APIs directly from jive-abstract-resource-provider", () => {
    const sharedExports = [
      "defineResourceProvider",
      "defineProvider",
      "defineResourceType",
      "getResourceType",
      "segmentedId",
      "isSafeId",
      "getSegmentedIdMetadata",
      "caller",
      "connected",
      "connection",
      "credentialRequest",
      "disconnected",
      "ensuredOf",
      "exportedConnection",
      "grant",
      "importedConnection",
      "issued",
      "job",
      "listedOf",
      "missing",
      "offer",
      "passkeyApproval",
      "personNeeded",
      "refused",
      "resourceTypeRef",
      "systemRequest",
      "unavailable",
      "isConvexValidator",
      "serializeValidator",
      "serializeObjectField",
      "serializePropertyValidators",
      "SerializedValidatorSchema",
      "SerializedObjectFieldSchema",
      "SerializedResourceTypeSchema",
      "SerializedOperationSchema",
      "SerializedIdArgumentSchema",
      "validateResourceProvider",
      "OPERATION_DEFAULTS",
    ] as const;

    for (const name of sharedExports) {
      expect(connectorPackage[name]).toBe(resourceProvider[name]);
    }
  });

  test("defineConnector accepts a provider defined directly with jive-abstract-resource-provider", async () => {
    const monitorId = resourceProvider.segmentedId({
      parts: [
        { name: "workspace", allowed: /^[a-z0-9-]+$/ },
        { name: "monitor", allowed: /^[a-z0-9-]+$/ },
      ],
      ignoresCase: true,
      reach: "workspace",
    });

    const observability = resourceProvider.defineResourceProvider({
      kind: "observability",
      resourceTypes: {
        monitor: resourceProvider.defineResourceType({
          module: "monitors",
          label: "Monitors",
          description: "Alert monitors in an observability workspace",
          spec: v.object({
            workspace: v.string(),
            name: v.string(),
            threshold: v.number(),
            tags: v.optional(v.array(v.string())),
          }),
          resource: v.object({ id: v.string(), name: v.string(), active: v.boolean() }),
          changes: v.object({ threshold: v.optional(v.number()), active: v.optional(v.boolean()) }),
          parent: v.object({ workspace: v.string() }),
          id: monitorId,
          createdIn: {
            id: monitorId,
            readId: ({ workspace, name }) => monitorId.fromParts({ workspace, monitor: name }),
            write: (spec, { parts }) => ({ ...spec, workspace: parts.workspace, name: parts.monitor }),
          },
          listedIn: "everything",
          idAfterChanges: () => "unchanged",
          permissions: ["read", "write"],
          requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
          operations: {
            queryLogs: {
              ...resourceProvider.OPERATION_DEFAULTS,
              requires: "read",
              args: {
                query: v.string(),
                limit: v.optional(v.number()),
                severity: v.union(v.literal("info"), v.literal("warn"), v.literal("error")),
              },
              returns: v.object({ entries: v.array(v.object({ message: v.string(), ts: v.number() })) }),
            },
          },
        }),
      },
    });

    const monitorRef = { provider: "observability", resourceType: "monitor" };
    const connector = connectorPackage.defineConnector({
      providers: [observability],
      system: {
        system: "maple",
        refusals: {},
        setupSteps: [],
        legacyResources: [monitorRef],
        credentialFor: () => ({ request: { scopes: ["monitors:read"], parameters: {} }, warning: "Can read monitors." }),
        tokenOf: (blob): string => blob,
        secretsOf: (token: string) => [token],
        exchange: ({ blob }) =>
          Effect.succeed({
            account: { id: "maple-acct", name: "Maple" },
            credential: { blob, maybeExpiresAt: Option.none(), refreshable: false },
            covers: [monitorRef],
          }),
        refresh: () => Effect.fail(failure("no refresh")),
        end: () => Effect.void,
        issue: () => Effect.succeed({ status: "unavailable", reason: "none" }),
        resources: {
          monitor: {
            create: ({ spec }) => Effect.succeed({ status: "ready", resource: { id: `${spec.workspace}/${spec.name}`, name: spec.name, active: true } }),
            get: ({ id }) => Effect.succeed({ status: "found", resource: { id, name: id, active: true } }),
            list: () => Effect.succeed([]),
            update: ({ id }) => Effect.succeed({ status: "ready", resource: { id, name: id, active: true } }),
            remove: () => Effect.succeed({ status: "removed" as const }),
            queryLogs: () => Effect.succeed({ entries: [] }),
          },
        },
      },
      requireAccountActivation: () => false,
    });

    const t = startBackend({ "/convex/connection.ts": async () => connector.connection });

    const result = await t.query(query("connection:schema"), {});
    const manifest = resourceProvider.validateResourceProvider({
      provider: observability,
      exportName: "observability",
      packageName: "jive-resource-provider-observability",
      maybeConfiguredKind: Option.none(),
    });
    expect(result).toEqual([{ provider: "observability", resourceTypes: published(manifest).resourceTypes }]);
  });
});

describe("connection.schema", () => {
  test("returns serialized providers and resource types matching validateResourceProvider output", async () => {
    const result = await schemaOf(startBackend({}));
    const validated = resourceProvider.validateResourceProvider({
      provider: sampleHost,
      exportName: "sampleHost",
      packageName: "jive-resource-provider-sample-host",
      maybeConfiguredKind: Option.none(),
    });
    expect(result).toEqual([{ provider: "sample-host", resourceTypes: published(validated).resourceTypes }]);

    // Every serialized resource type decodes cleanly against SerializedResourceTypeSchema.
    for (const providerEntry of result) {
      for (const rt of providerEntry.resourceTypes) {
        expect(() => Schema.decodeUnknownSync(resourceProvider.SerializedResourceTypeSchema)(rt)).not.toThrow();
      }
    }

    const repoType = pipe(
      result.flatMap(({ resourceTypes }) => resourceTypes),
      Arr.findFirst(({ name }) => name === "repository"),
      Option.getOrThrow,
    );
    expect(repoType).toMatchObject({
      name: "repository",
      module: "repositories",
      label: "Repositories",
      description: "Repositories in the account's organizations",
      permissions: ["read", "provision", "administer"],
      requires: { create: "provision", get: "read", list: "read", update: "administer", remove: "administer" },
      idParts: ["organization", "name"],
      spec: {
        type: "object",
        value: {
          organization: { fieldType: { type: "string" }, optional: false },
          name: { fieldType: { type: "string" }, optional: false },
        },
      },
      changes: {
        type: "object",
        value: {
          name: { fieldType: { type: "string" }, optional: true },
        },
      },
    });
    expect(repoType["operations"]).toEqual([
      {
        name: "previewImport",
        requires: "read",
        authorizeAt: "createdIn",
        idArguments: [{ argument: "source", resourceType: "repository", permission: "read" }],
        args: {
          spec: {
            fieldType: {
              type: "object",
              value: { name: { fieldType: { type: "string" }, optional: false } },
            },
            optional: false,
          },
          source: { fieldType: { type: "string" }, optional: true },
        },
        returns: { type: "null" },
      },
      {
        name: "archiveLink",
        requires: "read",
        idArguments: [{ argument: "copiedFrom", resourceType: "repository", permission: "read" }],
        args: {
          ref: { fieldType: { type: "string" }, optional: false },
          copiedFrom: { fieldType: { type: "string" }, optional: true },
        },
        returns: {
          type: "union",
          value: [
            {
              type: "object",
              value: {
                status: { fieldType: { type: "literal", value: "issued" }, optional: false },
                url: { fieldType: { type: "string" }, optional: false },
              },
            },
            {
              type: "object",
              value: {
                status: { fieldType: { type: "literal", value: "refused" }, optional: false },
                reason: { fieldType: { type: "string" }, optional: false },
              },
            },
          ],
        },
      },
    ]);
  });

  test("preserves multiple providers in order and omits idParts for custom non-segmented IdFormats", async () => {
    // What it answers says nothing of how it is made: only `segmentedId` writes that down.
    const { parseId, fromParts } = resourceProvider.segmentedId({ parts: [{ name: "id", allowed: /^[a-z0-9]+$/ }], ignoresCase: false, reach: "id" });
    const customId: resourceProvider.IdFormat<"id"> = { parseId, fromParts };
    const secondProvider = resourceProvider.defineResourceProvider({
      kind: "kv-store",
      resourceTypes: {
        namespace: resourceProvider.defineResourceType({
          module: "namespaces",
          label: "Namespaces",
          description: "Key-value namespaces",
          spec: v.object({ id: v.string(), metadata: v.record(v.string(), v.string()) }),
          resource: v.object({ id: v.string() }),
          changes: v.object({}),
          parent: v.object({}),
          id: customId,
          createdIn: { id: customId, readId: flow(Struct.get("id"), parseId), write: (spec) => spec },
          listedIn: "everything",
          idAfterChanges: () => "unchanged",
          permissions: ["read"],
          requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
          operations: {},
        }),
      },
    });

    const multi = connectorPackage.defineConnector({
      providers: [sampleHost, secondProvider],
      system: {
        ...sampleSystem,
        resources: {
          ...sampleSystem.resources,
          namespace: {
            create: ({ spec }) => Effect.succeed({ status: "ready", resource: { id: spec.id } }),
            get: ({ id }) => Effect.succeed({ status: "found", resource: { id } }),
            list: () => Effect.succeed([]),
            update: ({ id }) => Effect.succeed({ status: "ready", resource: { id } }),
            remove: () => Effect.succeed({ status: "removed" as const }),
          },
        },
      },
      requireAccountActivation: () => false,
    });

    const t = startBackend({ "/convex/connection.ts": async () => multi.connection });

    const first = await schemaOf(t);
    expect(first.map((entry) => entry.provider)).toEqual(["sample-host", "kv-store"]);
    const ns = pipe(
      first.flatMap(({ resourceTypes }) => resourceTypes),
      Arr.last,
      Option.getOrThrow,
    );
    expect(ns["name"]).toBe("namespace");
    expect("idParts" in ns).toBe(false);
    expect(ns["spec"]).toEqual({
      type: "object",
      value: {
        id: { fieldType: { type: "string" }, optional: false },
        metadata: {
          fieldType: {
            type: "record",
            keys: { type: "string" },
            values: { fieldType: { type: "string" }, optional: false },
          },
          optional: false,
        },
      },
    });

    // Every call answers the same.
    expect(await schemaOf(t)).toEqual(first);
  });

  test("defineConnector throws when a resource type carries a non-Convex validator", () => {
    const broken: typeof sampleHost = untyped({
      ...sampleHost,
      resourceTypes: {
        repository: {
          ...sampleHost.resourceTypes.repository,
          spec: { notAValidator: true },
        },
      },
    });
    expect(() => connectorPackage.defineConnector({ providers: [broken], system: sampleSystem, requireAccountActivation: () => false })).toThrow(
      "is not a Convex validator",
    );
  });
});
