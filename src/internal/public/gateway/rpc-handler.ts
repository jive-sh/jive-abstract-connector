import { Option } from "effect";
import { signGatewayRequest, verifyGatewayRequest, type GatewayKeyResolver, type GatewayNonceStore, type GatewaySigningKey } from "./auth";
import type { GatewayMappingStore, OrganizationCallbackTarget, OrgConnectorMapping } from "./mapping";
import {
  decodeGatewayRpcRequest,
  encodeGatewayEventsCallbackRequest,
  encodeGatewayProjectionSyncCallbackRequest,
  encodeGatewayRpcResponse,
  GATEWAY_NO_CONNECTION_REFUSAL,
  GATEWAY_PROTOCOL_VERSION,
  type ConnectionProjectionDelta,
  type ConnectorRpcOutcome,
  type GatewayEventsCallbackRequest,
  type GatewayProjectionSyncCallbackRequest,
  type GatewayRpcRequest,
  type GatewayRpcResponse,
  type RpcCallContext,
} from "./protocol";

/**
 * Authenticated Org -> Gateway `POST /v1/rpc` Web Fetch handler and signed Gateway -> Org callback client.
 *
 * Enforces strict fail-closed request handling:
 * 1. `POST` method, `application/json` content type, and bounded streaming body read (`256 KiB` default cap).
 * 2. Mutual auth verification (`org->gateway`) via `verifyGatewayRequest` (HMAC-SHA256 / Ed25519 + clock skew + nonce).
 * 3. Strict schema decode of `GatewayRpcRequest` (rejecting malformed JSON and excess properties).
 * 4. Authenticated `orgUuid` claim cross-check against `request.organization` (`403` on mismatch).
 * 5. Authoritative D1 mapping gate (`findOrgConnectorMapping`): missing or inactive mappings return uniform HTTP `200`
 *    with `GATEWAY_NO_CONNECTION_REFUSAL`, never leaking connector installation or org existence across tenants.
 * 6. Dispatch to the injected `ConnectorWorkerDispatcher` with trusted `RpcCallContext` and `OrgConnectorMapping`
 *    (carrying `organizationSlug` for existing `AAD = JSON.stringify([organization, system])` blobs).
 * 7. Signed Gateway -> Org side-effect delivery (`projectionDeltas` and `events`) with cross-org delta verification.
 */

export const GATEWAY_RPC_PATH = "/v1/rpc";
export const GATEWAY_RPC_DEFAULT_MAX_BODY_BYTES = 262_144;
export const GATEWAY_CALLBACK_EVENTS_PATH = "/internal/connectors/events";
export const GATEWAY_CALLBACK_PROJECTION_SYNC_PATH = "/internal/connectors/projection-sync";

const DECIMAL_NON_NEGATIVE_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface BoundedBodyOk {
  readonly status: "ok";
  readonly bytes: Uint8Array;
}

export interface BoundedBodyTooLarge {
  readonly status: "too_large";
}

export interface BoundedBodyInvalidContentLength {
  readonly status: "invalid_content_length";
}

export type BoundedBodyReadResult = BoundedBodyOk | BoundedBodyTooLarge | BoundedBodyInvalidContentLength;

/**
 * Reads a Web Fetch `Request` body up to `maxBodyBytes` without buffering unbounded input in memory.
 * Rejects invalid `Content-Length` headers and streams chunk-by-chunk so chunked transfers cannot bypass the cap.
 */
export async function readBoundedRequestBody(request: Request, maxBodyBytes: number): Promise<BoundedBodyReadResult> {
  const maybeContentLength = Option.fromNullOr(request.headers.get("content-length"));
  if (Option.isSome(maybeContentLength)) {
    const trimmed = maybeContentLength.value.trim();
    if (!DECIMAL_NON_NEGATIVE_PATTERN.test(trimmed)) {
      return { status: "invalid_content_length" };
    }
    const declaredLength = Number(trimmed);
    if (!Number.isSafeInteger(declaredLength) || declaredLength > maxBodyBytes) {
      return { status: "too_large" };
    }
  }

  const maybeBody = Option.fromNullOr(request.body);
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
          // Ignore stream cancellation errors after enforcing the size cap.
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
}

