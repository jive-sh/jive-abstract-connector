import { createHash } from "node:crypto";
import { Array as Arr, Effect, Option, Predicate, Record, Result, Schema } from "effect";
import {
  connectionOptionsOf,
  serializeProviderSchemas,
  validateDeviceCodeGrant,
  type ConnectorIdentity,
  type ConnectorProviderSchema,
  type DeviceSignInProbeDescriptor,
  type DeviceSignInProbeMethod,
  type DeviceSignInStart,
  type ProviderDefinition,
  type ResourceTypeRef,
} from "jive-abstract-connector";

/** Opt-out env var ONLY for explicitly offline environments; never silently skipped by default. */
export const SKIP_SIGN_IN_PROBE_ENV = "JIVE_CONNECTOR_SKIP_SIGN_IN_PROBE";
/** Forces full live sign-in initiation probing, bypassing local digest cache and git change-scoping. */
export const FORCE_SIGN_IN_PROBE_ENV = "JIVE_CONNECTOR_FORCE_SIGN_IN_PROBE";
/** Local digest cache stored under `dist/` (ignored by git and refreshed whenever built output or inputs change). */
export const SIGN_IN_PROBE_CACHE_FILE = "dist/.sign-in-probe-cache.json";
export const DEFAULT_SIGN_IN_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_SIGN_IN_PROBE_CONCURRENCY = 4;
export const DEFAULT_SIGN_IN_PROBE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const PROBE_OWNER = "jive-audit-probe";
const PROBE_ORGANIZATION = "jive-audit-probe";
const PROBE_DIGEST_VERSION = "v1";
/** Env var names matching this pattern hold secrets or keys and are excluded from cache key hashing. */
const SECRET_ENV_NAME = /(?:KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|PRIVATE)/i;

const CredentialRequestShape = Schema.Struct({
  scopes: Schema.Array(Schema.String),
  parameters: Schema.Record(Schema.String, Schema.String),
});

const ReadyRequestResult = Schema.Struct({
  status: Schema.Literal("ready"),
  request: CredentialRequestShape,
  warning: Schema.String,
});

const RefusedRequestResult = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});

export type ProbeRequestShape = typeof CredentialRequestShape.Type;

export interface SignInProbeTarget {
  readonly system: string;
  readonly name: string;
  readonly maybeMethodId: Option.Option<string>;
  readonly label: string;
  readonly requested: ReadonlyArray<ResourceTypeRef>;
  readonly inputs: Readonly<Record<string, string>>;
  readonly request: ProbeRequestShape;
  readonly verification: DeviceSignInProbeMethod["verification"];
  readonly begin: DeviceSignInProbeMethod["begin"];
}

export interface SkippedSignInProbeMethod {
  readonly methodLabel: string;
  readonly reason: string;
}

export interface SignInProbePlan {
  readonly targets: ReadonlyArray<SignInProbeTarget>;
  readonly skippedMethods: ReadonlyArray<SkippedSignInProbeMethod>;
}

export interface SignInProbeSuccess {
  readonly label: string;
  readonly maybeMethodId: Option.Option<string>;
  readonly verificationUrl: string;
  readonly durationMs: number;
}

export interface SignInProbeFailure {
  readonly label: string;
  readonly maybeMethodId: Option.Option<string>;
  readonly scopes: ReadonlyArray<string>;
  readonly reason: string;
  readonly durationMs: number;
}

export interface SignInProbeExecutionReport {
  readonly passed: ReadonlyArray<SignInProbeSuccess>;
  readonly failed: ReadonlyArray<SignInProbeFailure>;
  readonly totalDurationMs: number;
}

export const SignInProbeCacheSchema = Schema.Struct({
  version: Schema.Literal(PROBE_DIGEST_VERSION),
  digest: Schema.NonEmptyString,
  verifiedAt: Schema.Number,
  targetCount: Schema.Number,
});
export type SignInProbeCache = typeof SignInProbeCacheSchema.Type;

/** Runtime surface of a built `connector` export from `dist/package/dist/component/connector.js`. */
export interface LoadedConnectorSurface {
  readonly providers: ReadonlyArray<ProviderDefinition>;
  readonly request: (requested: ReadonlyArray<ResourceTypeRef>, maybeMethod: Option.Option<string>) => unknown;
}

