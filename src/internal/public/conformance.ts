import { makeFunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import { Array as Arr, Data, Effect, Option, Schema } from "effect";
import type { ResourceTypeRef } from "jive-abstract-resource-provider";
import type { connectionRequestArgs } from "./provider-schema";

/**
 * Shared end-to-end connector conformance harness and loopback network guard.
 *
 * Pure TypeScript + Effect + `convex/server` (no test-runner or Node-only imports), so it is safe in the main package
 * entry and runnable from any connector's test suite against its real Convex component and loopback provider server.
 */

export class ConformanceFailure extends Data.TaggedError("ConformanceFailure")<{
  readonly step: string;
  readonly reason: string;
}> {
  override get message(): string {
    return `[${this.step}] ${this.reason}`;
  }
}

export interface LoopbackGuardOptions {
  /** Extra lowercase hostnames (e.g. `api.github.com`) explicitly allowed for opt-in read-only live smoke tests. */
  readonly allowedLiveHosts: ReadonlyArray<string>;
}

/**
 * Replaces `globalThis.fetch` so tests reach `127.0.0.1` alone unless an explicit opt-in host list permits a read-only
 * live smoke endpoint. Returns a restore callback.
 */
export function guardLoopbackOnlyFetch(options: LoopbackGuardOptions = { allowedLiveHosts: [] }): () => void {
  const allowedHosts = new Set(["127.0.0.1", ...options.allowedLiveHosts.map((host) => host.toLowerCase())]);
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async (...[input, ...init]: Parameters<typeof fetch>) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!allowedHosts.has(url.hostname.toLowerCase())) {
      throw new Error(`a test asked ${url.origin}, which isn't this machine`);
    }
    return await original(input, ...init);
  }, original);
  return () => {
    globalThis.fetch = original;
  };
}

type Args = Readonly<Record<string, unknown>>;

/** Minimal Convex backend runner satisfied by `convex-test` or any local Convex harness. */
export interface ConformanceBackend {
  readonly action: (reference: ReturnType<typeof makeFunctionReference<"action", Args, unknown>>, args: Args) => Promise<unknown>;
  readonly mutation: (reference: ReturnType<typeof makeFunctionReference<"mutation", Args, unknown>>, args: Args) => Promise<unknown>;
  readonly query: (reference: ReturnType<typeof makeFunctionReference<"query", Args, unknown>>, args: Args) => Promise<unknown>;
  /** Optional snapshot of raw persisted rows (e.g. `connections`) checked for accidental plaintext secret leakage. */
  readonly maybeStoredRows: Option.Option<() => Promise<unknown>>;
}

export interface ConformanceGrant {
  readonly resourceType: string;
  readonly instance: string;
  readonly permission: string;
  readonly maybeImmutableId: Option.Option<string>;
}

export interface ConformanceSetupStep {
  readonly step: string;
  readonly prepareIncomplete: () => Promise<void>;
  readonly completeArgs: Args;
  readonly prepareComplete: () => Promise<void>;
}

export interface ConformanceExpiryFlow {
  /** Transient / non-expiry provider errors (403, 429, 503) that must NOT flip status to `SignInExpired`. */
  readonly nonExpiryErrors: ReadonlyArray<{
    readonly name: string;
    readonly trigger: () => Promise<void>;
    readonly restore: () => Promise<void>;
  }>;
  /** Genuine invalid-token / revoked-session condition (401 / invalid_grant) that MUST flip status to `SignInExpired`. */
  readonly triggerExpiry: () => Promise<void>;
  readonly restoreAfterExpiry: () => Promise<void>;
  readonly reconnect: () => Promise<string>;
}

export interface ConformanceSecretLeakCheck {
  /** Configures the loopback provider fake to return a reply containing one of `spec.secrets()`. */
  readonly triggerLeak: () => Promise<void>;
  /** Restores the loopback provider fake after verifying the connector refused the leaking reply. */
  readonly restore: () => Promise<void>;
}

export interface ConformanceAccountKindBase extends Readonly<Pick<Infer<typeof connectionRequestArgs>, "method">> {
  /** Distinct label such as `"organization"`, `"personal"`, or `"team"`. */
  readonly kind: string;
  readonly organization: string;
  readonly holder: string;
  readonly otherOrganization: string;
  readonly requested: ReadonlyArray<ResourceTypeRef>;
  /** Connects this account kind (via `connection:connect` or `deviceSignIn:start`/`poll`) and returns its connection ID. */
  readonly connect: () => Promise<string>;
  /** Grants required for `verifyAuthorizedCall`. */
  readonly grants: ReadonlyArray<ConformanceGrant>;
  /** Must return a refused answer (no external HTTP calls) when invoked without grants or from `otherOrganization`. */
  readonly callProtectedResource: (input: { readonly connection: string; readonly organization: string; readonly holder: string }) => Promise<unknown>;
  /** Verifies real resource read/list/write behavior after grants are installed, returning the raw reply checked for secret leaks. */
  readonly verifyAuthorizedCall: (input: { readonly connection: string; readonly organization: string; readonly holder: string }) => Promise<unknown>;
  /** Optional setup-step verification (e.g. npm org passkey or GitHub org SSH key). */
  readonly maybeSetupStep: Option.Option<ConformanceSetupStep>;
  /** Optional sign-in expiry vs transient-error contract verification. */
  readonly maybeExpiryFlow: Option.Option<ConformanceExpiryFlow>;
  /** Optional assertion after `connection:disconnect` (e.g. token revoked at loopback server). */
  readonly maybeVerifyDisconnected: Option.Option<() => Promise<void>>;
}