export interface OrganizationCallbackDeliveryResult {
  readonly ok: boolean;
  readonly status: number;
  readonly maybeError: Option.Option<string>;
}

export interface DeliverEventsInput {
  readonly target: OrganizationCallbackTarget;
  readonly payload: GatewayEventsCallbackRequest;
}

export interface DeliverProjectionSyncInput {
  readonly target: OrganizationCallbackTarget;
  readonly payload: GatewayProjectionSyncCallbackRequest;
}

export interface OrganizationCallbackClient {
  deliverEvents(input: DeliverEventsInput): Promise<OrganizationCallbackDeliveryResult>;
  deliverProjectionSync(input: DeliverProjectionSyncInput): Promise<OrganizationCallbackDeliveryResult>;
}

export interface ResolveCallbackSigningKeyInput {
  readonly organizationUuid: string;
  readonly callbackKeyId: string;
  readonly callbackSecretRef: string;
}

export type CallbackSigningKeyResult = Promise<Option.Option<GatewaySigningKey>> | Option.Option<GatewaySigningKey>;

export type CallbackSigningKeyResolver = (input: ResolveCallbackSigningKeyInput) => CallbackSigningKeyResult;

export interface SignedOrganizationCallbackFetchInit {
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface SignedOrganizationCallbackClientDeps {
  readonly resolveSigningKey: CallbackSigningKeyResolver;
  readonly fetchImpl: (url: string, init: SignedOrganizationCallbackFetchInit) => Promise<Response>;
  readonly maybeNowMs: Option.Option<() => number>;
  readonly maybeEventsPath: Option.Option<string>;
  readonly maybeProjectionSyncPath: Option.Option<string>;
}

const resolveCallbackEndpointUrl = (baseUrl: string, endpointPath: string): Option.Option<string> => {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:" || parsed.hostname.length === 0 || parsed.username !== "" || parsed.password !== "") {
      return Option.none();
    }
    const normalizedPath = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
    const trimmedBasePath = parsed.pathname.replace(/\/+$/, "");
    parsed.pathname = trimmedBasePath.endsWith(normalizedPath) ? trimmedBasePath : `${trimmedBasePath}${normalizedPath}`;
    parsed.search = "";
    parsed.hash = "";
    return Option.some(parsed.toString());
  } catch {
    return Option.none();
  }
};

/** Creates an `OrganizationCallbackClient` that signs every outbound `gateway->org` callback via `signGatewayRequest`. */
export function createSignedOrganizationCallbackClient(deps: SignedOrganizationCallbackClientDeps): OrganizationCallbackClient {
  const eventsPath = Option.getOrElse(deps.maybeEventsPath, () => GATEWAY_CALLBACK_EVENTS_PATH);
  const projectionSyncPath = Option.getOrElse(deps.maybeProjectionSyncPath, () => GATEWAY_CALLBACK_PROJECTION_SYNC_PATH);
  const nowMs = (): number => Option.match(deps.maybeNowMs, { onNone: () => Date.now(), onSome: (clock) => clock() });

  async function postSigned(target: OrganizationCallbackTarget, endpointPath: string, serializedBody: string): Promise<OrganizationCallbackDeliveryResult> {
    const maybeEndpointUrl = resolveCallbackEndpointUrl(target.callbackUrl, endpointPath);
    if (Option.isNone(maybeEndpointUrl)) {
      return { ok: false, status: 500, maybeError: Option.some("invalid_callback_url") };
    }
    const maybeSigningKey = await deps.resolveSigningKey({
      organizationUuid: target.organizationUuid,
      callbackKeyId: target.callbackKeyId,
      callbackSecretRef: target.callbackSecretRef,
    });
    if (Option.isNone(maybeSigningKey)) {
      return { ok: false, status: 500, maybeError: Option.some("missing_callback_signing_key") };
    }

    try {
      const authHeaders = await signGatewayRequest({
        direction: "gateway->org",
        method: "POST",
        url: maybeEndpointUrl.value,
        orgUuid: target.organizationUuid,
        body: serializedBody,
        signingKey: maybeSigningKey.value,
        maybeTimestampMs: Option.some(nowMs()),
        maybeNonce: Option.none(),
      });
      const response = await deps.fetchImpl(maybeEndpointUrl.value, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...authHeaders,
        },
        body: serializedBody,
      });
      if (response.ok) {
        return { ok: true, status: response.status, maybeError: Option.none() };
      }
      return { ok: false, status: response.status, maybeError: Option.some(`callback_http_${response.status}`) };
    } catch {
      return { ok: false, status: 502, maybeError: Option.some("callback_delivery_failed") };
    }
  }

  return {
    deliverEvents: async ({ target, payload }) => {
      const serialized = JSON.stringify(encodeGatewayEventsCallbackRequest(payload));
      return await postSigned(target, eventsPath, serialized);
    },
    deliverProjectionSync: async ({ target, payload }) => {
      const serialized = JSON.stringify(encodeGatewayProjectionSyncCallbackRequest(payload));
      return await postSigned(target, projectionSyncPath, serialized);
    },
  };
}

