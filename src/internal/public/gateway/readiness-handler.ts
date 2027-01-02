import { Option, Predicate, Schema } from "effect";
import { WEBHOOK_CONNECTOR_SLUG_PATTERN } from "../webhook-ingress";
import { GATEWAY_STRICT_PARSE_OPTIONS } from "./protocol";
import { readBoundedRequestBody, type BoundedBodyReadResult } from "./rpc-handler";

/**
 * Internal `ConnectorReadiness` entrypoint handler (`POST /internal/readiness`) for the Connector Gateway Worker.
 *
 * Contract locked with `@jive-sh/edge` (`jive-sh/edge#2`, `jive-abstract-connector#31` PR 3):
 * - `@jive-sh/edge` binds `Cloudflare.WorkerEntrypoint(Cloudflare.Worker.lookup({ name }), "ConnectorReadiness")`
 *   and sends `POST https://gateway.invalid/internal/readiness` with:
 *   `{ packageName, connector, scriptName, dispatchNamespace, entrypoint, readinessPath }`
 *   (strictly omitting any expected `version` so the Gateway must observe the live deployed version directly).
 * - The Gateway strictly validates the request (`GATEWAY_STRICT_PARSE_OPTIONS`), rejects invalid HTTP methods, paths,
 *   content types, oversized bodies, excess fields, and unsafe `readinessPath` values (traversal, scheme/host injection,
 *   query/fragment injection), dispatches an internal readiness probe to the candidate worker in `dispatchNamespace`
 *   through an injected pure `ConnectorReadinessProber`, validates the candidate's HTTP `200` `{ ok: true, version, ... }`
 *   reply, and returns HTTP `200` JSON `{ ok: true, version, scriptName, dispatchNamespace, entrypoint }`.
 * - Every failure mode fails closed with sanitized JSON error codes and zero secret or upstream payload leaks.
 */

export const GATEWAY_READINESS_ENTRYPOINT = "ConnectorReadiness" as const;
export const GATEWAY_READINESS_PATH = "/internal/readiness" as const;
export const GATEWAY_READINESS_CANDIDATE_ORIGIN = "https://connector.invalid" as const;
export const GATEWAY_READINESS_DEFAULT_MAX_BODY_BYTES = 16_384;
export const GATEWAY_READINESS_DEFAULT_CANDIDATE_MAX_BODY_BYTES = 65_536;
export const GATEWAY_READINESS_MAX_PATH_LENGTH = 256;

export const GATEWAY_READINESS_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
export const GATEWAY_READINESS_CLOUDFLARE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/;
export const GATEWAY_READINESS_ENTRYPOINT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/;
export const GATEWAY_READINESS_PATH_PATTERN = /^\/[A-Za-z0-9._~/-]*$/;
export const GATEWAY_READINESS_VERSION_PATTERN = /^[!-~]{1,128}$/;

const DECIMAL_NON_NEGATIVE_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const MAX_NPM_PACKAGE_NAME_LENGTH = 214;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/** Returns `true` iff `value` is a clean canonical root-relative readiness path with no traversal or host/scheme injection. */
export function isValidReadinessPath(value: string): boolean {
  if (value.length === 0 || value.length > GATEWAY_READINESS_MAX_PATH_LENGTH) {
    return false;
  }
  if (!GATEWAY_READINESS_PATH_PATTERN.test(value)) {
    return false;
  }
  if (value.includes("..") || value.includes("//")) {
    return false;
  }
  try {
    const parsed = new URL(value, GATEWAY_READINESS_CANDIDATE_ORIGIN);
    return parsed.origin === GATEWAY_READINESS_CANDIDATE_ORIGIN && parsed.pathname === value && parsed.search === "" && parsed.hash === "";
  } catch {
    return false;
  }
}

const PackageNameSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    value.length <= MAX_NPM_PACKAGE_NAME_LENGTH && GATEWAY_READINESS_PACKAGE_NAME_PATTERN.test(value)
      ? true
      : `packageName ${JSON.stringify(value)} must be a valid npm package name`,
  ),
);