type OutOfReachCall = (input: { readonly connection: string; readonly organization: string; readonly holder: string }) => Promise<unknown>;

/**
 * Account kind verified by `runConnectorConformance`. Additional reach-enforcement (`maybeOutOfReachCall`) and runtime
 * secret-leak refusal (`maybeSecretLeakCheck`) hooks may be supplied alongside the base fields.
 */
export type ConformanceAccountKind = ConformanceAccountKindBase &
  (Readonly<Record<never, never>> | { readonly maybeOutOfReachCall: Option.Option<OutOfReachCall> }) &
  (Readonly<Record<never, never>> | { readonly maybeSecretLeakCheck: Option.Option<ConformanceSecretLeakCheck> });

export interface ConnectorConformanceSpec {
  readonly backend: ConformanceBackend;
  /** Current number of external HTTP requests observed by the loopback provider server. */
  readonly httpCallCount: () => number;
  /** Secret strings (tokens, refresh tokens, device codes) that must never appear in stored rows, statuses, or replies. */
  readonly secrets: () => ReadonlyArray<string>;
  /** Non-empty list of account kinds this connector supports (e.g. personal + organization for GitHub). */
  readonly accountKinds: ReadonlyArray<ConformanceAccountKind>;
}

export interface ConnectorConformanceReport {
  readonly resourceTypesCount: number;
  readonly schemaProviders: ReadonlyArray<string>;
  readonly verifiedAccountKinds: ReadonlyArray<string>;
}

export interface DeclaredSchemaResource {
  readonly provider: string;
  readonly resourceType: string;
  readonly label: string;
}

export interface SchemaRequestCheckReport {
  readonly schemaProviders: ReadonlyArray<string>;
  readonly declaredResources: ReadonlyArray<DeclaredSchemaResource>;
  readonly resourceTypesCount: number;
}

/** Minimal test-runner interface (satisfied directly by `{ describe, test }` from `"bun:test"`). */
export interface ConformanceTestRunner {
  readonly describe: (name: string, fn: () => void) => void;
  readonly test: (name: string, fn: () => Promise<void>) => void;
}

export interface DefineConnectorConformanceTestsInput {
  readonly name: string;
  readonly runner: ConformanceTestRunner;
  readonly setup: () => Promise<ConnectorConformanceSpec> | ConnectorConformanceSpec;
  readonly maybeTeardown: Option.Option<() => Promise<void> | void>;
}

const TypeSchema = Schema.Struct({
  provider: Schema.NonEmptyString,
  type: Schema.NonEmptyString,
  permissions: Schema.Array(Schema.NonEmptyString),
});
const SchemaResourceType = Schema.Struct({
  name: Schema.NonEmptyString,
  module: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  description: Schema.NonEmptyString,
  permissions: Schema.Array(Schema.NonEmptyString),
});
const SchemaProvider = Schema.Struct({
  provider: Schema.NonEmptyString,
  resourceTypes: Schema.Array(SchemaResourceType),
});
const ReadyRequestAnswer = Schema.Struct({
  status: Schema.Literal("ready"),
  request: Schema.Struct({
    scopes: Schema.Array(Schema.String),
    parameters: Schema.Record(Schema.String, Schema.String),
  }),
  warning: Schema.NonEmptyString,
});
const AccountSummary = Schema.Struct({
  connection: Schema.NonEmptyString,
  account: Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.NonEmptyString,
  }),
  method: Schema.OptionFromOptionalKey(Schema.String),
  resources: Schema.Array(
    Schema.Struct({
      provider: Schema.NonEmptyString,
      resourceType: Schema.NonEmptyString,
    }),
  ),
  status: Schema.Struct({ _tag: Schema.String }),
  setup: Schema.Array(
    Schema.Struct({
      step: Schema.NonEmptyString,
      completedAt: Schema.OptionFromOptionalKey(Schema.Number),
    }),
  ),
});
const RefusedAnswer = Schema.Struct({ status: Schema.Literal("refused") });