export const isLoadedConnectorSurface = (value: unknown): value is LoadedConnectorSurface =>
  Predicate.isObject(value) &&
  Predicate.hasProperty(value, "providers") &&
  Array.isArray(value.providers) &&
  Predicate.hasProperty(value, "request") &&
  Predicate.isFunction(value.request);

/** Whether an env var flag is explicitly enabled (`"1"` or `"true"`, case-insensitive). */
export const isTruthyEnvFlag = (maybeValue: Option.Option<string>): boolean =>
  Option.exists(maybeValue, (value) => {
    const normalized = value.trim().toLowerCase();
    return normalized === "1" || normalized === "true";
  });

/** Formats a `{ provider, resourceType }` list for diagnostic messages. */
export const formatRequestedResources = (requested: ReadonlyArray<ResourceTypeRef>): string =>
  requested.map(({ provider, resourceType }) => `${provider}:${resourceType}`).join(", ");

/** Extracts all declared `{ provider, resourceType }` pairs from `connection.schema` in deterministic provider order. */
export function declaredResourcesOfSchema(schema: ReadonlyArray<ConnectorProviderSchema>): ReadonlyArray<ResourceTypeRef> {
  return schema.flatMap((provider) =>
    provider.resourceTypes.map((resourceType) => ({
      provider: provider.provider,
      resourceType: resourceType.name,
    })),
  );
}

/** Extracts default Choice input values declared on a `ConnectorIdentity` for a given connection option. */
function defaultInputsFromIdentity(maybeIdentity: Option.Option<ConnectorIdentity>, maybeMethodId: Option.Option<string>): Readonly<Record<string, string>> {
  if (Option.isNone(maybeIdentity)) return {};
  const options = connectionOptionsOf(maybeIdentity.value.signIn);
  const maybeMatched = Option.match(maybeMethodId, {
    onNone: () => Arr.head(options),
    onSome: (id) => Arr.findFirst(options, (option) => option.id === id),
  });
  if (Option.isNone(maybeMatched)) return {};
  const defaults: Record<string, string> = {};
  for (const field of maybeMatched.value.declaration.inputs) {
    if (field.input._tag === "Choice") {
      const maybeFirst = Arr.head(field.input.options);
      if (Option.isSome(maybeFirst)) {
        defaults[field.name] = maybeFirst.value;
      }
    }
  }
  return defaults;
}

/** Whether a connector identity declares any `device-code` sign-in step. */
export function identityDeclaresDeviceCode(identity: ConnectorIdentity): boolean {
  return connectionOptionsOf(identity.signIn).some((option) => option.declaration.steps.some((step) => step.kind === "device-code"));
}

/**
 * Builds the sign-in initiation probe plan from the connector's `connection.schema` (`connector.providers`) and
 * `defineDeviceSignIn` descriptor: every declared `{ provider, resourceType }` individually, plus all combined when
 * more than one resource type is declared.
 */
