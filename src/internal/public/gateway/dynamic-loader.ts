import { Option, Schema } from "effect";
import { WEBHOOK_CONNECTOR_SLUG_PATTERN } from "../webhook-ingress";
import { GATEWAY_UUID_PATTERN } from "./auth";
import type { GatewayBudgetDecision, GatewayBudgetPort } from "./budget";
import { GATEWAY_DYNAMIC_COMPATIBILITY_DATE_PATTERN, GATEWAY_DYNAMIC_VERSION_PATTERN, type ConnectorIsolateBundle } from "./bundle-store";
import { createGlobalOutboundProxy, normalizeSafeOutboundHost, type DynamicWorkerOutboundProxy } from "./global-outbound";
import type { OrgConnectorMapping } from "./mapping";
import {
  decodeConnectorRpcOutcome,
  encodeRpcCallContext,
  GATEWAY_NO_CONNECTION_REFUSAL,
  GATEWAY_STRICT_PARSE_OPTIONS,
  GatewayResourceEventSchema,
  type ConnectorRpcOutcome,
  type ConnectorSideEffects,
  type GatewayResourceEvent,
  type GatewayRpcErrorCode,
  type RpcCallContext,
} from "./protocol";
import type { BoundedBodyReadResult, ConnectorWorkerDispatcher } from "./rpc-handler";

export {
  createInMemoryGatewayBudgetPort,
  type GatewayBudgetAllowed,
  type GatewayBudgetConsumeInput,
  type GatewayBudgetDecision,
  type GatewayBudgetExceeded,
  type GatewayBudgetPort,
  type GatewayBudgetScope,
  type InMemoryGatewayBudgetPortOptions,
} from "./budget";
export {
  ConnectorBundleStatusSchema,
  createD1R2ConnectorBundleStore,
  decodeConnectorBundleRow,
  formatConnectorBundleR2Key,
  GATEWAY_BUNDLE_SHA256_PATTERN,
  GATEWAY_CONNECTOR_BUNDLE_MAIN_MODULE,
  GATEWAY_CONNECTOR_BUNDLES_D1_SCHEMA_SQL,
  GATEWAY_CONNECTOR_BUNDLES_R2_BINDING,
  GATEWAY_DYNAMIC_COMPATIBILITY_DATE_PATTERN,
  GATEWAY_DYNAMIC_VERSION_PATTERN,
  isLoadableConnectorBundleStatus,
  type ConnectorBundleLoadIntegrityMismatch,
  type ConnectorBundleLoadInvalidRecord,
  type ConnectorBundleLoadNotFound,
  type ConnectorBundleLoadObjectMissing,
  type ConnectorBundleLoadOk,
  type ConnectorBundleLoadRefusedFailed,
  type ConnectorBundleLoadResult,
  type ConnectorBundleRecord,
  type ConnectorBundleStatus,
  type ConnectorBundleStore,
  type ConnectorIsolateBundle,
  type D1R2ConnectorBundleStoreDeps,
  type FailedConnectorBundleRecord,
  type FormatConnectorBundleR2KeyInput,
  type LoadableConnectorBundleRecord,
  type R2BundleBucket,
  type R2BundleObject,
} from "./bundle-store";
export {
  createGlobalOutboundProxy,
  evaluateOutboundUrl,
  isSafeOutboundHost,
  isValidAllowedHostPattern,
  normalizeAllowedHostPattern,
  normalizeSafeOutboundHost,
  type AllowedHostRule,
  type DynamicWorkerOutboundProxy,
  type ExactAllowedHostRule,
  type GlobalOutboundAllowed,
  type GlobalOutboundEvaluation,
  type GlobalOutboundProxyDeps,
  type GlobalOutboundRefusalReason,
  type GlobalOutboundRefused,
  type WildcardAllowedHostRule,
} from "./global-outbound";

/**
 * Trusted Connector Gateway Dynamic Worker (`env.LOADER`) dispatcher and zero-network webhook isolate runner
 * (`REQ-1`, `REQ-2`, `REQ-3`, `REQ-6` for `jive-abstract-connector#31`).
 */

export const GATEWAY_DYNAMIC_ISOLATE_ORIGIN = "https://isolate.invalid" as const;
export const GATEWAY_DYNAMIC_INVOKE_PATH = "/invoke" as const;
export const GATEWAY_DYNAMIC_WEBHOOK_RECEIVE_PATH = "/events/receive" as const;

export const GATEWAY_DYNAMIC_DEFAULT_CPU_MS = 50;
export const GATEWAY_DYNAMIC_MAX_CPU_MS = 500;
export const GATEWAY_DYNAMIC_DEFAULT_SUB_REQUESTS = 16;
export const GATEWAY_DYNAMIC_MAX_SUB_REQUESTS = 64;

export const GATEWAY_WEBHOOK_DEFAULT_CPU_MS = 10;
export const GATEWAY_WEBHOOK_MAX_CPU_MS = 50;
export const GATEWAY_WEBHOOK_SUB_REQUESTS = 0 as const;

export const GATEWAY_DYNAMIC_DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;