const actionRef = (name: string) => makeFunctionReference<"action", Args, unknown>(name);
const mutationRef = (name: string) => makeFunctionReference<"mutation", Args, unknown>(name);
const queryRef = (name: string) => makeFunctionReference<"query", Args, unknown>(name);

const fail = (step: string, reason: string) => Effect.fail(new ConformanceFailure({ step, reason }));

const runBackend = <A>(step: string, call: () => Promise<A>): Effect.Effect<A, ConformanceFailure> =>
  Effect.tryPromise({
    try: call,
    catch: (error) =>
      new ConformanceFailure({
        step,
        reason: error instanceof Error ? error.message : String(error),
      }),
  });

const checkNoSecrets = (step: string, secrets: ReadonlyArray<string>, value: unknown): Effect.Effect<void, ConformanceFailure> => {
  const serialized = JSON.stringify(value);
  for (const secret of secrets) {
    if (secret !== "" && serialized.includes(secret)) {
      return fail(step, "reply or persisted record leaked a connector secret");
    }
  }
  return Effect.void;
};

const methodArg = (maybeMethod: Option.Option<string>): Args => Option.match(maybeMethod, { onNone: () => ({}), onSome: (method) => ({ method }) });

const sameOptionString = Option.makeEquivalence<string>((a, b) => a === b);
const sameResourceRef = (a: ResourceTypeRef, b: ResourceTypeRef): boolean => a.provider === b.provider && a.resourceType === b.resourceType;

/**
 * Inspects `connection:schema` and `connection:types`, then verifies `connection:request` for:
 * - empty selection, unknown resource type, and duplicate resource type (all refused);
 * - every declared `{ provider, resourceType }` individually;
 * - all declared `{ provider, resourceType }` combined (when more than one is declared).
 */
export function runConnectorSchemaRequestChecks(input: {
  readonly backend: ConformanceBackend;
  readonly secrets: () => ReadonlyArray<string>;
  readonly methods: ReadonlyArray<Option.Option<string>>;
}): Effect.Effect<SchemaRequestCheckReport, ConformanceFailure> {
  return Effect.gen(function* () {
    const { backend } = input;
    const rawSchema = yield* runBackend("discovery:schema", () => backend.query(queryRef("connection:schema"), {}));
    const maybeSchema = Schema.decodeUnknownOption(Schema.Array(SchemaProvider))(rawSchema);
    if (Option.isNone(maybeSchema) || maybeSchema.value.length === 0) {
      return yield* fail("discovery:schema", "connection:schema must expose at least one provider");
    }
    if (maybeSchema.value.some(({ resourceTypes }) => resourceTypes.length === 0)) {
      return yield* fail("discovery:schema", "every provider in connection:schema must expose at least one resource type");
    }
    const schemaProviders = maybeSchema.value.map(({ provider }) => provider);
    const declaredResources: Array<DeclaredSchemaResource> = maybeSchema.value.flatMap(({ provider, resourceTypes }) =>
      resourceTypes.map(({ name, label }) => ({ provider, resourceType: name, label })),
    );
    const resourceTypesCount = declaredResources.length;

    const rawTypes = yield* runBackend("discovery:types", () => backend.query(queryRef("connection:types"), {}));
    const maybeTypes = Schema.decodeUnknownOption(Schema.Array(TypeSchema))(rawTypes);
    if (Option.isNone(maybeTypes) || maybeTypes.value.length !== resourceTypesCount) {
      return yield* fail("discovery:types", "connection:types must match connection:schema resource types");
    }
    for (const declared of declaredResources) {
      if (!maybeTypes.value.some((entry) => entry.provider === declared.provider && entry.type === declared.resourceType)) {
        return yield* fail(
          "discovery:types",
          `connection:types is missing declared resource type ${declared.provider}:${declared.resourceType} from connection:schema`,
        );
      }
    }

    const emptyRequest = yield* runBackend("discovery:request:empty", () => backend.query(queryRef("connection:request"), { requested: [] }));
    if (!Schema.is(RefusedAnswer)(emptyRequest)) {
      return yield* fail("discovery:request:empty", "connection:request must refuse an empty resource selection");
    }

    const firstDeclared = Option.getOrThrow(Arr.head(declaredResources));
    const unknownRequest = yield* runBackend("discovery:request:unknown", () =>
      backend.query(queryRef("connection:request"), {
        requested: [{ provider: firstDeclared.provider, resourceType: "__jive_conformance_unknown__" }],
      }),
    );
    if (!Schema.is(RefusedAnswer)(unknownRequest)) {
      return yield* fail("discovery:request:unknown", "connection:request must refuse an undeclared resource type");
    }

    const duplicateRequest = yield* runBackend("discovery:request:duplicate", () =>
      backend.query(queryRef("connection:request"), {
        requested: [
          { provider: firstDeclared.provider, resourceType: firstDeclared.resourceType },
          { provider: firstDeclared.provider, resourceType: firstDeclared.resourceType },
        ],
      }),
    );
    if (!Schema.is(RefusedAnswer)(duplicateRequest)) {
      return yield* fail("discovery:request:duplicate", "connection:request must refuse duplicate resource types");
    }

    const distinctMethods: Array<Option.Option<string>> = [];
    for (const maybeMethod of input.methods) {
      if (!distinctMethods.some((maybeExisting) => sameOptionString(maybeExisting, maybeMethod))) {
        distinctMethods.push(maybeMethod);
      }
    }
    const methodsToCheck: ReadonlyArray<Option.Option<string>> = distinctMethods.length > 0 ? distinctMethods : [Option.none()];
    for (const maybeMethod of methodsToCheck) {
      const methodSuffix = Option.match(maybeMethod, { onNone: () => "", onSome: (method) => `:${method}` });
      for (const declared of declaredResources) {
        const step = `discovery:request${methodSuffix}:${declared.provider}:${declared.resourceType}`;
        const reply = yield* runBackend(step, () =>
          backend.query(queryRef("connection:request"), {
            requested: [{ provider: declared.provider, resourceType: declared.resourceType }],
            ...methodArg(maybeMethod),
          }),
        );
        if (!Schema.is(ReadyRequestAnswer)(reply)) {
          return yield* fail(
            step,
            `connection:request for ${declared.provider}:${declared.resourceType} must return ready with a non-empty warning, got ${JSON.stringify(reply)}`,
          );
        }
        yield* checkNoSecrets(step, input.secrets(), reply);
      }

      if (declaredResources.length > 1) {
        const step = `discovery:request${methodSuffix}:all`;
        const reply = yield* runBackend(step, () =>
          backend.query(queryRef("connection:request"), {
            requested: declaredResources.map(({ provider, resourceType }) => ({ provider, resourceType })),
            ...methodArg(maybeMethod),
          }),
        );
        if (!Schema.is(ReadyRequestAnswer)(reply)) {
          return yield* fail(
            step,
            `connection:request for all declared resource types must return ready with a non-empty warning, got ${JSON.stringify(reply)}`,
          );
        }
        yield* checkNoSecrets(step, input.secrets(), reply);
      }
    }

    return { schemaProviders, declaredResources, resourceTypesCount };
  });
}

