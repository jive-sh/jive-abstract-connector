import type { GenericValidator, Infer } from "convex/values";
import { Option, Schema, type Effect } from "effect";
import type { ResourceTypeRef } from "jive-abstract-resource-provider";
import type { Refused } from "../answers";
import {
  DEFAULT_REFRESH_TIMING,
  openCurrent as coreOpenCurrent,
  withToken as coreWithToken,
  type CredentialOperations,
  type FinishedAnswer,
  type OpenedCredential,
  type RefreshTiming,
  type TokenExecutionMode,
  type ValidatedProviders,
} from "../core-engine";
import type { AllowedConnectionAccess, ConnectionAccessQuery, ConnectionSecretsStore, PasskeySignerClient, RefreshLockCoordinator } from "../ports";
import type { SystemError } from "../system";
import { createWorkerPasskeySignerClient, type WorkerPasskeySignerClientOptions } from "./passkey-rpc";
import { createWorkerRefreshLockCoordinator, type RefreshLockStubResolver } from "./refresh-lock";
import { createWorkerConnectionSecretsStore, type WorkerConnectionSecretsStoreOptions, type WorkerSqlDatabase } from "./secrets-store";

/**
 * Composes the three Cloudflare Workers host adapters (`ConnectionSecretsStore`, `RefreshLockCoordinator`, and
 * `PasskeySignerClient`) with the runtime-neutral `core-engine` credential lifecycle (`openCurrent`, `withToken`).
 */

type OptionalKeys<Fields extends object> = Schema.Struct<{
  readonly [Key in keyof Fields]: Schema.optionalKey<Schema.declare<Fields[Key]>>;
}>["Type"];

/** Configuration for {@link createWorkerConnectionRuntime}. */
export interface WorkerConnectionRuntimeOptions extends OptionalKeys<{
  /** Optional connector system name scoped on `secretsStore` access reads. */
  readonly system: string;
  /** Resource types served by legacy connections stored without `resources_json`. */
  readonly legacyResources: ReadonlyArray<ResourceTypeRef>;
  /** Optional validated provider catalog for provider-qualified resource checks, labels, and target IDs. */
  readonly providers: ValidatedProviders;
  /** Optional clock and retry timing overrides (defaults to {@link DEFAULT_REFRESH_TIMING}). */
  readonly timing: RefreshTiming;
}> {
  /** Secrets-only SQL/D1 database holding `connector_connections` and `connector_connection_uses`. */
  readonly db: WorkerSqlDatabase;
  /** Resolves the per-connection RefreshLock Durable Object stub. */
  readonly resolveRefreshLockStub: RefreshLockStubResolver;
  /** Authenticated HTTPS RPC configuration for organization passkey signing. */
  readonly passkey: WorkerPasskeySignerClientOptions;
}

/** Bound Cloudflare Workers connector runtime exposing host ports and credential execution helpers. */
export interface WorkerConnectionRuntime {
  readonly secretsStore: ConnectionSecretsStore;
  readonly refreshLock: RefreshLockCoordinator;
  readonly passkeySigner: PasskeySignerClient;
  readonly openCurrent: <Token>(input: {
    readonly credentials: CredentialOperations<Token>;
    readonly query: ConnectionAccessQuery;
  }) => Promise<{ readonly opened: OpenedCredential<Token>; readonly allowed: AllowedConnectionAccess } | Refused>;
  readonly withToken: <Token, Answer, Shape extends GenericValidator>(input: {
    readonly mode: TokenExecutionMode<Token>;
    readonly query: ConnectionAccessQuery;
    readonly doing: string;
    readonly runLocal: (reach: ReadonlyArray<string>) => Effect.Effect<Answer, SystemError>;
    readonly runExternal: (input: { readonly token: Token; readonly reach: ReadonlyArray<string> }) => Effect.Effect<Answer, SystemError>;
    readonly finish: (answer: Answer, reach: ReadonlyArray<string>) => FinishedAnswer<Shape>;
  }) => Promise<Infer<Shape> | Refused>;
}

/**
 * Instantiates the Cloudflare Workers host adapters and binds them to {@link coreOpenCurrent} and {@link coreWithToken}.
 */
export function createWorkerConnectionRuntime(options: WorkerConnectionRuntimeOptions): WorkerConnectionRuntime {
  const maybeSystem = Option.fromUndefinedOr(options.system);
  const maybeLegacyResources = Option.fromUndefinedOr(options.legacyResources);
  const maybeProviders = Option.fromUndefinedOr(options.providers);
  const storeOptions: WorkerConnectionSecretsStoreOptions = {
    db: options.db,
    ...Option.match(maybeSystem, { onNone: () => ({}), onSome: (system) => ({ system }) }),
    ...Option.match(maybeLegacyResources, { onNone: () => ({}), onSome: (legacyResources) => ({ legacyResources }) }),
    ...Option.match(maybeProviders, { onNone: () => ({}), onSome: (providers) => ({ providers }) }),
  };

  const secretsStore = createWorkerConnectionSecretsStore(storeOptions);
  const refreshLock = createWorkerRefreshLockCoordinator(options.resolveRefreshLockStub);
  const passkeySigner = createWorkerPasskeySignerClient(options.passkey);
  const timing = Option.getOrElse(Option.fromUndefinedOr(options.timing), () => DEFAULT_REFRESH_TIMING);

  return {
    secretsStore,
    refreshLock,
    passkeySigner,
    openCurrent: (input) =>
      coreOpenCurrent(
        {
          secretsStore,
          refreshLock,
          credentials: input.credentials,
          connection: input.query.connection,
          read: () => secretsStore.readAllowed(input.query),
        },
        timing,
      ),
    withToken: (input) =>
      coreWithToken(
        {
          mode: input.mode,
          secretsStore,
          refreshLock,
          query: input.query,
          doing: input.doing,
          runLocal: input.runLocal,
          runExternal: input.runExternal,
          finish: input.finish,
        },
        timing,
      ),
  };
}
