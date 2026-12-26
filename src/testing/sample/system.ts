import { v } from "convex/values";
import { Effect, Option, Record, Schema, Struct, flow, pipe } from "effect";
import {
  defineProvider,
  defineResourceType,
  segmentedId,
  type ConnectorSystem,
  type ResourceTypeDefinition,
  type SetupStep,
  type SystemCredential,
  type SystemError,
  type SystemFailure,
} from "../../index";

const repositoryId = segmentedId({
  parts: [
    { name: "organization", allowed: /^[A-Za-z0-9-]+$/ },
    { name: "name", allowed: /^[A-Za-z0-9._-]+$/ },
  ],
  ignoresCase: true,
  reach: "organization",
});
const organizationId = segmentedId({ parts: [{ name: "organization", allowed: /^[A-Za-z0-9-]+$/ }], ignoresCase: true, reach: "organization" });

/** A provider and a system standing in for an outside one: what the shared functions are tested with. */
export const sampleHost = defineProvider({
  kind: "sample-host",
  resourceTypes: {
    repository: defineResourceType({
      module: "repositories",
      label: "Repositories",
      description: "Repositories in the account's organizations",
      spec: v.object({ organization: v.string(), name: v.string() }),
      resource: v.object({ id: v.string(), name: v.string() }),
      changes: v.object({ name: v.optional(v.string()) }),
      parent: v.object({ organization: v.string() }),
      id: repositoryId,
      createdIn: {
        id: repositoryId,
        readId: flow(Struct.pick(["organization", "name"]), repositoryId.fromParts),
        write: (spec, { parts }) => ({ ...spec, ...parts }),
      },
      listedIn: {
        id: organizationId,
        readId: flow(Struct.get("organization"), organizationId.parseId),
        write: (parent, { parts }) => ({ ...parent, ...parts }),
      },
      idAfterChanges: ({ parts }, changes) =>
        Option.match(Option.fromUndefinedOr(changes.name), { onNone: () => "unchanged", onSome: (name) => repositoryId.fromParts({ ...parts, name }) }),
      permissions: ["read", "provision", "administer"],
      requires: { create: "provision", get: "read", list: "read", update: "administer", remove: "administer" },
      operations: {
        previewImport: {
          authorizeOn: "createdIn",
          args: { spec: v.object({ name: v.string() }), source: v.optional(v.string()) },
          returns: v.null(),
          requires: "read",
          idArguments: [{ argument: "source", resourceType: "repository", permission: "read" }],
        },
        archiveLink: {
          authorizeOn: "resource",
          args: { ref: v.string(), copiedFrom: v.optional(v.string()) },
          returns: v.union(v.object({ status: v.literal("issued"), url: v.string() }), v.object({ status: v.literal("refused"), reason: v.string() })),
          requires: "read",
          idArguments: [{ argument: "copiedFrom", resourceType: "repository", permission: "read" }],
        },
      },
    }),
    issueTracker: defineResourceType({
      module: "issueTrackers",
      label: "Issue trackers",
      description: "The issue tracker of each organization",
      spec: v.object({ organization: v.string() }),
      resource: v.object({ id: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: organizationId,
      createdIn: { id: organizationId, readId: flow(Struct.get("organization"), organizationId.parseId), write: (spec, { parts }) => ({ ...spec, ...parts }) },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read"],
      requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
      operations: {},
    }),
  },
});

type Repository = typeof sampleHost.resourceTypes.repository;
const { issueTracker } = sampleHost.resourceTypes;
/** The sample's repository with ids of other parts: its own, and the id creating one is decided on. */
export type RepositoryOf<IdParts extends string, CreatedInParts extends string> = ResourceTypeDefinition<
  Repository["spec"],
  Repository["resource"],
  Repository["changes"],
  Repository["parent"],
  Repository["permissions"][number],
  Repository["operations"],
  IdParts,
  CreatedInParts,
  "organization"
>;
/** A repository decided on its organization's id rather than its own, so that creating one is allowed by a grant on "acme". */
export const inOrganization: RepositoryOf<"organization" | "name", "organization"> = {
  ...sampleHost.resourceTypes.repository,
  createdIn: { id: issueTracker.id, readId: issueTracker.createdIn.readId, write: (spec, { parts }) => ({ ...spec, ...parts }) },
};

/** The sample's two resource types, as a sign-in requests them. */
export const REPOSITORIES = { provider: "sample-host", resourceType: "repository" } as const;
export const ISSUE_TRACKERS = { provider: "sample-host", resourceType: "issueTracker" } as const;

/** What a sealed connection holds in these tests, which must never be in an answer. */
export const sampleToken = "sample-token-that-must-never-leave";
export const sampleSecondToken = "sample-token-of-a-second-sign-in";
export const sampleBlob = JSON.stringify({ token: sampleToken });

/** Each call the system received, so a test sees that a refused call never reached it. */
export const calls: Array<{ readonly name: string; readonly token: string; readonly input: unknown }> = [];

/** Each one-time code the system exchanged. */
export const exchanges: Array<string> = [];

/** The scope the sample asks for per resource type: a code holding "narrow" makes the system grant only the first. */
const SCOPES: Readonly<Record<string, ReadonlyArray<string>>> = { repository: ["repo"], issueTracker: ["issues"] };

const TokenBlob = Schema.fromJsonString(Schema.Struct({ token: Schema.String }));
const CodeBlob = Schema.fromJsonString(Schema.Struct({ code: Schema.String }));
const tokenIn = (blob: string): string => Schema.decodeUnknownSync(TokenBlob)(blob).token;

/** The blob of a credential that holds `token`. */
export const blobOf = (token: string): string => JSON.stringify({ token });

/** What the system fails with. */
export const failure = (message: string): SystemFailure => ({ _tag: "SystemFailure", message, maybeCode: Option.none() });
export const codedFailure = (message: string, code: string): SystemFailure => ({ ...failure(message), maybeCode: Option.some(code) });

/** A credential as the system issues it: one that never ends, and one that does and can be refreshed. */
export const lasting = (token: string): SystemCredential => ({ blob: blobOf(token), maybeExpiresAt: Option.none(), refreshable: false });
export const ending = (token: string, expiresAt: number): SystemCredential => ({
  blob: blobOf(token),
  maybeExpiresAt: Option.some(expiresAt),
  refreshable: true,
});

/** A job's credential that never ends. */
export const lastingJobCredential = (variables: unknown) => ({ status: "issued", variables, maybeExpiresAt: Option.none() });

const isAnything = <A>(_value: unknown): _value is A => true;
/**
 * A value where TypeScript would refuse it. A connector written in JavaScript can answer anything, and the checks on what a
 * system gives are for that, so their tests need it.
 */
export function untyped<A>(value: unknown): A {
  if (isAnything<A>(value)) return value;
  throw new Error("unreachable");
}

type Requested = ReadonlyArray<{ readonly provider: string; readonly resourceType: string }>;

/** The parts of the system a test may replace, each free to answer what the contract forbids. */
export interface Behaviour {
  tokenOf: (blob: string) => string;
  credentialFor: (input: { readonly requested: Requested }) => unknown;
  exchange: (input: { readonly blob: string; readonly requested: Requested }) => Effect.Effect<unknown, SystemFailure>;
  refresh: (input: { readonly blob: string }) => Effect.Effect<unknown, SystemError>;
  end: (input: { readonly token: string }) => Effect.Effect<void, SystemFailure>;
  issue: (input: {
    readonly token: string;
    readonly permission: string;
    readonly job: { readonly repository: { readonly name: string } };
  }) => Effect.Effect<unknown, SystemError>;
  get: (input: {
    readonly token: string;
    readonly id: string;
    readonly connection: string;
    readonly immutableIds: unknown;
  }) => Effect.Effect<unknown, SystemError>;
  list: (input: { readonly token: string; readonly parent: { readonly organization: string } }) => Effect.Effect<unknown, SystemError>;
  /** Whether the system shows `samplePasskeyStep` is done. */
  prove: (input: { readonly token: string }) => Effect.Effect<void, SystemError>;
}

const record = (name: string, token: string, input: unknown): Effect.Effect<void> =>
  Effect.sync(() => {
    calls.push({ name, token, input });
  });
const nameIn = (id: string): string => id.slice(id.indexOf("/") + 1);
const found = (id: string) => ({ status: "found" as const, resource: { id, name: nameIn(id) } });

/** What the system does unless a test says otherwise. */
export const usual: Readonly<Behaviour> = {
  tokenOf: tokenIn,
  credentialFor: ({ requested }) => ({
    request: { scopes: requested.flatMap(({ resourceType }) => Option.getOrThrow(Record.get(SCOPES, resourceType))), parameters: {} },
    warning: `The sample credential can change ${requested.map(({ resourceType }) => resourceType).join(" and ")}.`,
  }),
  exchange: ({ blob, requested }) => {
    const { code } = Schema.decodeUnknownSync(CodeBlob)(blob);
    exchanges.push(code);
    if (code.startsWith("bad")) return Effect.fail(codedFailure(`the account refused ${blob}`, "refused"));
    const token = code.includes("second") ? sampleSecondToken : sampleToken;
    return Effect.succeed({
      credential: code.startsWith("expiring") ? ending(token, Date.now() + 10_000) : lasting(token),
      // What the store refuses: an id that is no text.
      account: { id: code === "unstorable" ? 7 : `account-of-${code}`, name: "Sample" },
      covers: code.includes("narrow") ? requested.slice(0, 1) : requested,
    });
  },
  refresh: ({ blob }) => {
    const token = tokenIn(blob);
    return Effect.as(record("refresh", token, {}), ending(`${token}-renewed`, Date.now() + 3_600_000));
  },
  end: ({ token }) => record("end", token, {}),
  issue: ({ token, permission, job }) =>
    Effect.as(
      record("issue", token, { permission, job }),
      permission === "read"
        ? { ...lastingJobCredential({ SAMPLE_LINK: `link-for-${job.repository.name}` }), maybeExpiresAt: Option.some(1_000) }
        : { status: "unavailable", reason: "no credential narrower than the connection's own exists" },
    ),
  get: ({ token, id, connection, immutableIds }) =>
    Effect.as(record("get", token, { connection, id, immutableIds }), id === "acme/missing" ? { status: "missing" } : found(id)),
  list: ({ token, parent }) =>
    Effect.as(record("list", token, parent), [
      { id: `${parent.organization}/one`, name: "one" },
      { id: "other/two", name: "two" },
    ]),
  prove: () => Effect.fail(failure("the sample has no such key")),
};
export const behaviour: Behaviour = { ...usual };

/** Forgets what earlier tests saw and replaced. */
export function resetSample(): void {
  calls.length = 0;
  exchanges.length = 0;
  Object.assign(behaviour, usual);
}

/** The site the sample's setup step adds the organization's passkey at. */
export const SAMPLE_SITE = "www.sample.test";

/** A setup step as a connector declares one, proven by what `behaviour.prove` answers. The sample itself declares none. */
export const samplePasskeyStep: SetupStep<string> = {
  _tag: "OrganizationPasskey",
  step: "passkey",
  rpId: SAMPLE_SITE,
  guide: ({ organization, account }) => ({
    instructions: `Add ${organization}'s key`,
    maybeUrl: account.id === "account-of-pageless" ? Option.none() : Option.some(`https://${SAMPLE_SITE}/keys`),
  }),
  prove: ({ token }) => Effect.suspend(() => behaviour.prove({ token })),
};

export const sampleSystem: ConnectorSystem<readonly [typeof sampleHost], string> = {
  system: "sample",
  tokenOf: (blob) => behaviour.tokenOf(blob),
  secretsOf: (token) => [token],
  refusals: { refused: "the account refused the credential" },
  legacyResources: [REPOSITORIES],
  setupSteps: [],
  credentialFor: (input) => untyped(behaviour.credentialFor(input)),
  exchange: (input) =>
    pipe(
      Effect.suspend(() => behaviour.exchange(input)),
      Effect.map((answer) => untyped(answer)),
    ),
  end: (input) => behaviour.end(input),
  refresh: (input) =>
    pipe(
      Effect.suspend(() => behaviour.refresh(input)),
      Effect.map((answer) => untyped(answer)),
    ),
  issue: ({ token, grant, job }) =>
    pipe(
      Effect.suspend(() => behaviour.issue({ token, permission: grant.permission, job })),
      Effect.map((answer) => untyped(answer)),
    ),
  resources: {
    repository: {
      create: ({ token, spec }) =>
        Effect.as(record("create", token, spec), { status: "ready" as const, resource: { id: `${spec.organization}/${spec.name}`, name: spec.name } }),
      get: ({ token, connection, id, maybeImmutableIds }) =>
        pipe(
          Effect.suspend(() => behaviour.get({ token, id, connection, immutableIds: maybeImmutableIds })),
          Effect.map((answer) => untyped(answer)),
        ),
      list: ({ token, parent }) =>
        pipe(
          Effect.suspend(() => behaviour.list({ token, parent })),
          Effect.map((answer) => untyped(answer)),
        ),
      update: ({ token, id }) => Effect.as(record("update", token, { id }), { status: "ready" as const, resource: { id, name: nameIn(id) } }),
      remove: ({ token, id }) => Effect.as(record("remove", token, { id }), { status: "removed" as const }),
      previewImport: ({ token, connection, id, parts, maybeImmutableIds, spec, ...own }) =>
        record("previewImport", token, { connection, id, parts, immutableIds: maybeImmutableIds, spec, ...Struct.pick(own, ["source"]) }),
      archiveLink: ({ token, id, ref, ...own }) =>
        Effect.as(record("archiveLink", token, { id, ref, ...Struct.pick(own, ["copiedFrom"]) }), {
          status: "issued" as const,
          url: `https://example.test/${id}/${ref}`,
        }),
    },
    issueTracker: {
      create: ({ token, spec }) => Effect.as(record("create", token, spec), { status: "ready" as const, resource: { id: spec.organization } }),
      get: ({ token, id }) => Effect.as(record("get", token, { id }), { status: "found" as const, resource: { id } }),
      list: ({ token }) => Effect.as(record("list", token, {}), []),
      update: ({ token, id }) => Effect.as(record("update", token, { id }), { status: "ready" as const, resource: { id } }),
      remove: ({ token, id }) => Effect.as(record("remove", token, { id }), { status: "removed" as const }),
    },
  },
};