export interface ConnectorWorkerDispatcher {
  dispatch(context: RpcCallContext, args: Readonly<Record<string, unknown>>, mapping: OrgConnectorMapping): Promise<ConnectorRpcOutcome>;
}

export interface GatewayRpcHandlerDeps {
  readonly resolveKey: GatewayKeyResolver;
  readonly nonceStore: GatewayNonceStore;
  readonly mappingStore: GatewayMappingStore;
  readonly dispatcher: ConnectorWorkerDispatcher;
  readonly callbackClient: OrganizationCallbackClient;
  readonly maybeMaxBodyBytes: Option.Option<number>;
  readonly maybeMaxClockSkewMs: Option.Option<number>;
  readonly maybeNonceTtlMs: Option.Option<number>;
  readonly maybeExpectedPath: Option.Option<string>;
  readonly maybeNowMs: Option.Option<() => number>;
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

const tryDecodeRpcRequest = (rawJson: unknown): Option.Option<GatewayRpcRequest> => {
  try {
    return Option.some(decodeGatewayRpcRequest(rawJson));
  } catch {
    return Option.none();
  }
};

const jsonResponse = (status: number, body: unknown, extraHeaders: Readonly<Record<string, string>> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });

const isJsonContentType = (headers: Headers): boolean => {
  const maybeContentType = Option.fromNullOr(headers.get("content-type"));
  if (Option.isNone(maybeContentType)) {
    return false;
  }
  const rawMediaType = Option.getOrElse(Option.fromUndefinedOr(maybeContentType.value.split(";")[0]), () => "");
  return rawMediaType.trim().toLowerCase() === "application/json";
};

const deltaBelongsToOrganization = (delta: ConnectionProjectionDelta, organizationUuid: string): boolean => {
  if (delta.kind === "upsert") {
    return delta.record.organization === organizationUuid;
  }
  return delta.organization === organizationUuid;
};

const maxDeltaSequence = (deltas: ReadonlyArray<ConnectionProjectionDelta>): number => {
  let head = 0;
  for (const delta of deltas) {
    if (delta.sequence > head) {
      head = delta.sequence;
    }
  }
  return head;
};

const callbackTargetFromMapping = (mapping: OrgConnectorMapping): OrganizationCallbackTarget => ({
  organizationUuid: mapping.organizationUuid,
  organizationSlug: mapping.organizationSlug,
  callbackUrl: mapping.callbackUrl,
  callbackKeyId: mapping.callbackKeyId,
  callbackSecretRef: mapping.callbackSecretRef,
});