const DECIMAL_NON_NEGATIVE_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const parseJsonUnknown = (text: string): unknown => JSON.parse(text);

/** Runtime `null` sentinel passed to Cloudflare's `env.LOADER` `globalOutbound` field to disable all outbound network access. */
export const DISABLED_GLOBAL_OUTBOUND: unknown = parseJsonUnknown("null");

/** Strictly empty, frozen `env: {}` object supplied to every sandboxed Dynamic Worker isolate. */
export const EMPTY_ISOLATE_ENV: Readonly<Record<string, never>> = Object.freeze<Record<string, never>>({});

const DEFAULT_CONNECTOR_LIMITS: DynamicWorkerLimits = {
  cpuMs: GATEWAY_DYNAMIC_DEFAULT_CPU_MS,
  subRequests: GATEWAY_DYNAMIC_DEFAULT_SUB_REQUESTS,
};

const EMPTY_SIDE_EFFECTS: ConnectorSideEffects = {
  projectionDeltas: [],
  events: [],
  markSignInExpired: Option.none(),
  recordSetupSteps: [],
};

/** Returns `true` iff `value` is the runtime `null` sentinel disabling `globalOutbound` on a Dynamic Worker. */
export function isGlobalOutboundDisabled(value: unknown): boolean {
  return Object.is(value, DISABLED_GLOBAL_OUTBOUND);
}

/** Formats the canonical Dynamic Worker isolate key `${connector}@${version}` for RPC execution. */
export function formatConnectorIsolateKey(connector: string, version: string): string {
  return `${connector}@${version}`;
}

/** Formats the canonical Dynamic Worker isolate key `${connector}@${version}:webhook` for zero-network webhook receipt. */
export function formatWebhookIsolateKey(connector: string, version: string): string {
  return `${connector}@${version}:webhook`;
}

export interface DynamicWorkerLimits {
  readonly cpuMs: number;
  readonly subRequests: number;
}

/**
 * Exact Cloudflare `env.LOADER.get(id, () => config)` configuration object.
 * `env` is always strictly empty (`{}`), `limits` enforces `{ cpuMs, subRequests }`, and `globalOutbound` is either a
 * scoped `DynamicWorkerOutboundProxy` or `DISABLED_GLOBAL_OUTBOUND` (runtime `null`).
 */
export interface DynamicWorkerConfig {
  readonly compatibilityDate: string;
  readonly compatibilityFlags: ReadonlyArray<string>;
  readonly mainModule: string;
  readonly modules: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, never>>;
  readonly limits: DynamicWorkerLimits;
  readonly globalOutbound: unknown;
}

export interface DynamicWorkerEntrypoint {
  fetch(request: Request): Promise<Response>;
}

export interface DynamicWorkerStub {
  getEntrypoint(): DynamicWorkerEntrypoint;
}

/** Minimal structural port matching Cloudflare's `env.LOADER` Dynamic Worker Loader binding. */
export interface DynamicWorkerLoader {
  get(isolateKey: string, getConfig: () => DynamicWorkerConfig | Promise<DynamicWorkerConfig>): DynamicWorkerStub;
}

export interface BuildDynamicWorkerConfigInput {
  readonly bundle: ConnectorIsolateBundle;
  readonly limits: DynamicWorkerLimits;
  readonly maybeGlobalOutbound: Option.Option<DynamicWorkerOutboundProxy>;
}

/** Builds a Cloudflare `DynamicWorkerConfig` with strictly `env: {}`, hard `limits`, and scoped or disabled `globalOutbound`. */
export function buildDynamicWorkerConfig(input: BuildDynamicWorkerConfigInput): DynamicWorkerConfig {
  const globalOutbound: unknown = Option.isSome(input.maybeGlobalOutbound) ? input.maybeGlobalOutbound.value : DISABLED_GLOBAL_OUTBOUND;
  return {
    compatibilityDate: input.bundle.compatibilityDate,
    compatibilityFlags: [...input.bundle.compatibilityFlags],
    mainModule: input.bundle.mainModule,
    modules: { ...input.bundle.modules },
    env: EMPTY_ISOLATE_ENV,
    limits: { cpuMs: input.limits.cpuMs, subRequests: input.limits.subRequests },
    globalOutbound,
  };
}

export interface UnsealConnectorCredentialInput {
  readonly organizationUuid: string;
  readonly organizationSlug: string;
  readonly connector: string;
  readonly connectionId: string;
}

export interface UnsealedConnectorCredential {
  readonly organizationUuid: string;
  readonly connector: string;
  readonly connectionId: string;
  readonly secret: Readonly<Record<string, unknown>>;
}

export interface UnsealConnectorCredentialOk {
  readonly status: "ok";
  readonly credential: UnsealedConnectorCredential;
}

export interface UnsealConnectorCredentialNotFound {
  readonly status: "not_found";
}

export interface UnsealConnectorCredentialUnreadable {
  readonly status: "unreadable";
}

export type UnsealConnectorCredentialResult = UnsealConnectorCredentialOk | UnsealConnectorCredentialNotFound | UnsealConnectorCredentialUnreadable;

export type ConnectorCredentialUnsealOutput = Promise<UnsealConnectorCredentialResult> | UnsealConnectorCredentialResult;

