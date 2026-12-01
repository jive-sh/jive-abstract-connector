import { v } from "convex/values";
import { Effect } from "effect";
import { defineProvider, defineResourceType, segmentedId, type ConnectorSystem, type SystemFailure } from "../../index";

const repositoryId = segmentedId({ parts: [{ name: "organization", allowed: /^[A-Za-z0-9-]+$/ }, { name: "name", allowed: /^[A-Za-z0-9._-]+$/ }], ignoresCase: true, reach: "organization" });
const organizationId = segmentedId({ parts: [{ name: "organization", allowed: /^[A-Za-z0-9-]+$/ }], ignoresCase: true, reach: "organization" });

/** A provider and a system standing in for an outside one: what the shared functions are tested with. */
export const sampleHost = defineProvider({
  kind: "sample-host",
  resourceTypes: {
    repository: defineResourceType({
      module: "repositories",
      spec: v.object({ organization: v.string(), name: v.string() }),
      resource: v.object({ id: v.string(), name: v.string() }),
      changes: v.object({ name: v.optional(v.string()) }),
      parent: v.object({ organization: v.string() }),
      id: repositoryId,
      createdIn: {
        id: repositoryId,
        read: ({ organization, name }) => repositoryId.ofParts({ organization, name }),
        write: (spec, { parts }) => ({ ...spec, organization: parts["organization"]!, name: parts["name"]! }),
      },
      listedIn: { id: organizationId, read: ({ organization }) => organizationId.parse(organization), write: (parent, { parts }) => ({ ...parent, organization: parts["organization"]! }) },
      idAfter: ({ parts }, { name }) => name === undefined ? "unchanged" : repositoryId.ofParts({ organization: parts["organization"]!, name }),
      permissions: ["read", "provision", "administer"],
      requires: { create: "provision", get: "read", list: "read", update: "administer", remove: "administer" },
      operations: {
        archiveLink: {
          args: { ref: v.string(), copiedFrom: v.optional(v.string()) },
          returns: v.union(v.object({ status: v.literal("issued"), url: v.string() }), v.object({ status: v.literal("refused"), reason: v.string() })),
          requires: "read",
          idArguments: [{ argument: "copiedFrom", resourceType: "repository", permission: "read" }],
        },
      },
    }),
  },
});

/** What a sealed connection holds in these tests, which must never be in an answer. */
export const sampleToken = "sample-token-that-must-never-leave";
export const sampleSecondToken = "sample-token-of-a-second-sign-in";
export const sampleBlob = JSON.stringify({ token: sampleToken });

/** Each call the system received, so a test sees that a refused call never reached it. */
export const calls: Array<{ readonly name: string; readonly token: string; readonly input: unknown }> = [];

/** What a test makes the system's function of that name do instead. */
export const overrides: Partial<Record<"exchange" | "refresh" | "end" | "issue" | "get", (input: any) => Effect.Effect<any, SystemFailure>>> & { tokenOf?: (blob: string) => string } = {};

/** Each one-time code the system exchanged. */
export const exchanges: Array<string> = [];

const failure = (message: string): SystemFailure => ({ _tag: "SystemFailure", message });

const record = (name: string, token: string, input: unknown): Effect.Effect<void> => Effect.sync(() => { calls.push({ name, token, input }); });

export const sampleSystem: ConnectorSystem<readonly [typeof sampleHost], string> = {
  system: "sample",
  tokenOf: (blob) => overrides.tokenOf !== undefined ? overrides.tokenOf(blob) : JSON.parse(blob).token,
  secretsOf: (token) => [token],
  refusals: { refused: "the account refused the credential" },
  exchange: ({ blob }) => {
    if (overrides.exchange !== undefined) return overrides.exchange({ blob });
    const { code } = JSON.parse(blob);
    exchanges.push(code);
    if (code.startsWith("bad")) return Effect.fail({ ...failure(`the account refused ${blob}`), code: "refused" });
    const expiring = code.startsWith("expiring");
    return Effect.succeed({
      credential: { blob: code.includes("second") ? JSON.stringify({ token: sampleSecondToken }) : sampleBlob, expiresAt: expiring ? Date.now() + 10_000 : null, refreshable: expiring },
      // What the store refuses: an id that is no text.
      account: code === "unstorable" ? JSON.parse("{\"id\":7,\"name\":\"Sample\"}") : { id: `account-of-${code}`, name: "Sample" },
    });
  },
  end: ({ token }) => overrides.end !== undefined ? overrides.end({ token }) : record("end", token, {}),
  refresh: ({ blob }) => Effect.gen(function* () {
    if (overrides.refresh !== undefined) return yield* overrides.refresh({ blob });
    const { token } = JSON.parse(blob);
    yield* record("refresh", token, {});
    return { blob: JSON.stringify({ token: `${token}-renewed` }), expiresAt: Date.now() + 3_600_000, refreshable: true };
  }),
  issue: ({ token, grant, job }) => Effect.gen(function* () {
    if (overrides.issue !== undefined) return yield* overrides.issue({ token });
    yield* record("issue", token, { grant, job });
    return grant.permission === "read"
      ? { status: "issued" as const, variables: { SAMPLE_LINK: `link-for-${job.repository.name}` }, expiresAt: 1_000 }
      : { status: "unavailable" as const, reason: "no credential narrower than the connection's own exists" };
  }),
  resources: {
    repository: {
      create: ({ token, spec }) => Effect.gen(function* () {
        yield* record("create", token, spec);
        return { status: "ready" as const, resource: { id: `${spec.organization}/${spec.name}`, name: spec.name } };
      }),
      get: ({ token, id, immutableIds }) => Effect.gen(function* () {
        if (overrides.get !== undefined) return yield* overrides.get({ token, id });
        yield* record("get", token, { id, immutableIds });
        return id === "acme/missing" ? { status: "missing" as const } : { status: "found" as const, resource: { id, name: id.split("/")[1]! } };
      }),
      list: ({ token, parent }) => Effect.gen(function* () {
        yield* record("list", token, parent);
        return [{ id: `${parent.organization}/one`, name: "one" }, { id: "other/two", name: "two" }];
      }),
      update: ({ token, id }) => Effect.gen(function* () {
        yield* record("update", token, { id });
        return { status: "ready" as const, resource: { id, name: id.split("/")[1]! } };
      }),
      remove: ({ token, id }) => Effect.gen(function* () {
        yield* record("remove", token, { id });
        return { status: "removed" as const };
      }),
      archiveLink: ({ token, id, ref, copiedFrom }) => Effect.gen(function* () {
        yield* record("archiveLink", token, { id, ref, copiedFrom });
        return { status: "issued" as const, url: `https://example.test/${id}/${ref}` };
      }),
    },
  },
};
