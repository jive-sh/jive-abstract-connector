import { Option, Schema } from "effect";
import { MAX_WEBHOOK_BODY_BYTES, WEBHOOK_CONNECTOR_SLUG_PATTERN } from "../webhook-ingress";
import { sha256Hex, type GatewayNonceStore } from "./auth";
import type { ExternalAccountBinding, GatewayMappingStore, OrganizationCallbackTarget, OrgConnectorMapping } from "./mapping";
import {
  GATEWAY_PROTOCOL_VERSION,
  GATEWAY_STRICT_PARSE_OPTIONS,
  GatewayResourceEventSchema,
  type GatewayEventsCallbackRequest,
  type GatewayResourceEvent,
} from "./protocol";
import { readBoundedRequestBody, type OrganizationCallbackClient } from "./rpc-handler";

/**
 * 10-stage verified webhook ingress handler for `POST /v1/webhooks/:connector`.
 *
 * Strictly enforces signature verification BEFORE any D1/org lookup so forged or unauthenticated traffic can never
 * trigger database reads, tenant lookups, nonce pollution, or organization callbacks:
 *  1. Method (`POST`) + route extraction (`/v1/webhooks/<connector-slug>`) + strict connector slug validation.
 *  2. Bounded streaming raw body read (`1 MiB` default cap -> `413`).
 *  3. Connector webhook adapter registry lookup (`404` on unknown connector, plus optional tighter per-adapter cap).
 *  4. Vendor cryptographic signature verification BEFORE any D1 or org lookup (`401` on invalid/missing signature).
 *  5. Delivery ID replay deduplication via `GatewayNonceStore` (`200` idempotent duplicate response).
 *  6. Extract verified external account / installation key (`202` ignored for non-routable events like pings).
 *  7. Lookup active `ExternalAccountBinding`s in `GatewayMappingStore` (`202` ignored if none; never leaks org state).
 *  8. Verify active `OrgConnectorMapping` for each binding (skip inactive/missing mappings; fail closed).
 *  9. Translate verified raw webhook payload scoped to `(organizationUuid, organizationSlug, connection)` into
 *     schema-validated `GatewayResourceEvent[]`.
 * 10. Sign and deliver `GatewayEventsCallbackRequest` to each org's verified `callbackUrl` via
 *     `OrganizationCallbackClient`, isolating per-org failures and returning `502` if any failed so the vendor retries.
 */

export const GATEWAY_WEBHOOK_ROUTE_PREFIX = "/v1/webhooks/";
export const GATEWAY_WEBHOOK_DEFAULT_MAX_BODY_BYTES = 1_048_576;
export const GATEWAY_WEBHOOK_DEFAULT_DEDUP_TTL_MS = 86_400_000;

const decodeStrictResourceEvent = Schema.decodeUnknownSync(GatewayResourceEventSchema, GATEWAY_STRICT_PARSE_OPTIONS);

export interface WebhookTranslateInput {
  readonly connector: string;
  readonly deliveryId: string;
  readonly externalAccountId: string;
  readonly organizationUuid: string;
  readonly organizationSlug: string;
  readonly connection: string;
  readonly headers: Headers;
  readonly rawBody: Uint8Array;
}

export interface WebhookConnectorAdapter {
  readonly connector: string;
  readonly maybeMaxBodyBytes: Option.Option<number>;
  readonly verifySignature: (headers: Headers, rawBody: Uint8Array) => Promise<boolean> | boolean;
  readonly extractDeliveryId: (headers: Headers, rawBody: Uint8Array) => Promise<Option.Option<string>> | Option.Option<string>;
  readonly extractExternalAccountId: (headers: Headers, rawBody: Uint8Array) => Promise<Option.Option<string>> | Option.Option<string>;
  readonly translateWebhook: (input: WebhookTranslateInput) => Promise<ReadonlyArray<GatewayResourceEvent>> | ReadonlyArray<GatewayResourceEvent>;
}

export interface GatewayWebhookHandlerDeps {
  readonly resolveAdapter: (connector: string) => Option.Option<WebhookConnectorAdapter>;
  readonly mappingStore: GatewayMappingStore;
  readonly dedupStore: GatewayNonceStore;
  readonly callbackClient: OrganizationCallbackClient;
  readonly maybeMaxBodyBytes: Option.Option<number>;
  readonly maybeDedupTtlMs: Option.Option<number>;
  readonly maybeRoutePrefix: Option.Option<string>;
  readonly maybeNowMs: Option.Option<() => number>;
}

interface VerifiedFanoutTarget {
  readonly binding: ExternalAccountBinding;
  readonly mapping: OrgConnectorMapping;
}

const jsonResponse = (status: number, body: unknown, extraHeaders: Readonly<Record<string, string>> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });

const parseUrlPathname = (url: string): Option.Option<string> => {
  try {
    return Option.some(new URL(url).pathname);
  } catch {
    return Option.none();
  }
};

