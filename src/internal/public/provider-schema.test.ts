import { describe, expect, test } from "bun:test";
import { v } from "convex/values";
import { Array as Arr, Effect, Option, Result, Schema, Struct, flow, pipe } from "effect";
import * as resourceProvider from "jive-abstract-resource-provider";
import * as connectorPackage from "../../index";
import { type Backend, CONNECTION_KEY, ORGANIZATION, action, query, startBackend } from "../../testing/backend";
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
      "connected",
      "connection",
      "credentialRequest",
      "disconnected",
      "ensuredOf",
      "exportedConnection",
      "importedConnection",
      "issued",
      "job",
      "listedOf",
      "missing",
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
      "SerializedSetupSchema",
      "SerializedResourceArgumentSchema",
      "SerializedOperationSchema",
      "SerializedIdArgumentSchema",
      "serializeSetup",
      "setupArgValidators",
      "resourceRef",
      "resourceRefOf",
      "validateResourceProvider",
      "OPERATION_DEFAULTS",
      "operationExecutionOf",
      "isWatchableOperation",
      "OperationExecutionSchema",
      "SETUP_DEFAULTS",
      "SETUP_ACTION",
      "ArgumentNameSchema",
      "ResourceTypeNameSchema",
      "EventNameSchema",
      "SerializedEventSchema",
      "serializeEvent",
      "serializeEvents",
      "resourceEventValidator",
      "eventSchemaValidator",
      "serializedEvent",
      "isValidArgumentName",
      "isValidEventName",
      "isValidResourceTypeName",
    ] as const;

    for (const name of sharedExports) {
      expect(connectorPackage[name]).toBe(resourceProvider[name]);
    }
    expect("offer" in connectorPackage).toBe(false);
    expect("caller" in connectorPackage).toBe(false);
    expect("grant" in connectorPackage).toBe(false);
    expect(connectorPackage.resolveArgs.kind).toBe("object");
    expect(connectorPackage.resolveResult.kind).toBe("union");
    expect(connectorPackage.enableResourcesArgs.kind).toBe("object");
    expect(connectorPackage.enableResourcesResult.kind).toBe("union");
    expect(connectorPackage.reachIncludes(["*"], "acme")).toBe(true);
    expect(connectorPackage.reachIncludes(["Acme"], "acme")).toBe(true);
    expect(connectorPackage.reachIncludes(["acme"], "other")).toBe(false);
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

  test("serializes optional resource-type setup contracts matching SerializedResourceTypeSchema and omits setup when absent", async () => {
    const scopeId = resourceProvider.segmentedId({
      parts: [{ name: "scope", allowed: /^[A-Za-z0-9-]+$/ }],
      ignoresCase: true,
      reach: "scope",
    });
    const packageId = resourceProvider.segmentedId({
      parts: [
        { name: "scope", allowed: /^[A-Za-z0-9-]+$/ },
        { name: "name", allowed: /^[A-Za-z0-9._-]+$/ },
      ],
      ignoresCase: true,
      reach: "scope",
    });
    const packageResource = v.object({ id: v.string(), name: v.string() });
    const registryProvider = resourceProvider.defineResourceProvider({
      kind: "package-registry",
      resourceTypes: {
        package: resourceProvider.defineResourceType({
          module: "packages",
          label: "Packages",
          description: "Packages published to a registry",
          spec: v.object({ scope: v.string(), name: v.string() }),
          resource: packageResource,
          changes: v.object({}),
          parent: v.object({ scope: v.string() }),
          id: packageId,
          createdIn: {
            id: packageId,
            readId: ({ scope, name }) => packageId.fromParts({ scope, name }),
            write: (spec, { parts }) => ({ ...spec, scope: parts.scope, name: parts.name }),
          },
          listedIn: {
            id: scopeId,
            readId: ({ scope }) => scopeId.parseId(scope),
            write: (parent, { parts }) => ({ ...parent, scope: parts.scope }),
          },
          idAfterChanges: () => "unchanged",
          permissions: ["read", "publish"],
          requires: { create: "publish", get: "read", list: "read", update: "publish", remove: "publish" },
          setup: {
            ...resourceProvider.SETUP_DEFAULTS,
            requires: "publish",
            resourceArguments: [
              { argument: "repository", provider: "git-host", resourceType: "repository", optional: false },
              { argument: "site", provider: "static-site-host", resourceType: "site", optional: true },
            ],
            args: {
              workflowFile: v.optional(v.string()),
              environment: v.optional(v.string()),
            },
            returns: resourceProvider.ensuredOf(packageResource),
          },
          operations: {},
        }),
        scope: resourceProvider.defineResourceType({
          module: "scopes",
          label: "Scopes",
          description: "Package scopes",
          spec: v.object({ scope: v.string() }),
          resource: v.object({ id: v.string() }),
          changes: v.object({}),
          parent: v.object({}),
          id: scopeId,
          createdIn: {
            id: scopeId,
            readId: ({ scope }) => scopeId.parseId(scope),
            write: (spec, { parts }) => ({ ...spec, scope: parts.scope }),
          },
          listedIn: "everything",
          idAfterChanges: () => "unchanged",
          permissions: ["read", "administer"],
          requires: { create: "administer", get: "read", list: "read", update: "administer", remove: "administer" },
          setup: {
            authorizeOn: "createdIn",
            requires: "administer",
            resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }],
            args: { spec: v.object({ scope: v.string() }) },
            returns: v.null(),
          },
          operations: {},
        }),
        token: resourceProvider.defineResourceType({
          module: "tokens",
          label: "Tokens",
          description: "Registry tokens without deploy-time setup",
          spec: v.object({ scope: v.string() }),
          resource: v.object({ id: v.string() }),
          changes: v.object({}),
          parent: v.object({}),
          id: scopeId,
          createdIn: {
            id: scopeId,
            readId: ({ scope }) => scopeId.parseId(scope),
            write: (spec, { parts }) => ({ ...spec, scope: parts.scope }),
          },
          listedIn: "everything",
          idAfterChanges: () => "unchanged",
          permissions: ["read"],
          requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
          operations: {},
        }),
      },
    });

    const packageRef = { provider: "package-registry", resourceType: "package" };
    const setupCalls: Array<unknown> = [];
    let nextSetupMode: "ready" | "passkeyNone" | "passkeySome" | "leak" = "ready";
    const connector = connectorPackage.defineConnector({
      providers: [registryProvider],
      system: {
        system: "npm",
        refusals: {},
        setupSteps: [],
        legacyResources: [packageRef],
        credentialFor: () => ({ request: { scopes: ["publish"], parameters: {} }, warning: "Can publish packages." }),
        tokenOf: (blob): string => blob,
        secretsOf: (token: string) => [token],
        exchange: ({ blob }) =>
          Effect.succeed({
            account: { id: "npm-acct", name: "npm" },
            credential: { blob, maybeExpiresAt: Option.none(), refreshable: false },
            covers: [packageRef],
          }),
        refresh: () => Effect.fail(failure("no refresh")),
        end: () => Effect.void,
        issue: () => Effect.succeed({ status: "unavailable", reason: "none" }),
        resources: {
          package: {
            create: ({ spec }) => Effect.succeed({ status: "ready", resource: { id: `${spec.scope}/${spec.name}`, name: spec.name } }),
            get: ({ id }) => Effect.succeed({ status: "found", resource: { id, name: id } }),
            list: () => Effect.succeed([]),
            update: ({ id }) => Effect.succeed({ status: "ready", resource: { id, name: id } }),
            remove: () => Effect.succeed({ status: "removed" as const }),
            setup: ({ id, parts, repository, token, ...rest }) => {
              setupCalls.push({ id, parts, repository, ...Struct.pick(rest, ["workflowFile"]) });
              if (nextSetupMode === "passkeyNone") {
                return Effect.succeed({
                  status: "passkeyApproval" as const,
                  reason: "Approve trusted publisher on npm",
                  url: "https://www.npmjs.com/settings",
                  rpId: "www.npmjs.com",
                  maybePasskeyId: Option.none(),
                });
              }
              if (nextSetupMode === "passkeySome") {
                return Effect.succeed({
                  status: "passkeyApproval" as const,
                  reason: "Approve trusted publisher on npm",
                  url: "https://www.npmjs.com/settings",
                  rpId: "www.npmjs.com",
                  maybePasskeyId: Option.some("pk-123"),
                });
              }
              if (nextSetupMode === "leak") {
                return Effect.succeed({ status: "ready" as const, resource: { id, name: token } });
              }
              return Effect.succeed({ status: "ready" as const, resource: { id, name: repository.id } });
            },
          },
          scope: {
            create: ({ spec }) => Effect.succeed({ status: "ready", resource: { id: spec.scope } }),
            get: ({ id }) => Effect.succeed({ status: "found", resource: { id } }),
            list: () => Effect.succeed([]),
            update: ({ id }) => Effect.succeed({ status: "ready", resource: { id } }),
            remove: () => Effect.succeed({ status: "removed" as const }),
            setup: () => Effect.void,
          },
          token: {
            create: ({ spec }) => Effect.succeed({ status: "ready", resource: { id: spec.scope } }),
            get: ({ id }) => Effect.succeed({ status: "found", resource: { id } }),
            list: () => Effect.succeed([]),
            update: ({ id }) => Effect.succeed({ status: "ready", resource: { id } }),
            remove: () => Effect.succeed({ status: "removed" as const }),
          },
        },
      },
      requireAccountActivation: () => false,
    });

    const t = startBackend({
      "/convex/connection.ts": async () => connector.connection,
      "/convex/packages.ts": async () => connector.resourceType("package"),
    });

    const result = await schemaOf(t);
    const validated = resourceProvider.validateResourceProvider({
      provider: registryProvider,
      exportName: "registryProvider",
      packageName: "jive-resource-provider-package-registry",
      maybeConfiguredKind: Option.none(),
    });
    expect(result).toEqual([{ provider: "package-registry", resourceTypes: published(validated).resourceTypes }]);

    const byName = (name: string) =>
      pipe(
        result.flatMap(({ resourceTypes }) => resourceTypes),
        Arr.findFirst((rt) => rt["name"] === name),
        Option.getOrThrow,
      );

    const pkgType = byName("package");
    const scopeType = byName("scope");
    const tokenType = byName("token");

    const decodedPkg = Schema.decodeUnknownSync(resourceProvider.SerializedResourceTypeSchema)(pkgType);
    const decodedScope = Schema.decodeUnknownSync(resourceProvider.SerializedResourceTypeSchema)(scopeType);
    const decodedToken = Schema.decodeUnknownSync(resourceProvider.SerializedResourceTypeSchema)(tokenType);

    expect(Option.isSome(decodedPkg.setup)).toBe(true);
    expect(Option.isSome(decodedScope.setup)).toBe(true);
    expect(Option.isNone(decodedToken.setup)).toBe(true);
    expect("setup" in tokenType).toBe(false);
    expect(pkgType["setup"]).toEqual({
      requires: "publish",
      resourceArguments: [
        { argument: "repository", provider: "git-host", resourceType: "repository", optional: false },
        { argument: "site", provider: "static-site-host", resourceType: "site", optional: true },
      ],
      args: {
        workflowFile: { fieldType: { type: "string" }, optional: true },
        environment: { fieldType: { type: "string" }, optional: true },
      },
      returns: Option.getOrThrow(Option.flatMap(Arr.head(Result.getOrThrow(validated).resourceTypes), (rt) => rt.setup)).returns,
    });
    expect(scopeType["setup"]).toMatchObject({
      requires: "administer",
      authorizeAt: "createdIn",
      resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }],
      args: {
        spec: {
          fieldType: { type: "object", value: { scope: { fieldType: { type: "string" }, optional: false } } },
          optional: false,
        },
      },
      returns: { type: "null" },
    });

    // Runtime gate verification for `packages:setup`.
    const maybePreviousKey = Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);
    process.env["CONNECTION_KEY"] = CONNECTION_KEY;
    try {
      const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
        await t.action(action("connection:connect"), {
          organization: "org",
          reach: ["acme"],
          blob: "npm-secret-token",
          requested: [packageRef],
        }),
      );
      const linkedRepo = { provider: "git-host", resourceType: "repository", id: "acme/site", system: "github" };
      const linkedRepoWithImmutableId = { ...linkedRepo, immutableId: "123456789" };

      // Refused for another organization.
      expect(
        await t.action(action("packages:setup"), {
          connection: connected.connection,
          organization: "other-org",
          id: "acme/pkg",
          repository: linkedRepo,
        }),
      ).toEqual({ status: "refused", reason: "the connection doesn't exist" });
      expect(setupCalls).toEqual([]);

      // Authorized call forwards linked resource + extra args when immutableId is omitted.
      expect(
        await t.action(action("packages:setup"), {
          connection: connected.connection,
          organization: ORGANIZATION,
          id: "Acme/Pkg",
          repository: linkedRepo,
          workflowFile: "release.yml",
        }),
      ).toEqual({ status: "ready", resource: { id: "acme/pkg", name: "acme/site" } });
      expect(setupCalls).toEqual([
        {
          id: "acme/pkg",
          parts: { scope: "Acme", name: "Pkg" },
          repository: linkedRepo,
          workflowFile: "release.yml",
        },
      ]);

      // Authorized call accepts optional immutableId on linked ResourceRef and forwards it to the system handler.
      expect(
        await t.action(action("packages:setup"), {
          connection: connected.connection,
          organization: ORGANIZATION,
          id: "Acme/Pkg",
          repository: linkedRepoWithImmutableId,
          workflowFile: "release.yml",
        }),
      ).toEqual({ status: "ready", resource: { id: "acme/pkg", name: "acme/site" } });
      expect(setupCalls).toEqual([
        {
          id: "acme/pkg",
          parts: { scope: "Acme", name: "Pkg" },
          repository: linkedRepo,
          workflowFile: "release.yml",
        },
        {
          id: "acme/pkg",
          parts: { scope: "Acme", name: "Pkg" },
          repository: linkedRepoWithImmutableId,
          workflowFile: "release.yml",
        },
      ]);

      // Non-string immutableId is rejected by the setup action validator before reaching the system handler.
      await expect(
        t.action(action("packages:setup"), {
          connection: connected.connection,
          organization: ORGANIZATION,
          id: "acme/pkg",
          repository: { ...linkedRepo, immutableId: 123456789 },
        }),
      ).rejects.toThrow();
      expect(setupCalls).toHaveLength(2);

      // Passkey approval encodes maybePasskeyId cleanly on the wire.
      nextSetupMode = "passkeyNone";
      expect(
        await t.action(action("packages:setup"), {
          connection: connected.connection,
          organization: ORGANIZATION,
          id: "acme/pkg",
          repository: linkedRepo,
        }),
      ).toEqual({
        status: "passkeyApproval",
        reason: "Approve trusted publisher on npm",
        url: "https://www.npmjs.com/settings",
        rpId: "www.npmjs.com",
      });

      nextSetupMode = "passkeySome";
      expect(
        await t.action(action("packages:setup"), {
          connection: connected.connection,
          organization: ORGANIZATION,
          id: "acme/pkg",
          repository: linkedRepo,
        }),
      ).toEqual({
        status: "passkeyApproval",
        reason: "Approve trusted publisher on npm",
        url: "https://www.npmjs.com/settings",
        rpId: "www.npmjs.com",
        passkeyId: "pk-123",
      });

      // Secret containment still holds on setup answers.
      nextSetupMode = "leak";
      const leaked = await t.action(action("packages:setup"), {
        connection: connected.connection,
        organization: ORGANIZATION,
        id: "acme/pkg",
        repository: linkedRepo,
      });
      expect(leaked).toMatchObject({ status: "refused" });
      expect(JSON.stringify(leaked)).not.toContain("npm-secret-token");
    } finally {
      if (Option.isSome(maybePreviousKey)) process.env["CONNECTION_KEY"] = maybePreviousKey.value;
      else delete process.env["CONNECTION_KEY"];
    }
  });

  test("omits setup for pre-0.3.1 resource types lacking setup and rejects invalid setup definitions", () => {
    const legacyRepo = Struct.omit(sampleHost.resourceTypes.repository, ["setup"]);
    const legacyProvider: resourceProvider.ProviderDefinition = untyped({
      ...sampleHost,
      resourceTypes: { repository: legacyRepo },
    });
    const serialized = connectorPackage.serializeProviderSchemas([legacyProvider]);
    const serializedRepo = pipe(
      serialized.flatMap(({ resourceTypes }) => resourceTypes),
      Arr.head,
      Option.getOrThrow,
    );
    expect("setup" in serializedRepo).toBe(false);
    expect(Option.isNone(Schema.decodeUnknownSync(resourceProvider.SerializedResourceTypeSchema)(serializedRepo).setup)).toBe(true);

    const nonOptionSetup: resourceProvider.ProviderDefinition = untyped({
      ...sampleHost,
      resourceTypes: {
        repository: {
          ...sampleHost.resourceTypes.repository,
          setup: { ...resourceProvider.SETUP_DEFAULTS, requires: "read", resourceArguments: [], returns: v.null() },
        },
      },
    });
    expect(() => connectorPackage.serializeProviderSchemas([nonOptionSetup])).toThrow("must be an Option<SetupDefinition>");

    const unknownPermissionSetup: resourceProvider.ProviderDefinition = untyped({
      ...sampleHost,
      resourceTypes: {
        repository: {
          ...sampleHost.resourceTypes.repository,
          setup: Option.some({ ...resourceProvider.SETUP_DEFAULTS, requires: "publish", resourceArguments: [], returns: v.null() }),
        },
      },
    });
    expect(() => connectorPackage.serializeProviderSchemas([unknownPermissionSetup])).toThrow('names "publish"');
  });
});