export type ConnectorCredentialUnsealer = (input: UnsealConnectorCredentialInput) => ConnectorCredentialUnsealOutput;

export interface InvokeSandboxedConnectorInput {
  readonly loader: DynamicWorkerLoader;
  readonly budgetPort: GatewayBudgetPort;
  readonly upstreamFetch: (request: Request) => Promise<Response>;
  readonly bundle: ConnectorIsolateBundle;
  readonly mapping: OrgConnectorMapping;
  readonly context: RpcCallContext;
  readonly args: Readonly<Record<string, unknown>>;
  readonly unsealCredential: ConnectorCredentialUnsealer;
  readonly maybeVerifiedConnectionHost: Option.Option<string>;
  readonly maybeLimits: Option.Option<DynamicWorkerLimits>;
  readonly maybeMaxResponseBytes: Option.Option<number>;
  readonly maybeNowMs: Option.Option<() => number>;
}

export interface SandboxedConnectorInvocationOk {
  readonly status: "ok";
  readonly httpStatus: 200;
  readonly outcome: ConnectorRpcOutcome;
}

export interface SandboxedConnectorInvocationRefused {
  readonly status: "refused";
  readonly httpStatus: 200;
  readonly reason: string;
}

export interface SandboxedConnectorInvocationBudgetExceeded {
  readonly status: "budget_exceeded";
  readonly httpStatus: 429;
  readonly code: "rate_limited";
  readonly message: string;
  readonly retryAfterSeconds: number;
  readonly resetAtMs: number;
  readonly retryable: true;
}

export interface SandboxedConnectorInvocationError {
  readonly status: "error";
  readonly httpStatus: number;
  readonly code: GatewayRpcErrorCode;
  readonly message: string;
  readonly retryable: boolean;
}

export type SandboxedConnectorInvocationResult =
  SandboxedConnectorInvocationOk | SandboxedConnectorInvocationRefused | SandboxedConnectorInvocationBudgetExceeded | SandboxedConnectorInvocationError;

function connectorError(httpStatus: number, code: GatewayRpcErrorCode, message: string, retryable: boolean): SandboxedConnectorInvocationError {
  return { status: "error", httpStatus, code, message, retryable };
}

const isValidBundle = (bundle: ConnectorIsolateBundle): boolean => {
  if (!WEBHOOK_CONNECTOR_SLUG_PATTERN.test(bundle.connector)) {
    return false;
  }
  if (!GATEWAY_DYNAMIC_VERSION_PATTERN.test(bundle.version)) {
    return false;
  }
  if (!GATEWAY_DYNAMIC_COMPATIBILITY_DATE_PATTERN.test(bundle.compatibilityDate)) {
    return false;
  }
  if (bundle.mainModule.trim().length === 0) {
    return false;
  }
  if (!Object.prototype.hasOwnProperty.call(bundle.modules, bundle.mainModule)) {
    return false;
  }
  const maybeEntryModule = Option.fromUndefinedOr(bundle.modules[bundle.mainModule]);
  return Option.isSome(maybeEntryModule) && maybeEntryModule.value.length > 0;
};

const isValidConnectorLimits = (limits: DynamicWorkerLimits): boolean => {
  if (!Number.isInteger(limits.cpuMs) || limits.cpuMs < 1 || limits.cpuMs > GATEWAY_DYNAMIC_MAX_CPU_MS) {
    return false;
  }
  return Number.isInteger(limits.subRequests) && limits.subRequests >= 0 && limits.subRequests <= GATEWAY_DYNAMIC_MAX_SUB_REQUESTS;
};

const cancelResponseBody = async (response: Response): Promise<void> => {
  const maybeBody = Option.fromNullOr(response.body);
  if (Option.isNone(maybeBody)) {
    return;
  }
  try {
    await maybeBody.value.cancel();
  } catch {
    // Ignore cancellation failures while discarding rejected isolate responses.
  }
};

const readBoundedResponseBody = async (response: Response, maxBodyBytes: number): Promise<BoundedBodyReadResult> => {
  const maybeContentLength = Option.fromNullOr(response.headers.get("content-length"));
  if (Option.isSome(maybeContentLength)) {
    const trimmed = maybeContentLength.value.trim();
    if (!DECIMAL_NON_NEGATIVE_PATTERN.test(trimmed)) {
      await cancelResponseBody(response);
      return { status: "invalid_content_length" };
    }
    const declaredLength = Number(trimmed);
    if (!Number.isSafeInteger(declaredLength) || declaredLength > maxBodyBytes) {
      await cancelResponseBody(response);
      return { status: "too_large" };
    }
  }

  const maybeBody = Option.fromNullOr(response.body);
  if (Option.isNone(maybeBody)) {
    return { status: "ok", bytes: new Uint8Array(0) };
  }

  const reader = maybeBody.value.getReader();
  const chunks: Array<Uint8Array> = [];
  let totalBytes = 0;
  try {
    for (let step = await reader.read(); !step.done; step = await reader.read()) {
      const maybeChunk = Option.fromUndefinedOr(step.value);
      if (Option.isNone(maybeChunk)) {
        continue;
      }
      const rawChunk: unknown = maybeChunk.value;
      if (!(rawChunk instanceof Uint8Array)) {
        continue;
      }
      totalBytes += rawChunk.byteLength;
      if (totalBytes > maxBodyBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore stream cancellation failures after enforcing response size cap.
        }
        return { status: "too_large" };
      }
      chunks.push(rawChunk);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: "ok", bytes: combined };
};

