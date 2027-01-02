import { Array as Arr, Option, Predicate, Result, Schema, type Effect } from "effect";
import { carries, inDeclaredWords, inItsWords, isRefused, runLocalSystem, type Refused } from "../answers";
import { GATEWAY_STRICT_PARSE_OPTIONS, GatewayResourceEventSchema } from "../gateway/protocol";
import { readBoundedRequestBody } from "../gateway/rpc-handler";
import type { SystemCredential, SystemError, SystemWebhookResult } from "../system";
import { WEBHOOK_CONNECTOR_SLUG_PATTERN } from "../webhook-ingress";
import type { WorkerConnectorReadinessConfig } from "./entrypoint";
import {
  decodeWorkerReadinessResponse,
  encodeWorkerReadinessResponse,
  isValidAllowedHost,
  isValidWorkerReadinessPath,
  WORKER_CONNECTOR_READINESS_PATH,
  type WorkerReadinessResponse,
} from "./manifest";

/**
 * Cloudflare Dynamic Workers (`env.LOADER`) zero-binding sandbox connector contract.
 *
 * Pre-bundled connector ESM (`dist/worker.mjs`) executes ONLY at invocation time inside an isolated V8 Dynamic Worker
 * with `env: {}` (ZERO D1, KV, R2, Durable Object, secret-store, or timer bindings) supervised by the trusted Connector
 * Gateway Worker:
 * - `POST /invoke`: receives ONLY `{ credential, operation, args }`
 * - `POST /refresh`: receives ONLY `{ credential }` (invoked by Gateway inside `RefreshLockDO`)
 * - `POST /events/receive`: receives ONLY `{ rawBody, headers, webhookSecret }` (invoked offline with `subRequests: 0`, `globalOutbound: null`)
 * - `POST /continuation`: receives ONLY `{ continuationToken?, input }` (stateless setup / sign-in flows)
 *
 * Enforces zero-binding `env: {}` on every call, recursive secret scrubbing + raw-bytes rejection on every response and
 * error, and strict secret-free refusal/error serialization.
 */

type OptionalKeys<Fields extends object> = Schema.Struct<{
  readonly [Key in keyof Fields]: Schema.optionalKey<Schema.declare<Fields[Key]>>;
}>["Type"];

/** Internal sandbox pathname for resource/action invocations (`{ credential, operation, args }`). */
export const SANDBOX_INVOKE_PATH = "/invoke";

/** Internal sandbox pathname for pure credential refreshes (`{ credential }`). */
export const SANDBOX_REFRESH_PATH = "/refresh";

/** Internal sandbox pathname for pure offline webhook verification & event normalization (`{ rawBody, headers, webhookSecret }`). */
export const SANDBOX_EVENTS_RECEIVE_PATH = "/events/receive";

/** Internal sandbox pathname for stateless setup / sign-in continuation steps (`{ continuationToken?, input }`). */
export const SANDBOX_CONTINUATION_PATH = "/continuation";

/** Default maximum JSON body size (256 KiB) accepted for `/invoke`, `/refresh`, and `/continuation`. */
export const SANDBOX_DEFAULT_MAX_BODY_BYTES = 262_144;

/** Default maximum JSON body size (1 MiB) accepted for `/events/receive`. */
export const SANDBOX_DEFAULT_MAX_WEBHOOK_BODY_BYTES = 1_048_576;

/** Declarative isolate network policy for pure offline `events.receive` execution (`subRequests: 0`, outbound disabled). */
export const SANDBOX_EVENTS_RECEIVE_POLICY = {
  subRequests: 0,
  allowOutbound: false,
} as const;

const SANDBOX_RESERVED_PATHS: ReadonlySet<string> = new Set([
  SANDBOX_INVOKE_PATH,
  SANDBOX_REFRESH_PATH,
  SANDBOX_EVENTS_RECEIVE_PATH,
  SANDBOX_CONTINUATION_PATH,
]);

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const encodeNullableUnknown: (maybeValue: Option.Option<unknown>) => unknown = Schema.encodeSync(Schema.OptionFromNullOr(Schema.Unknown));

const NonBlankStringSchema = Schema.String.check(Schema.makeFilter((value) => (value.trim().length > 0 ? true : "must be a non-empty string")));
const FiniteNumberSchema = Schema.Number.check(Schema.makeFilter((value) => (Number.isFinite(value) ? true : "must be a finite number")));

/** Strict zero-binding Worker `env` type (`env: {}`). */
export type SandboxEmptyEnv = Readonly<Record<string, never>>;

/** Whether `env` is a plain object carrying zero own keys or symbol bindings (`env: {}`). */
export const isZeroBindingEnv = (env: unknown): env is SandboxEmptyEnv => {
  if (!Predicate.isObject(env) || Array.isArray(env)) return false;
  const prototype: unknown = Object.getPrototypeOf(env);
  if (prototype !== Object.prototype && !Predicate.isNull(prototype)) return false;
  return Reflect.ownKeys(env).length === 0;
};

