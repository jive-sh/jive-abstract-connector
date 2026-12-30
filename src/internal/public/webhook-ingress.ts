import { Array as Arr, Option, Result, Schema } from "effect";

/**
 * Secret-free webhook ingress contract declared by a connector's `ConnectorIdentity` and emitted into
 * `jive.connector.webhookIngress` at build time.
 *
 * `webhook.api.jive.sh` holds NO connector secrets for edge spam prevention: connectors declare non-secret
 * `edgeVerify` rules (IP allowlist feeds, static CIDRs, mTLS client cert SANs, or Ed25519 public keys) so the edge
 * blocks spam and routes deliveries via the D1 outbox to `https://<org-uuid>.org.jive.sh/connectors/<mount>/webhook`,
 * while each organization's own connector verifies symmetric HMAC signatures inside `events.receive`.
 *
 * Plain-data TypeScript types (no Effect `Option` fields) so an organization's `convex.config.ts` bundling a
 * connector's identity stays lightweight.
 */

/** Lowercase slug pattern matching `https://webhook.api.jive.sh/<connector>`. */
export const WEBHOOK_CONNECTOR_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Maximum allowed webhook payload body size (10 MiB). */
export const MAX_WEBHOOK_BODY_BYTES = 10_485_760;

const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const DECIMAL_NON_NEGATIVE_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const IPV4_PATTERN = /^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/;
const IPV6_GROUP_PATTERN = /^[0-9a-fA-F]{1,4}$/;
const HEX_ED25519_PUBLIC_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const isValidIpv4Address = (address: string): boolean => {
  if (!IPV4_PATTERN.test(address)) return false;
  return address.split(".").every((octet) => {
    const value = Number(octet);
    return value >= 0 && value <= 255;
  });
};

const isValidIpv6Address = (address: string): boolean => {
  if (!address.includes(":") || !/^[0-9a-fA-F:.]+$/.test(address)) return false;
  const doubleColonParts = address.split("::");
  if (doubleColonParts.length > 2) return false;
  const hasCompression = doubleColonParts.length === 2;

  const parseHalf = (half: string, allowIpv4Tail: boolean): number => {
    if (half === "") return 0;
    const segments = half.split(":");
    let groups = 0;
    for (const [index, segment] of segments.entries()) {
      if (segment === "") return -1;
      if (segment.includes(".")) {
        if (!allowIpv4Tail || index !== segments.length - 1 || !isValidIpv4Address(segment)) return -1;
        groups += 2;
      } else if (IPV6_GROUP_PATTERN.test(segment)) {
        groups += 1;
      } else {
        return -1;
      }
    }
    return groups;
  };

  const leftText = Option.getOrElse(Arr.get(doubleColonParts, 0), () => "");
  const rightText = Option.getOrElse(Arr.get(doubleColonParts, 1), () => "");
  const leftGroups = parseHalf(leftText, !hasCompression);
  if (leftGroups < 0) return false;
  if (!hasCompression) return leftGroups === 8;
  const rightGroups = parseHalf(rightText, true);
  if (rightGroups < 0) return false;
  return leftGroups + rightGroups < 8;
};

const isValidCidr = (value: string): boolean => {
  const parts = value.split("/");
  if (parts.length !== 2) return false;
  const address = Option.getOrElse(Arr.get(parts, 0), () => "");
  const prefixText = Option.getOrElse(Arr.get(parts, 1), () => "");
  if (!DECIMAL_NON_NEGATIVE_PATTERN.test(prefixText)) return false;
  const prefix = Number(prefixText);
  if (isValidIpv4Address(address)) return prefix >= 0 && prefix <= 32;
  if (isValidIpv6Address(address)) return prefix >= 0 && prefix <= 128;
  return false;
};

const isValidHttpsFeedUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname.length > 0 && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
};