export function buildSignInProbePlan(input: {
  readonly connector: LoadedConnectorSurface;
  readonly descriptor: DeviceSignInProbeDescriptor;
  readonly maybeIdentity: Option.Option<ConnectorIdentity>;
}): Result.Result<SignInProbePlan, string> {
  const schema = serializeProviderSchemas(input.connector.providers);
  const declared = declaredResourcesOfSchema(schema);
  if (declared.length === 0) {
    return Result.fail(`${input.descriptor.name} exposes no resource types in connection.schema to probe`);
  }

  const selections: ReadonlyArray<{ readonly label: string; readonly requested: ReadonlyArray<ResourceTypeRef> }> = [
    ...declared.map((resource) => ({
      label: `${resource.provider}:${resource.resourceType}`,
      requested: [resource],
    })),
    ...(declared.length > 1
      ? [
          {
            label: `all (${formatRequestedResources(declared)})`,
            requested: declared,
          },
        ]
      : []),
  ];

  const targets: Array<SignInProbeTarget> = [];
  const skippedMethods: Array<SkippedSignInProbeMethod> = [];

  for (const method of input.descriptor.methods) {
    const methodLabel = Option.getOrElse(method.maybeMethodId, () => "default");
    if (Option.isSome(method.maybeAuditProbe) && "skip" in method.maybeAuditProbe.value) {
      skippedMethods.push({ methodLabel, reason: method.maybeAuditProbe.value.skip });
      continue;
    }
    const baseInputs = defaultInputsFromIdentity(input.maybeIdentity, method.maybeMethodId);
    const configuredInputs = Option.isSome(method.maybeAuditProbe) && "inputs" in method.maybeAuditProbe.value ? method.maybeAuditProbe.value.inputs : {};
    const inputs: Readonly<Record<string, string>> = { ...baseInputs, ...configuredInputs };

    for (const selection of selections) {
      const rawRequest = input.connector.request(selection.requested, method.maybeMethodId);
      const maybeReady = Schema.decodeUnknownOption(ReadyRequestResult)(rawRequest);
      if (Option.isNone(maybeReady)) {
        const maybeRefused = Schema.decodeUnknownOption(RefusedRequestResult)(rawRequest);
        const reason = Option.match(maybeRefused, {
          onNone: () => `unexpected reply ${JSON.stringify(rawRequest)}`,
          onSome: (refused) => refused.reason,
        });
        return Result.fail(
          `Sign-in initiation probe cannot prepare request for ${selection.label} (method: ${methodLabel}): connector.request failed: ${reason}`,
        );
      }
      targets.push({
        system: input.descriptor.system,
        name: input.descriptor.name,
        maybeMethodId: method.maybeMethodId,
        label: selection.label,
        requested: selection.requested,
        inputs,
        request: maybeReady.value.request,
        verification: method.verification,
        begin: method.begin,
      });
    }
  }

  return Result.succeed({ targets, skippedMethods });
}

/**
 * Computes a deterministic SHA-256 digest covering every target's `{ system, method, verification, inputs, requested,
 * request (scopes & parameters) }`, hashes of the built component JS files (capturing clientId/authUrl/body changes),
 * and hashes of any non-secret declared connector env vars.
 */
export function computeSignInProbeDigest(input: {
  readonly targets: ReadonlyArray<SignInProbeTarget>;
  readonly builtFileDigests: ReadonlyArray<{ readonly path: string; readonly sha256: string }>;
  readonly declaredEnvNames: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}): string {
  const hash = createHash("sha256");
  const envDigests = [...input.declaredEnvNames]
    .filter((name) => !SECRET_ENV_NAME.test(name))
    .sort()
    .map((name) => {
      const maybeValue = Record.get(input.env, name);
      const valueHash = Option.match(maybeValue, {
        onNone: () => "unset",
        onSome: (value) => createHash("sha256").update(value).digest("hex"),
      });
      return { name, valueHash };
    });

  const payload = {
    version: PROBE_DIGEST_VERSION,
    targets: input.targets.map((target) => ({
      system: target.system,
      method: Option.getOrElse(target.maybeMethodId, () => "default"),
      label: target.label,
      requested: target.requested,
      inputs: target.inputs,
      request: target.request,
      verification: target.verification,
    })),
    builtFiles: [...input.builtFileDigests].sort((a, b) => a.path.localeCompare(b.path)),
    envDigests,
  };
  hash.update(JSON.stringify(payload));
  return hash.digest("hex");
}

/** Returns whether a cached probe record matches the current digest and is within its TTL. */
export function isFreshProbeCache(input: {
  readonly cache: SignInProbeCache;
  readonly digest: string;
  readonly nowMs: number;
  readonly ttlMs: number;
}): boolean {
  return input.cache.digest === input.digest && input.nowMs >= input.cache.verifiedAt && input.nowMs - input.cache.verifiedAt < input.ttlMs;
}

const isDeviceSignInStart = (value: unknown): value is DeviceSignInStart =>
  Predicate.isObject(value) &&
  Predicate.hasProperty(value, "status") &&
  (value.status === "granted" || value.status === "refused" || value.status === "failed");

function runBeginWithTimeout(target: SignInProbeTarget, timeoutMs: number): Effect.Effect<DeviceSignInStart, string> {
  return Effect.tryPromise({
    try: () =>
      new Promise<DeviceSignInStart>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          rejectPromise(new Error(`timed out after ${timeoutMs}ms waiting for sign-in initiation response`));
        }, timeoutMs);
        target
          .begin({
            owner: PROBE_OWNER,
            organization: PROBE_ORGANIZATION,
            inputs: target.inputs,
            requested: target.requested,
          })
          .then(
            (result) => {
              clearTimeout(timer);
              resolvePromise(result);
            },
            (error: unknown) => {
              clearTimeout(timer);
              rejectPromise(error);
            },
          );
      }),
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  });
}