type ParsedJsonBody = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

const parseUtf8JsonBody = (bytes: Uint8Array): ParsedJsonBody => {
  try {
    const text = utf8Decoder.decode(bytes);
    return { ok: true, value: parseJsonUnknown(text) };
  } catch {
    return { ok: false };
  }
};

const tryDecodeConnectorRpcOutcome = (rawJson: unknown): Option.Option<ConnectorRpcOutcome> => {
  try {
    return Option.some(decodeConnectorRpcOutcome(rawJson));
  } catch {
    return Option.none();
  }
};

const sideEffectsBelongToOrganization = (sideEffects: ConnectorSideEffects, organizationUuid: string): boolean => {
  for (const delta of sideEffects.projectionDeltas) {
    const deltaOrg = delta.kind === "upsert" ? delta.record.organization : delta.organization;
    if (deltaOrg !== organizationUuid) {
      return false;
    }
  }
  if (Option.isSome(sideEffects.markSignInExpired) && sideEffects.markSignInExpired.value.organization !== organizationUuid) {
    return false;
  }
  for (const step of sideEffects.recordSetupSteps) {
    if (step.organization !== organizationUuid) {
      return false;
    }
  }
  return true;
};

const sanitizedFailureMessageForCode = (code: GatewayRpcErrorCode): string => {
  switch (code) {
    case "unauthorized":
      return "Connector authorization failed";
    case "invalid_request":
      return "Connector rejected invalid request";
    case "connector_not_found":
      return "Connector not found";
    case "unsupported_target":
      return "Unsupported connector target";
    case "rate_limited":
      return "Upstream connector rate limited";
    case "timeout":
      return "Connector invocation timed out";
    case "upstream_unavailable":
      return "Upstream service unavailable";
    case "internal_error":
      return "Connector execution failed";
  }
};

const sanitizeOutcomeFailureMessage = (outcome: ConnectorRpcOutcome): ConnectorRpcOutcome => {
  if (outcome.status !== "failed") {
    return outcome;
  }
  return { ...outcome, message: sanitizedFailureMessageForCode(outcome.code) };
};

/**
 * Trusted Gateway connector invocation via Cloudflare `env.LOADER`.
 * Enforces cross-org/mapping isolation, V8 resource limits, dynamic-host policy, per-org/per-connector call budgets
 * BEFORE secret unsealing or isolate loading, `env: {}`, scoped `globalOutbound`, and zero secret leakage.
 */
