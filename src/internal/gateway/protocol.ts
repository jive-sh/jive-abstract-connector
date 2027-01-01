import { Option, Schema } from "effect";
import { CONNECTION_OPTION_ID_PATTERN } from "../public/declaration";
import { passkeySiteUrl } from "../public/passkey-site";
import { WEBHOOK_CONNECTOR_SLUG_PATTERN } from "../public/webhook-ingress";
import { GATEWAY_UUID_PATTERN } from "./auth";

/**
 * Typed wire protocol schemas shared between Jive organizations and the Connector Gateway:
 * - Org -> Gateway RPC dispatch (`GatewayRpcTargetSchema`, `GatewayRpcRequestSchema`, `GatewayRpcResponseSchema`)
 * - Secret-free connection projection records & deltas (`ConnectionProjectionRecordSchema`, `ConnectionProjectionDeltaSchema`)
 * - Org -> Gateway projection pull sync (`GatewaySyncProjectionRequestSchema`, `GatewaySyncProjectionResponseSchema`)
 * - Gateway -> Org signed callbacks (`GatewayEventsCallbackRequestSchema`, `GatewayProjectionSyncCallbackRequestSchema`,
 *   `GatewayPasskeySignCallbackRequestSchema`)
 * - Gateway runtime execution context and declarative side effects (`RpcCallContextSchema`, `ConnectorSideEffectsSchema`,
 *   `ConnectorRpcOutcomeSchema`)
 *
 * Every optional wire field uses `Schema.OptionFromOptionalKey`, omitting absent keys on the JSON wire (no `null`s) and
 * decoding to `Option.Option<T>` in TypeScript. All strict decode helpers reject excess properties.
 */

export const GATEWAY_PROTOCOL_VERSION = 1;

export const GATEWAY_NO_CONNECTION_REFUSAL = { status: "refused", reason: "the connection doesn't exist" } as const;

export const GATEWAY_STRICT_PARSE_OPTIONS = { onExcessProperty: "error" } as const;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

const ProtocolVersionSchema = Schema.Literal(GATEWAY_PROTOCOL_VERSION);

const NonBlankStringSchema = Schema.String.check(Schema.makeFilter((value) => (value.trim().length > 0 ? true : "must be a non-empty string")));

const FiniteNumberSchema = Schema.Number.check(Schema.makeFilter((value) => (Number.isFinite(value) ? true : "must be a finite number")));

const NonNegativeIntSchema = Schema.Number.check(
  Schema.makeFilter((value) => (Number.isInteger(value) && value >= 0 ? true : `must be a non-negative integer (got ${String(value)})`)),
);

const PositiveIntSchema = Schema.Number.check(
  Schema.makeFilter((value) => (Number.isInteger(value) && value >= 1 ? true : `must be a positive integer (got ${String(value)})`)),
);

const OrganizationUuidSchema = Schema.String.check(
  Schema.makeFilter((value) => (GATEWAY_UUID_PATTERN.test(value) ? true : `organization ${JSON.stringify(value)} must be a valid lowercase UUID`)),
);

const ConnectorSlugSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    WEBHOOK_CONNECTOR_SLUG_PATTERN.test(value)
      ? true
      : `connector slug ${JSON.stringify(value)} must be a lowercase slug matching ${WEBHOOK_CONNECTOR_SLUG_PATTERN.source}`,
  ),
);

const ConnectionOptionIdSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    CONNECTION_OPTION_ID_PATTERN.test(value)
      ? true
      : `connection method ${JSON.stringify(value)} must be a lowercase slug matching ${CONNECTION_OPTION_ID_PATTERN.source}`,
  ),
);

const PasskeyRpIdSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    Option.isSome(passkeySiteUrl({ rpId: value, pathSegments: [] })) ? true : `rpId ${JSON.stringify(value)} is not a valid WebAuthn host name`,
  ),
);

const Base64UrlBytesSchema = Schema.String.check(
  Schema.makeFilter((value) => (BASE64URL_PATTERN.test(value) && value.length % 4 !== 1 ? true : "must be a non-empty unpadded base64url string")),
);

