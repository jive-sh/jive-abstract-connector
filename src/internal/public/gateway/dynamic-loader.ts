import { Option, Predicate, Schema } from "effect";
import { WEBHOOK_CONNECTOR_SLUG_PATTERN } from "../webhook-ingress";
import { GATEWAY_UUID_PATTERN, sha256Hex } from "./auth";
import type { OrgConnectorMapping, SqlDatabase } from "./mapping";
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
import { GATEWAY_READINESS_PACKAGE_NAME_PATTERN } from "./readiness-handler";
import type { BoundedBodyReadResult, ConnectorWorkerDispatcher } from "./rpc-handler";

/**
 * Trusted Connector Gateway Dynamic Worker (`env.LOADER`) dispatcher, `globalOutbound` host-allowlist proxy,
 * per-org / per-connector call budget enforcement, and zero-network webhook isolate runner (`REQ-1`, `REQ-2`,
 * `REQ-3`, `REQ-6` for `jive-abstract-connector#31`).
 *
 * Security invariants enforced by construction:
 * 1. Every sandboxed isolate receives `env: {}` (zero Cloudflare bindings — impossible to read `SECRETS_DB`,
 *    `CONNECTION_KEY`, `RefreshLockDO`, or other tenants/connectors).
 * 2. Every sandboxed isolate receives explicit V8 resource caps `limits: { cpuMs, subRequests }`.
 * 3. Normal connector RPC calls receive a scoped `globalOutbound` proxy that enforces HTTPS-only, rejects embedded
 *    URL credentials, non-default ports, IP literals, loopback/private/link-local hosts, and any host not strictly in
 *    `allowedHosts` (or the connection's verified dynamic host when explicitly enabled), returning sanitized HTTP `403`
 *    with zero upstream calls.
 * 4. Per-org / per-connector call budgets (`GatewayBudgetPort`) are checked BEFORE unsealing any secret or calling
 *    `env.LOADER.get`, returning sanitized HTTP `429` when exhausted.
 * 5. Webhook `events.receive` invokes `env.LOADER.get("${connector}@${version}:webhook", ...)` with `env: {}`, tight
 *    `cpuMs`, `limits: { subRequests: 0 }`, and `globalOutbound` disabled (runtime `null`), passing ONLY the target
 *    webhook secret and dropping forged payloads with 0 Convex/downstream calls.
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

export const GATEWAY_DYNAMIC_VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,128}$/;
export const GATEWAY_DYNAMIC_COMPATIBILITY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const GATEWAY_CONNECTOR_BUNDLES_R2_BINDING = "CONNECTOR_BUNDLES" as const;
export const GATEWAY_CONNECTOR_BUNDLE_MAIN_MODULE = "worker.mjs" as const;
export const GATEWAY_BUNDLE_SHA256_PATTERN = /^[0-9a-f]{64}$/;

const MAX_NPM_PACKAGE_NAME_LENGTH = 214;
const DECIMAL_NON_NEGATIVE_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC_LABEL_PATTERN = /^[0-9]+$/;
const HEX_NUMERIC_LABEL_PATTERN = /^0x[0-9a-f]+$/;
const MAX_HOSTNAME_LENGTH = 253;

const FORBIDDEN_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".localdomain", ".invalid", ".intranet", ".lan", ".corp", ".arpa"];

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const parseJsonUnknown = (text: string): unknown => JSON.parse(text);

/**
 * Runtime `null` sentinel passed to Cloudflare's `env.LOADER` `globalOutbound` field to disable all outbound network
 * access for zero-network isolates (e.g., webhook `events.receive`).
 */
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

export interface DynamicWorkerOutboundProxy {
  fetch(request: Request): Promise<Response>;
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

/** Immutable connector ESM bundle metadata loaded by the trusted Gateway. */
export interface ConnectorIsolateBundle {
  readonly connector: string;
  readonly version: string;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: ReadonlyArray<string>;
  readonly mainModule: string;
  readonly modules: Readonly<Record<string, string>>;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly allowDynamicConnectionHost: boolean;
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
    limits: {
      cpuMs: input.limits.cpuMs,
      subRequests: input.limits.subRequests,
    },
    globalOutbound,
  };
}

/**
 * Normalizes and validates a public DNS hostname for `globalOutbound` allowlisting.
 * Rejects empty/oversized hosts, IPv4/IPv6 literals (including numeric/hex encodings), single-label hosts,
 * `localhost`, and private/link-local/internal suffixes.
 */
export function normalizeSafeOutboundHost(rawHost: string): Option.Option<string> {
  const host = rawHost.trim().toLowerCase();
  if (host.length === 0 || host.length > MAX_HOSTNAME_LENGTH) {
    return Option.none();
  }
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) {
    return Option.none();
  }
  if (host.includes(":") || host.includes("[") || host.includes("]")) {
    return Option.none();
  }
  if (host === "localhost") {
    return Option.none();
  }
  for (const suffix of FORBIDDEN_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) {
      return Option.none();
    }
  }
  const labels = host.split(".");
  if (labels.length < 2) {
    return Option.none();
  }
  let allNumericLike = true;
  for (const label of labels) {
    if (!DNS_LABEL_PATTERN.test(label)) {
      return Option.none();
    }
    if (!NUMERIC_LABEL_PATTERN.test(label) && !HEX_NUMERIC_LABEL_PATTERN.test(label)) {
      allNumericLike = false;
    }
  }
  if (allNumericLike) {
    return Option.none();
  }
  const maybeFinalLabel = Option.fromUndefinedOr(labels[labels.length - 1]);
  if (Option.isNone(maybeFinalLabel) || NUMERIC_LABEL_PATTERN.test(maybeFinalLabel.value) || HEX_NUMERIC_LABEL_PATTERN.test(maybeFinalLabel.value)) {
    return Option.none();
  }
  return Option.some(host);
}