const ConnectorSlugSchema = Schema.String.check(
  Schema.makeFilter((value) => (WEBHOOK_CONNECTOR_SLUG_PATTERN.test(value) ? true : `connector ${JSON.stringify(value)} must be a valid connector slug`)),
);

const CloudflareNameSchema = Schema.String.check(
  Schema.makeFilter((value) => (GATEWAY_READINESS_CLOUDFLARE_NAME_PATTERN.test(value) ? true : `identifier ${JSON.stringify(value)} is invalid`)),
);

const EntrypointNameSchema = Schema.String.check(
  Schema.makeFilter((value) => (GATEWAY_READINESS_ENTRYPOINT_PATTERN.test(value) ? true : `entrypoint ${JSON.stringify(value)} is invalid`)),
);

const ReadinessPathSchema = Schema.String.check(
  Schema.makeFilter((value) => (isValidReadinessPath(value) ? true : `readinessPath ${JSON.stringify(value)} must be a clean root-relative path`)),
);

const CandidateVersionSchema = Schema.String.check(
  Schema.makeFilter((value) => (GATEWAY_READINESS_VERSION_PATTERN.test(value) ? true : `version ${JSON.stringify(value)} must be non-empty`)),
);

/** Strictly validated `POST /internal/readiness` request body (omits expected `version`). */
export const GatewayReadinessRequestSchema = Schema.Struct({
  packageName: PackageNameSchema,
  connector: ConnectorSlugSchema,
  scriptName: CloudflareNameSchema,
  dispatchNamespace: CloudflareNameSchema,
  entrypoint: EntrypointNameSchema,
  readinessPath: ReadinessPathSchema,
});
export type GatewayReadinessRequest = typeof GatewayReadinessRequestSchema.Type;

/** Strictly validated HTTP `200` response body returned by `ConnectorReadiness`. */
export const GatewayReadinessResponseSchema = Schema.Struct({
  ok: Schema.Literal(true),
  version: CandidateVersionSchema,
  scriptName: CloudflareNameSchema,
  dispatchNamespace: CloudflareNameSchema,
  entrypoint: EntrypointNameSchema,
});
export type GatewayReadinessResponse = typeof GatewayReadinessResponseSchema.Type;