export const GatewayResourceTypeRefSchema = Schema.Struct({
  provider: NonBlankStringSchema,
  resourceType: NonBlankStringSchema,
});
export type GatewayResourceTypeRef = typeof GatewayResourceTypeRefSchema.Type;

export const GatewayResourceEventSchema = Schema.Struct({
  provider: NonBlankStringSchema,
  resourceType: NonBlankStringSchema,
  instance: NonBlankStringSchema,
  eventType: NonBlankStringSchema,
  eventId: NonBlankStringSchema,
  occurredAt: FiniteNumberSchema,
  payload: Schema.Unknown,
});
export type GatewayResourceEvent = typeof GatewayResourceEventSchema.Type;

export const GatewayAccountStatusSchema = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Connected") }),
  Schema.Struct({ _tag: Schema.Literal("SetupIncomplete"), missing: Schema.Array(NonBlankStringSchema) }),
  Schema.Struct({ _tag: Schema.Literal("SignInExpired") }),
]);
export type GatewayAccountStatus = typeof GatewayAccountStatusSchema.Type;

export const GatewaySetupStepStateSchema = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal("OrganizationPasskey"),
    step: NonBlankStringSchema,
    rpId: PasskeyRpIdSchema,
    instructions: NonBlankStringSchema,
    url: Schema.OptionFromOptionalKey(NonBlankStringSchema),
    signerConfigured: Schema.Boolean,
    completedAt: Schema.OptionFromOptionalKey(FiniteNumberSchema),
  }),
  Schema.Struct({
    _tag: Schema.Literal("OrganizationSshKey"),
    step: NonBlankStringSchema,
    keyTitle: NonBlankStringSchema,
    instructions: NonBlankStringSchema,
    url: Schema.OptionFromOptionalKey(NonBlankStringSchema),
    sshPublicKey: Schema.OptionFromOptionalKey(NonBlankStringSchema),
    canAutomate: Schema.OptionFromOptionalKey(Schema.Boolean),
    completedAt: Schema.OptionFromOptionalKey(FiniteNumberSchema),
  }),
]);
export type GatewaySetupStepState = typeof GatewaySetupStepStateSchema.Type;

export const GatewayRpcErrorCodeSchema = Schema.Literals([
  "unauthorized",
  "invalid_request",
  "connector_not_found",
  "unsupported_target",
  "rate_limited",
  "timeout",
  "upstream_unavailable",
  "internal_error",
]);
export type GatewayRpcErrorCode = typeof GatewayRpcErrorCodeSchema.Type;

/** Identifies the exact connector module and function invoked over Gateway RPC. */
export const GatewayRpcTargetSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("connection"),
    action: Schema.Literals([
      "types",
      "schema",
      "options",
      "setupSteps",
      "request",
      "connect",
      "disconnect",
      "forOrganization",
      "issue",
      "completeSetupStep",
      "startSetupStep",
      "pollSetupStep",
    ]),
  }),
  Schema.Struct({
    kind: Schema.Literal("resource"),
    resourceType: NonBlankStringSchema,
    operation: NonBlankStringSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("events"),
    action: Schema.Literals(["receive", "poll"]),
  }),
]);
export type GatewayRpcTarget = typeof GatewayRpcTargetSchema.Type;

/** Organization -> Gateway RPC invocation envelope. */
export const GatewayRpcRequestSchema = Schema.Struct({
  version: ProtocolVersionSchema,
  requestId: NonBlankStringSchema,
  connector: ConnectorSlugSchema,
  organization: OrganizationUuidSchema,
  target: GatewayRpcTargetSchema,
  connection: Schema.OptionFromOptionalKey(NonBlankStringSchema),
  args: Schema.Record(Schema.String, Schema.Unknown),
  idempotencyKey: Schema.OptionFromOptionalKey(NonBlankStringSchema),
});
export type GatewayRpcRequest = typeof GatewayRpcRequestSchema.Type;