/** Returns `true` iff `rawHost` is a valid public DNS hostname eligible for `globalOutbound` allowlisting. */
export function isSafeOutboundHost(rawHost: string): boolean {
  return Option.isSome(normalizeSafeOutboundHost(rawHost));
}

export interface ExactAllowedHostRule {
  readonly kind: "exact";
  readonly host: string;
}

export interface WildcardAllowedHostRule {
  readonly kind: "wildcard";
  readonly baseDomain: string;
}

export type AllowedHostRule = ExactAllowedHostRule | WildcardAllowedHostRule;

/**
 * Normalizes a manifest `allowedHosts` entry supporting both exact public DNS hostnames (`api.github.com`) and
 * single-level wildcards (`*.example.com`). Rejects bare `*`, `*.tld`, multi-wildcards (`*.*.example.com`),
 * inline wildcards (`a.*.example.com`), IP literals, `localhost`, and private/link-local/internal domains.
 */
export function normalizeAllowedHostPattern(rawPattern: string): Option.Option<AllowedHostRule> {
  const trimmed = rawPattern.trim().toLowerCase();
  if (trimmed.startsWith("*.")) {
    const baseDomain = trimmed.slice(2);
    const maybeSafeBase = normalizeSafeOutboundHost(baseDomain);
    if (Option.isNone(maybeSafeBase)) {
      return Option.none();
    }
    if (maybeSafeBase.value.length + 2 > MAX_HOSTNAME_LENGTH) {
      return Option.none();
    }
    return Option.some({ kind: "wildcard", baseDomain: maybeSafeBase.value });
  }
  if (trimmed.includes("*")) {
    return Option.none();
  }
  const maybeSafeHost = normalizeSafeOutboundHost(trimmed);
  if (Option.isNone(maybeSafeHost)) {
    return Option.none();
  }
  return Option.some({ kind: "exact", host: maybeSafeHost.value });
}

/** Returns `true` iff `rawPattern` is a valid exact hostname or single-level `*.example.com` wildcard pattern. */
export function isValidAllowedHostPattern(rawPattern: string): boolean {
  return Option.isSome(normalizeAllowedHostPattern(rawPattern));
}

interface CompiledAllowedHosts {
  readonly exactHosts: ReadonlySet<string>;
  readonly wildcardBaseDomains: ReadonlySet<string>;
}

const compileAllowedHosts = (allowedHosts: Iterable<string>, maybeVerifiedConnectionHost: Option.Option<string>): CompiledAllowedHosts => {
  const exactHosts = new Set<string>();
  const wildcardBaseDomains = new Set<string>();
  for (const rawEntry of allowedHosts) {
    const maybeRule = normalizeAllowedHostPattern(rawEntry);
    if (Option.isNone(maybeRule)) {
      continue;
    }
    if (maybeRule.value.kind === "exact") {
      exactHosts.add(maybeRule.value.host);
    } else {
      wildcardBaseDomains.add(maybeRule.value.baseDomain);
    }
  }
  if (Option.isSome(maybeVerifiedConnectionHost)) {
    const maybeDynamicHost = normalizeSafeOutboundHost(maybeVerifiedConnectionHost.value);
    if (Option.isSome(maybeDynamicHost)) {
      exactHosts.add(maybeDynamicHost.value);
    }
  }
  return { exactHosts, wildcardBaseDomains };
};

const matchesCompiledAllowedHosts = (normalizedHost: string, compiled: CompiledAllowedHosts): boolean => {
  if (compiled.exactHosts.has(normalizedHost)) {
    return true;
  }
  const firstDot = normalizedHost.indexOf(".");
  if (firstDot <= 0) {
    return false;
  }
  return compiled.wildcardBaseDomains.has(normalizedHost.slice(firstDot + 1));
};

export type GlobalOutboundRefusalReason =
  | "invalid_url"
  | "insecure_scheme"
  | "credentials_not_allowed"
  | "non_default_port"
  | "forbidden_host"
  | "host_not_allowed";

export interface GlobalOutboundAllowed {
  readonly allowed: true;
  readonly host: string;
}

export interface GlobalOutboundRefused {
  readonly allowed: false;
  readonly reason: GlobalOutboundRefusalReason;
}

export type GlobalOutboundEvaluation = GlobalOutboundAllowed | GlobalOutboundRefused;

const rawHttpsAuthorityHasUserinfo = (rawUrl: string): boolean => {
  const schemeSeparatorIndex = rawUrl.indexOf("://");
  if (schemeSeparatorIndex < 0) {
    return false;
  }
  const afterScheme = rawUrl.slice(schemeSeparatorIndex + 3);
  let authorityEnd = afterScheme.length;
  for (let index = 0; index < afterScheme.length; index += 1) {
    const ch = afterScheme.charAt(index);
    if (ch === "/" || ch === "?" || ch === "#" || ch === "\\") {
      authorityEnd = index;
      break;
    }
  }
  return afterScheme.slice(0, authorityEnd).includes("@");
};