export const decodeGatewayReadinessRequest = Schema.decodeUnknownSync(GatewayReadinessRequestSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeGatewayReadinessRequest = Schema.encodeSync(GatewayReadinessRequestSchema);

export const decodeGatewayReadinessResponse = Schema.decodeUnknownSync(GatewayReadinessResponseSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeGatewayReadinessResponse = Schema.encodeSync(GatewayReadinessResponseSchema);

export interface ConnectorReadinessProbeTarget {
  readonly packageName: string;
  readonly connector: string;
  readonly scriptName: string;
  readonly dispatchNamespace: string;
  readonly entrypoint: string;
  readonly readinessPath: string;
}

export type ConnectorReadinessUnavailableReason = "unknown_namespace" | "worker_not_found" | "dispatch_error";

export interface ConnectorReadinessProbeResponse {
  readonly kind: "response";
  readonly response: Response;
}

export interface ConnectorReadinessProbeUnavailable {
  readonly kind: "unavailable";
  readonly reason: ConnectorReadinessUnavailableReason;
}

export type ConnectorReadinessProbeResult = ConnectorReadinessProbeResponse | ConnectorReadinessProbeUnavailable;

/** Pure port for dispatching an internal readiness probe to a candidate connector Worker in a Dispatch Namespace. */
export interface ConnectorReadinessProber {
  probe(target: ConnectorReadinessProbeTarget): Promise<ConnectorReadinessProbeResult>;
}

/** Minimal structural subset of a Cloudflare Worker fetcher returned by `DispatchNamespace.get(...)`. */
export interface DispatchNamespaceFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface DispatchWorkerResolveInput {
  readonly dispatchNamespace: string;
  readonly scriptName: string;
  readonly entrypoint: string;
}

export type DispatchWorkerFetcherResult = Promise<Option.Option<DispatchNamespaceFetcher>> | Option.Option<DispatchNamespaceFetcher>;

export type DispatchWorkerFetcherResolver = (input: DispatchWorkerResolveInput) => DispatchWorkerFetcherResult;

export interface DispatchNamespaceReadinessProberDeps {
  readonly resolveWorkerFetcher: DispatchWorkerFetcherResolver;
  readonly maybeCandidateOrigin: Option.Option<string>;
}

const normalizeCandidateOrigin = (rawOrigin: string): string => {
  const parsed = new URL(rawOrigin);
  if (parsed.protocol !== "https:" || parsed.hostname.length === 0 || parsed.username !== "" || parsed.password !== "") {
    throw new Error("Invalid candidate origin for readiness prober");
  }
  return parsed.origin;
};

/**
 * Creates a `ConnectorReadinessProber` backed by a Cloudflare Workers for Platforms Dispatch Namespace fetcher resolver.
 * Probes the candidate Worker with `GET <candidateOrigin><readinessPath>` and zero secret headers.
 */
export function createDispatchNamespaceReadinessProber(deps: DispatchNamespaceReadinessProberDeps): ConnectorReadinessProber {
  const candidateOrigin = normalizeCandidateOrigin(Option.getOrElse(deps.maybeCandidateOrigin, () => GATEWAY_READINESS_CANDIDATE_ORIGIN));

  return {
    probe: async (target: ConnectorReadinessProbeTarget): Promise<ConnectorReadinessProbeResult> => {
      if (!isValidReadinessPath(target.readinessPath)) {
        return { kind: "unavailable", reason: "dispatch_error" };
      }

      let maybeFetcher: Option.Option<DispatchNamespaceFetcher>;
      try {
        maybeFetcher = await deps.resolveWorkerFetcher({
          dispatchNamespace: target.dispatchNamespace,
          scriptName: target.scriptName,
          entrypoint: target.entrypoint,
        });
      } catch {
        return { kind: "unavailable", reason: "dispatch_error" };
      }

      if (Option.isNone(maybeFetcher)) {
        return { kind: "unavailable", reason: "worker_not_found" };
      }

      const probeUrl = new URL(target.readinessPath, candidateOrigin).toString();
      const probeRequest = new Request(probeUrl, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "X-Jive-Readiness-Connector": target.connector,
          "X-Jive-Readiness-Entrypoint": target.entrypoint,
        },
      });

      try {
        const response = await maybeFetcher.value.fetch(probeRequest);
        return { kind: "response", response };
      } catch {
        return { kind: "unavailable", reason: "dispatch_error" };
      }
    },
  };
}

export interface GatewayReadinessHandlerDeps {
  readonly prober: ConnectorReadinessProber;
  readonly maybeExpectedPath: Option.Option<string>;
  readonly maybeMaxBodyBytes: Option.Option<number>;
  readonly maybeMaxCandidateBodyBytes: Option.Option<number>;
  readonly maybeAllowedDispatchNamespaces: Option.Option<ReadonlyArray<string>>;
}

export interface ConnectorReadinessFetchHandler {
  readonly entrypoint: typeof GATEWAY_READINESS_ENTRYPOINT;
  readonly path: string;
  fetch(request: Request): Promise<Response>;
}

const parseJsonUnknown = (text: string): unknown => JSON.parse(text);

const parseUrlPathname = (url: string): Option.Option<string> => {
  try {
    return Option.some(new URL(url).pathname);
  } catch {
    return Option.none();
  }
};

type ParsedJsonBody = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

const parseUtf8JsonBody = (bytes: Uint8Array): ParsedJsonBody => {
  try {
    const bodyText = utf8Decoder.decode(bytes);
    return { ok: true, value: parseJsonUnknown(bodyText) };
  } catch {
    return { ok: false };
  }
};

const tryDecodeReadinessRequest = (rawJson: unknown): Option.Option<GatewayReadinessRequest> => {
  try {
    return Option.some(decodeGatewayReadinessRequest(rawJson));
  } catch {
    return Option.none();
  }
};

const tryDecodeCandidateVersion = (rawVersion: unknown): Option.Option<string> => {
  try {
    return Option.some(Schema.decodeUnknownSync(CandidateVersionSchema)(rawVersion));
  } catch {
    return Option.none();
  }
};