/** Gateway -> Organization RPC response envelope. */
export const GatewayRpcResponseSchema = Schema.Union([
  Schema.Struct({
    version: ProtocolVersionSchema,
    requestId: NonBlankStringSchema,
    status: Schema.Literal("ok"),
    result: Schema.Unknown,
    projectionVersion: Schema.OptionFromOptionalKey(NonNegativeIntSchema),
  }),
  Schema.Struct({
    version: ProtocolVersionSchema,
    requestId: NonBlankStringSchema,
    status: Schema.Literal("refused"),
    reason: NonBlankStringSchema,
  }),
  Schema.Struct({
    version: ProtocolVersionSchema,
    requestId: NonBlankStringSchema,
    status: Schema.Literal("error"),
    code: GatewayRpcErrorCodeSchema,
    message: NonBlankStringSchema,
    retryable: Schema.Boolean,
  }),
]);
export type GatewayRpcResponse = typeof GatewayRpcResponseSchema.Type;

/**
 * Secret-free metadata projection of one organization connection, mirrored into the organization's local database so
 * reactive queries (`forOrganization`, status, setup steps, reach, resources) never touch Gateway-held credentials.
 */
export const ConnectionProjectionRecordSchema = Schema.Struct({
  connection: NonBlankStringSchema,
  connector: ConnectorSlugSchema,
  organization: OrganizationUuidSchema,
  account: Schema.Struct({
    id: NonBlankStringSchema,
    name: NonBlankStringSchema,
  }),
  method: Schema.OptionFromOptionalKey(ConnectionOptionIdSchema),
  reach: Schema.Array(NonBlankStringSchema),
  resources: Schema.Array(GatewayResourceTypeRefSchema),
  status: GatewayAccountStatusSchema,
  setup: Schema.Array(GatewaySetupStepStateSchema),
  connectedAt: FiniteNumberSchema,
  updatedAt: FiniteNumberSchema,
  expiresAt: Schema.OptionFromOptionalKey(FiniteNumberSchema),
  version: NonNegativeIntSchema,
});
export type ConnectionProjectionRecord = typeof ConnectionProjectionRecordSchema.Type;

/** Ordered connection projection delta (`upsert`, `delete`, or authoritative `snapshot`). */
export const ConnectionProjectionDeltaSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("upsert"),
    sequence: NonNegativeIntSchema,
    record: ConnectionProjectionRecordSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("delete"),
    sequence: NonNegativeIntSchema,
    connector: ConnectorSlugSchema,
    organization: OrganizationUuidSchema,
    connection: NonBlankStringSchema,
    deletedAt: FiniteNumberSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    sequence: NonNegativeIntSchema,
    organization: OrganizationUuidSchema,
    connector: Schema.OptionFromOptionalKey(ConnectorSlugSchema),
    records: Schema.Array(ConnectionProjectionRecordSchema),
  }),
]);
export type ConnectionProjectionDelta = typeof ConnectionProjectionDeltaSchema.Type;

const NonEmptyProjectionDeltasSchema = Schema.Array(ConnectionProjectionDeltaSchema).check(
  Schema.makeFilter((deltas) => (deltas.length > 0 ? true : "deltas must contain at least one projection delta")),
);

/** Organization -> Gateway request to pull a snapshot or incremental connection projection deltas. */
export const GatewaySyncProjectionRequestSchema = Schema.Struct({
  version: ProtocolVersionSchema,
  requestId: NonBlankStringSchema,
  organization: OrganizationUuidSchema,
  connector: Schema.OptionFromOptionalKey(ConnectorSlugSchema),
  sinceSequence: Schema.OptionFromOptionalKey(NonNegativeIntSchema),
  limit: Schema.OptionFromOptionalKey(PositiveIntSchema),
});
export type GatewaySyncProjectionRequest = typeof GatewaySyncProjectionRequestSchema.Type;

/** Gateway -> Organization response carrying projection deltas or a full snapshot. */
export const GatewaySyncProjectionResponseSchema = Schema.Struct({
  version: ProtocolVersionSchema,
  requestId: NonBlankStringSchema,
  organization: OrganizationUuidSchema,
  mode: Schema.Literals(["snapshot", "delta"]),
  deltas: Schema.Array(ConnectionProjectionDeltaSchema),
  headSequence: NonNegativeIntSchema,
  hasMore: Schema.Boolean,
});
export type GatewaySyncProjectionResponse = typeof GatewaySyncProjectionResponseSchema.Type;