const evaluateOutboundUrlWithCompiled = (rawUrl: string, compiled: CompiledAllowedHosts): GlobalOutboundEvaluation => {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: "invalid_url" };
  }
  if (parsed.protocol !== "https:") {
    return { allowed: false, reason: "insecure_scheme" };
  }
  if (parsed.username !== "" || parsed.password !== "" || rawHttpsAuthorityHasUserinfo(rawUrl)) {
    return { allowed: false, reason: "credentials_not_allowed" };
  }
  if (parsed.port !== "") {
    return { allowed: false, reason: "non_default_port" };
  }
  const maybeSafeHost = normalizeSafeOutboundHost(parsed.hostname);
  if (Option.isNone(maybeSafeHost)) {
    return { allowed: false, reason: "forbidden_host" };
  }
  if (!matchesCompiledAllowedHosts(maybeSafeHost.value, compiled)) {
    return { allowed: false, reason: "host_not_allowed" };
  }
  return { allowed: true, host: maybeSafeHost.value };
};

/** Evaluates whether `rawUrl` satisfies all `globalOutbound` security policies and exact or single-level wildcard allowlist rules. */
export function evaluateOutboundUrl(rawUrl: string, allowedHosts: ReadonlySet<string>): GlobalOutboundEvaluation {
  const compiled = compileAllowedHosts(allowedHosts, Option.none());
  return evaluateOutboundUrlWithCompiled(rawUrl, compiled);
}

export interface GlobalOutboundProxyDeps {
  readonly allowedHosts: ReadonlyArray<string>;
  readonly maybeVerifiedConnectionHost: Option.Option<string>;
  readonly upstreamFetch: (request: Request) => Promise<Response>;
}

function jsonResponse(status: number, body: unknown, extraHeaders: Readonly<Record<string, string>> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

const forbiddenOutboundResponse = (reason: GlobalOutboundRefusalReason): Response => {
  return jsonResponse(403, { ok: false, error: "outbound_host_forbidden", reason });
};

/**
 * Creates a `globalOutbound` proxy enforcing HTTPS-only, no embedded credentials, no non-default ports, no IP literals
 * or private/loopback hosts, and strict membership in `allowedHosts` (exact hosts or single-level `*.example.com`
 * wildcards, plus exact-match `maybeVerifiedConnectionHost` when provided). Refused requests receive HTTP `403` with
 * sanitized JSON and zero upstream calls.
 */
export function createGlobalOutboundProxy(deps: GlobalOutboundProxyDeps): DynamicWorkerOutboundProxy {
  const compiled = compileAllowedHosts(deps.allowedHosts, deps.maybeVerifiedConnectionHost);

  return {
    fetch: async (request: Request): Promise<Response> => {
      const evaluation = evaluateOutboundUrlWithCompiled(request.url, compiled);
      if (!evaluation.allowed) {
        return forbiddenOutboundResponse(evaluation.reason);
      }
      try {
        return await deps.upstreamFetch(request);
      } catch {
        return jsonResponse(502, { ok: false, error: "outbound_fetch_failed" });
      }
    },
  };
}

export type GatewayBudgetScope = "rpc" | "webhook";

export interface GatewayBudgetConsumeInput {
  readonly organizationUuid: string;
  readonly connector: string;
  readonly scope: GatewayBudgetScope;
  readonly nowMs: number;
}

export interface GatewayBudgetAllowed {
  readonly allowed: true;
  readonly remaining: number;
  readonly resetAtMs: number;
}

export interface GatewayBudgetExceeded {
  readonly allowed: false;
  readonly retryAfterSeconds: number;
  readonly resetAtMs: number;
}

export type GatewayBudgetDecision = GatewayBudgetAllowed | GatewayBudgetExceeded;

/** Port enforcing per-org / per-connector call budgets BEFORE secret unsealing or Dynamic Worker loading. */
export interface GatewayBudgetPort {
  consume(input: GatewayBudgetConsumeInput): Promise<GatewayBudgetDecision> | GatewayBudgetDecision;
}

export interface InMemoryGatewayBudgetPortOptions {
  readonly maxCallsPerWindow: number;
  readonly windowMs: number;
}

interface BudgetWindowBucket {
  readonly windowStartMs: number;
  readonly count: number;
}

/** Creates an in-memory fixed-window per-org / per-connector `GatewayBudgetPort` for unit tests and harnesses. */
export function createInMemoryGatewayBudgetPort(options: InMemoryGatewayBudgetPortOptions): GatewayBudgetPort {
  if (!Number.isInteger(options.maxCallsPerWindow) || options.maxCallsPerWindow < 0) {
    throw new Error("maxCallsPerWindow must be a non-negative integer");
  }
  if (!Number.isInteger(options.windowMs) || options.windowMs < 1) {
    throw new Error("windowMs must be a positive integer");
  }

  const buckets = new Map<string, BudgetWindowBucket>();

  return {
    consume: (input: GatewayBudgetConsumeInput): GatewayBudgetDecision => {
      if (options.maxCallsPerWindow === 0) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(options.windowMs / 1000)),
          resetAtMs: input.nowMs + options.windowMs,
        };
      }
      const key = `${input.scope}:${input.organizationUuid}:${input.connector}`;
      const maybeExisting = Option.fromUndefinedOr(buckets.get(key));
      if (Option.isNone(maybeExisting) || input.nowMs >= maybeExisting.value.windowStartMs + options.windowMs) {
        const resetAtMs = input.nowMs + options.windowMs;
        buckets.set(key, { windowStartMs: input.nowMs, count: 1 });
        return {
          allowed: true,
          remaining: options.maxCallsPerWindow - 1,
          resetAtMs,
        };
      }

      const existing = maybeExisting.value;
      const resetAtMs = existing.windowStartMs + options.windowMs;
      if (existing.count >= options.maxCallsPerWindow) {
        const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - input.nowMs) / 1000));
        return {
          allowed: false,
          retryAfterSeconds,
          resetAtMs,
        };
      }

      const nextCount = existing.count + 1;
      buckets.set(key, { windowStartMs: existing.windowStartMs, count: nextCount });
      return {
        allowed: true,
        remaining: options.maxCallsPerWindow - nextCount,
        resetAtMs,
      };
    },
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
  | SandboxedConnectorInvocationOk
  | SandboxedConnectorInvocationRefused
  | SandboxedConnectorInvocationBudgetExceeded
  | SandboxedConnectorInvocationError;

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
  return {
    ...outcome,
    message: sanitizedFailureMessageForCode(outcome.code),
  };
};