export async function invokeSandboxedConnector(input: InvokeSandboxedConnectorInput): Promise<SandboxedConnectorInvocationResult> {
  if (!GATEWAY_UUID_PATTERN.test(input.context.organization) || !WEBHOOK_CONNECTOR_SLUG_PATTERN.test(input.context.connector)) {
    return connectorError(400, "invalid_request", "Invalid organization or connector identifier", false);
  }

  if (!input.mapping.active || input.mapping.organizationUuid !== input.context.organization) {
    return { status: "refused", httpStatus: 200, reason: GATEWAY_NO_CONNECTION_REFUSAL.reason };
  }
  if (input.mapping.connector !== input.context.connector || input.bundle.connector !== input.context.connector) {
    return { status: "refused", httpStatus: 200, reason: GATEWAY_NO_CONNECTION_REFUSAL.reason };
  }

  if (!isValidBundle(input.bundle)) {
    return connectorError(500, "internal_error", "Invalid connector isolate bundle", false);
  }

  const limits = Option.getOrElse(input.maybeLimits, () => DEFAULT_CONNECTOR_LIMITS);
  if (!isValidConnectorLimits(limits)) {
    return connectorError(400, "invalid_request", "Invalid isolate resource limits", false);
  }

  if (Option.isSome(input.maybeVerifiedConnectionHost)) {
    if (!input.bundle.allowDynamicConnectionHost) {
      return connectorError(403, "unsupported_target", "Dynamic connection host is not enabled for this connector", false);
    }
    if (Option.isNone(normalizeSafeOutboundHost(input.maybeVerifiedConnectionHost.value))) {
      return connectorError(403, "invalid_request", "Connection host is forbidden", false);
    }
  }

  const nowMs = Option.match(input.maybeNowMs, { onNone: () => Date.now(), onSome: (clock) => clock() });
  let budgetDecision: GatewayBudgetDecision;
  try {
    budgetDecision = await input.budgetPort.consume({
      organizationUuid: input.context.organization,
      connector: input.context.connector,
      scope: "rpc",
      nowMs,
    });
  } catch {
    return connectorError(503, "internal_error", "Call budget enforcement unavailable", true);
  }

  if (!budgetDecision.allowed) {
    return {
      status: "budget_exceeded",
      httpStatus: 429,
      code: "rate_limited",
      message: "Connector call budget exceeded",
      retryAfterSeconds: budgetDecision.retryAfterSeconds,
      resetAtMs: budgetDecision.resetAtMs,
      retryable: true,
    };
  }

  let maybeUnsealedSecret = Option.none<Readonly<Record<string, unknown>>>();
  if (Option.isSome(input.context.connection)) {
    const connectionId = input.context.connection.value;
    let unsealResult: UnsealConnectorCredentialResult;
    try {
      unsealResult = await input.unsealCredential({
        organizationUuid: input.context.organization,
        organizationSlug: input.mapping.organizationSlug,
        connector: input.context.connector,
        connectionId,
      });
    } catch {
      return connectorError(500, "internal_error", "Credential unseal failed", false);
    }

    if (unsealResult.status === "not_found") {
      return { status: "refused", httpStatus: 200, reason: GATEWAY_NO_CONNECTION_REFUSAL.reason };
    }
    if (unsealResult.status === "unreadable") {
      return connectorError(500, "internal_error", "Credential unreadable", false);
    }

    const credential = unsealResult.credential;
    if (credential.organizationUuid !== input.context.organization || credential.connector !== input.context.connector) {
      return { status: "refused", httpStatus: 200, reason: GATEWAY_NO_CONNECTION_REFUSAL.reason };
    }
    if (credential.connectionId !== connectionId) {
      return { status: "refused", httpStatus: 200, reason: GATEWAY_NO_CONNECTION_REFUSAL.reason };
    }
    maybeUnsealedSecret = Option.some(credential.secret);
  }

  const outboundProxy = createGlobalOutboundProxy({
    allowedHosts: input.bundle.allowedHosts,
    maybeVerifiedConnectionHost: input.maybeVerifiedConnectionHost,
    upstreamFetch: input.upstreamFetch,
  });

  const isolateKey = formatConnectorIsolateKey(input.bundle.connector, input.bundle.version);
  const isolateConfig = buildDynamicWorkerConfig({
    bundle: input.bundle,
    limits,
    maybeGlobalOutbound: Option.some(outboundProxy),
  });

  const encodedContext = encodeRpcCallContext(input.context);
  let serializedInvocationBody = JSON.stringify({ context: encodedContext, args: input.args });
  if (Option.isSome(maybeUnsealedSecret)) {
    serializedInvocationBody = JSON.stringify({ context: encodedContext, args: input.args, credential: maybeUnsealedSecret.value });
  }

  const isolateUrl = `${GATEWAY_DYNAMIC_ISOLATE_ORIGIN}${GATEWAY_DYNAMIC_INVOKE_PATH}`;
  const isolateRequest = new Request(isolateUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: serializedInvocationBody,
  });

  let isolateResponse: Response;
  try {
    const stub = input.loader.get(isolateKey, () => isolateConfig);
    const entrypoint = stub.getEntrypoint();
    isolateResponse = await entrypoint.fetch(isolateRequest);
  } catch {
    return connectorError(502, "internal_error", "Connector isolate execution failed", true);
  }

  if (isolateResponse.status !== 200) {
    await cancelResponseBody(isolateResponse);
    return connectorError(502, "internal_error", "Connector isolate returned an error", true);
  }

  const maxResponseBytes = Option.getOrElse(input.maybeMaxResponseBytes, () => GATEWAY_DYNAMIC_DEFAULT_MAX_RESPONSE_BYTES);
  let bodyResult: BoundedBodyReadResult;
  try {
    bodyResult = await readBoundedResponseBody(isolateResponse, maxResponseBytes);
  } catch {
    return connectorError(502, "internal_error", "Connector isolate response read failed", true);
  }

  if (bodyResult.status !== "ok") {
    return connectorError(502, "internal_error", "Connector isolate returned an invalid response", false);
  }

  const parsedBody = parseUtf8JsonBody(bodyResult.bytes);
  if (!parsedBody.ok) {
    return connectorError(502, "internal_error", "Connector isolate returned invalid JSON", false);
  }

  const maybeOutcome = tryDecodeConnectorRpcOutcome(parsedBody.value);
  if (Option.isNone(maybeOutcome)) {
    return connectorError(502, "internal_error", "Connector isolate returned malformed outcome", false);
  }

  if (!sideEffectsBelongToOrganization(maybeOutcome.value.sideEffects, input.context.organization)) {
    return connectorError(500, "internal_error", "Connector isolate emitted invalid side effects", false);
  }

  return { status: "ok", httpStatus: 200, outcome: sanitizeOutcomeFailureMessage(maybeOutcome.value) };
}

export interface ResolveVerifiedConnectionHostInput {
  readonly organizationUuid: string;
  readonly connector: string;
  readonly maybeConnectionId: Option.Option<string>;
}

export type ResolveVerifiedConnectionHostResult = Promise<Option.Option<string>> | Option.Option<string>;

export type ResolveConnectorBundleResult = Promise<Option.Option<ConnectorIsolateBundle>> | Option.Option<ConnectorIsolateBundle>;