/** Gateway -> Organization signed callback delivering normalized resource events from webhooks or polling. */
export const GatewayEventsCallbackRequestSchema = Schema.Struct({
  version: ProtocolVersionSchema,
  deliveryId: NonBlankStringSchema,
  connector: ConnectorSlugSchema,
  organization: OrganizationUuidSchema,
  connection: Schema.OptionFromOptionalKey(NonBlankStringSchema),
  source: Schema.Literals(["webhook", "poll"]),
  events: Schema.Array(GatewayResourceEventSchema),
  sentAt: FiniteNumberSchema,
});
export type GatewayEventsCallbackRequest = typeof GatewayEventsCallbackRequestSchema.Type;

/** Gateway -> Organization signed callback pushing one or more connection projection deltas. */
export const GatewayProjectionSyncCallbackRequestSchema = Schema.Struct({
  version: ProtocolVersionSchema,
  deliveryId: NonBlankStringSchema,
  organization: OrganizationUuidSchema,
  deltas: NonEmptyProjectionDeltasSchema,
  headSequence: NonNegativeIntSchema,
  sentAt: FiniteNumberSchema,
});
export type GatewayProjectionSyncCallbackRequest = typeof GatewayProjectionSyncCallbackRequestSchema.Type;

/** Gateway -> Organization signed callback requesting a WebAuthn passkey signature for a connector's declared `rpId`. */
export const GatewayPasskeySignCallbackRequestSchema = Schema.Struct({
  version: ProtocolVersionSchema,
  requestId: NonBlankStringSchema,
  connector: ConnectorSlugSchema,
  organization: OrganizationUuidSchema,
  connection: Schema.OptionFromOptionalKey(NonBlankStringSchema),
  rpId: PasskeyRpIdSchema,
  credentialId: Schema.OptionFromOptionalKey(NonBlankStringSchema),
  signedBytesBase64Url: Base64UrlBytesSchema,
});
export type GatewayPasskeySignCallbackRequest = typeof GatewayPasskeySignCallbackRequestSchema.Type;

/** Organization -> Gateway reply to `GatewayPasskeySignCallbackRequestSchema`. */
export const GatewayPasskeySignCallbackResponseSchema = Schema.Union([
  Schema.Struct({
    version: ProtocolVersionSchema,
    requestId: NonBlankStringSchema,
    status: Schema.Literal("signed"),
    credentialId: NonBlankStringSchema,
    signatureBase64Url: Base64UrlBytesSchema,
  }),
  Schema.Struct({
    version: ProtocolVersionSchema,
    requestId: NonBlankStringSchema,
    status: Schema.Literal("refused"),
    reason: NonBlankStringSchema,
  }),
]);
export type GatewayPasskeySignCallbackResponse = typeof GatewayPasskeySignCallbackResponseSchema.Type;

/** Trusted execution metadata supplied to a connector handler running inside the Gateway. */
export const RpcCallContextSchema = Schema.Struct({
  requestId: NonBlankStringSchema,
  organization: OrganizationUuidSchema,
  connector: ConnectorSlugSchema,
  connection: Schema.OptionFromOptionalKey(NonBlankStringSchema),
  reach: Schema.Array(NonBlankStringSchema),
  method: Schema.OptionFromOptionalKey(ConnectionOptionIdSchema),
  target: GatewayRpcTargetSchema,
  receivedAt: FiniteNumberSchema,
  idempotencyKey: Schema.OptionFromOptionalKey(NonBlankStringSchema),
});
export type RpcCallContext = typeof RpcCallContextSchema.Type;

/** Declarative side effects emitted by a connector RPC handler for the Gateway runtime to commit and dispatch. */
export const ConnectorSideEffectsSchema = Schema.Struct({
  projectionDeltas: Schema.Array(ConnectionProjectionDeltaSchema),
  events: Schema.Array(GatewayResourceEventSchema),
  markSignInExpired: Schema.OptionFromOptionalKey(
    Schema.Struct({
      connection: NonBlankStringSchema,
      organization: OrganizationUuidSchema,
      observedAt: FiniteNumberSchema,
    }),
  ),
  recordSetupSteps: Schema.Array(
    Schema.Struct({
      connection: NonBlankStringSchema,
      organization: OrganizationUuidSchema,
      step: NonBlankStringSchema,
      completedAt: FiniteNumberSchema,
    }),
  ),
});
export type ConnectorSideEffects = typeof ConnectorSideEffectsSchema.Type;