function probeSingleTarget(target: SignInProbeTarget, timeoutMs: number): Effect.Effect<SignInProbeSuccess, SignInProbeFailure> {
  return Effect.gen(function* () {
    const startedAt = Date.now();
    const failWith = (reason: string): SignInProbeFailure => ({
      label: target.label,
      maybeMethodId: target.maybeMethodId,
      scopes: target.request.scopes,
      reason,
      durationMs: Date.now() - startedAt,
    });

    const begunResult = yield* Effect.result(runBeginWithTimeout(target, timeoutMs));
    if (Result.isFailure(begunResult)) {
      return yield* Effect.fail(failWith(`begin threw: ${begunResult.failure}`));
    }
    const begun = begunResult.success;
    if (!isDeviceSignInStart(begun)) {
      return yield* Effect.fail(failWith(`begin returned an unexpected shape: ${JSON.stringify(begun)}`));
    }
    if (begun.status === "refused") {
      return yield* Effect.fail(failWith(`refused: ${begun.reason}`));
    }
    if (begun.status === "failed") {
      return yield* Effect.fail(
        failWith('begin returned { status: "failed" } (provider rejected the sign-in initiation request or returned an invalid response)'),
      );
    }

    const validation = validateDeviceCodeGrant(begun.grant, target.verification);
    if (!validation.valid) {
      return yield* Effect.fail(failWith(`invalid grant: ${validation.reason}`));
    }

    return {
      label: target.label,
      maybeMethodId: target.maybeMethodId,
      verificationUrl: validation.verificationUrl,
      durationMs: Date.now() - startedAt,
    };
  });
}

/**
 * Runs every sign-in initiation probe target concurrently with bounded concurrency and per-probe timeout.
 * Collects all successes and failures so every broken `{ provider, resourceType }` or scope is reported in one run.
 */
export function executeSignInProbeTargets(input: {
  readonly targets: ReadonlyArray<SignInProbeTarget>;
  readonly maybeConcurrency: Option.Option<number>;
  readonly maybeTimeoutMs: Option.Option<number>;
}): Effect.Effect<SignInProbeExecutionReport> {
  return Effect.gen(function* () {
    const startedAt = Date.now();
    const concurrency = Option.getOrElse(input.maybeConcurrency, () => DEFAULT_SIGN_IN_PROBE_CONCURRENCY);
    const timeoutMs = Option.getOrElse(input.maybeTimeoutMs, () => DEFAULT_SIGN_IN_PROBE_TIMEOUT_MS);

    const outcomes = yield* Effect.forEach(input.targets, (target) => Effect.result(probeSingleTarget(target, timeoutMs)), {
      concurrency,
    });

    const passed: Array<SignInProbeSuccess> = [];
    const failed: Array<SignInProbeFailure> = [];
    for (const outcome of outcomes) {
      if (Result.isSuccess(outcome)) {
        passed.push(outcome.success);
      } else {
        failed.push(outcome.failure);
      }
    }

    return {
      passed,
      failed,
      totalDurationMs: Date.now() - startedAt,
    };
  });
}

/** Formats all probe failures into a crystal-clear, actionable diagnostic naming every failing `{ provider, resourceType }`. */
export function formatSignInProbeFailures(input: {
  readonly system: string;
  readonly failed: ReadonlyArray<SignInProbeFailure>;
  readonly totalTargets: number;
}): string {
  const lines = input.failed.map((failure) => {
    const methodPart = Option.match(failure.maybeMethodId, {
      onNone: () => "",
      onSome: (method) => ` [method: ${method}]`,
    });
    const scopesPart = failure.scopes.length > 0 ? ` (scopes: ${JSON.stringify(failure.scopes)})` : "";
    return `  - ${failure.label}${methodPart}${scopesPart}: ${failure.reason}`;
  });
  return [
    `Sign-in initiation probe failed for ${input.system} (${input.failed.length}/${input.totalTargets} target(s) failed):`,
    ...lines,
    `If running in a strictly offline environment, set ${SKIP_SIGN_IN_PROBE_ENV}=1 to opt out.`,
  ].join("\n");
}