/**
 * Runs the standardized end-to-end connector conformance contract against a real Convex component and loopback HTTP fake:
 * schema/types discovery, `connection:request` for every declared resource type individually + combined + `replacing`
 * diff warnings, multi-account-kind connect/status/`forOrganization`/read, zero-HTTP gate & reach isolation, secret
 * non-leakage (including optional `secretsOf` runtime leak refusal), optional setup steps, sign-in expiry vs transient
 * errors, and disconnect.
 */
export function runConnectorConformance(spec: ConnectorConformanceSpec): Effect.Effect<ConnectorConformanceReport, ConformanceFailure> {
  return Effect.gen(function* () {
    const { backend } = spec;
    if (spec.accountKinds.length === 0) {
      return yield* fail("accountKinds", "connector conformance requires at least one declared account kind");
    }

    const distinctMethods: Array<Option.Option<string>> = [];
    for (const accountKind of spec.accountKinds) {
      const maybeMethod = Option.fromUndefinedOr(accountKind.method);
      if (!distinctMethods.some((maybeExisting) => sameOptionString(maybeExisting, maybeMethod))) {
        distinctMethods.push(maybeMethod);
      }
    }

    const { schemaProviders, declaredResources, resourceTypesCount } = yield* runConnectorSchemaRequestChecks({
      backend,
      secrets: spec.secrets,
      methods: distinctMethods,
    });

    const verifiedAccountKinds: Array<string> = [];

    for (const accountKind of spec.accountKinds) {
      const prefix = `accountKind:${accountKind.kind}`;
      const maybeMethod = Option.fromUndefinedOr(accountKind.method);
      const preview = yield* runBackend(`${prefix}:request`, () =>
        backend.query(queryRef("connection:request"), {
          requested: [...accountKind.requested],
          ...methodArg(maybeMethod),
        }),
      );
      if (!Schema.is(ReadyRequestAnswer)(preview)) {
        return yield* fail(`${prefix}:request`, "connection:request must return status ready and a non-empty warning");
      }
      yield* checkNoSecrets(`${prefix}:request`, spec.secrets(), preview);

      const connection = yield* runBackend(`${prefix}:connect`, () => accountKind.connect());
      if (connection === "") return yield* fail(`${prefix}:connect`, "connect returned an empty connection ID");

      const statusReply = yield* runBackend(`${prefix}:status`, () =>
        backend.query(queryRef("connection:status"), {
          connection,
          organization: accountKind.organization,
        }),
      );
      if (!Schema.is(Schema.Struct({ status: Schema.Literal("connected") }))(statusReply)) {
        return yield* fail(`${prefix}:status`, `expected status connected, got ${JSON.stringify(statusReply)}`);
      }
      yield* checkNoSecrets(`${prefix}:status`, spec.secrets(), statusReply);

      if (Option.isSome(backend.maybeStoredRows)) {
        const storedRows = backend.maybeStoredRows.value;
        const stored = yield* runBackend(`${prefix}:storedRows`, () => storedRows());
        yield* checkNoSecrets(`${prefix}:storedRows`, spec.secrets(), stored);
      }

      const accountEntryOf = (stepName: string) =>
        Effect.gen(function* () {
          const listed = yield* runBackend(stepName, () =>
            backend.query(queryRef("connection:forOrganization"), {
              organization: accountKind.organization,
            }),
          );
          yield* checkNoSecrets(stepName, spec.secrets(), listed);
          const maybeAccounts = Schema.decodeUnknownOption(Schema.Array(AccountSummary))(listed);
          if (Option.isNone(maybeAccounts)) return yield* fail(stepName, "connection:forOrganization returned an invalid account list");
          const maybeEntry = Arr.findFirst(maybeAccounts.value, (entry) => entry.connection === connection);
          if (Option.isNone(maybeEntry)) return yield* fail(stepName, `connection ${connection} was not listed by connection:forOrganization`);
          if (Option.isSome(maybeMethod) && !Option.contains(maybeEntry.value.method, maybeMethod.value)) {
            return yield* fail(`${prefix}:method`, `connection ${connection} did not report method ${maybeMethod.value}`);
          }
          for (const requestedResource of accountKind.requested) {
            if (!maybeEntry.value.resources.some((enabled) => sameResourceRef(enabled, requestedResource))) {
              return yield* fail(
                stepName,
                `connection:forOrganization did not list enabled resource ${requestedResource.provider}:${requestedResource.resourceType}`,
              );
            }
          }
          return maybeEntry.value;
        });

      const initialAccount = yield* accountEntryOf(`${prefix}:forOrganization`);
      const hasIncompleteSetup = initialAccount.setup.some((step) => Option.isNone(step.completedAt));
      const expectedInitialStatus = hasIncompleteSetup ? "SetupIncomplete" : "Connected";
      if (initialAccount.status._tag !== expectedInitialStatus) {
        return yield* fail(`${prefix}:forOrganization`, `expected ${expectedInitialStatus} status matching setup steps, got ${initialAccount.status._tag}`);
      }

      const otherOrgAccounts = yield* runBackend(`${prefix}:forOrganization:otherOrg`, () =>
        backend.query(queryRef("connection:forOrganization"), {
          organization: accountKind.otherOrganization,
        }),
      );
      yield* checkNoSecrets(`${prefix}:forOrganization:otherOrg`, spec.secrets(), otherOrgAccounts);
      const maybeOtherAccounts = Schema.decodeUnknownOption(Schema.Array(AccountSummary))(otherOrgAccounts);
      if (Option.isNone(maybeOtherAccounts) || maybeOtherAccounts.value.some((entry) => entry.connection === connection)) {
        return yield* fail(`${prefix}:forOrganization:otherOrg`, `connection ${connection} leaked into another organization's account list`);
      }

      // Verify `replacing` diff warnings: same selection has no loss warning, cross-org replacing is refused, and
      // omitting an enabled resource type warns naming every dropped resource type's label from `connection:schema`.
      const replaceSame = yield* runBackend(`${prefix}:request:replacingSame`, () =>
        backend.query(queryRef("connection:request"), {
          requested: [...accountKind.requested],
          replacing: { connection, organization: accountKind.organization },
          ...methodArg(maybeMethod),
        }),
      );
      if (!Schema.is(ReadyRequestAnswer)(replaceSame)) {
        return yield* fail(`${prefix}:request:replacingSame`, `replacing with the same resources must return ready, got ${JSON.stringify(replaceSame)}`);
      }
      if (replaceSame.warning.includes("lose access to")) {
        return yield* fail(`${prefix}:request:replacingSame`, `replacing with the same resources must not warn about losing access: ${replaceSame.warning}`);
      }
      yield* checkNoSecrets(`${prefix}:request:replacingSame`, spec.secrets(), replaceSame);

      const replaceCrossOrg = yield* runBackend(`${prefix}:request:replacingCrossOrg`, () =>
        backend.query(queryRef("connection:request"), {
          requested: [...accountKind.requested],
          replacing: { connection, organization: accountKind.otherOrganization },
          ...methodArg(maybeMethod),
        }),
      );
      if (!Schema.is(RefusedAnswer)(replaceCrossOrg)) {
        return yield* fail(`${prefix}:request:replacingCrossOrg`, "connection:request replacing another organization's connection must be refused");
      }

      if (declaredResources.length > 1) {
        const enabledResources = initialAccount.resources;
        const replacementSelection: ReadonlyArray<ResourceTypeRef> =
          enabledResources.length > 1
            ? [Option.getOrThrow(Arr.head(enabledResources))]
            : Option.match(
                Arr.findFirst(declaredResources, (declared) => !enabledResources.some((enabled) => sameResourceRef(enabled, declared))),
                {
                  onNone: () => [],
                  onSome: (other) => [{ provider: other.provider, resourceType: other.resourceType }],
                },
              );
        if (replacementSelection.length > 0) {
          const droppedLabels = declaredResources
            .filter(
              (declared) =>
                enabledResources.some((enabled) => sameResourceRef(enabled, declared)) && !replacementSelection.some((kept) => sameResourceRef(kept, declared)),
            )
            .map(({ label }) => label);
          if (droppedLabels.length > 0) {
            const replaceDropped = yield* runBackend(`${prefix}:request:replacingDropped`, () =>
              backend.query(queryRef("connection:request"), {
                requested: [...replacementSelection],
                replacing: { connection, organization: accountKind.organization },
                ...methodArg(maybeMethod),
              }),
            );
            if (!Schema.is(ReadyRequestAnswer)(replaceDropped)) {
              return yield* fail(
                `${prefix}:request:replacingDropped`,
                `replacing with a narrowed selection must return ready, got ${JSON.stringify(replaceDropped)}`,
              );
            }
            for (const label of droppedLabels) {
              if (!replaceDropped.warning.includes(label)) {
                return yield* fail(
                  `${prefix}:request:replacingDropped`,
                  `replacing warning "${replaceDropped.warning}" did not name dropped resource type label "${label}"`,
                );
              }
            }
            yield* checkNoSecrets(`${prefix}:request:replacingDropped`, spec.secrets(), replaceDropped);
          }
        }
      }

      if (Option.isSome(accountKind.maybeSetupStep)) {
        const setup = accountKind.maybeSetupStep.value;
        const initial = yield* accountEntryOf(`${prefix}:setup:initial`);
        if (initial.status._tag !== "SetupIncomplete") {
          return yield* fail(`${prefix}:setup:initial`, `expected SetupIncomplete before setup step, got ${initial.status._tag}`);
        }
        yield* runBackend(`${prefix}:setup:prepareIncomplete`, () => setup.prepareIncomplete());
        const premature = yield* runBackend(`${prefix}:setup:prematureComplete`, () =>
          backend.action(actionRef("connection:completeSetupStep"), {
            connection,
            organization: accountKind.organization,
            step: setup.step,
            ...setup.completeArgs,
          }),
        );
        if (!Schema.is(RefusedAnswer)(premature)) {
          return yield* fail(`${prefix}:setup:prematureComplete`, `setup step must refuse before provider confirms, got ${JSON.stringify(premature)}`);
        }
        yield* checkNoSecrets(`${prefix}:setup:prematureComplete`, spec.secrets(), premature);

        const stillIncomplete = yield* accountEntryOf(`${prefix}:setup:stillIncomplete`);
        if (stillIncomplete.status._tag !== "SetupIncomplete") {
          return yield* fail(`${prefix}:setup:stillIncomplete`, `expected SetupIncomplete after refused completion, got ${stillIncomplete.status._tag}`);
        }

        yield* runBackend(`${prefix}:setup:prepareComplete`, () => setup.prepareComplete());
        const completed = yield* runBackend(`${prefix}:setup:complete`, () =>
          backend.action(actionRef("connection:completeSetupStep"), {
            connection,
            organization: accountKind.organization,
            step: setup.step,
            ...setup.completeArgs,
          }),
        );
        if (!Schema.is(Schema.Struct({ status: Schema.Literal("completed") }))(completed)) {
          return yield* fail(`${prefix}:setup:complete`, `expected setup step completed, got ${JSON.stringify(completed)}`);
        }
        const afterSetup = yield* accountEntryOf(`${prefix}:setup:afterComplete`);
        if (afterSetup.status._tag !== "Connected") {
          return yield* fail(`${prefix}:setup:afterComplete`, `expected Connected after setup step, got ${afterSetup.status._tag}`);
        }
      }

      // Gate isolation: ungranted caller MUST be refused with ZERO HTTP requests reaching the provider.
      const beforeUngranted = spec.httpCallCount();
      const ungranted = yield* runBackend(`${prefix}:gate:ungranted`, () =>
        accountKind.callProtectedResource({
          connection,
          organization: accountKind.organization,
          holder: accountKind.holder,
        }),
      );
      if (!Schema.is(RefusedAnswer)(ungranted)) {
        return yield* fail(`${prefix}:gate:ungranted`, `expected ungranted caller to be refused, got ${JSON.stringify(ungranted)}`);
      }
      if (spec.httpCallCount() !== beforeUngranted) {
        return yield* fail(`${prefix}:gate:ungranted`, "ungranted caller reached the external provider HTTP boundary");
      }

      // Install grants, then verify wrong-organization caller is still refused with ZERO HTTP requests.
      const wireGrants = accountKind.grants.map((grant) => ({
        resourceType: grant.resourceType,
        instance: grant.instance,
        permission: grant.permission,
        ...Option.match(grant.maybeImmutableId, {
          onNone: () => ({}),
          onSome: (immutableId) => ({ immutableId }),
        }),
      }));
      yield* runBackend(`${prefix}:allow`, () =>
        backend.mutation(mutationRef("connection:allow"), {
          connection,
          organization: accountKind.organization,
          holder: accountKind.holder,
          grants: wireGrants,
        }),
      );

      const beforeCrossOrg = spec.httpCallCount();
      const crossOrg = yield* runBackend(`${prefix}:gate:crossOrg`, () =>
        accountKind.callProtectedResource({
          connection,
          organization: accountKind.otherOrganization,
          holder: accountKind.holder,
        }),
      );
      if (!Schema.is(RefusedAnswer)(crossOrg)) {
        return yield* fail(`${prefix}:gate:crossOrg`, `expected cross-org caller to be refused, got ${JSON.stringify(crossOrg)}`);
      }
      if (spec.httpCallCount() !== beforeCrossOrg) {
        return yield* fail(`${prefix}:gate:crossOrg`, "cross-org caller reached the external provider HTTP boundary");
      }

      const maybeOutOfReach = "maybeOutOfReachCall" in accountKind ? accountKind.maybeOutOfReachCall : Option.none<OutOfReachCall>();
      if (Option.isSome(maybeOutOfReach)) {
        const callOutOfReach = maybeOutOfReach.value;
        const beforeOutOfReach = spec.httpCallCount();
        const outOfReach = yield* runBackend(`${prefix}:gate:outOfReach`, () =>
          callOutOfReach({
            connection,
            organization: accountKind.organization,
            holder: accountKind.holder,
          }),
        );
        if (!Schema.is(RefusedAnswer)(outOfReach)) {
          return yield* fail(`${prefix}:gate:outOfReach`, `expected out-of-reach caller to be refused, got ${JSON.stringify(outOfReach)}`);
        }
        if (spec.httpCallCount() !== beforeOutOfReach) {
          return yield* fail(`${prefix}:gate:outOfReach`, "out-of-reach caller reached the external provider HTTP boundary");
        }
      }

      // Authorized resource flow through real HTTP loopback.
      const authorizedReply = yield* runBackend(`${prefix}:authorizedCall`, () =>
        accountKind.verifyAuthorizedCall({
          connection,
          organization: accountKind.organization,
          holder: accountKind.holder,
        }),
      );
      yield* checkNoSecrets(`${prefix}:authorizedCall`, spec.secrets(), authorizedReply);

      const maybeSecretLeakCheck = "maybeSecretLeakCheck" in accountKind ? accountKind.maybeSecretLeakCheck : Option.none<ConformanceSecretLeakCheck>();
      if (Option.isSome(maybeSecretLeakCheck)) {
        const leakCheck = maybeSecretLeakCheck.value;
        yield* runBackend(`${prefix}:secretLeak:trigger`, () => leakCheck.triggerLeak());
        const leakedReply = yield* Effect.ensuring(
          runBackend(`${prefix}:secretLeak:call`, () =>
            accountKind.callProtectedResource({
              connection,
              organization: accountKind.organization,
              holder: accountKind.holder,
            }),
          ),
          Effect.ignore(runBackend(`${prefix}:secretLeak:restore`, () => leakCheck.restore())),
        );
        if (!Schema.is(RefusedAnswer)(leakedReply)) {
          return yield* fail(
            `${prefix}:secretLeak`,
            `expected connector secretsOf gate to refuse a reply containing a secret, got ${JSON.stringify(leakedReply)}`,
          );
        }
        yield* checkNoSecrets(`${prefix}:secretLeak`, spec.secrets(), leakedReply);
      }

      if (Option.isSome(accountKind.maybeExpiryFlow)) {
        const expiry = accountKind.maybeExpiryFlow.value;
        for (const nonExpiry of expiry.nonExpiryErrors) {
          yield* runBackend(`${prefix}:nonExpiry:${nonExpiry.name}:trigger`, () => nonExpiry.trigger());
          const failedReply = yield* Effect.ensuring(
            runBackend(`${prefix}:nonExpiry:${nonExpiry.name}:call`, () =>
              accountKind.callProtectedResource({
                connection,
                organization: accountKind.organization,
                holder: accountKind.holder,
              }),
            ),
            Effect.ignore(runBackend(`${prefix}:nonExpiry:${nonExpiry.name}:restore`, () => nonExpiry.restore())),
          );
          yield* checkNoSecrets(`${prefix}:nonExpiry:${nonExpiry.name}`, spec.secrets(), failedReply);
          const afterTransient = yield* accountEntryOf(`${prefix}:nonExpiry:${nonExpiry.name}:status`);
          if (afterTransient.status._tag === "SignInExpired") {
            return yield* fail(`${prefix}:nonExpiry:${nonExpiry.name}`, `non-expiry error "${nonExpiry.name}" falsely marked SignInExpired`);
          }
        }

        yield* runBackend(`${prefix}:expiry:trigger`, () => expiry.triggerExpiry());
        const expiredReply = yield* Effect.ensuring(
          runBackend(`${prefix}:expiry:call`, () =>
            accountKind.callProtectedResource({
              connection,
              organization: accountKind.organization,
              holder: accountKind.holder,
            }),
          ),
          Effect.ignore(runBackend(`${prefix}:expiry:restore`, () => expiry.restoreAfterExpiry())),
        );
        yield* checkNoSecrets(`${prefix}:expiry:call`, spec.secrets(), expiredReply);
        const afterExpiry = yield* accountEntryOf(`${prefix}:expiry:status`);
        if (afterExpiry.status._tag !== "SignInExpired") {
          return yield* fail(`${prefix}:expiry:status`, `expected SignInExpired after auth rejection, got ${afterExpiry.status._tag}`);
        }

        yield* runBackend(`${prefix}:expiry:reconnect`, () => expiry.reconnect());
        const afterReconnect = yield* accountEntryOf(`${prefix}:expiry:reconnectedStatus`);
        if (afterReconnect.status._tag === "SignInExpired") {
          return yield* fail(`${prefix}:expiry:reconnectedStatus`, "account remained SignInExpired after reconnecting");
        }
      }

      const disconnected = yield* runBackend(`${prefix}:disconnect`, () =>
        backend.action(actionRef("connection:disconnect"), {
          connection,
          organization: accountKind.organization,
        }),
      );
      if (!Schema.is(Schema.Struct({ status: Schema.Literal("disconnected") }))(disconnected)) {
        return yield* fail(`${prefix}:disconnect`, `expected disconnected, got ${JSON.stringify(disconnected)}`);
      }
      const afterDisconnect = yield* runBackend(`${prefix}:afterDisconnect`, () =>
        backend.query(queryRef("connection:forOrganization"), {
          organization: accountKind.organization,
        }),
      );
      const maybeRemaining = Schema.decodeUnknownOption(Schema.Array(AccountSummary))(afterDisconnect);
      if (Option.isNone(maybeRemaining) || maybeRemaining.value.some((entry) => entry.connection === connection)) {
        return yield* fail(`${prefix}:afterDisconnect`, "connection still appears in connection:forOrganization after disconnect");
      }
      if (Option.isSome(accountKind.maybeVerifyDisconnected)) {
        const verifyDisconnected = accountKind.maybeVerifyDisconnected.value;
        yield* runBackend(`${prefix}:verifyDisconnected`, () => verifyDisconnected());
      }

      verifiedAccountKinds.push(accountKind.kind);
    }

    return {
      resourceTypesCount,
      schemaProviders,
      verifiedAccountKinds,
    };
  });
}