const isJsonContentType = (headers: Headers): boolean => {
  const maybeContentType = Option.fromNullOr(headers.get("content-type"));
  if (Option.isNone(maybeContentType)) {
    return false;
  }
  const rawMediaType = Option.getOrElse(Option.fromUndefinedOr(maybeContentType.value.split(";")[0]), () => "");
  return rawMediaType.trim().toLowerCase() === "application/json";
};

const jsonResponse = (status: number, body: unknown, extraHeaders: Readonly<Record<string, string>> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });

const cancelResponseBody = async (response: Response): Promise<void> => {
  const maybeBody = Option.fromNullOr(response.body);
  if (Option.isNone(maybeBody)) {
    return;
  }
  try {
    await maybeBody.value.cancel();
  } catch {
    // Ignore cancellation failures while discarding rejected upstream responses.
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
          // Ignore stream cancellation errors after enforcing the candidate body cap.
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

interface CandidateReadyOutcome {
  readonly kind: "ready";
  readonly version: string;
}

interface CandidateNotReadyOutcome {
  readonly kind: "not_ready";
}

interface CandidateMissingVersionOutcome {
  readonly kind: "missing_version";
}

interface CandidateInvalidResponseOutcome {
  readonly kind: "invalid_response";
}

type CandidateValidationOutcome = CandidateReadyOutcome | CandidateNotReadyOutcome | CandidateMissingVersionOutcome | CandidateInvalidResponseOutcome;

const validateCandidateReply = (rawJson: unknown): CandidateValidationOutcome => {
  if (!Predicate.isObject(rawJson) || Array.isArray(rawJson)) {
    return { kind: "invalid_response" };
  }
  if (!Predicate.hasProperty(rawJson, "ok") || typeof rawJson.ok !== "boolean") {
    return { kind: "invalid_response" };
  }
  if (!rawJson.ok) {
    return { kind: "not_ready" };
  }
  if (!Predicate.hasProperty(rawJson, "version")) {
    return { kind: "missing_version" };
  }
  const maybeVersion = tryDecodeCandidateVersion(rawJson.version);
  if (Option.isNone(maybeVersion)) {
    return { kind: "missing_version" };
  }
  return { kind: "ready", version: maybeVersion.value };
};

const unavailableErrorCode = (reason: ConnectorReadinessUnavailableReason): string => {
  if (reason === "unknown_namespace") {
    return "dispatch_namespace_unavailable";
  }
  if (reason === "worker_not_found") {
    return "candidate_worker_unavailable";
  }
  return "candidate_probe_unavailable";
};

/**
 * Creates the Web Fetch handler for the Gateway `ConnectorReadiness` entrypoint (`POST /internal/readiness`).
 * Strictly validates requests, probes the candidate connector Worker via `deps.prober`, verifies `{ ok: true, version }`,
 * and fails closed with sanitized JSON errors on every invalid or unhealthy candidate response.
 */
export function createGatewayReadinessHandler(deps: GatewayReadinessHandlerDeps): (request: Request) => Promise<Response> {
  const expectedPath = Option.getOrElse(deps.maybeExpectedPath, () => GATEWAY_READINESS_PATH);
  const maxBodyBytes = Option.getOrElse(deps.maybeMaxBodyBytes, () => GATEWAY_READINESS_DEFAULT_MAX_BODY_BYTES);
  const maxCandidateBodyBytes = Option.getOrElse(deps.maybeMaxCandidateBodyBytes, () => GATEWAY_READINESS_DEFAULT_CANDIDATE_MAX_BODY_BYTES);
  const maybeAllowedNamespaces = Option.map(deps.maybeAllowedDispatchNamespaces, (namespaces) => new Set(namespaces));

  return async (request: Request): Promise<Response> => {
    if (request.method.toUpperCase() !== "POST") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });
    }

    const maybePathname = parseUrlPathname(request.url);
    if (Option.isNone(maybePathname)) {
      return jsonResponse(400, { ok: false, error: "invalid_url" });
    }
    if (maybePathname.value !== expectedPath) {
      return jsonResponse(404, { ok: false, error: "not_found" });
    }

    if (!isJsonContentType(request.headers)) {
      return jsonResponse(415, { ok: false, error: "unsupported_media_type" });
    }

    const bodyResult = await readBoundedRequestBody(request, maxBodyBytes);
    if (bodyResult.status === "invalid_content_length") {
      return jsonResponse(400, { ok: false, error: "invalid_content_length" });
    }
    if (bodyResult.status === "too_large") {
      return jsonResponse(413, { ok: false, error: "payload_too_large" });
    }

    const parsedBody = parseUtf8JsonBody(bodyResult.bytes);
    if (!parsedBody.ok) {
      return jsonResponse(400, { ok: false, error: "invalid_json" });
    }

    const maybeReadinessRequest = tryDecodeReadinessRequest(parsedBody.value);
    if (Option.isNone(maybeReadinessRequest)) {
      return jsonResponse(400, { ok: false, error: "invalid_request" });
    }
    const readinessRequest = maybeReadinessRequest.value;

    if (Option.isSome(maybeAllowedNamespaces) && !maybeAllowedNamespaces.value.has(readinessRequest.dispatchNamespace)) {
      return jsonResponse(403, { ok: false, error: "dispatch_namespace_not_allowed" });
    }

    let probeResult: ConnectorReadinessProbeResult;
    try {
      probeResult = await deps.prober.probe({
        packageName: readinessRequest.packageName,
        connector: readinessRequest.connector,
        scriptName: readinessRequest.scriptName,
        dispatchNamespace: readinessRequest.dispatchNamespace,
        entrypoint: readinessRequest.entrypoint,
        readinessPath: readinessRequest.readinessPath,
      });
    } catch {
      return jsonResponse(502, { ok: false, error: "candidate_probe_failed" });
    }

    if (probeResult.kind === "unavailable") {
      return jsonResponse(503, { ok: false, error: unavailableErrorCode(probeResult.reason) });
    }

    const candidateResponse = probeResult.response;
    if (candidateResponse.status !== 200) {
      await cancelResponseBody(candidateResponse);
      return jsonResponse(502, { ok: false, error: "candidate_non_200" });
    }

    let candidateBodyResult: BoundedBodyReadResult;
    try {
      candidateBodyResult = await readBoundedResponseBody(candidateResponse, maxCandidateBodyBytes);
    } catch {
      return jsonResponse(502, { ok: false, error: "candidate_probe_failed" });
    }

    if (candidateBodyResult.status !== "ok") {
      return jsonResponse(502, { ok: false, error: "candidate_invalid_response" });
    }

    const parsedCandidateBody = parseUtf8JsonBody(candidateBodyResult.bytes);
    if (!parsedCandidateBody.ok) {
      return jsonResponse(502, { ok: false, error: "candidate_invalid_response" });
    }

    const candidateValidation = validateCandidateReply(parsedCandidateBody.value);
    if (candidateValidation.kind === "not_ready") {
      return jsonResponse(503, { ok: false, error: "candidate_not_ready" });
    }
    if (candidateValidation.kind === "missing_version") {
      return jsonResponse(502, { ok: false, error: "candidate_missing_version" });
    }
    if (candidateValidation.kind === "invalid_response") {
      return jsonResponse(502, { ok: false, error: "candidate_invalid_response" });
    }

    const readyResponse: GatewayReadinessResponse = {
      ok: true,
      version: candidateValidation.version,
      scriptName: readinessRequest.scriptName,
      dispatchNamespace: readinessRequest.dispatchNamespace,
      entrypoint: readinessRequest.entrypoint,
    };
    return jsonResponse(200, encodeGatewayReadinessResponse(readyResponse));
  };
}

/** Creates a `ConnectorReadiness` WorkerEntrypoint-compatible fetch wrapper bound to `POST /internal/readiness`. */
export function createConnectorReadinessEntrypoint(deps: GatewayReadinessHandlerDeps): ConnectorReadinessFetchHandler {
  const path = Option.getOrElse(deps.maybeExpectedPath, () => GATEWAY_READINESS_PATH);
  const fetch = createGatewayReadinessHandler(deps);
  return {
    entrypoint: GATEWAY_READINESS_ENTRYPOINT,
    path,
    fetch,
  };
}