/** Validates that a Dynamic Worker isolate received strictly zero runtime bindings (`env: {}`). */
export const assertZeroBindingEnv = (env: unknown): Result.Result<SandboxEmptyEnv, string> =>
  isZeroBindingEnv(env) ? Result.succeed(env) : Result.fail("Sandbox connector requires zero runtime bindings (env: {})");

/** Whether `value` recursively contains any non-empty secret string or raw binary buffer (`ArrayBuffer` / typed array). */
export const containsSandboxSecret = (value: unknown, secrets: ReadonlyArray<string>): boolean => carries(value, secrets);

/** Unsealed single-connection credential payload passed by the trusted Gateway into a zero-binding sandbox isolate. */
export const SandboxCredentialInputSchema = Schema.Union([NonBlankStringSchema, Schema.Record(Schema.String, Schema.Unknown)]);
export type SandboxCredentialInput = typeof SandboxCredentialInputSchema.Type;

/** Structured error codes returned by the sandbox fetch handler for protocol, binding, or validation failures. */
export const SandboxErrorCodeSchema = Schema.Literals([
  "bindings_forbidden",
  "invalid_url",
  "not_found",
  "method_not_allowed",
  "unsupported_media_type",
  "invalid_content_length",
  "payload_too_large",
  "invalid_json",
  "invalid_request",
  "internal_error",
]);
export type SandboxErrorCode = typeof SandboxErrorCodeSchema.Type;

/** Wire representation of a refreshed or newly issued credential returned by pure `refresh` or completed `continuation`. */
export const SandboxRefreshedCredentialSchema = Schema.Struct({
  blob: NonBlankStringSchema,
  maybeExpiresAt: Schema.OptionFromOptionalKey(FiniteNumberSchema),
  refreshable: Schema.Boolean,
}).pipe(Schema.encodeKeys({ maybeExpiresAt: "expiresAt" }));
export type SandboxRefreshedCredential = typeof SandboxRefreshedCredentialSchema.Type;

/** Strict wire request for `POST /invoke` receiving ONLY `{ credential, operation, args }`. */
export const SandboxInvokeRequestSchema = Schema.Struct({
  credential: SandboxCredentialInputSchema,
  operation: NonBlankStringSchema,
  args: Schema.Record(Schema.String, Schema.Unknown),
});
export type SandboxInvokeRequest = typeof SandboxInvokeRequestSchema.Type;

/** Structured wire response from `POST /invoke`. */
export const SandboxInvokeResponseSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ok"),
    result: Schema.Unknown,
  }),
  Schema.Struct({
    status: Schema.Literal("refused"),
    reason: NonBlankStringSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("sign_in_expired"),
    reason: NonBlankStringSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("error"),
    code: SandboxErrorCodeSchema,
    message: NonBlankStringSchema,
    retryable: Schema.Boolean,
  }),
]);
export type SandboxInvokeResponse = typeof SandboxInvokeResponseSchema.Type;

/** Strict wire request for `POST /refresh` receiving ONLY `{ credential }`. */
export const SandboxRefreshRequestSchema = Schema.Struct({
  credential: SandboxCredentialInputSchema,
});
export type SandboxRefreshRequest = typeof SandboxRefreshRequestSchema.Type;

/** Structured wire response from `POST /refresh`. */
export const SandboxRefreshResponseSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("refreshed"),
    credential: SandboxRefreshedCredentialSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("refused"),
    reason: NonBlankStringSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("sign_in_expired"),
    reason: NonBlankStringSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("error"),
    code: SandboxErrorCodeSchema,
    message: NonBlankStringSchema,
    retryable: Schema.Boolean,
  }),
]);
export type SandboxRefreshResponse = typeof SandboxRefreshResponseSchema.Type;

/** Strict wire request for pure offline `POST /events/receive` receiving ONLY `{ rawBody, headers, webhookSecret }`. */
export const SandboxEventsReceiveRequestSchema = Schema.Struct({
  rawBody: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  webhookSecret: NonBlankStringSchema,
});
export type SandboxEventsReceiveRequest = typeof SandboxEventsReceiveRequestSchema.Type;

/** Structured wire response from pure offline `POST /events/receive`. */
export const SandboxEventsReceiveResponseSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("received"),
    events: Schema.Array(GatewayResourceEventSchema),
  }),
  Schema.Struct({
    status: Schema.Literal("ignored"),
    reason: NonBlankStringSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("refused"),
    reason: NonBlankStringSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("error"),
    code: SandboxErrorCodeSchema,
    message: NonBlankStringSchema,
    retryable: Schema.Boolean,
  }),
]);
export type SandboxEventsReceiveResponse = typeof SandboxEventsReceiveResponseSchema.Type;

/** Strict wire request for stateless `POST /continuation` receiving ONLY `{ continuationToken?, input }`. */
export const SandboxContinuationRequestSchema = Schema.Struct({
  maybeContinuationToken: Schema.OptionFromOptionalKey(NonBlankStringSchema),
  input: Schema.Record(Schema.String, Schema.Unknown),
}).pipe(Schema.encodeKeys({ maybeContinuationToken: "continuationToken" }));
export type SandboxContinuationRequest = typeof SandboxContinuationRequestSchema.Type;