/**
 * Trusted Gateway connector invocation via Cloudflare `env.LOADER`.
 *
 * Strictly enforces:
 * 1. Cross-org / cross-connector / active-mapping checks BEFORE budget, unseal, or isolate load.
 * 2. Hard V8 limit validation and dynamic connection host policy validation.
 * 3. Per-org / per-connector budget consumption BEFORE unsealing any secret or calling `env.LOADER.get` (returns `429`).
 * 4. Single-connection credential unsealing with strict `(organizationUuid, connector, connectionId)` verification.
 * 5. Zero-binding (`env: {}`) Dynamic Worker invocation at `${connector}@${version}` with scoped `globalOutbound` proxy.
 * 6. Bounded response parsing, cross-org side-effect verification, and sanitized errors with zero secret leakage.
 */
export async function invokeSandboxedConnector(input: InvokeSandboxedConnectorInput): Promise<SandboxedConnectorInvocationResult> {
  if (!GATEWAY_UUID_PATTERN.test(input.context.organization) || !WEBHOOK_CONNECTOR_SLUG_PATTERN.test(input.context.connector)) {
    return {
      status: "error",
      httpStatus: 400,
      code: "invalid_request",
      message: "Invalid organization or connector identifier",
      retryable: false,
    };
  }

  if (!input.mapping.active || input.mapping.organizationUuid !== input.context.organization) {
    return { status: "refused", httpStatus: 200, reason: GATEWAY_NO_CONNECTION_REFUSAL.reason };
  }
  if (input.mapping.connector !== input.context.connector || input.bundle.connector !== input.context.connector) {
    return { status: "refused", httpStatus: 200, reason: GATEWAY_NO_CONNECTION_REFUSAL.reason };
  }

  if (!isValidBundle(input.bundle)) {
    return {
      status: "error",
      httpStatus: 500,
      code: "internal_error",
      message: "Invalid connector isolate bundle",
      retryable: false,
    };
  }

  const limits = Option.getOrElse(input.maybeLimits, () => DEFAULT_CONNECTOR_LIMITS);
  if (!isValidConnectorLimits(limits)) {
    return {
      status: "error",
      httpStatus: 400,
      code: "invalid_request",
      message: "Invalid isolate resource limits",
      retryable: false,
    };
  }

  if (Option.isSome(input.maybeVerifiedConnectionHost)) {
    if (!input.bundle.allowDynamicConnectionHost) {
      return {
        status: "error",
        httpStatus: 403,
        code: "unsupported_target",
        message: "Dynamic connection host is not enabled for this connector",
        retryable: false,
      };
    }
    if (Option.isNone(normalizeSafeOutboundHost(input.maybeVerifiedConnectionHost.value))) {
      return {
        status: "error",
        httpStatus: 403,
        code: "invalid_request",
        message: "Connection host is forbidden",
        retryable: false,
      };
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
    return {
      status: "error",
      httpStatus: 503,
      code: "internal_error",
      message: "Call budget enforcement unavailable",
      retryable: true,
    };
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
      return {
        status: "error",
        httpStatus: 500,
        code: "internal_error",
        message: "Credential unseal failed",
        retryable: false,
      };
    }

    if (unsealResult.status === "not_found") {
      return {
        status: "refused",
        httpStatus: 200,
        reason: GATEWAY_NO_CONNECTION_REFUSAL.reason,
      };
    }
    if (unsealResult.status === "unreadable") {
      return {
        status: "error",
        httpStatus: 500,
        code: "internal_error",
        message: "Credential unreadable",
        retryable: false,
      };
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

  const isolateRequest = new Request(`${GATEWAY_DYNAMIC_ISOLATE_ORIGIN}${GATEWAY_DYNAMIC_INVOKE_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: serializedInvocationBody,
  });

  let isolateResponse: Response;
  try {
    const stub = input.loader.get(isolateKey, () => isolateConfig);
    isolateResponse = await stub.getEntrypoint().fetch(isolateRequest);
  } catch {
    return {
      status: "error",
      httpStatus: 502,
      code: "internal_error",
      message: "Connector isolate execution failed",
      retryable: true,
    };
  }

  if (isolateResponse.status !== 200) {
    await cancelResponseBody(isolateResponse);
    return {
      status: "error",
      httpStatus: 502,
      code: "internal_error",
      message: "Connector isolate returned an error",
      retryable: true,
    };
  }

  const maxResponseBytes = Option.getOrElse(input.maybeMaxResponseBytes, () => GATEWAY_DYNAMIC_DEFAULT_MAX_RESPONSE_BYTES);
  let bodyResult: BoundedBodyReadResult;
  try {
    bodyResult = await readBoundedResponseBody(isolateResponse, maxResponseBytes);
  } catch {
    return {
      status: "error",
      httpStatus: 502,
      code: "internal_error",
      message: "Connector isolate response read failed",
      retryable: true,
    };
  }

  if (bodyResult.status !== "ok") {
    return {
      status: "error",
      httpStatus: 502,
      code: "internal_error",
      message: "Connector isolate returned an invalid response",
      retryable: false,
    };
  }

  const parsedBody = parseUtf8JsonBody(bodyResult.bytes);
  if (!parsedBody.ok) {
    return {
      status: "error",
      httpStatus: 502,
      code: "internal_error",
      message: "Connector isolate returned invalid JSON",
      retryable: false,
    };
  }

  const maybeOutcome = tryDecodeConnectorRpcOutcome(parsedBody.value);
  if (Option.isNone(maybeOutcome)) {
    return {
      status: "error",
      httpStatus: 502,
      code: "internal_error",
      message: "Connector isolate returned malformed outcome",
      retryable: false,
    };
  }

  if (!sideEffectsBelongToOrganization(maybeOutcome.value.sideEffects, input.context.organization)) {
    return {
      status: "error",
      httpStatus: 500,
      code: "internal_error",
      message: "Connector isolate emitted invalid side effects",
      retryable: false,
    };
  }

  return {
    status: "ok",
    httpStatus: 200,
    outcome: sanitizeOutcomeFailureMessage(maybeOutcome.value),
  };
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
        return {
          status: "failed",
          code: "connector_not_found",
          message: "Connector bundle not found",
          retryable: false,
          sideEffects: EMPTY_SIDE_EFFECTS,
        };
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
        return {
          status: "refused",
          reason: result.reason,
          sideEffects: EMPTY_SIDE_EFFECTS,
        };
      }
      return {
        status: "failed",
        code: result.code,
        message: result.message,
        retryable: result.retryable,
        sideEffects: EMPTY_SIDE_EFFECTS,
      };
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
  const chunkSize = 0x8000;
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
 *
 * Invokes `events.receive` via `env.LOADER.get("${connector}@${version}:webhook", ...)` with:
 * - `env: {}` (zero bindings)
 * - tight `cpuMs` (clamped to `1..50` ms)
 * - `limits.subRequests === 0` (hard-coded)
 * - `globalOutbound === null` (`DISABLED_GLOBAL_OUTBOUND` — strictly zero outbound network)
 * - ONLY the target webhook secret passed to the isolate
 * - Forged, invalid, or erroring payloads dropped with 0 Convex/downstream calls and zero secret leakage.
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
    if (Option.isNone(resolvedSecret.maybeOrganizationUuid) || resolvedSecret.maybeOrganizationUuid.value !== input.maybeOrganizationUuid.value) {
      return { status: "refused", httpStatus: 403, error: "webhook_tenant_mismatch", forwardedCount: 0 };
    }
  }

  const isolateKey = formatWebhookIsolateKey(input.bundle.connector, input.bundle.version);
  const isolateConfig = buildDynamicWorkerConfig({
    bundle: input.bundle,
    limits: {
      cpuMs: webhookCpuMs,
      subRequests: GATEWAY_WEBHOOK_SUB_REQUESTS,
    },
    maybeGlobalOutbound: Option.none(),
  });

  const isolateRequest = new Request(`${GATEWAY_DYNAMIC_ISOLATE_ORIGIN}${GATEWAY_DYNAMIC_WEBHOOK_RECEIVE_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      connector: input.connector,
      deliveryId: input.deliveryId,
      headers: headersToRecord(input.headers),
      rawBodyBase64: bytesToBase64(input.rawBody),
      webhookSecret: resolvedSecret.secret,
    }),
  });

  let isolateResponse: Response;
  try {
    const stub = input.loader.get(isolateKey, () => isolateConfig);
    isolateResponse = await stub.getEntrypoint().fetch(isolateRequest);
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

  return {
    status: "verified",
    httpStatus: 200,
    events: reply.events,
    forwardedCount: reply.events.length,
  };
}

/** Authoritative Cloudflare D1 DDL for immutable connector ESM bundles stored in R2 (`CONNECTOR_BUNDLES`). */
export const GATEWAY_CONNECTOR_BUNDLES_D1_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS connector_bundles (
  package_name TEXT NOT NULL,
  version TEXT NOT NULL,
  connector TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  bundle_sha256 TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  allowed_hosts_json TEXT NOT NULL,
  webhook_ingress_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('ready', 'failed', 'superseded')),
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (package_name, version)
);