export interface DynamicWorkerConnectorDispatcherDeps {
  readonly loader: DynamicWorkerLoader;
  readonly budgetPort: GatewayBudgetPort;
  readonly upstreamFetch: (request: Request) => Promise<Response>;
  readonly resolveBundle: (connector: string) => ResolveConnectorBundleResult;
  readonly unsealCredential: ConnectorCredentialUnsealer;
  readonly resolveVerifiedConnectionHost: (input: ResolveVerifiedConnectionHostInput) => ResolveVerifiedConnectionHostResult;
  readonly maybeLimits: Option.Option<DynamicWorkerLimits>;
  readonly maybeMaxResponseBytes: Option.Option<number>;
  readonly maybeNowMs: Option.Option<() => number>;
}

/** Adapts `invokeSandboxedConnector` to the `ConnectorWorkerDispatcher` port used by `createGatewayRpcHandler`. */
export function createDynamicWorkerConnectorDispatcher(deps: DynamicWorkerConnectorDispatcherDeps): ConnectorWorkerDispatcher {
  return {
    dispatch: async (context, args, mapping): Promise<ConnectorRpcOutcome> => {
      const maybeBundle = await deps.resolveBundle(context.connector);
      if (Option.isNone(maybeBundle)) {
        return { status: "failed", code: "connector_not_found", message: "Connector bundle not found", retryable: false, sideEffects: EMPTY_SIDE_EFFECTS };
      }

      const maybeVerifiedConnectionHost = await deps.resolveVerifiedConnectionHost({
        organizationUuid: context.organization,
        connector: context.connector,
        maybeConnectionId: context.connection,
      });

      const result = await invokeSandboxedConnector({
        loader: deps.loader,
        budgetPort: deps.budgetPort,
        upstreamFetch: deps.upstreamFetch,
        bundle: maybeBundle.value,
        mapping,
        context,
        args,
        unsealCredential: deps.unsealCredential,
        maybeVerifiedConnectionHost,
        maybeLimits: deps.maybeLimits,
        maybeMaxResponseBytes: deps.maybeMaxResponseBytes,
        maybeNowMs: deps.maybeNowMs,
      });

      if (result.status === "ok") {
        return result.outcome;
      }
      if (result.status === "refused") {
        return { status: "refused", reason: result.reason, sideEffects: EMPTY_SIDE_EFFECTS };
      }
      return { status: "failed", code: result.code, message: result.message, retryable: result.retryable, sideEffects: EMPTY_SIDE_EFFECTS };
    },
  };
}

/** Strict wire schema for replies returned by a sandboxed webhook `events.receive` isolate. */
export const SandboxedWebhookReceiveReplySchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal("verified"), events: Schema.Array(GatewayResourceEventSchema) }),
  Schema.Struct({ status: Schema.Literal("forged") }),
  Schema.Struct({ status: Schema.Literal("ignored") }),
]);
export type SandboxedWebhookReceiveReply = typeof SandboxedWebhookReceiveReplySchema.Type;

export const decodeSandboxedWebhookReceiveReply = Schema.decodeUnknownSync(SandboxedWebhookReceiveReplySchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeSandboxedWebhookReceiveReply = Schema.encodeSync(SandboxedWebhookReceiveReplySchema);

const tryDecodeWebhookReceiveReply = (rawJson: unknown): Option.Option<SandboxedWebhookReceiveReply> => {
  try {
    return Option.some(decodeSandboxedWebhookReceiveReply(rawJson));
  } catch {
    return Option.none();
  }
};

export interface ResolvedWebhookSecret {
  readonly connector: string;
  readonly maybeOrganizationUuid: Option.Option<string>;
  readonly secret: string;
}

export interface ResolveWebhookSecretInput {
  readonly connector: string;
  readonly maybeOrganizationUuid: Option.Option<string>;
}

export type WebhookSecretResolverResult = Promise<Option.Option<ResolvedWebhookSecret>> | Option.Option<ResolvedWebhookSecret>;

export type WebhookSecretResolver = (input: ResolveWebhookSecretInput) => WebhookSecretResolverResult;

export interface VerifiedWebhookDeliveryInput {
  readonly connector: string;
  readonly deliveryId: string;
  readonly maybeOrganizationUuid: Option.Option<string>;
  readonly events: ReadonlyArray<GatewayResourceEvent>;
  readonly receivedAtMs: number;
}

export interface VerifiedWebhookDeliveryResult {
  readonly ok: boolean;
}

export type VerifiedWebhookEventDelivererResult = Promise<VerifiedWebhookDeliveryResult> | VerifiedWebhookDeliveryResult;

export type VerifiedWebhookEventDeliverer = (input: VerifiedWebhookDeliveryInput) => VerifiedWebhookEventDelivererResult;

export interface InvokeSandboxedWebhookReceiveInput {
  readonly loader: DynamicWorkerLoader;
  readonly bundle: ConnectorIsolateBundle;
  readonly connector: string;
  readonly maybeOrganizationUuid: Option.Option<string>;
  readonly deliveryId: string;
  readonly headers: Headers;
  readonly rawBody: Uint8Array;
  readonly resolveWebhookSecret: WebhookSecretResolver;
  readonly deliverVerifiedEvents: VerifiedWebhookEventDeliverer;
  readonly maybeBudgetPort: Option.Option<GatewayBudgetPort>;
  readonly maybeCpuMs: Option.Option<number>;
  readonly maybeMaxResponseBytes: Option.Option<number>;
  readonly maybeNowMs: Option.Option<() => number>;
}

export interface SandboxedWebhookReceiveVerified {
  readonly status: "verified";
  readonly httpStatus: 200;
  readonly events: ReadonlyArray<GatewayResourceEvent>;
  readonly forwardedCount: number;
}

export interface SandboxedWebhookReceiveIgnored {
  readonly status: "ignored";
  readonly httpStatus: 202;
  readonly forwardedCount: 0;
}

export interface SandboxedWebhookReceiveForged {
  readonly status: "forged";
  readonly httpStatus: 401;
  readonly error: "invalid_webhook_signature";
  readonly forwardedCount: 0;
}

export interface SandboxedWebhookReceiveRefused {
  readonly status: "refused";
  readonly httpStatus: 403;
  readonly error: "webhook_tenant_mismatch";
  readonly forwardedCount: 0;
}

export interface SandboxedWebhookReceiveBudgetExceeded {
  readonly status: "budget_exceeded";
  readonly httpStatus: 429;
  readonly error: "rate_limit_exceeded";
  readonly retryAfterSeconds: number;
  readonly resetAtMs: number;
  readonly forwardedCount: 0;
}

export interface SandboxedWebhookReceiveError {
  readonly status: "error";
  readonly httpStatus: number;
  readonly error: string;
  readonly forwardedCount: 0;
}

export type SandboxedWebhookReceiveResult =
  | SandboxedWebhookReceiveVerified
  | SandboxedWebhookReceiveIgnored
  | SandboxedWebhookReceiveForged
  | SandboxedWebhookReceiveRefused
  | SandboxedWebhookReceiveBudgetExceeded
  | SandboxedWebhookReceiveError;

const WEBHOOK_GLOBAL_BUDGET_ORG = "00000000-0000-0000-0000-000000000000";

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const chunkSize = 32_768;
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
};

