import { v } from "convex/values";
import { Effect, Option, Struct, flow } from "effect";
import { type ConnectorSystem, defineConnector, defineProvider, defineResourceType, segmentedId } from "jive-abstract-connector";

const sectionName = { name: "section", allowed: /^[a-z0-9-]+$/ };
const sectionId = segmentedId({ parts: [sectionName], ignoresCase: false, reach: "section" });
const itemId = segmentedId({ parts: [sectionName, { name: "item", allowed: /^[a-z0-9-]+$/ }], ignoresCase: false, reach: "section" });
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
      parent: v.object({ section: v.string() }),
      id: itemId,
      createdIn: { id: itemId, readId: flow(Struct.get("id"), itemId.parseId), write: (_spec, { id }) => ({ id }) },
      listedIn: { id: sectionId, readId: flow(Struct.get("section"), sectionId.parseId), write: (_parent, { id }) => ({ section: id }) },
      idAfterChanges: () => "unchanged",
      permissions: ["read"],
      requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
      operations: {},
    }),
  },
});

const item = { provider: catalog.kind, resourceType: "item" };
const failure = (message: string) => ({ _tag: "SystemFailure" as const, message, maybeCode: Option.none() });
const readOnly = () => Effect.fail(failure("The example catalog is read-only."));

// Replace this in-memory example with the outside system's sign-in and API.
const system: ConnectorSystem<readonly [typeof catalog], string> = {
  system: "exampleConnector",
  refusals: {},
  // What a person still does after signing in, such as adding the organization's passkey at the system's site.
  setupSteps: [],
  legacyResources: [item],
  credentialFor: () => ({ request: { scopes: ["read"], parameters: {} }, warning: "This sign-in can read items in the example catalog." }),
  tokenOf: (blob) => blob,
  secretsOf: (token) => [token],
  exchange: ({ blob }) =>
    Effect.succeed({
      account: { id: "example", name: "Example catalog" },
      credential: { blob, maybeExpiresAt: Option.none(), refreshable: false },
      covers: [item],
    }),
  refresh: () => Effect.fail(failure("Example credentials never expire.")),
  end: () => Effect.void,
  issue: () => Effect.succeed({ status: "unavailable", reason: "The example catalog issues no job credentials." }),
  resources: {
    item: {
      create: readOnly,
      get: ({ id }) => Effect.succeed(id.endsWith("/sample") ? { status: "found", resource: { id } } : { status: "missing" }),
      list: ({ parent }) => Effect.succeed([{ id: `${parent.section}/sample` }]),
      update: readOnly,
      remove: readOnly,
    },
  },
};

export const connector: ReturnType<typeof defineConnector<readonly [typeof catalog], string>> = defineConnector({
  providers: [catalog],
  system,
  requireAccountActivation: () => false,
});
