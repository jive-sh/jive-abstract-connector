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

export interface ConformanceAccountKind extends Readonly<Pick<Infer<typeof connectionRequestArgs>, "method">> {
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
const AccountSummary = Schema.Struct({
  connection: Schema.String,
  method: Schema.OptionFromOptionalKey(Schema.String),
  status: Schema.Struct({ _tag: Schema.String }),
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

/**
 * Runs the standardized end-to-end connector conformance contract against a real Convex component and loopback HTTP fake:
 * schema/types discovery, multi-account-kind connect/status/read, zero-HTTP gate isolation, secret non-leakage,
 * optional setup steps, sign-in expiry vs transient errors, and disconnect.
 */
export function runConnectorConformance(spec: ConnectorConformanceSpec): Effect.Effect<ConnectorConformanceReport, ConformanceFailure> {
  return Effect.gen(function* () {
    const { backend } = spec;
    if (spec.accountKinds.length === 0) {
      return yield* fail("accountKinds", "connector conformance requires at least one declared account kind");
    }

    const rawSchema = yield* runBackend("discovery:schema", () => backend.query(queryRef("connection:schema"), {}));
    const maybeSchema = Schema.decodeUnknownOption(Schema.Array(SchemaProvider))(rawSchema);
    if (Option.isNone(maybeSchema) || maybeSchema.value.length === 0) {
      return yield* fail("discovery:schema", "connection:schema must expose at least one provider");
    }
    if (maybeSchema.value.some(({ resourceTypes }) => resourceTypes.length === 0)) {
      return yield* fail("discovery:schema", "every provider in connection:schema must expose at least one resource type");
    }
    const schemaProviders = maybeSchema.value.map(({ provider }) => provider);
    const resourceTypesCount = maybeSchema.value.reduce((count, { resourceTypes }) => count + resourceTypes.length, 0);

    const rawTypes = yield* runBackend("discovery:types", () => backend.query(queryRef("connection:types"), {}));
    const maybeTypes = Schema.decodeUnknownOption(Schema.Array(TypeSchema))(rawTypes);
    if (Option.isNone(maybeTypes) || maybeTypes.value.length !== resourceTypesCount) {
      return yield* fail("discovery:types", "connection:types must match connection:schema resource types");
    }

    const emptyRequest = yield* runBackend("discovery:request:empty", () => backend.query(queryRef("connection:request"), { requested: [] }));
    if (!Schema.is(RefusedAnswer)(emptyRequest)) {
      return yield* fail("discovery:request:empty", "connection:request must refuse an empty resource selection");
    }

    const verifiedAccountKinds: Array<string> = [];

    for (const accountKind of spec.accountKinds) {
      const prefix = `accountKind:${accountKind.kind}`;
      const maybeMethod = Option.fromUndefinedOr(accountKind.method);
      const preview = yield* runBackend(`${prefix}:request`, () =>
        backend.query(queryRef("connection:request"), {
          requested: [...accountKind.requested],
          ...Option.match(maybeMethod, { onNone: () => ({}), onSome: (method) => ({ method }) }),
        }),
      );
      if (
        !Schema.is(
          Schema.Struct({
            status: Schema.Literal("ready"),
            warning: Schema.NonEmptyString,
          }),
        )(preview)
      ) {
        return yield* fail(`${prefix}:request`, "connection:request must return status ready and a non-empty warning");
      }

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
            return yield* fail(stepName, `connection ${connection} did not report method ${maybeMethod.value}`);
          }
          return maybeEntry.value;
        });

      if (Option.isSome(maybeMethod)) yield* accountEntryOf(`${prefix}:method`);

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

      // Authorized resource flow through real HTTP loopback.
      const authorizedReply = yield* runBackend(`${prefix}:authorizedCall`, () =>
        accountKind.verifyAuthorizedCall({
          connection,
          organization: accountKind.organization,
          holder: accountKind.holder,
        }),
      );
      yield* checkNoSecrets(`${prefix}:authorizedCall`, spec.secrets(), authorizedReply);

      if (Option.isSome(accountKind.maybeExpiryFlow)) {
        const expiry = accountKind.maybeExpiryFlow.value;
        for (const nonExpiry of expiry.nonExpiryErrors) {
          yield* runBackend(`${prefix}:nonExpiry:${nonExpiry.name}:trigger`, () => nonExpiry.trigger());
          const failedReply = yield* runBackend(`${prefix}:nonExpiry:${nonExpiry.name}:call`, () =>
            accountKind.callProtectedResource({
              connection,
              organization: accountKind.organization,
              holder: accountKind.holder,
            }),
          );
          yield* runBackend(`${prefix}:nonExpiry:${nonExpiry.name}:restore`, () => nonExpiry.restore());
          yield* checkNoSecrets(`${prefix}:nonExpiry:${nonExpiry.name}`, spec.secrets(), failedReply);
          const afterTransient = yield* accountEntryOf(`${prefix}:nonExpiry:${nonExpiry.name}:status`);
          if (afterTransient.status._tag === "SignInExpired") {
            return yield* fail(`${prefix}:nonExpiry:${nonExpiry.name}`, `non-expiry error "${nonExpiry.name}" falsely marked SignInExpired`);
          }
        }

        yield* runBackend(`${prefix}:expiry:trigger`, () => expiry.triggerExpiry());
        const expiredReply = yield* runBackend(`${prefix}:expiry:call`, () =>
          accountKind.callProtectedResource({
            connection,
            organization: accountKind.organization,
            holder: accountKind.holder,
          }),
        );
        yield* checkNoSecrets(`${prefix}:expiry:call`, spec.secrets(), expiredReply);
        const afterExpiry = yield* accountEntryOf(`${prefix}:expiry:status`);
        if (afterExpiry.status._tag !== "SignInExpired") {
          return yield* fail(`${prefix}:expiry:status`, `expected SignInExpired after auth rejection, got ${afterExpiry.status._tag}`);
        }

        yield* runBackend(`${prefix}:expiry:restore`, () => expiry.restoreAfterExpiry());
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