const headersToRecord = (headers: Headers): Readonly<Record<string, string>> => {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key.toLowerCase()] = value;
  });
  return record;
};

/**
 * Trusted Gateway zero-network webhook isolate runner (`REQ-6`).
 * Invokes `events.receive` via `env.LOADER.get("${connector}@${version}:webhook", ...)` with `env: {}`, tight `cpuMs`,
 * `limits.subRequests === 0`, and `globalOutbound === null`, passing ONLY the target webhook secret and dropping
 * forged payloads with 0 Convex/downstream calls.
 */
export async function invokeSandboxedWebhookReceive(input: InvokeSandboxedWebhookReceiveInput): Promise<SandboxedWebhookReceiveResult> {
  if (!WEBHOOK_CONNECTOR_SLUG_PATTERN.test(input.connector) || input.deliveryId.trim().length === 0) {
    return { status: "error", httpStatus: 400, error: "invalid_request", forwardedCount: 0 };
  }
  if (Option.isSome(input.maybeOrganizationUuid) && !GATEWAY_UUID_PATTERN.test(input.maybeOrganizationUuid.value)) {
    return { status: "error", httpStatus: 400, error: "invalid_request", forwardedCount: 0 };
  }
  if (input.bundle.connector !== input.connector || !isValidBundle(input.bundle)) {
    return { status: "error", httpStatus: 500, error: "invalid_connector_bundle", forwardedCount: 0 };
  }

  const webhookCpuMs = Option.getOrElse(input.maybeCpuMs, () => GATEWAY_WEBHOOK_DEFAULT_CPU_MS);
  if (!Number.isInteger(webhookCpuMs) || webhookCpuMs < 1 || webhookCpuMs > GATEWAY_WEBHOOK_MAX_CPU_MS) {
    return { status: "error", httpStatus: 400, error: "invalid_webhook_limits", forwardedCount: 0 };
  }

  const nowMs = Option.match(input.maybeNowMs, { onNone: () => Date.now(), onSome: (clock) => clock() });
  if (Option.isSome(input.maybeBudgetPort)) {
    let budgetDecision: GatewayBudgetDecision;
    try {
      budgetDecision = await input.maybeBudgetPort.value.consume({
        organizationUuid: Option.getOrElse(input.maybeOrganizationUuid, () => WEBHOOK_GLOBAL_BUDGET_ORG),
        connector: input.connector,
        scope: "webhook",
        nowMs,
      });
    } catch {
      return { status: "error", httpStatus: 503, error: "budget_check_unavailable", forwardedCount: 0 };
    }
    if (!budgetDecision.allowed) {
      return {
        status: "budget_exceeded",
        httpStatus: 429,
        error: "rate_limit_exceeded",
        retryAfterSeconds: budgetDecision.retryAfterSeconds,
        resetAtMs: budgetDecision.resetAtMs,
        forwardedCount: 0,
      };
    }
  }

  let maybeResolvedSecret: Option.Option<ResolvedWebhookSecret>;
  try {
    maybeResolvedSecret = await input.resolveWebhookSecret({
      connector: input.connector,
      maybeOrganizationUuid: input.maybeOrganizationUuid,
    });
  } catch {
    return { status: "error", httpStatus: 500, error: "webhook_secret_unavailable", forwardedCount: 0 };
  }

  if (Option.isNone(maybeResolvedSecret) || maybeResolvedSecret.value.secret.length === 0) {
    return { status: "forged", httpStatus: 401, error: "invalid_webhook_signature", forwardedCount: 0 };
  }

  const resolvedSecret = maybeResolvedSecret.value;
  if (resolvedSecret.connector !== input.connector) {
    return { status: "refused", httpStatus: 403, error: "webhook_tenant_mismatch", forwardedCount: 0 };
  }
  if (Option.isSome(input.maybeOrganizationUuid)) {
    if (Option.isNone(resolvedSecret.maybeOrganizationUuid)) {
      return { status: "refused", httpStatus: 403, error: "webhook_tenant_mismatch", forwardedCount: 0 };
    }
    if (resolvedSecret.maybeOrganizationUuid.value !== input.maybeOrganizationUuid.value) {
      return { status: "refused", httpStatus: 403, error: "webhook_tenant_mismatch", forwardedCount: 0 };
    }
  }

  const isolateKey = formatWebhookIsolateKey(input.bundle.connector, input.bundle.version);
  const isolateConfig = buildDynamicWorkerConfig({
    bundle: input.bundle,
    limits: { cpuMs: webhookCpuMs, subRequests: GATEWAY_WEBHOOK_SUB_REQUESTS },
    maybeGlobalOutbound: Option.none(),
  });

  const isolateUrl = `${GATEWAY_DYNAMIC_ISOLATE_ORIGIN}${GATEWAY_DYNAMIC_WEBHOOK_RECEIVE_PATH}`;
  const serializedWebhookBody = JSON.stringify({
    connector: input.connector,
    deliveryId: input.deliveryId,
    headers: headersToRecord(input.headers),
    rawBodyBase64: bytesToBase64(input.rawBody),
    webhookSecret: resolvedSecret.secret,
  });
  const isolateRequest = new Request(isolateUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: serializedWebhookBody,
  });

  let isolateResponse: Response;
  try {
    const stub = input.loader.get(isolateKey, () => isolateConfig);
    const entrypoint = stub.getEntrypoint();
    isolateResponse = await entrypoint.fetch(isolateRequest);
  } catch {
    return { status: "error", httpStatus: 502, error: "webhook_isolate_failed", forwardedCount: 0 };
  }

  if (isolateResponse.status === 401 || isolateResponse.status === 403) {
    await cancelResponseBody(isolateResponse);
    return { status: "forged", httpStatus: 401, error: "invalid_webhook_signature", forwardedCount: 0 };
  }
  if (isolateResponse.status !== 200) {
    await cancelResponseBody(isolateResponse);
    return { status: "error", httpStatus: 502, error: "webhook_isolate_failed", forwardedCount: 0 };
  }

  const maxResponseBytes = Option.getOrElse(input.maybeMaxResponseBytes, () => GATEWAY_DYNAMIC_DEFAULT_MAX_RESPONSE_BYTES);
  let bodyResult: BoundedBodyReadResult;
  try {
    bodyResult = await readBoundedResponseBody(isolateResponse, maxResponseBytes);
  } catch {
    return { status: "error", httpStatus: 502, error: "webhook_isolate_failed", forwardedCount: 0 };
  }

  if (bodyResult.status !== "ok") {
    return { status: "error", httpStatus: 502, error: "webhook_isolate_invalid_response", forwardedCount: 0 };
  }

  const parsedBody = parseUtf8JsonBody(bodyResult.bytes);
  if (!parsedBody.ok) {
    return { status: "error", httpStatus: 502, error: "webhook_isolate_invalid_response", forwardedCount: 0 };
  }

  const maybeReply = tryDecodeWebhookReceiveReply(parsedBody.value);
  if (Option.isNone(maybeReply)) {
    return { status: "error", httpStatus: 502, error: "webhook_isolate_invalid_response", forwardedCount: 0 };
  }

  const reply = maybeReply.value;
  if (reply.status === "forged") {
    return { status: "forged", httpStatus: 401, error: "invalid_webhook_signature", forwardedCount: 0 };
  }
  if (reply.status === "ignored" || reply.events.length === 0) {
    return { status: "ignored", httpStatus: 202, forwardedCount: 0 };
  }

  try {
    const delivery = await input.deliverVerifiedEvents({
      connector: input.connector,
      deliveryId: input.deliveryId,
      maybeOrganizationUuid: input.maybeOrganizationUuid,
      events: reply.events,
      receivedAtMs: nowMs,
    });
    if (!delivery.ok) {
      return { status: "error", httpStatus: 502, error: "webhook_delivery_failed", forwardedCount: 0 };
    }
  } catch {
    return { status: "error", httpStatus: 502, error: "webhook_delivery_failed", forwardedCount: 0 };
  }

  return { status: "verified", httpStatus: 200, events: reply.events, forwardedCount: reply.events.length };
}