/** Creates a Web Fetch `POST /v1/rpc` handler enforcing mutual auth, org claim binding, D1 mapping gate, and signed side-effect callbacks. */
export function createGatewayRpcHandler(deps: GatewayRpcHandlerDeps): (request: Request) => Promise<Response> {
  const maxBodyBytes = Option.getOrElse(deps.maybeMaxBodyBytes, () => GATEWAY_RPC_DEFAULT_MAX_BODY_BYTES);
  const expectedPath = Option.getOrElse(deps.maybeExpectedPath, () => GATEWAY_RPC_PATH);

  return async (request: Request): Promise<Response> => {
    if (request.method.toUpperCase() !== "POST") {
      return jsonResponse(405, { error: "method_not_allowed" }, { Allow: "POST" });
    }

    const maybePathname = parseUrlPathname(request.url);
    if (Option.isNone(maybePathname)) {
      return jsonResponse(400, { error: "invalid_url" });
    }
    if (maybePathname.value !== expectedPath) {
      return jsonResponse(404, { error: "not_found" });
    }

    if (!isJsonContentType(request.headers)) {
      return jsonResponse(415, { error: "unsupported_media_type" });
    }

    const bodyResult = await readBoundedRequestBody(request, maxBodyBytes);
    if (bodyResult.status === "invalid_content_length") {
      return jsonResponse(400, { error: "invalid_content_length" });
    }
    if (bodyResult.status === "too_large") {
      return jsonResponse(413, { error: "payload_too_large" });
    }

    const nowMs = Option.match(deps.maybeNowMs, { onNone: () => Date.now(), onSome: (clock) => clock() });
    const authResult = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: bodyResult.bytes,
      resolveKey: deps.resolveKey,
      nonceStore: deps.nonceStore,
      maybeNowMs: Option.some(nowMs),
      maybeMaxClockSkewMs: deps.maybeMaxClockSkewMs,
      maybeNonceTtlMs: deps.maybeNonceTtlMs,
    });
    if (authResult.status === "rejected") {
      return jsonResponse(401, { error: "unauthorized" });
    }

    const parsedBody = parseUtf8JsonBody(bodyResult.bytes);
    if (!parsedBody.ok) {
      return jsonResponse(400, { error: "invalid_json" });
    }

    const maybeRpcRequest = tryDecodeRpcRequest(parsedBody.value);
    if (Option.isNone(maybeRpcRequest)) {
      return jsonResponse(400, { error: "invalid_request" });
    }
    const rpcRequest = maybeRpcRequest.value;

    if (authResult.orgUuid !== rpcRequest.organization) {
      return jsonResponse(403, { error: "organization_mismatch" });
    }

    let maybeMapping: Option.Option<OrgConnectorMapping>;
    try {
      maybeMapping = await deps.mappingStore.findOrgConnectorMapping(rpcRequest.organization, rpcRequest.connector);
    } catch {
      const errorResponse: GatewayRpcResponse = {
        version: GATEWAY_PROTOCOL_VERSION,
        requestId: rpcRequest.requestId,
        status: "error",
        code: "internal_error",
        message: "Internal gateway error",
        retryable: true,
      };
      return jsonResponse(500, encodeGatewayRpcResponse(errorResponse));
    }

    if (Option.isNone(maybeMapping) || !maybeMapping.value.active) {
      const refusal: GatewayRpcResponse = {
        version: GATEWAY_PROTOCOL_VERSION,
        requestId: rpcRequest.requestId,
        ...GATEWAY_NO_CONNECTION_REFUSAL,
      };
      return jsonResponse(200, encodeGatewayRpcResponse(refusal));
    }
    const mapping = maybeMapping.value;

    const callContext: RpcCallContext = {
      requestId: rpcRequest.requestId,
      organization: rpcRequest.organization,
      connector: rpcRequest.connector,
      connection: rpcRequest.connection,
      reach: [],
      method: Option.none(),
      target: rpcRequest.target,
      receivedAt: nowMs,
      idempotencyKey: rpcRequest.idempotencyKey,
    };

    let outcome: ConnectorRpcOutcome;
    try {
      outcome = await deps.dispatcher.dispatch(callContext, rpcRequest.args, mapping);
    } catch {
      const errorResponse: GatewayRpcResponse = {
        version: GATEWAY_PROTOCOL_VERSION,
        requestId: rpcRequest.requestId,
        status: "error",
        code: "internal_error",
        message: "Connector execution failed",
        retryable: true,
      };
      return jsonResponse(500, encodeGatewayRpcResponse(errorResponse));
    }

    const callbackTarget = callbackTargetFromMapping(mapping);
    let maybeProjectionVersion = Option.none<number>();

    if (outcome.sideEffects.projectionDeltas.length > 0) {
      if (!outcome.sideEffects.projectionDeltas.every((delta) => deltaBelongsToOrganization(delta, mapping.organizationUuid))) {
        const crossOrgError: GatewayRpcResponse = {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: rpcRequest.requestId,
          status: "error",
          code: "internal_error",
          message: "Connector emitted invalid side effects",
          retryable: false,
        };
        return jsonResponse(500, encodeGatewayRpcResponse(crossOrgError));
      }

      const headSequence = maxDeltaSequence(outcome.sideEffects.projectionDeltas);
      maybeProjectionVersion = Option.some(headSequence);
      try {
        const delivery = await deps.callbackClient.deliverProjectionSync({
          target: callbackTarget,
          payload: {
            version: GATEWAY_PROTOCOL_VERSION,
            deliveryId: `rpc:${rpcRequest.requestId}:projection`,
            organization: mapping.organizationUuid,
            deltas: outcome.sideEffects.projectionDeltas,
            headSequence,
            sentAt: nowMs,
          },
        });
        if (!delivery.ok) {
          const callbackError: GatewayRpcResponse = {
            version: GATEWAY_PROTOCOL_VERSION,
            requestId: rpcRequest.requestId,
            status: "error",
            code: "upstream_unavailable",
            message: "Organization projection callback delivery failed",
            retryable: true,
          };
          return jsonResponse(502, encodeGatewayRpcResponse(callbackError));
        }
      } catch {
        const callbackError: GatewayRpcResponse = {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: rpcRequest.requestId,
          status: "error",
          code: "upstream_unavailable",
          message: "Organization projection callback delivery failed",
          retryable: true,
        };
        return jsonResponse(502, encodeGatewayRpcResponse(callbackError));
      }
    }

    if (outcome.sideEffects.events.length > 0) {
      const source = rpcRequest.target.kind === "events" && rpcRequest.target.action === "receive" ? "webhook" : "poll";
      try {
        const delivery = await deps.callbackClient.deliverEvents({
          target: callbackTarget,
          payload: {
            version: GATEWAY_PROTOCOL_VERSION,
            deliveryId: `rpc:${rpcRequest.requestId}:events`,
            connector: rpcRequest.connector,
            organization: mapping.organizationUuid,
            connection: rpcRequest.connection,
            source,
            events: outcome.sideEffects.events,
            sentAt: nowMs,
          },
        });
        if (!delivery.ok) {
          const callbackError: GatewayRpcResponse = {
            version: GATEWAY_PROTOCOL_VERSION,
            requestId: rpcRequest.requestId,
            status: "error",
            code: "upstream_unavailable",
            message: "Organization events callback delivery failed",
            retryable: true,
          };
          return jsonResponse(502, encodeGatewayRpcResponse(callbackError));
        }
      } catch {
        const callbackError: GatewayRpcResponse = {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: rpcRequest.requestId,
          status: "error",
          code: "upstream_unavailable",
          message: "Organization events callback delivery failed",
          retryable: true,
        };
        return jsonResponse(502, encodeGatewayRpcResponse(callbackError));
      }
    }

    if (outcome.status === "ok") {
      const okResponse: GatewayRpcResponse = {
        version: GATEWAY_PROTOCOL_VERSION,
        requestId: rpcRequest.requestId,
        status: "ok",
        result: outcome.result,
        projectionVersion: maybeProjectionVersion,
      };
      return jsonResponse(200, encodeGatewayRpcResponse(okResponse));
    }

    if (outcome.status === "refused") {
      const refusedResponse: GatewayRpcResponse = {
        version: GATEWAY_PROTOCOL_VERSION,
        requestId: rpcRequest.requestId,
        status: "refused",
        reason: outcome.reason,
      };
      return jsonResponse(200, encodeGatewayRpcResponse(refusedResponse));
    }

    const failedResponse: GatewayRpcResponse = {
      version: GATEWAY_PROTOCOL_VERSION,
      requestId: rpcRequest.requestId,
      status: "error",
      code: outcome.code,
      message: outcome.message,
      retryable: outcome.retryable,
    };
    return jsonResponse(200, encodeGatewayRpcResponse(failedResponse));
  };
}