/**
 * Registers reusable connector conformance tests in a connector's test suite (`{ describe, test }` from `"bun:test"`).
 * Automatically inspects `connection:schema` and tests every declared `{ provider, resourceType }` (individually,
 * combined, empty, invalid, and `replacing` diff warnings) alongside full account lifecycle, reach/grant isolation,
 * `signInExpired` handling, and `secretsOf` leak rejection.
 */
export function defineConnectorConformanceTests(input: DefineConnectorConformanceTestsInput): void {
  const { maybeTeardown } = input;
  const withSpec = async (run: (spec: ConnectorConformanceSpec) => Promise<void>): Promise<void> => {
    const spec = await input.setup();
    try {
      await run(spec);
    } finally {
      if (Option.isSome(maybeTeardown)) {
        await maybeTeardown.value();
      }
    }
  };

  input.runner.describe(input.name, () => {
    input.runner.test("discovers connection:schema and validates connection:request for every declared resource type", async () => {
      await withSpec(async (spec) => {
        const methods = spec.accountKinds.map((kind) => Option.fromUndefinedOr(kind.method));
        await Effect.runPromise(
          runConnectorSchemaRequestChecks({
            backend: spec.backend,
            secrets: spec.secrets,
            methods,
          }),
        );
      });
    });

    input.runner.test("enforces replacing warnings, account metadata, reach, grants, expiry, secret rejection, and disconnect", async () => {
      await withSpec(async (spec) => {
        await Effect.runPromise(runConnectorConformance(spec));
      });
    });
  });
}
