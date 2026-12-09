import { v } from "convex/values";
import { Effect } from "effect";
import { defineConnector, defineProvider, defineResourceType, segmentedId, type ConnectorSystem } from "jive-abstract-connector";

const itemId = segmentedId({ parts: [{ name: "item", allowed: /^[a-z0-9-]+$/ }], ignoresCase: false, reach: "item" });
const catalog = defineProvider({
  kind: "example-catalog",
  resourceTypes: {
    item: defineResourceType({
      module: "items",
      label: "Items",
      description: "Items in the example catalog",
      spec: v.object({ id: v.string() }),
      resource: v.object({ id: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: itemId,
      createdIn: { id: itemId, read: ({ id }) => itemId.parse(id), write: (_spec, parsed) => ({ id: parsed.id }) },
      listedIn: { id: null, read: () => "everything", write: (parent) => parent },
      idAfter: () => "unchanged",
      permissions: ["read"],
      requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
      operations: {},
    }),
  },
});

const item = { provider: catalog.kind, resourceType: "item" };
const readOnly = { _tag: "SystemFailure", message: "The example catalog is read-only." } as const;

// Replace this in-memory example with the outside system's sign-in and API.
const system: ConnectorSystem<readonly [typeof catalog], string> = {
  system: "exampleConnector",
  refusals: {},
  legacyResources: [item],
  credentialFor: () => ({ request: { scopes: ["read"], parameters: {} }, warning: "This sign-in can read items in the example catalog." }),
  tokenOf: (blob) => blob,
  secretsOf: (token) => [token],
  exchange: ({ blob }) => Effect.succeed({
    account: { id: "example", name: "Example catalog" },
    credential: { blob, expiresAt: null, refreshable: false },
    covers: [item],
  }),
  refresh: () => Effect.fail({ _tag: "SystemFailure", message: "Example credentials never expire." }),
  end: () => Effect.void,
  issue: () => Effect.succeed({ status: "unavailable", reason: "The example catalog issues no job credentials." }),
  resources: {
    item: {
      create: () => Effect.fail(readOnly),
      get: ({ id }) => Effect.succeed(id === "sample" ? { status: "found", resource: { id } } : { status: "missing" }),
      list: () => Effect.succeed([{ id: "sample" }]),
      update: () => Effect.fail(readOnly),
      remove: () => Effect.fail(readOnly),
    },
  },
};

export const connector: ReturnType<typeof defineConnector<readonly [typeof catalog], string>> =
  defineConnector({ providers: [catalog], system });