const isValidEd25519PublicKey = (value: string): boolean => {
  if (HEX_ED25519_PUBLIC_KEY_PATTERN.test(value)) return true;
  if (value.length === 0 || !BASE64_PATTERN.test(value)) return false;
  try {
    const byteLength = atob(value).length;
    return byteLength === 32 || byteLength === 44;
  } catch {
    return false;
  }
};

const ConnectorSlugSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    WEBHOOK_CONNECTOR_SLUG_PATTERN.test(value)
      ? true
      : `connector slug ${JSON.stringify(value)} must be a lowercase slug matching ${WEBHOOK_CONNECTOR_SLUG_PATTERN.source}`,
  ),
);

const HttpHeaderNameSchema = Schema.String.check(
  Schema.makeFilter((value) => (HTTP_HEADER_NAME_PATTERN.test(value) ? true : `${JSON.stringify(value)} is not a valid HTTP header name`)),
);

const NonBlankStringSchema = Schema.String.check(Schema.makeFilter((value) => (value.trim().length > 0 ? true : "must be a non-empty string")));

const SafeJsonPathSegmentSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    if (value.trim().length === 0) return "JSON path segment must be a non-empty string";
    if (UNSAFE_PATH_SEGMENTS.has(value)) return `JSON path segment ${JSON.stringify(value)} is forbidden`;
    return true;
  }),
);

const NonEmptyJsonPathSchema = Schema.Array(SafeJsonPathSegmentSchema).check(
  Schema.makeFilter((path) => (path.length > 0 ? true : "jsonPath must contain at least one segment")),
);

const HttpsFeedUrlSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    isValidHttpsFeedUrl(value) ? true : `ip-allowlist-feed url ${JSON.stringify(value)} must be a valid https:// URL without embedded credentials`,
  ),
);

const PositiveIntSchema = Schema.Number.check(
  Schema.makeFilter((value) => (Number.isInteger(value) && value >= 1 ? true : `must be a positive integer (got ${String(value)})`)),
);

const CidrSchema = Schema.String.check(Schema.makeFilter((value) => (isValidCidr(value) ? true : `${JSON.stringify(value)} is not a valid IPv4 or IPv6 CIDR`)));

const NonEmptyCidrsSchema = Schema.Array(CidrSchema).check(
  Schema.makeFilter((cidrs) => (cidrs.length > 0 ? true : "ip-allowlist-static cidrs must contain at least one CIDR")),
);

const SanSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    value.length > 0 && value.trim() === value && !/\s/.test(value)
      ? true
      : `mTLS allowed SAN ${JSON.stringify(value)} must be a non-empty string without whitespace`,
  ),
);

const NonEmptySansSchema = Schema.Array(SanSchema).check(
  Schema.makeFilter((sans) => (sans.length > 0 ? true : "mtls-client-cert allowedSans must contain at least one SAN")),
);

const Ed25519PublicKeySchema = Schema.String.check(
  Schema.makeFilter((value) =>
    isValidEd25519PublicKey(value)
      ? true
      : "ed25519-public-key publicKey must be a 64-character hex string or a base64-encoded 32-byte raw / 44-byte SPKI Ed25519 public key",
  ),
);

const MatchValueSchema = Schema.Union([
  Schema.String,
  Schema.Number.check(Schema.makeFilter((value) => (Number.isFinite(value) ? true : "matchValue number must be finite"))),
  Schema.Boolean,
]);

const MaxBodyBytesSchema = Schema.Number.check(
  Schema.makeFilter((value) =>
    Number.isInteger(value) && value >= 1 && value <= MAX_WEBHOOK_BODY_BYTES
      ? true
      : `maxBodyBytes must be an integer between 1 and ${MAX_WEBHOOK_BODY_BYTES} (got ${String(value)})`,
  ),
);

/** Non-secret dynamic IP allowlist fetched over HTTPS (e.g. GitHub `/meta`, Stripe webhooks IPs, Linear `.well-known`). */
export interface IpAllowlistFeedEdgeVerificationRule {
  readonly kind: "ip-allowlist-feed";
  readonly url: string;
  readonly jsonPath: ReadonlyArray<string>;
  readonly refreshIntervalSeconds: number;
}