const trimNonBlank = (maybeValue: Option.Option<string>): Option.Option<string> => {
  if (Option.isNone(maybeValue)) {
    return Option.none();
  }
  const trimmed = maybeValue.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
};

const verifyAdapterSignature = async (adapter: WebhookConnectorAdapter, headers: Headers, rawBody: Uint8Array): Promise<boolean> => {
  try {
    return await adapter.verifySignature(headers, rawBody);
  } catch {
    return false;
  }
};

const extractAdapterDeliveryId = async (adapter: WebhookConnectorAdapter, headers: Headers, rawBody: Uint8Array): Promise<Option.Option<string>> => {
  try {
    return trimNonBlank(await adapter.extractDeliveryId(headers, rawBody));
  } catch {
    return Option.none();
  }
};

const isMatchingActiveBinding = (binding: ExternalAccountBinding, connector: string, externalAccountId: string): boolean =>
  binding.active && binding.connector === connector && binding.externalAccountId === externalAccountId;

const callbackTargetFromMapping = (mapping: OrgConnectorMapping): OrganizationCallbackTarget => ({
  organizationUuid: mapping.organizationUuid,
  organizationSlug: mapping.organizationSlug,
  callbackUrl: mapping.callbackUrl,
  callbackKeyId: mapping.callbackKeyId,
  callbackSecretRef: mapping.callbackSecretRef,
});

/** Builds an adapter lookup function keyed by validated lowercase connector slug. */
export function createWebhookAdapterRegistry(adapters: ReadonlyArray<WebhookConnectorAdapter>): (connector: string) => Option.Option<WebhookConnectorAdapter> {
  const byConnector = new Map<string, WebhookConnectorAdapter>();
  for (const adapter of adapters) {
    if (!WEBHOOK_CONNECTOR_SLUG_PATTERN.test(adapter.connector)) {
      throw new Error(`Invalid webhook adapter connector slug ${JSON.stringify(adapter.connector)}`);
    }
    byConnector.set(adapter.connector, adapter);
  }
  return (connector: string) => Option.fromUndefinedOr(byConnector.get(connector));
}