/** Structured outcome of executing one connector RPC call inside the Gateway runtime. */
export const ConnectorRpcOutcomeSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ok"),
    result: Schema.Unknown,
    sideEffects: ConnectorSideEffectsSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("refused"),
    reason: NonBlankStringSchema,
    sideEffects: ConnectorSideEffectsSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    code: GatewayRpcErrorCodeSchema,
    message: NonBlankStringSchema,
    retryable: Schema.Boolean,
    sideEffects: ConnectorSideEffectsSchema,
  }),
]);
export type ConnectorRpcOutcome = typeof ConnectorRpcOutcomeSchema.Type;

export const decodeGatewayRpcTarget = Schema.decodeUnknownSync(GatewayRpcTargetSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeGatewayRpcTarget = Schema.encodeSync(GatewayRpcTargetSchema);

export const decodeGatewayRpcRequest = Schema.decodeUnknownSync(GatewayRpcRequestSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeGatewayRpcRequest = Schema.encodeSync(GatewayRpcRequestSchema);

export const decodeGatewayRpcResponse = Schema.decodeUnknownSync(GatewayRpcResponseSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeGatewayRpcResponse = Schema.encodeSync(GatewayRpcResponseSchema);

export const decodeConnectionProjectionRecord = Schema.decodeUnknownSync(ConnectionProjectionRecordSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeConnectionProjectionRecord = Schema.encodeSync(ConnectionProjectionRecordSchema);

export const decodeConnectionProjectionDelta = Schema.decodeUnknownSync(ConnectionProjectionDeltaSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeConnectionProjectionDelta = Schema.encodeSync(ConnectionProjectionDeltaSchema);

export const decodeGatewaySyncProjectionRequest = Schema.decodeUnknownSync(GatewaySyncProjectionRequestSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeGatewaySyncProjectionRequest = Schema.encodeSync(GatewaySyncProjectionRequestSchema);

export const decodeGatewaySyncProjectionResponse = Schema.decodeUnknownSync(GatewaySyncProjectionResponseSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeGatewaySyncProjectionResponse = Schema.encodeSync(GatewaySyncProjectionResponseSchema);

export const decodeGatewayEventsCallbackRequest = Schema.decodeUnknownSync(GatewayEventsCallbackRequestSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeGatewayEventsCallbackRequest = Schema.encodeSync(GatewayEventsCallbackRequestSchema);

export const decodeGatewayProjectionSyncCallbackRequest = Schema.decodeUnknownSync(GatewayProjectionSyncCallbackRequestSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeGatewayProjectionSyncCallbackRequest = Schema.encodeSync(GatewayProjectionSyncCallbackRequestSchema);

export const decodeGatewayPasskeySignCallbackRequest = Schema.decodeUnknownSync(GatewayPasskeySignCallbackRequestSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeGatewayPasskeySignCallbackRequest = Schema.encodeSync(GatewayPasskeySignCallbackRequestSchema);

export const decodeGatewayPasskeySignCallbackResponse = Schema.decodeUnknownSync(GatewayPasskeySignCallbackResponseSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeGatewayPasskeySignCallbackResponse = Schema.encodeSync(GatewayPasskeySignCallbackResponseSchema);

export const decodeRpcCallContext = Schema.decodeUnknownSync(RpcCallContextSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeRpcCallContext = Schema.encodeSync(RpcCallContextSchema);

export const decodeConnectorSideEffects = Schema.decodeUnknownSync(ConnectorSideEffectsSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeConnectorSideEffects = Schema.encodeSync(ConnectorSideEffectsSchema);

export const decodeConnectorRpcOutcome = Schema.decodeUnknownSync(ConnectorRpcOutcomeSchema, GATEWAY_STRICT_PARSE_OPTIONS);
export const encodeConnectorRpcOutcome = Schema.encodeSync(ConnectorRpcOutcomeSchema);