describe("connection.options and multi-option connection.request", () => {
  const PERSONAL_OPTION: connectorPackage.ConnectorConnectionOption = {
    id: "personal-account",
    label: "Personal account",
    description: "Sign in with OAuth device authorization",
    declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
  };
  const APP_OPTION: connectorPackage.ConnectorConnectionOption = {
    id: "jive-app",
    label: "Jive GitHub App",
    description: "Install the jive.sh GitHub App",
    declaration: {
      inputs: [{ name: "organization", input: { _tag: "FreeText" } }],
      steps: [{ kind: "device-code" }, { kind: "done" }],
    },
  };
  const DUAL_OPTIONS: ReadonlyArray<connectorPackage.ConnectorConnectionOption> = [PERSONAL_OPTION, APP_OPTION];
  const REPO_REF = { provider: "sample-host", resourceType: "repository" };

  test("returns empty options on single-option legacy connectors and accepts omitted or default method", async () => {
    const t = startBackend({});
    expect(await t.query(query("connection:options"), {})).toEqual([]);
    expect(await t.query(query("connection:request"), { requested: [REPO_REF] })).toMatchObject({ status: "ready" });
    expect(await t.query(query("connection:request"), { requested: [REPO_REF], method: "default" })).toMatchObject({ status: "ready" });
    expect(await t.query(query("connection:request"), { requested: [REPO_REF], method: "jive-app" })).toEqual({
      status: "refused",
      reason: 'sample does not support connection option "jive-app"',
    });
  });

  test("exposes declared connection options via connection.options and dispatches connection.request by method", async () => {
    const multi = connectorPackage.defineConnector({
      providers: [sampleHost],
      connectionOptions: DUAL_OPTIONS,
      system: {
        ...sampleSystem,
        credentialFor: ({ requested, maybeMethod }) => {
          const method = Option.getOrElse(maybeMethod, () => "none");
          if (method === "jive-app") {
            return {
              request: { scopes: ["contents:write", "metadata:read"], parameters: { method } },
              warning: `Jive App permissions for ${requested.map((one) => one.resourceType).join(", ")}.`,
            };
          }
          return {
            request: { scopes: ["repo"], parameters: { method } },
            warning: `Personal OAuth scopes for ${requested.map((one) => one.resourceType).join(", ")}.`,
          };
        },
      },
      requireAccountActivation: () => false,
    });
    const t = startBackend({ "/convex/connection.ts": async () => multi.connection });

    expect(await t.query(query("connection:options"), {})).toEqual([
      {
        id: "personal-account",
        label: "Personal account",
        description: "Sign in with OAuth device authorization",
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
      },
      {
        id: "jive-app",
        label: "Jive GitHub App",
        description: "Install the jive.sh GitHub App",
        inputs: [{ name: "organization", input: { _tag: "FreeText" } }],
        steps: [{ kind: "device-code" }, { kind: "done" }],
      },
    ]);

    expect(await t.query(query("connection:request"), { requested: [REPO_REF] })).toEqual({
      status: "refused",
      reason: "sample requires a connection option (method); valid options: personal-account, jive-app",
    });
    expect(await t.query(query("connection:request"), { requested: [REPO_REF], method: "unknown" })).toEqual({
      status: "refused",
      reason: 'sample has no connection option "unknown"; valid options: personal-account, jive-app',
    });
    expect(await t.query(query("connection:request"), { requested: [REPO_REF], method: "personal-account" })).toEqual({
      status: "ready",
      request: { scopes: ["repo"], parameters: { method: "personal-account" } },
      warning: "Personal OAuth scopes for repository.",
    });
    expect(await t.query(query("connection:request"), { requested: [REPO_REF], method: "jive-app" })).toEqual({
      status: "ready",
      request: { scopes: ["contents:write", "metadata:read"], parameters: { method: "jive-app" } },
      warning: "Jive App permissions for repository.",
    });
  });

  test("serializes optional guided instructions and input metadata while keeping legacy options byte-identical", async () => {
    const guidedOption: connectorPackage.ConnectorConnectionOption = {
      id: "custom-app",
      label: "Custom GitHub App",
      description: "Connect your own GitHub App",
      declaration: {
        instructions: "Configure webhook URL to {{webhookUrl}} and generate a private key.",
        inputs: [
          { name: "appId", input: { _tag: "FreeText" }, label: "GitHub App ID", description: "Numeric App ID" },
          {
            name: "privateKey",
            input: { _tag: "FreeText" },
            label: "Private key (.pem)",
            description: "Path to .pem file or PEM text",
            secret: true,
            file: true,
            multiline: true,
          },
          {
            name: "webhookSecret",
            input: { _tag: "FreeText" },
            label: "Webhook secret",
            optional: true,
            secret: true,
          },
        ],
        steps: [{ kind: "done" }],
      },
    };
    const multi = connectorPackage.defineConnector({
      providers: [sampleHost],
      connectionOptions: [PERSONAL_OPTION, guidedOption],
      system: sampleSystem,
      requireAccountActivation: () => false,
    });
    const t = startBackend({ "/convex/connection.ts": async () => multi.connection });
    const options = await t.query(query("connection:options"), {});
    expect(options).toEqual([
      {
        id: "personal-account",
        label: "Personal account",
        description: "Sign in with OAuth device authorization",
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
      },
      {
        id: "custom-app",
        label: "Custom GitHub App",
        description: "Connect your own GitHub App",
        instructions: "Configure webhook URL to {{webhookUrl}} and generate a private key.",
        inputs: [
          { name: "appId", input: { _tag: "FreeText" }, label: "GitHub App ID", description: "Numeric App ID" },
          {
            name: "privateKey",
            input: { _tag: "FreeText" },
            label: "Private key (.pem)",
            description: "Path to .pem file or PEM text",
            secret: true,
            file: true,
            multiline: true,
          },
          {
            name: "webhookSecret",
            input: { _tag: "FreeText" },
            label: "Webhook secret",
            optional: true,
            secret: true,
          },
        ],
        steps: [{ kind: "done" }],
      },
    ]);
    expect(connectorPackage.CONNECTOR_INPUT_MAX_LENGTH).toBe(16_384);
  });

  test("defineConnector throws at startup on invalid connectionOptions", () => {
    expect(() =>
      connectorPackage.defineConnector({
        providers: [sampleHost],
        connectionOptions: [],
        system: sampleSystem,
        requireAccountActivation: () => false,
      }),
    ).toThrow("at least one option");
    expect(() =>
      connectorPackage.defineConnector({
        providers: [sampleHost],
        connectionOptions: [PERSONAL_OPTION, PERSONAL_OPTION],
        system: sampleSystem,
        requireAccountActivation: () => false,
      }),
    ).toThrow('duplicate connection option id "personal-account"');
  });

  test("serializes optional permissionCapabilities in connection.schema and validates invalid definitions", async () => {
    const withCapabilities: resourceProvider.ProviderDefinition = untyped({
      ...sampleHost,
      resourceTypes: {
        ...sampleHost.resourceTypes,
        repository: {
          ...sampleHost.resourceTypes.repository,
          permissionCapabilities: {
            read: ["Read repository metadata and contents"],
            provision: ["Create new repositories"],
          },
        },
        issueTracker: {
          ...sampleHost.resourceTypes.issueTracker,
          permissionCapabilities: {},
        },
      },
    });
    const connector = connectorPackage.defineConnector({
      providers: [withCapabilities],
      system: sampleSystem,
      requireAccountActivation: () => false,
    });
    const t = startBackend({ "/convex/connection.ts": async () => connector.connection });
    const serialized = await schemaOf(t);
    const repo = pipe(
      serialized.flatMap(({ resourceTypes }) => resourceTypes),
      Arr.findFirst((rt) => rt["name"] === "repository"),
      Option.getOrThrow,
    );
    const tracker = pipe(
      serialized.flatMap(({ resourceTypes }) => resourceTypes),
      Arr.findFirst((rt) => rt["name"] === "issueTracker"),
      Option.getOrThrow,
    );
    expect(repo["permissionCapabilities"]).toEqual({
      read: ["Read repository metadata and contents"],
      provision: ["Create new repositories"],
    });
    expect("permissionCapabilities" in tracker).toBe(false);

    for (const invalidCaps of ["not-a-record", ["not-a-record"], { unknownPermission: ["Do something"] }, { read: [] }, { read: ["   "] }, { read: [42] }]) {
      const badProvider: resourceProvider.ProviderDefinition = untyped({
        ...sampleHost,
        resourceTypes: {
          ...sampleHost.resourceTypes,
          repository: { ...sampleHost.resourceTypes.repository, permissionCapabilities: invalidCaps },
        },
      });
      expect(() => connectorPackage.serializeProviderSchemas([badProvider])).toThrow("permissionCapabilities");
    }
  });

  test("exposes connection.setupSteps and attaches matching setupSteps and option metadata on connection.options", async () => {
    const passkeyStep = connectorPackage.organizationPasskeyStep<string>({
      step: "passkey",
      rpId: "www.sample.test",
      instructions: () => "Add passkey",
      pagePathSegmentsOf: () => Option.none(),
      prove: () => Effect.void,
    });
    const sshStep = connectorPackage.organizationSshKeyStep<string>({
      step: "sshKey",
      host: "github.com",
      keyTitle: () => "Jive",
      instructions: () => "Add SSH key",
      pagePathSegmentsOf: () => Option.none(),
      prove: () => Effect.void,
      automate: {
        start: () => Effect.succeed({ status: "completed" as const }),
        poll: () => Effect.succeed({ status: "completed" as const }),
      },
      methods: ["personal-account"],
    });
    const personalWithMeta: connectorPackage.ConnectorConnectionOption = {
      ...PERSONAL_OPTION,
      canonicalType: "personal",
      declaration: { ...PERSONAL_OPTION.declaration, signInHost: "github.com", deviceCodeHasUserCode: true },
    };
    const appWithMeta: connectorPackage.ConnectorConnectionOption = {
      ...APP_OPTION,
      declaration: { ...APP_OPTION.declaration, signInHost: "github.com", deviceCodeHasUserCode: false },
    };
    const multi = connectorPackage.defineConnector({
      providers: [sampleHost],
      connectionOptions: [personalWithMeta, appWithMeta],
      system: { ...sampleSystem, setupSteps: [passkeyStep, sshStep] },
      requireAccountActivation: () => false,
    });
    const t = startBackend({ "/convex/connection.ts": async () => multi.connection });

    const expectedPasskey = { _tag: "OrganizationPasskey", step: "passkey", rpId: "www.sample.test" };
    const expectedSsh = { _tag: "OrganizationSshKey", step: "sshKey", host: "github.com", canAutomate: true, methods: ["personal-account"] };

    expect(await t.query(query("connection:setupSteps"), {})).toEqual([expectedPasskey, expectedSsh]);
    expect(await t.query(query("connection:options"), {})).toEqual([
      {
        id: "personal-account",
        label: "Personal account",
        description: "Sign in with OAuth device authorization",
        canonicalType: "personal",
        signInHost: "github.com",
        deviceCodeHasUserCode: true,
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
        setupSteps: [expectedPasskey, expectedSsh],
      },
      {
        id: "jive-app",
        label: "Jive GitHub App",
        description: "Install the jive.sh GitHub App",
        signInHost: "github.com",
        deviceCodeHasUserCode: false,
        inputs: [{ name: "organization", input: { _tag: "FreeText" } }],
        steps: [{ kind: "device-code" }, { kind: "done" }],
        setupSteps: [expectedPasskey],
      },
    ]);

    const onlyScoped = connectorPackage.defineConnector({
      providers: [sampleHost],
      connectionOptions: [PERSONAL_OPTION, APP_OPTION],
      system: { ...sampleSystem, setupSteps: [sshStep] },
      requireAccountActivation: () => false,
    });
    const tScoped = startBackend({ "/convex/connection.ts": async () => onlyScoped.connection });
    const scopedOptions = await tScoped.query(query("connection:options"), {});
    expect(scopedOptions).toEqual([
      {
        id: "personal-account",
        label: "Personal account",
        description: "Sign in with OAuth device authorization",
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
        setupSteps: [expectedSsh],
      },
      {
        id: "jive-app",
        label: "Jive GitHub App",
        description: "Install the jive.sh GitHub App",
        inputs: [{ name: "organization", input: { _tag: "FreeText" } }],
        steps: [{ kind: "device-code" }, { kind: "done" }],
      },
    ]);
  });
});