/** Creates a Web Fetch `POST /v1/webhooks/:connector` handler implementing the 10-stage verified webhook pipeline. */
export function createGatewayWebhookHandler(deps: GatewayWebhookHandlerDeps): (request: Request) => Promise<Response> {
  const configuredMaxBodyBytes = Option.getOrElse(deps.maybeMaxBodyBytes, () => GATEWAY_WEBHOOK_DEFAULT_MAX_BODY_BYTES);
  const globalMaxBodyBytes = Math.min(configuredMaxBodyBytes, MAX_WEBHOOK_BODY_BYTES);
  const dedupTtlMs = Option.getOrElse(deps.maybeDedupTtlMs, () => GATEWAY_WEBHOOK_DEFAULT_DEDUP_TTL_MS);
  const rawRoutePrefix = Option.getOrElse(deps.maybeRoutePrefix, () => GATEWAY_WEBHOOK_ROUTE_PREFIX);
  const routePrefix = rawRoutePrefix.endsWith("/") ? rawRoutePrefix : `${rawRoutePrefix}/`;

  return async (request: Request): Promise<Response> => {
    // Stage 1: Method + route extraction + strict connector slug validation.
    if (request.method.toUpperCase() !== "POST") {
      return jsonResponse(405, { error: "method_not_allowed" }, { Allow: "POST" });
    }

    const maybePathname = parseUrlPathname(request.url);
    if (Option.isNone(maybePathname)) {
      return jsonResponse(400, { error: "invalid_url" });
    }
    if (!maybePathname.value.startsWith(routePrefix)) {
      return jsonResponse(404, { error: "not_found" });
    }
    const connector = maybePathname.value.slice(routePrefix.length);
    if (!WEBHOOK_CONNECTOR_SLUG_PATTERN.test(connector)) {
      return jsonResponse(400, { error: "invalid_connector_slug" });
    }

    // Stage 2: Bounded streaming raw body read.
    const bodyResult = await readBoundedRequestBody(request, globalMaxBodyBytes);
    if (bodyResult.status === "invalid_content_length") {
      return jsonResponse(400, { error: "invalid_content_length" });
    }
    if (bodyResult.status === "too_large") {
      return jsonResponse(413, { error: "payload_too_large" });
    }
    const rawBody = bodyResult.bytes;

    // Stage 3: Connector webhook adapter lookup (and optional tighter per-adapter size cap).
    const maybeAdapter = deps.resolveAdapter(connector);
    if (Option.isNone(maybeAdapter)) {
      return jsonResponse(404, { error: "unknown_connector" });
    }
    const adapter = maybeAdapter.value;
    if (Option.isSome(adapter.maybeMaxBodyBytes) && rawBody.byteLength > adapter.maybeMaxBodyBytes.value) {
      return jsonResponse(413, { error: "payload_too_large" });
    }

    // Stage 4: Vendor cryptographic signature verification BEFORE any D1 or org lookup.
    const signatureValid = await verifyAdapterSignature(adapter, request.headers, rawBody);
    if (!signatureValid) {
      return jsonResponse(401, { error: "invalid_webhook_signature" });
    }

    // Stage 5: Delivery ID extraction and replay deduplication via GatewayNonceStore.
    const nowMs = Option.match(deps.maybeNowMs, { onNone: () => Date.now(), onSome: (clock) => clock() });
    const maybeNonBlankDeliveryId = await extractAdapterDeliveryId(adapter, request.headers, rawBody);
    const deliveryId = Option.isSome(maybeNonBlankDeliveryId) ? maybeNonBlankDeliveryId.value : await sha256Hex(rawBody);

    const isFresh = await deps.dedupStore.recordIfFresh({
      orgUuid: `webhook:${connector}`,
      direction: "org->gateway",
      keyId: connector,
      nonce: deliveryId,
      expiresAtMs: nowMs + dedupTtlMs,
      nowMs,
    });
    if (!isFresh) {
      return jsonResponse(200, { status: "duplicate", deliveryId });
    }

    // Stage 6: Extract verified external account / installation key.
    let maybeRawExternalAccountId: Option.Option<string>;
    try {
      maybeRawExternalAccountId = await adapter.extractExternalAccountId(request.headers, rawBody);
    } catch {
      return jsonResponse(400, { error: "invalid_webhook_payload" });
    }
    const maybeExternalAccountId = trimNonBlank(maybeRawExternalAccountId);
    if (Option.isNone(maybeExternalAccountId)) {
      return jsonResponse(202, { status: "ignored", deliveryId, reason: "non_routable_event" });
    }
    const externalAccountId = maybeExternalAccountId.value;

    // Stage 7: Lookup active ExternalAccountBindings in GatewayMappingStore.
    const allBindings = await deps.mappingStore.findExternalAccountBindings(connector, externalAccountId);
    const activeBindings = allBindings.filter((binding) => isMatchingActiveBinding(binding, connector, externalAccountId));
    if (activeBindings.length === 0) {
      return jsonResponse(202, { status: "ignored", deliveryId, reason: "no_active_bindings" });
    }

    // Stage 8: Verify active OrgConnectorMapping for each binding (skip inactive/missing mappings).
    const eligibleTargets: Array<VerifiedFanoutTarget> = [];
    for (const binding of activeBindings) {
      const maybeMapping = await deps.mappingStore.findOrgConnectorMapping(binding.organizationUuid, connector);
      if (Option.isSome(maybeMapping) && maybeMapping.value.active) {
        eligibleTargets.push({ binding, mapping: maybeMapping.value });
      }
    }
    if (eligibleTargets.length === 0) {
      return jsonResponse(202, { status: "ignored", deliveryId, reason: "no_active_mappings" });
    }

    // Stages 9 & 10: Scoped webhook translation and signed per-org callback delivery with per-org failure isolation.
    let deliveredCount = 0;
    let failedCount = 0;

    for (const { binding, mapping } of eligibleTargets) {
      let validatedEvents: ReadonlyArray<GatewayResourceEvent>;
      try {
        const translated = await adapter.translateWebhook({
          connector,
          deliveryId,
          externalAccountId,
          organizationUuid: mapping.organizationUuid,
          organizationSlug: mapping.organizationSlug,
          connection: binding.connection,
          headers: request.headers,
          rawBody,
        });
        validatedEvents = translated.map((event) => decodeStrictResourceEvent(event));
      } catch {
        failedCount += 1;
        continue;
      }

      if (validatedEvents.length === 0) {
        continue;
      }

      const callbackPayload: GatewayEventsCallbackRequest = {
        version: GATEWAY_PROTOCOL_VERSION,
        deliveryId,
        connector,
        organization: mapping.organizationUuid,
        connection: Option.some(binding.connection),
        source: "webhook",
        events: validatedEvents,
        sentAt: nowMs,
      };

      try {
        const delivery = await deps.callbackClient.deliverEvents({
          target: callbackTargetFromMapping(mapping),
          payload: callbackPayload,
        });
        if (delivery.ok) {
          deliveredCount += 1;
        } else {
          failedCount += 1;
        }
      } catch {
        failedCount += 1;
      }
    }

    if (failedCount > 0) {
      return jsonResponse(502, { status: "delivery_failed", deliveryId, deliveredCount, failedCount });
    }
    if (deliveredCount === 0) {
      return jsonResponse(202, { status: "ignored", deliveryId, deliveredCount: 0, failedCount: 0 });
    }
    return jsonResponse(200, { status: "delivered", deliveryId, deliveredCount, failedCount: 0 });
  };
}