/** Non-secret static IPv4/IPv6 CIDR allowlist. */
export interface IpAllowlistStaticEdgeVerificationRule {
  readonly kind: "ip-allowlist-static";
  readonly cidrs: ReadonlyArray<string>;
}

/** Non-secret mTLS client certificate SAN allowlist (e.g. Slack `platform-tls-client.slack.com`). */
export interface MtlsClientCertEdgeVerificationRule {
  readonly kind: "mtls-client-cert";
  readonly allowedSans: ReadonlyArray<string>;
}

/** Non-secret Ed25519 public-key signature verification (e.g. Discord interactions public key; never a secret). */
export interface Ed25519PublicKeyEdgeVerificationRule {
  readonly kind: "ed25519-public-key";
  readonly signatureHeader: string;
  readonly timestampHeader: string;
  readonly encoding: "hex" | "base64";
  readonly signedTemplate: string;
  readonly publicKey: string;
}

/** One non-secret edge anti-spam verification rule enforced by `webhook.api.jive.sh`. */
export type EdgeVerificationRule =
  IpAllowlistFeedEdgeVerificationRule | IpAllowlistStaticEdgeVerificationRule | MtlsClientCertEdgeVerificationRule | Ed25519PublicKeyEdgeVerificationRule;

export const EdgeVerificationRuleSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("ip-allowlist-feed"),
    url: HttpsFeedUrlSchema,
    jsonPath: NonEmptyJsonPathSchema,
    refreshIntervalSeconds: PositiveIntSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("ip-allowlist-static"),
    cidrs: NonEmptyCidrsSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("mtls-client-cert"),
    allowedSans: NonEmptySansSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("ed25519-public-key"),
    signatureHeader: HttpHeaderNameSchema,
    timestampHeader: HttpHeaderNameSchema,
    encoding: Schema.Literals(["hex", "base64"]),
    signedTemplate: NonBlankStringSchema,
    publicKey: Ed25519PublicKeySchema,
  }),
]);

const NonEmptyEdgeVerificationRulesSchema = Schema.Array(EdgeVerificationRuleSchema).check(
  Schema.makeFilter((rules) => (rules.length > 0 ? true : "edgeVerify must contain at least one verification rule")),
);

/** Edge verification accepts either a single rule or a non-empty list of rules to combine (e.g. IP allowlist + Ed25519). */
export const EdgeVerificationSchema = Schema.Union([EdgeVerificationRuleSchema, NonEmptyEdgeVerificationRulesSchema]);

/** Edge handshake that returns `200 OK` when a request header matches a literal value (e.g. GitHub `x-github-event: ping`). */
export interface HeaderEqualsOkHandshake {
  readonly kind: "header-equals-ok";
  readonly header: string;
  readonly value: string;
}

/** Edge handshake that echoes a JSON field when a JSON field matches (e.g. Slack `url_verification` -> `challenge`). */
export interface JsonFieldEchoHandshake {
  readonly kind: "json-field-echo";
  readonly matchPath: ReadonlyArray<string>;
  readonly matchValue: string | number | boolean;
  readonly echoPath: ReadonlyArray<string>;
}

/** Edge handshake that responds with a literal JSON object when a JSON field matches (e.g. Discord `type: 1` -> `{ type: 1 }`). */
export interface JsonLiteralHandshake {
  readonly kind: "json-literal";
  readonly matchPath: ReadonlyArray<string>;
  readonly matchValue: string | number | boolean;
  readonly responseBody: Readonly<Record<string, unknown>>;
}

/** Optional edge-level webhook registration / ping handshake. */
export type WebhookHandshake = HeaderEqualsOkHandshake | JsonFieldEchoHandshake | JsonLiteralHandshake;