/** Structured wire response from stateless `POST /continuation`. */
export const SandboxContinuationResponseSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("continue"),
    continuationToken: NonBlankStringSchema,
    output: Schema.Unknown,
  }),
  Schema.Struct({
    status: Schema.Literal("completed"),
    output: Schema.Unknown,
    maybeCredential: Schema.OptionFromOptionalKey(SandboxRefreshedCredentialSchema),
  }).pipe(Schema.encodeKeys({ maybeCredential: "credential" })),
  Schema.Struct({
    status: Schema.Literal("refused"),
    reason: NonBlankStringSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("sign_in_expired"),
    reason: NonBlankStringSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("error"),
    code: SandboxErrorCodeSchema,
    message: NonBlankStringSchema,
    retryable: Schema.Boolean,
  }),
]);
export type SandboxContinuationResponse = typeof SandboxContinuationResponseSchema.Type;

export const decodeSandboxInvokeRequest = Schema.decodeUnknownSync(SandboxInvokeRequestSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeSandboxInvokeRequest = Schema.encodeSync(SandboxInvokeRequestSchema);
export const decodeSandboxInvokeResponse = Schema.decodeUnknownSync(SandboxInvokeResponseSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeSandboxInvokeResponse = Schema.encodeSync(SandboxInvokeResponseSchema);

export const decodeSandboxRefreshRequest = Schema.decodeUnknownSync(SandboxRefreshRequestSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeSandboxRefreshRequest = Schema.encodeSync(SandboxRefreshRequestSchema);
export const decodeSandboxRefreshResponse = Schema.decodeUnknownSync(SandboxRefreshResponseSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeSandboxRefreshResponse = Schema.encodeSync(SandboxRefreshResponseSchema);

export const decodeSandboxEventsReceiveRequest = Schema.decodeUnknownSync(SandboxEventsReceiveRequestSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeSandboxEventsReceiveRequest = Schema.encodeSync(SandboxEventsReceiveRequestSchema);
export const decodeSandboxEventsReceiveResponse = Schema.decodeUnknownSync(SandboxEventsReceiveResponseSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeSandboxEventsReceiveResponse = Schema.encodeSync(SandboxEventsReceiveResponseSchema);

export const decodeSandboxContinuationRequest = Schema.decodeUnknownSync(SandboxContinuationRequestSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeSandboxContinuationRequest = Schema.encodeSync(SandboxContinuationRequestSchema);
export const decodeSandboxContinuationResponse = Schema.decodeUnknownSync(SandboxContinuationResponseSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeSandboxContinuationResponse = Schema.encodeSync(SandboxContinuationResponseSchema);

/** Input passed to a sandbox connector's `invoke` handler (zero bindings). */
export interface SandboxInvokeInput<Token> {
  readonly token: Token;
  readonly operation: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/** Input passed to a sandbox connector's pure `refresh` handler (invoked by Gateway inside `RefreshLockDO`). */
export interface SandboxRefreshInput<Token> {
  readonly token: Token;
  readonly credential: SandboxCredentialInput;
}

/** Input passed to a sandbox connector's pure offline `receiveEvents` handler (`subRequests: 0`, `globalOutbound: null`). */
export interface SandboxEventsReceiveInput {
  readonly rawBody: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly webhookSecret: string;
}

/** Input passed to a sandbox connector's stateless `continueFlow` handler. */
export interface SandboxContinuationInput {
  readonly maybeContinuationToken: Option.Option<string>;
  readonly input: Readonly<Record<string, unknown>>;
}

/** Result returned by a sandbox connector's stateless `continueFlow` handler. */
export type SandboxContinuationHandlerResult =
  | { readonly status: "continue"; readonly continuationToken: string; readonly output: unknown }
  | { readonly status: "completed"; readonly output: unknown; readonly maybeCredential: Option.Option<SystemCredential> }
  | Refused;

interface SandboxConnectorDefinitionOptional<Token> {
  /** Pure refresh handler invoked by the Gateway inside `RefreshLockDO` with `{ credential }`. */
  readonly refresh: (input: SandboxRefreshInput<Token>) => Effect.Effect<SystemCredential, SystemError>;
  /** Pure offline webhook receiver invoked with `{ rawBody, headers, webhookSecret }` (`subRequests: 0`, `globalOutbound: null`). */
  readonly receiveEvents: (input: SandboxEventsReceiveInput) => Effect.Effect<SystemWebhookResult, SystemError>;
  /** Stateless setup / sign-in handler invoked with `{ continuationToken?, input }`. */
  readonly continueFlow: (input: SandboxContinuationInput) => Effect.Effect<SandboxContinuationHandlerResult, SystemError>;
  /** Static secret-free refusal messages keyed by `SystemFailure.maybeCode` for `refresh` and `continueFlow`. */
  readonly refusals: Readonly<Record<string, string>>;
  /** Strict lowercase upstream egress hostnames allowed by this connector. */
  readonly allowedHosts: ReadonlyArray<string>;
  /** Whether this connector allows a per-connection validated dynamic host (e.g. Jira/Convex). Defaults to `false`. */
  readonly allowsDynamicHost: boolean;
  /** Optional secret-free readiness/version probe served alongside sandbox routes. */
  readonly readiness: WorkerConnectorReadinessConfig;
}

/** Zero-binding Cloudflare Dynamic Worker sandbox connector definition. */
export interface SandboxConnectorDefinition<Token> extends OptionalKeys<SandboxConnectorDefinitionOptional<Token>> {
  /** Lowercase connector slug (e.g. `"github"`). */
  readonly connector: string;
  /** Parses the single unsealed credential into the connector's typed `Token`. */
  readonly tokenOf: (credential: SandboxCredentialInput) => Token;
  /** Extracts every secret string carried by `token` for recursive response and error scrubbing. */
  readonly secretsOf: (token: Token) => ReadonlyArray<string>;
  /** Pure resource/action invocation handler receiving ONLY `{ token, operation, args }`. */
  readonly invoke: (input: SandboxInvokeInput<Token>) => Effect.Effect<unknown, SystemError>;
}

interface SandboxFetchHandlerOptionsOptional {
  /** Maximum JSON body size in bytes for `/invoke`, `/refresh`, and `/continuation`. Defaults to `262_144`. */
  readonly maxBodyBytes: number;
  /** Maximum JSON body size in bytes for `/events/receive`. Defaults to `1_048_576`. */
  readonly maxWebhookBodyBytes: number;
  /** Optional readiness/version probe configuration overriding `definition.readiness`. */
  readonly readiness: WorkerConnectorReadinessConfig;
}

/** Optional configuration for {@link createSandboxFetchHandler}. */
export interface SandboxFetchHandlerOptions extends OptionalKeys<SandboxFetchHandlerOptionsOptional> {}

/** Dynamic Worker HTTP fetch handler signature enforcing `env: {}`. */
export type SandboxFetchHandler = (request: Request, env: Readonly<Record<string, unknown>>) => Promise<Response>;

/** Validated zero-binding sandbox connector handle returned by {@link defineSandboxConnector}. */
export interface DefinedSandboxConnector<Token> {
  readonly definition: SandboxConnectorDefinition<Token>;
  readonly connector: string;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly allowsDynamicHost: boolean;
  readonly invoke: (request: SandboxInvokeRequest, env: Readonly<Record<string, unknown>>) => Promise<SandboxInvokeResponse>;
  readonly refresh: (request: SandboxRefreshRequest, env: Readonly<Record<string, unknown>>) => Promise<SandboxRefreshResponse>;
  readonly receiveEvents: (request: SandboxEventsReceiveRequest, env: Readonly<Record<string, unknown>>) => Promise<SandboxEventsReceiveResponse>;
  readonly continueFlow: (request: SandboxContinuationRequest, env: Readonly<Record<string, unknown>>) => Promise<SandboxContinuationResponse>;
  readonly createFetchHandler: (maybeOptions: Option.Option<SandboxFetchHandlerOptions>) => SandboxFetchHandler;
  readonly fetch: SandboxFetchHandler;
}

const isSafeSerializedValue = (value: unknown, secrets: ReadonlyArray<string>): boolean => {
  if (containsSandboxSecret(value, secrets)) return false;
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") return false;
    return !containsSandboxSecret(serialized, secrets);
  } catch {
    return false;
  }
};

const isSafeReason = (reason: string, secrets: ReadonlyArray<string>): boolean => reason.trim().length > 0 && !containsSandboxSecret(reason, secrets);

const collectSecrets = (rawCredential: SandboxCredentialInput, tokenSecrets: ReadonlyArray<string>): ReadonlyArray<string> => {
  const unique = new Set<string>();
  if (typeof rawCredential === "string" && rawCredential.length > 0) {
    unique.add(rawCredential);
  }
  for (const secret of tokenSecrets) {
    if (secret.length > 0) {
      unique.add(secret);
    }
  }
  return [...unique];
};

const isValidSystemCredential = (value: unknown): value is SystemCredential => {
  if (!Predicate.isObject(value)) return false;
  if (!Predicate.hasProperty(value, "blob") || typeof value.blob !== "string" || value.blob.trim().length === 0) return false;
  if (!Predicate.hasProperty(value, "refreshable") || typeof value.refreshable !== "boolean") return false;
  if (!Predicate.hasProperty(value, "maybeExpiresAt") || !Option.isOption(value.maybeExpiresAt)) return false;
  const maybeExpiresAt: Option.Option<unknown> = value.maybeExpiresAt;
  return Option.match(maybeExpiresAt, {
    onNone: () => true,
    onSome: (expiresAt) => typeof expiresAt === "number" && Number.isFinite(expiresAt),
  });
};

const isValidEventsResult = Schema.is(
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("received"), events: Schema.Array(GatewayResourceEventSchema) }),
    Schema.Struct({ status: Schema.Literal("ignored"), reason: NonBlankStringSchema }),
    Schema.Struct({ status: Schema.Literal("refused"), reason: NonBlankStringSchema }),
  ]),
);

interface OpenedSandboxToken<Token> {
  readonly ok: true;
  readonly token: Token;
  readonly secrets: ReadonlyArray<string>;
}

interface FailedSandboxToken {
  readonly ok: false;
}

const openSandboxToken = <Token>(
  definition: SandboxConnectorDefinition<Token>,
  credential: SandboxCredentialInput,
): OpenedSandboxToken<Token> | FailedSandboxToken => {
  try {
    const token = definition.tokenOf(credential);
    const tokenSecrets = definition.secretsOf(token);
    if (!Array.isArray(tokenSecrets) || !tokenSecrets.every(Predicate.isString)) {
      return { ok: false };
    }
    return { ok: true, token, secrets: collectSecrets(credential, tokenSecrets) };
  } catch {
    return { ok: false };
  }
};

interface SandboxBindingsForbiddenError {
  readonly status: "error";
  readonly code: "bindings_forbidden";
  readonly message: string;
  readonly retryable: false;
}

const bindingsForbiddenError = (message: string): SandboxBindingsForbiddenError => ({
  status: "error",
  code: "bindings_forbidden",
  message,
  retryable: false,
});

interface ResolvedSandboxReadiness {
  readonly path: string;
  readonly payload: WorkerReadinessResponse;
}

const resolveSandboxReadiness = (
  connectorSlug: string,
  maybeReadiness: Option.Option<WorkerConnectorReadinessConfig>,
): Option.Option<ResolvedSandboxReadiness> =>
  Option.map(maybeReadiness, (config) => {
    const path = Option.getOrElse(Option.fromUndefinedOr(config.path), () => WORKER_CONNECTOR_READINESS_PATH);
    if (!isValidWorkerReadinessPath(path) || SANDBOX_RESERVED_PATHS.has(path)) {
      throw new Error(`invalid sandbox readiness path ${JSON.stringify(path)}`);
    }
    if (config.connector !== connectorSlug) {
      throw new Error(`sandbox readiness connector ${JSON.stringify(config.connector)} must match connector ${JSON.stringify(connectorSlug)}`);
    }
    const payload = encodeWorkerReadinessResponse(decodeWorkerReadinessResponse({ ok: true, version: config.version, connector: config.connector }));
    return { path, payload };
  });

const validateSandboxDefinition = <Token>(
  definition: SandboxConnectorDefinition<Token>,
): { readonly allowedHosts: ReadonlyArray<string>; readonly allowsDynamicHost: boolean } => {
  if (!WEBHOOK_CONNECTOR_SLUG_PATTERN.test(definition.connector)) {
    throw new Error(`sandbox connector slug ${JSON.stringify(definition.connector)} must match ${WEBHOOK_CONNECTOR_SLUG_PATTERN.source}`);
  }
  const allowedHosts = Option.getOrElse(Option.fromUndefinedOr(definition.allowedHosts), () => []);
  const seen = new Set<string>();
  for (const host of allowedHosts) {
    if (!isValidAllowedHost(host)) {
      throw new Error(`invalid sandbox allowedHost ${JSON.stringify(host)}`);
    }
    if (seen.has(host)) {
      throw new Error(`duplicate sandbox allowedHost ${JSON.stringify(host)}`);
    }
    seen.add(host);
  }
  const allowsDynamicHost = Option.getOrElse(Option.fromUndefinedOr(definition.allowsDynamicHost), () => false);
  resolveSandboxReadiness(definition.connector, Option.fromUndefinedOr(definition.readiness));
  return { allowedHosts: [...allowedHosts], allowsDynamicHost };
};

const parseUrlPathname = (url: string): Option.Option<string> => {
  try {
    return Option.some(new URL(url).pathname);
  } catch {
    return Option.none();
  }
};

const isJsonContentType = (headers: Headers): boolean => {
  const maybeContentType = Option.fromNullOr(headers.get("content-type"));
  if (Option.isNone(maybeContentType)) return false;
  const rawMediaType = Option.getOrElse(Arr.head(maybeContentType.value.split(";")), () => "");
  return rawMediaType.trim().toLowerCase() === "application/json";
};

const parseJsonUnknown = (text: string): unknown => JSON.parse(text);

type ParsedJsonBody = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

const parseUtf8JsonBody = (bytes: Uint8Array): ParsedJsonBody => {
  try {
    return { ok: true, value: parseJsonUnknown(utf8Decoder.decode(bytes)) };
  } catch {
    return { ok: false };
  }
};

const jsonResponse = (status: number, body: unknown, extraHeaders: Readonly<Record<string, string>> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });

const errorResponse = (
  status: number,
  code: SandboxErrorCode,
  message: string,
  retryable: boolean,
  extraHeaders: Readonly<Record<string, string>> = {},
): Response => jsonResponse(status, { status: "error", code, message, retryable }, extraHeaders);

const tryDecode = <A>(decode: (value: unknown) => A, raw: unknown): Option.Option<A> => {
  try {
    return Option.some(decode(raw));
  } catch {
    return Option.none();
  }
};

const isDefinedSandboxConnector = <Token>(
  value: DefinedSandboxConnector<Token> | SandboxConnectorDefinition<Token>,
): value is DefinedSandboxConnector<Token> => "createFetchHandler" in value;

/**
 * Defines a zero-binding Cloudflare Dynamic Worker (`env.LOADER`) sandbox connector.
 *
 * Enforces `env: {}` (zero bindings) on every call, routes resource invocations (`invoke`), pure credential refreshes
 * (`refresh`), pure offline webhook normalization (`receiveEvents`), and stateless setup/sign-in steps (`continueFlow`),
 * and scrubs every response and error against credential/webhook/continuation secrets.
 */
export function defineSandboxConnector<Token>(definition: SandboxConnectorDefinition<Token>): DefinedSandboxConnector<Token> {
  const { allowedHosts, allowsDynamicHost } = validateSandboxDefinition(definition);
  const refusals = Option.getOrElse(Option.fromUndefinedOr(definition.refusals), (): Readonly<Record<string, string>> => ({}));

  const runInvoke = async (request: SandboxInvokeRequest, env: Readonly<Record<string, unknown>>): Promise<SandboxInvokeResponse> => {
    const envCheck = assertZeroBindingEnv(env);
    if (Result.isFailure(envCheck)) return bindingsForbiddenError(envCheck.failure);

    const opened = openSandboxToken(definition, request.credential);
    if (!opened.ok) {
      return { status: "refused", reason: "credential could not be opened" };
    }
    const { token, secrets } = opened;
    const doing = `invoking ${request.operation}`;
    const ran = await runLocalSystem(doing, inItsWords(doing, secrets), () => definition.invoke({ token, operation: request.operation, args: request.args }));
    if (!ran.ok) {
      if (ran.signInExpired) {
        return { status: "sign_in_expired", reason: ran.refusal.reason };
      }
      const safeReason = isSafeReason(ran.refusal.reason, secrets) ? ran.refusal.reason : `${doing} failed`;
      return { status: "refused", reason: safeReason };
    }
    if (isRefused(ran.value)) {
      const safeReason = isSafeReason(ran.value.reason, secrets) ? ran.value.reason : `${doing} gave an answer that can't be returned`;
      return { status: "refused", reason: safeReason };
    }
    const wireResult = encodeNullableUnknown(Option.fromUndefinedOr(ran.value));
    if (!isSafeSerializedValue(wireResult, secrets)) {
      return { status: "refused", reason: `${doing} gave an answer that can't be returned` };
    }
    return { status: "ok", result: wireResult };
  };

  const runRefresh = async (request: SandboxRefreshRequest, env: Readonly<Record<string, unknown>>): Promise<SandboxRefreshResponse> => {
    const envCheck = assertZeroBindingEnv(env);
    if (Result.isFailure(envCheck)) return bindingsForbiddenError(envCheck.failure);

    const maybeRefreshHandler = Option.fromUndefinedOr(definition.refresh);
    if (Option.isNone(maybeRefreshHandler)) {
      return { status: "refused", reason: `${definition.connector} does not support credential refresh` };
    }
    const opened = openSandboxToken(definition, request.credential);
    if (!opened.ok) {
      return { status: "refused", reason: "credential could not be opened" };
    }
    const { token, secrets } = opened;
    const doing = "refreshing the credential";
    const ran = await runLocalSystem(doing, inDeclaredWords(doing, refusals), () => maybeRefreshHandler.value({ token, credential: request.credential }));
    if (!ran.ok) {
      if (ran.signInExpired) {
        return { status: "sign_in_expired", reason: ran.refusal.reason };
      }
      const safeReason = isSafeReason(ran.refusal.reason, secrets) ? ran.refusal.reason : `${doing} failed`;
      return { status: "refused", reason: safeReason };
    }
    if (!isValidSystemCredential(ran.value)) {
      return { status: "refused", reason: `${doing} gave an answer that can't be returned` };
    }
    return {
      status: "refreshed",
      credential: {
        blob: ran.value.blob,
        maybeExpiresAt: ran.value.maybeExpiresAt,
        refreshable: ran.value.refreshable,
      },
    };
  };

  const runReceiveEvents = async (request: SandboxEventsReceiveRequest, env: Readonly<Record<string, unknown>>): Promise<SandboxEventsReceiveResponse> => {
    const envCheck = assertZeroBindingEnv(env);
    if (Result.isFailure(envCheck)) return bindingsForbiddenError(envCheck.failure);

    const maybeReceiveHandler = Option.fromUndefinedOr(definition.receiveEvents);
    if (Option.isNone(maybeReceiveHandler)) {
      return { status: "refused", reason: `${definition.connector} does not support webhook events` };
    }
    const secrets: ReadonlyArray<string> = [request.webhookSecret];
    const doing = "receiving webhook events";
    const ran = await runLocalSystem(doing, inItsWords(doing, secrets), () =>
      maybeReceiveHandler.value({
        rawBody: request.rawBody,
        headers: request.headers,
        webhookSecret: request.webhookSecret,
      }),
    );
    if (!ran.ok) {
      const safeReason = isSafeReason(ran.refusal.reason, secrets) ? ran.refusal.reason : `${doing} failed`;
      return { status: "refused", reason: safeReason };
    }
    if (!isValidEventsResult(ran.value) || !isSafeSerializedValue(ran.value, secrets)) {
      return { status: "refused", reason: `${doing} gave an answer that can't be returned` };
    }
    return ran.value;
  };

  const runContinueFlow = async (request: SandboxContinuationRequest, env: Readonly<Record<string, unknown>>): Promise<SandboxContinuationResponse> => {
    const envCheck = assertZeroBindingEnv(env);
    if (Result.isFailure(envCheck)) return bindingsForbiddenError(envCheck.failure);

    const maybeContinueHandler = Option.fromUndefinedOr(definition.continueFlow);
    if (Option.isNone(maybeContinueHandler)) {
      return { status: "refused", reason: `${definition.connector} does not support stateless continuation flows` };
    }
    const incomingSecrets: ReadonlyArray<string> = Option.match(request.maybeContinuationToken, {
      onNone: () => [],
      onSome: (token) => [token],
    });
    const doing = "continuing sign-in";
    const ran = await runLocalSystem(doing, inDeclaredWords(doing, refusals), () =>
      maybeContinueHandler.value({
        maybeContinuationToken: request.maybeContinuationToken,
        input: request.input,
      }),
    );
    if (!ran.ok) {
      if (ran.signInExpired) {
        return { status: "sign_in_expired", reason: ran.refusal.reason };
      }
      const safeReason = isSafeReason(ran.refusal.reason, incomingSecrets) ? ran.refusal.reason : `${doing} failed`;
      return { status: "refused", reason: safeReason };
    }
    const answer = ran.value;
    if (isRefused(answer)) {
      const safeReason = isSafeReason(answer.reason, incomingSecrets) ? answer.reason : `${doing} gave an answer that can't be returned`;
      return { status: "refused", reason: safeReason };
    }
    if (answer.status === "continue") {
      if (answer.continuationToken.trim().length === 0) {
        return { status: "refused", reason: `${doing} gave an answer that can't be returned` };
      }
      const outputSecrets: ReadonlyArray<string> = [...incomingSecrets, answer.continuationToken];
      const wireOutput = encodeNullableUnknown(Option.fromUndefinedOr(answer.output));
      if (!isSafeSerializedValue(wireOutput, outputSecrets)) {
        return { status: "refused", reason: `${doing} gave an answer that can't be returned` };
      }
      return {
        status: "continue",
        continuationToken: answer.continuationToken,
        output: wireOutput,
      };
    }
    if (answer.status === "completed") {
      const maybeCredential = answer.maybeCredential;
      const credentialSecrets: Array<string> = [...incomingSecrets];
      if (Option.isSome(maybeCredential)) {
        if (!isValidSystemCredential(maybeCredential.value)) {
          return { status: "refused", reason: `${doing} gave an answer that can't be returned` };
        }
        credentialSecrets.push(maybeCredential.value.blob);
        const openedNew = openSandboxToken(definition, maybeCredential.value.blob);
        if (openedNew.ok) {
          for (const secret of openedNew.secrets) {
            credentialSecrets.push(secret);
          }
        }
      }
      const wireOutput = encodeNullableUnknown(Option.fromUndefinedOr(answer.output));
      if (!isSafeSerializedValue(wireOutput, credentialSecrets)) {
        return { status: "refused", reason: `${doing} gave an answer that can't be returned` };
      }
      return {
        status: "completed",
        output: wireOutput,
        maybeCredential: Option.map(maybeCredential, (credential) => ({
          blob: credential.blob,
          maybeExpiresAt: credential.maybeExpiresAt,
          refreshable: credential.refreshable,
        })),
      };
    }
    return { status: "refused", reason: `${doing} gave an answer that can't be returned` };
  };

  const buildFetchHandler = (maybeOptions: Option.Option<SandboxFetchHandlerOptions>): SandboxFetchHandler => {
    const options = Option.getOrElse(maybeOptions, (): SandboxFetchHandlerOptions => ({}));
    const maxBodyBytes = Option.getOrElse(Option.fromUndefinedOr(options.maxBodyBytes), () => SANDBOX_DEFAULT_MAX_BODY_BYTES);
    const maxWebhookBodyBytes = Option.getOrElse(Option.fromUndefinedOr(options.maxWebhookBodyBytes), () => SANDBOX_DEFAULT_MAX_WEBHOOK_BODY_BYTES);
    const maybeReadinessConfig = Option.orElse(Option.fromUndefinedOr(options.readiness), () => Option.fromUndefinedOr(definition.readiness));
    const maybeReadiness = resolveSandboxReadiness(definition.connector, maybeReadinessConfig);

    return async (request: Request, env: Readonly<Record<string, unknown>> = {}): Promise<Response> => {
      const envCheck = assertZeroBindingEnv(env);
      if (Result.isFailure(envCheck)) {
        return errorResponse(500, "bindings_forbidden", envCheck.failure, false);
      }

      const maybePathname = parseUrlPathname(request.url);
      if (Option.isNone(maybePathname)) {
        return errorResponse(400, "invalid_url", "Invalid request URL", false);
      }
      const pathname = maybePathname.value;
      const method = request.method.toUpperCase();

      if (Option.isSome(maybeReadiness) && pathname === maybeReadiness.value.path) {
        if (method !== "GET" && method !== "POST") {
          return errorResponse(405, "method_not_allowed", "Method not allowed", false, { Allow: "GET, POST" });
        }
        return jsonResponse(200, maybeReadiness.value.payload);
      }

      if (!SANDBOX_RESERVED_PATHS.has(pathname)) {
        return errorResponse(404, "not_found", "Unknown sandbox route", false);
      }

      if (method !== "POST") {
        return errorResponse(405, "method_not_allowed", "Method not allowed", false, { Allow: "POST" });
      }

      if (!isJsonContentType(request.headers)) {
        return errorResponse(415, "unsupported_media_type", "Expected application/json content type", false);
      }

      const limit = pathname === SANDBOX_EVENTS_RECEIVE_PATH ? maxWebhookBodyBytes : maxBodyBytes;
      const bodyResult = await readBoundedRequestBody(request, limit);
      if (bodyResult.status === "invalid_content_length") {
        return errorResponse(400, "invalid_content_length", "Invalid Content-Length header", false);
      }
      if (bodyResult.status === "too_large") {
        return errorResponse(413, "payload_too_large", "Request payload exceeds size limit", false);
      }

      const parsedBody = parseUtf8JsonBody(bodyResult.bytes);
      if (!parsedBody.ok) {
        return errorResponse(400, "invalid_json", "Request body is not valid UTF-8 JSON", false);
      }

      if (pathname === SANDBOX_INVOKE_PATH) {
        const maybeDecoded = tryDecode(decodeSandboxInvokeRequest, parsedBody.value);
        if (Option.isNone(maybeDecoded)) {
          return errorResponse(400, "invalid_request", "Invalid sandbox invoke request", false);
        }
        const outcome = await runInvoke(maybeDecoded.value, envCheck.success);
        return jsonResponse(200, encodeSandboxInvokeResponse(outcome));
      }

      if (pathname === SANDBOX_REFRESH_PATH) {
        const maybeDecoded = tryDecode(decodeSandboxRefreshRequest, parsedBody.value);
        if (Option.isNone(maybeDecoded)) {
          return errorResponse(400, "invalid_request", "Invalid sandbox refresh request", false);
        }
        const outcome = await runRefresh(maybeDecoded.value, envCheck.success);
        return jsonResponse(200, encodeSandboxRefreshResponse(outcome));
      }

      if (pathname === SANDBOX_EVENTS_RECEIVE_PATH) {
        const maybeDecoded = tryDecode(decodeSandboxEventsReceiveRequest, parsedBody.value);
        if (Option.isNone(maybeDecoded)) {
          return errorResponse(400, "invalid_request", "Invalid sandbox events.receive request", false);
        }
        const outcome = await runReceiveEvents(maybeDecoded.value, envCheck.success);
        return jsonResponse(200, encodeSandboxEventsReceiveResponse(outcome));
      }

      const maybeDecoded = tryDecode(decodeSandboxContinuationRequest, parsedBody.value);
      if (Option.isNone(maybeDecoded)) {
        return errorResponse(400, "invalid_request", "Invalid sandbox continuation request", false);
      }
      const outcome = await runContinueFlow(maybeDecoded.value, envCheck.success);
      return jsonResponse(200, encodeSandboxContinuationResponse(outcome));
    };
  };

  return {
    definition,
    connector: definition.connector,
    allowedHosts,
    allowsDynamicHost,
    invoke: runInvoke,
    refresh: runRefresh,
    receiveEvents: runReceiveEvents,
    continueFlow: runContinueFlow,
    createFetchHandler: buildFetchHandler,
    fetch: buildFetchHandler(Option.none()),
  };
}

/**
 * Wraps a {@link DefinedSandboxConnector} (or raw {@link SandboxConnectorDefinition}) in a Cloudflare Dynamic Worker
 * `fetch(request, env)` handler enforcing strictly zero bindings (`env: {}`) and secret scrubbing.
 */
export function createSandboxFetchHandler<Token>(
  connector: DefinedSandboxConnector<Token> | SandboxConnectorDefinition<Token>,
  options: SandboxFetchHandlerOptions = {},
): SandboxFetchHandler {
  const defined = isDefinedSandboxConnector(connector) ? connector : defineSandboxConnector(connector);
  return defined.createFetchHandler(Option.some(options));
}