CREATE INDEX IF NOT EXISTS idx_connector_bundles_connector_status
  ON connector_bundles (connector, status, updated_at DESC);`;

const FIND_CONNECTOR_BUNDLE_SQL = `SELECT
  package_name, version, connector, r2_key, bundle_sha256, manifest_json,
  allowed_hosts_json, webhook_ingress_json, status, error_message, created_at, updated_at
FROM connector_bundles
WHERE package_name = ? AND version = ?
LIMIT 1`;

const FIND_LATEST_LOADABLE_BUNDLE_BY_CONNECTOR_SQL = `SELECT
  package_name, version, connector, r2_key, bundle_sha256, manifest_json,
  allowed_hosts_json, webhook_ingress_json, status, error_message, created_at, updated_at
FROM connector_bundles
WHERE connector = ? AND status IN ('ready', 'superseded')
ORDER BY CASE WHEN status = 'ready' THEN 0 ELSE 1 END ASC, updated_at DESC, version DESC
LIMIT 1`;

export const ConnectorBundleStatusSchema = Schema.Literals(["ready", "failed", "superseded"]);
export type ConnectorBundleStatus = typeof ConnectorBundleStatusSchema.Type;

/** Returns `true` iff `status` is an immutable loadable bundle status (`"ready"` or `"superseded"`); refuses `"failed"`. */
export function isLoadableConnectorBundleStatus(status: ConnectorBundleStatus): boolean {
  return status === "ready" || status === "superseded";
}

export interface FormatConnectorBundleR2KeyInput {
  readonly packageName: string;
  readonly version: string;
  readonly bundleSha256: string;
}

const isValidBundlePackageName = (value: string): boolean => {
  if (value.length === 0 || value.length > MAX_NPM_PACKAGE_NAME_LENGTH || value.includes("..")) {
    return false;
  }
  return GATEWAY_READINESS_PACKAGE_NAME_PATTERN.test(value);
};

const isValidBundleVersion = (value: string): boolean => {
  if (value.includes("..")) {
    return false;
  }
  return GATEWAY_DYNAMIC_VERSION_PATTERN.test(value);
};

/** Formats the canonical immutable R2 key `connectors/${packageName}/${version}/${bundleSha256}/worker.mjs`. */
export function formatConnectorBundleR2Key(input: FormatConnectorBundleR2KeyInput): string {
  if (!isValidBundlePackageName(input.packageName)) {
    throw new Error("Invalid connector bundle packageName");
  }
  if (!isValidBundleVersion(input.version)) {
    throw new Error("Invalid connector bundle version");
  }
  if (!GATEWAY_BUNDLE_SHA256_PATTERN.test(input.bundleSha256)) {
    throw new Error("Invalid connector bundle bundleSha256");
  }
  return `connectors/${input.packageName}/${input.version}/${input.bundleSha256}/${GATEWAY_CONNECTOR_BUNDLE_MAIN_MODULE}`;
}

export interface ConnectorBundleRecord {
  readonly packageName: string;
  readonly version: string;
  readonly connector: string;
  readonly r2Key: string;
  readonly bundleSha256: string;
  readonly manifestJson: string;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly maybeWebhookIngressJson: Option.Option<string>;
  readonly status: ConnectorBundleStatus;
  readonly maybeErrorMessage: Option.Option<string>;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const filterBundlePackageName = (value: string): boolean | string => {
  return isValidBundlePackageName(value) ? true : `package_name ${JSON.stringify(value)} is invalid`;
};

const filterBundleVersion = (value: string): boolean | string => {
  return isValidBundleVersion(value) ? true : `version ${JSON.stringify(value)} is invalid`;
};

const filterBundleConnector = (value: string): boolean | string => {
  return WEBHOOK_CONNECTOR_SLUG_PATTERN.test(value) ? true : `connector ${JSON.stringify(value)} is invalid`;
};

const filterBundleSha256 = (value: string): boolean | string => {
  return GATEWAY_BUNDLE_SHA256_PATTERN.test(value) ? true : `bundle_sha256 ${JSON.stringify(value)} must be 64 lowercase hex chars`;
};

const BundlePackageNameSchema = Schema.String.check(Schema.makeFilter(filterBundlePackageName));
const BundleVersionSchema = Schema.String.check(Schema.makeFilter(filterBundleVersion));
const BundleConnectorSlugSchema = Schema.String.check(Schema.makeFilter(filterBundleConnector));
const BundleSha256Schema = Schema.String.check(Schema.makeFilter(filterBundleSha256));

const BundleNonBlankStringSchema = Schema.String.check(Schema.makeFilter((value) => (value.trim().length > 0 ? true : "must be a non-empty string")));

const BundleFiniteNumberSchema = Schema.Number.check(Schema.makeFilter((value) => (Number.isFinite(value) ? true : "must be a finite number")));

const ConnectorBundleCoreRowSchema = Schema.Struct({
  package_name: BundlePackageNameSchema,
  version: BundleVersionSchema,
  connector: BundleConnectorSlugSchema,
  r2_key: BundleNonBlankStringSchema,
  bundle_sha256: BundleSha256Schema,
  manifest_json: BundleNonBlankStringSchema,
  allowed_hosts_json: BundleNonBlankStringSchema,
  status: ConnectorBundleStatusSchema,
  created_at: BundleFiniteNumberSchema,
  updated_at: BundleFiniteNumberSchema,
});

const decodeConnectorBundleCoreRow = Schema.decodeUnknownSync(ConnectorBundleCoreRowSchema);
const AllowedHostsArraySchema = Schema.Array(Schema.String);
const decodeAllowedHostsArray = Schema.decodeUnknownSync(AllowedHostsArraySchema);

const readOptionalNullableStringField = (rawRow: object, key: string): Option.Option<string> => {
  for (const [entryKey, rawValue] of Object.entries(rawRow)) {
    if (entryKey !== key) {
      continue;
    }
    const maybeValue = Option.fromNullishOr(rawValue);
    if (Option.isNone(maybeValue)) {
      return Option.none();
    }
    if (typeof maybeValue.value !== "string") {
      throw new Error(`Expected string or empty value for ${key}`);
    }
    const trimmed = maybeValue.value.trim();
    return trimmed.length > 0 ? Option.some(maybeValue.value) : Option.none();
  }
  return Option.none();
};

const parseValidJsonString = (rawJson: string, label: string): unknown => {
  try {
    return parseJsonUnknown(rawJson);
  } catch {
    throw new Error(`Invalid JSON in ${label}`);
  }
};

/** Strictly decodes and validates a D1 `connector_bundles` row, verifying canonical `r2_key` and `allowed_hosts_json`. */
export function decodeConnectorBundleRow(rawRow: unknown): ConnectorBundleRecord {
  if (!Predicate.isObject(rawRow) || Array.isArray(rawRow)) {
    throw new Error("connector_bundles row must be an object");
  }
  const core = decodeConnectorBundleCoreRow(rawRow);
  const expectedR2Key = formatConnectorBundleR2Key({
    packageName: core.package_name,
    version: core.version,
    bundleSha256: core.bundle_sha256,
  });
  if (core.r2_key !== expectedR2Key) {
    throw new Error("connector_bundles r2_key does not match canonical package_name/version/bundle_sha256 key");
  }

  parseValidJsonString(core.manifest_json, "manifest_json");
  const rawAllowedHosts = decodeAllowedHostsArray(parseValidJsonString(core.allowed_hosts_json, "allowed_hosts_json"));
  const normalizedAllowedHosts: Array<string> = [];
  for (const hostPattern of rawAllowedHosts) {
    const maybeRule = normalizeAllowedHostPattern(hostPattern);
    if (Option.isNone(maybeRule)) {
      throw new Error(`Invalid allowed_hosts_json entry ${JSON.stringify(hostPattern)}`);
    }
    normalizedAllowedHosts.push(maybeRule.value.kind === "exact" ? maybeRule.value.host : `*.${maybeRule.value.baseDomain}`);
  }

  const maybeWebhookIngressJson = readOptionalNullableStringField(rawRow, "webhook_ingress_json");
  if (Option.isSome(maybeWebhookIngressJson)) {
    parseValidJsonString(maybeWebhookIngressJson.value, "webhook_ingress_json");
  }
  const maybeErrorMessage = readOptionalNullableStringField(rawRow, "error_message");

  return {
    packageName: core.package_name,
    version: core.version,
    connector: core.connector,
    r2Key: core.r2_key,
    bundleSha256: core.bundle_sha256,
    manifestJson: core.manifest_json,
    allowedHosts: normalizedAllowedHosts,
    maybeWebhookIngressJson,
    status: core.status,
    maybeErrorMessage,
    createdAt: core.created_at,
    updatedAt: core.updated_at,
  };
}

/** Minimal structural subset of a Cloudflare R2 object returned by `CONNECTOR_BUNDLES.get(key)`. */
export interface R2BundleObject {
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** Minimal structural subset of Cloudflare's `CONNECTOR_BUNDLES` R2 bucket binding. */
export interface R2BundleBucket {
  get(key: string): Promise<unknown>;
}

export interface ConnectorBundleLoadOk {
  readonly status: "ok";
  readonly record: ConnectorBundleRecord;
  readonly bundle: ConnectorIsolateBundle;
}

export interface ConnectorBundleLoadNotFound {
  readonly status: "not_found";
}

export interface ConnectorBundleLoadRefusedFailed {
  readonly status: "refused_failed_bundle";
  readonly record: ConnectorBundleRecord;
}

export interface ConnectorBundleLoadInvalidRecord {
  readonly status: "invalid_record";
}

export interface ConnectorBundleLoadObjectMissing {
  readonly status: "r2_object_missing";
}

export interface ConnectorBundleLoadIntegrityMismatch {
  readonly status: "integrity_mismatch";
}

export type ConnectorBundleLoadResult =
  | ConnectorBundleLoadOk
  | ConnectorBundleLoadNotFound
  | ConnectorBundleLoadRefusedFailed
  | ConnectorBundleLoadInvalidRecord
  | ConnectorBundleLoadObjectMissing
  | ConnectorBundleLoadIntegrityMismatch;

export interface ConnectorBundleStore {
  findBundleRecord(packageName: string, version: string): Promise<Option.Option<ConnectorBundleRecord>>;
  findLatestLoadableBundleRecordByConnector(connector: string): Promise<Option.Option<ConnectorBundleRecord>>;
  loadIsolateBundle(packageName: string, version: string): Promise<ConnectorBundleLoadResult>;
}

export interface D1R2ConnectorBundleStoreDeps {
  readonly db: SqlDatabase;
  readonly bucket: R2BundleBucket;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: ReadonlyArray<string>;
}

const isRowAbsent = (row: unknown): boolean => Option.isNone(Option.fromNullishOr(row));

const isR2BundleObject = (value: unknown): value is R2BundleObject => {
  return Predicate.isObject(value) && Predicate.hasProperty(value, "arrayBuffer") && typeof value.arrayBuffer === "function";
};

const manifestAllowsDynamicConnectionHost = (manifestJson: string): boolean => {
  try {
    const parsed = parseJsonUnknown(manifestJson);
    if (!Predicate.isObject(parsed) || Array.isArray(parsed)) {
      return false;
    }
    return Predicate.hasProperty(parsed, "allowDynamicConnectionHost") && parsed.allowDynamicConnectionHost === true;
  } catch {
    return false;
  }
};

/**
 * Creates a Cloudflare D1 + R2 (`CONNECTOR_BUNDLES`) immutable bundle store.
 * Loads ONLY `"ready"` / `"superseded"` bundles, refuses `"failed"` bundles before any R2 read, and verifies SHA-256
 * integrity of the R2 `worker.mjs` payload against `bundle_sha256`.
 */
export function createD1R2ConnectorBundleStore(deps: D1R2ConnectorBundleStoreDeps): ConnectorBundleStore {
  if (!GATEWAY_DYNAMIC_COMPATIBILITY_DATE_PATTERN.test(deps.compatibilityDate)) {
    throw new Error("Invalid compatibilityDate for connector bundle store");
  }

  return {
    findBundleRecord: async (packageName, version) => {
      if (!isValidBundlePackageName(packageName) || !isValidBundleVersion(version)) {
        return Option.none();
      }
      const statement = deps.db.prepare(FIND_CONNECTOR_BUNDLE_SQL);
      const rawRow = await statement.bind(packageName, version).first();
      if (isRowAbsent(rawRow)) {
        return Option.none();
      }
      return Option.some(decodeConnectorBundleRow(rawRow));
    },

    findLatestLoadableBundleRecordByConnector: async (connector) => {
      if (!WEBHOOK_CONNECTOR_SLUG_PATTERN.test(connector)) {
        return Option.none();
      }
      const statement = deps.db.prepare(FIND_LATEST_LOADABLE_BUNDLE_BY_CONNECTOR_SQL);
      const rawRow = await statement.bind(connector).first();
      if (isRowAbsent(rawRow)) {
        return Option.none();
      }
      const record = decodeConnectorBundleRow(rawRow);
      if (!isLoadableConnectorBundleStatus(record.status)) {
        return Option.none();
      }
      return Option.some(record);
    },

    loadIsolateBundle: async (packageName, version): Promise<ConnectorBundleLoadResult> => {
      if (!isValidBundlePackageName(packageName) || !isValidBundleVersion(version)) {
        return { status: "not_found" };
      }
      const statement = deps.db.prepare(FIND_CONNECTOR_BUNDLE_SQL);
      const rawRow = await statement.bind(packageName, version).first();
      if (isRowAbsent(rawRow)) {
        return { status: "not_found" };
      }

      let record: ConnectorBundleRecord;
      try {
        record = decodeConnectorBundleRow(rawRow);
      } catch {
        return { status: "invalid_record" };
      }

      if (!isLoadableConnectorBundleStatus(record.status)) {
        return { status: "refused_failed_bundle", record };
      }

      const rawObject = await deps.bucket.get(record.r2Key);
      const maybeObject = Option.fromNullishOr(rawObject);
      if (Option.isNone(maybeObject) || !isR2BundleObject(maybeObject.value)) {
        return { status: "r2_object_missing" };
      }

      const rawBytes = new Uint8Array(await maybeObject.value.arrayBuffer());
      const actualSha256 = await sha256Hex(rawBytes);
      if (actualSha256 !== record.bundleSha256) {
        return { status: "integrity_mismatch" };
      }

      let workerSource: string;
      try {
        workerSource = utf8Decoder.decode(rawBytes);
      } catch {
        return { status: "integrity_mismatch" };
      }
      if (workerSource.length === 0) {
        return { status: "integrity_mismatch" };
      }

      const bundle: ConnectorIsolateBundle = {
        connector: record.connector,
        version: record.version,
        compatibilityDate: deps.compatibilityDate,
        compatibilityFlags: [...deps.compatibilityFlags],
        mainModule: GATEWAY_CONNECTOR_BUNDLE_MAIN_MODULE,
        modules: { [GATEWAY_CONNECTOR_BUNDLE_MAIN_MODULE]: workerSource },
        allowedHosts: record.allowedHosts,
        allowDynamicConnectionHost: manifestAllowsDynamicConnectionHost(record.manifestJson),
      };

      return { status: "ok", record, bundle };
    },
  };
}