export const WebhookHandshakeSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("header-equals-ok"),
    header: HttpHeaderNameSchema,
    value: NonBlankStringSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("json-field-echo"),
    matchPath: NonEmptyJsonPathSchema,
    matchValue: MatchValueSchema,
    echoPath: NonEmptyJsonPathSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("json-literal"),
    matchPath: NonEmptyJsonPathSchema,
    matchValue: MatchValueSchema,
    responseBody: Schema.Record(Schema.String, Schema.Unknown),
  }),
]);

/** Where the edge extracts a routing key or delivery id from an inbound HTTP webhook request. */
export type WebhookFieldSource = { readonly from: "jsonPath"; readonly path: ReadonlyArray<string> } | { readonly from: "header"; readonly name: string };

export const WebhookFieldSourceSchema = Schema.Union([
  Schema.Struct({
    from: Schema.Literal("jsonPath"),
    path: NonEmptyJsonPathSchema,
  }),
  Schema.Struct({
    from: Schema.Literal("header"),
    name: HttpHeaderNameSchema,
  }),
]);

export const WebhookIngressDescriptorSchema = Schema.Struct({
  /** Lowercase slug matching `https://webhook.api.jive.sh/<connector>`. */
  connector: ConnectorSlugSchema,
  /** One or more non-secret edge anti-spam verification rules enforced before routing. */
  edgeVerify: EdgeVerificationSchema,
  /** Optional edge-level handshake for provider ping / URL verification challenges. */
  handshake: Schema.optionalKey(WebhookHandshakeSchema),
  /** Where to extract the tenant routing key (e.g. installation id, workspace id, account id). */
  routingKey: WebhookFieldSourceSchema,
  /** Where to extract the provider's idempotency / delivery identifier. */
  deliveryId: WebhookFieldSourceSchema,
  /** Maximum accepted raw request body size in bytes (`1..10_485_760`). */
  maxBodyBytes: MaxBodyBytesSchema,
});

/** Reusable optional `webhookIngress` struct field shared by `ConnectorIdentity` and `ConnectorManifestSchema`. */
export const OptionalWebhookIngressField = Schema.Struct({
  webhookIngress: Schema.optionalKey(WebhookIngressDescriptorSchema),
});

/**
 * Secret-free webhook ingress contract declared on a connector's `ConnectorIdentity` and written into
 * `jive.connector.webhookIngress` in the published package manifest.
 */
export type WebhookIngressDescriptor = typeof WebhookIngressDescriptorSchema.Type;

const isRuleArray = (value: EdgeVerificationRule | ReadonlyArray<EdgeVerificationRule>): value is ReadonlyArray<EdgeVerificationRule> => Array.isArray(value);

/** Normalizes `descriptor.edgeVerify` into a non-empty array of rules for uniform processing. */
export const edgeVerificationRulesOf = (descriptor: Pick<WebhookIngressDescriptor, "edgeVerify">): ReadonlyArray<EdgeVerificationRule> =>
  isRuleArray(descriptor.edgeVerify) ? descriptor.edgeVerify : [descriptor.edgeVerify];

/** Decodes an unknown value into a validated {@link WebhookIngressDescriptor}, throwing on schema failure. */
export const decodeWebhookIngressDescriptor = Schema.decodeUnknownSync(WebhookIngressDescriptorSchema);

/** Encodes a {@link WebhookIngressDescriptor} into its validated JSON-serializable manifest form. */
export const encodeWebhookIngressDescriptor = Schema.encodeSync(WebhookIngressDescriptorSchema);

/** Validates an unknown value against {@link WebhookIngressDescriptorSchema}, returning `Result.succeed` or a readable error message. */
export const validateWebhookIngressDescriptor = (value: unknown): Result.Result<WebhookIngressDescriptor, string> =>
  Result.mapError(Schema.decodeUnknownResult(WebhookIngressDescriptorSchema)(value), (error) => error.message);
