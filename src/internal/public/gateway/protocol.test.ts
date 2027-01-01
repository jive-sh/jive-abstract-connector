import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import {
  decodeConnectionProjectionDelta,
  decodeConnectionProjectionRecord,
  decodeConnectorRpcOutcome,
  decodeConnectorSideEffects,
  decodeGatewayEventsCallbackRequest,
  decodeGatewayPasskeySignCallbackRequest,
  decodeGatewayPasskeySignCallbackResponse,
  decodeGatewayProjectionSyncCallbackRequest,
  decodeGatewayRpcRequest,
  decodeGatewayRpcResponse,
  decodeGatewayRpcTarget,
  decodeGatewaySyncProjectionRequest,
  decodeGatewaySyncProjectionResponse,
  decodeRpcCallContext,
  encodeConnectionProjectionDelta,
  encodeConnectionProjectionRecord,
  encodeConnectorRpcOutcome,
  encodeConnectorSideEffects,
  encodeGatewayEventsCallbackRequest,
  encodeGatewayPasskeySignCallbackRequest,
  encodeGatewayPasskeySignCallbackResponse,
  encodeGatewayProjectionSyncCallbackRequest,
  encodeGatewayRpcRequest,
  encodeGatewayRpcResponse,
  encodeGatewayRpcTarget,
  encodeGatewaySyncProjectionRequest,
  encodeGatewaySyncProjectionResponse,
  encodeRpcCallContext,
  GATEWAY_NO_CONNECTION_REFUSAL,
  GATEWAY_PROTOCOL_VERSION,
  type ConnectionProjectionDelta,
  type ConnectionProjectionRecord,
  type ConnectorRpcOutcome,
  type ConnectorSideEffects,
  type GatewayEventsCallbackRequest,
  type GatewayPasskeySignCallbackRequest,
  type GatewayPasskeySignCallbackResponse,
  type GatewayProjectionSyncCallbackRequest,
  type GatewayRpcRequest,
  type GatewayRpcResponse,
  type GatewayRpcTarget,
  type GatewaySyncProjectionRequest,
  type GatewaySyncProjectionResponse,
  type RpcCallContext,
} from "./protocol";

const ORG_UUID = "550e8400-e29b-41d4-a716-446655440000";
const NOW_MS = 1_767_120_000_000;
const SIGNED_BYTES_B64U = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";
const SIGNATURE_B64U = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const expectWireEqual = (actual: unknown, expected: unknown) => expect(actual).toEqual(expected);

const sampleEventWire = {
  provider: "git-host",
  resourceType: "repository",
  instance: "acme/site",
  eventType: "pull_request.opened",
  eventId: "deliv-1",
  occurredAt: NOW_MS,
  payload: { number: 42, title: "Add gateway protocol" },
};

const fullProjectionWire = {
  connection: "account.octocat",
  connector: "github",
  organization: ORG_UUID,
  account: { id: "12345", name: "octocat" },
  method: "personal-account",
  reach: ["acme"],
  resources: [{ provider: "git-host", resourceType: "repository" }],
  status: { _tag: "SetupIncomplete", missing: ["passkey"] },
  setup: [
    {
      _tag: "OrganizationPasskey",
      step: "passkey",
      rpId: "github.com",
      instructions: "Add the organization passkey in GitHub 2FA settings.",
      url: "https://github.com/settings/security",
      signerConfigured: true,
    },
    {
      _tag: "OrganizationSshKey",
      step: "sshKey",
      keyTitle: "Jive - acme",
      instructions: "Add the organization SSH key.",
      url: "https://github.com/settings/ssh/new",
      sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKey jive.sh",
      canAutomate: true,
      completedAt: NOW_MS - 1_000,
    },
  ],
  connectedAt: NOW_MS - 60_000,
  updatedAt: NOW_MS,
  expiresAt: NOW_MS + 3_600_000,
  version: 4,
};

const minimalProjectionWire = {
  connection: "jive-app.99",
  connector: "github",
  organization: ORG_UUID,
  account: { id: "99", name: "acme-app" },
  reach: ["*"],
  resources: [{ provider: "git-host", resourceType: "repository" }],
  status: { _tag: "Connected" },
  setup: [],
  connectedAt: NOW_MS - 60_000,
  updatedAt: NOW_MS,
  version: 0,
};

const upsertDeltaWire = {
  kind: "upsert",
  sequence: 7,
  record: fullProjectionWire,
};

const deleteDeltaWire = {
  kind: "delete",
  sequence: 8,
  connector: "github",
  organization: ORG_UUID,
  connection: "account.octocat",
  deletedAt: NOW_MS + 5_000,
};

const snapshotDeltaWire = {
  kind: "snapshot",
  sequence: 9,
  organization: ORG_UUID,
  connector: "github",
  records: [minimalProjectionWire],
};

describe("gateway protocol constants", () => {
  test("exports v1 protocol version and canonical missing-connection refusal", () => {
    expect(GATEWAY_PROTOCOL_VERSION).toBe(1);
    expect(GATEWAY_NO_CONNECTION_REFUSAL).toEqual({
      status: "refused",
      reason: "the connection doesn't exist",
    });
  });
});

describe("GatewayRpcTargetSchema, GatewayRpcRequestSchema, GatewayRpcResponseSchema", () => {
  test("round-trips all GatewayRpcTarget variants", () => {
    const wireTargets: ReadonlyArray<unknown> = [
      { kind: "connection", action: "forOrganization" },
      { kind: "connection", action: "issue" },
      { kind: "resource", resourceType: "repository", operation: "get" },
      { kind: "events", action: "receive" },
      { kind: "events", action: "poll" },
    ];
    for (const wire of wireTargets) {
      const decoded: GatewayRpcTarget = decodeGatewayRpcTarget(wire);
      expectWireEqual(encodeGatewayRpcTarget(decoded), wire);
    }
  });

  test("round-trips GatewayRpcRequest with and without optional connection and idempotencyKey", () => {
    const withOptionals = {
      version: 1,
      requestId: "req-1",
      connector: "github",
      organization: ORG_UUID,
      target: { kind: "resource", resourceType: "repository", operation: "get" },
      connection: "account.octocat",
      args: { id: "acme/site" },
      idempotencyKey: "idem-1",
    };
    const decodedFull: GatewayRpcRequest = decodeGatewayRpcRequest(withOptionals);
    expect(decodedFull.connection).toEqual(Option.some("account.octocat"));
    expect(decodedFull.idempotencyKey).toEqual(Option.some("idem-1"));
    expectWireEqual(encodeGatewayRpcRequest(decodedFull), withOptionals);

    const withoutOptionals = {
      version: 1,
      requestId: "req-2",
      connector: "github",
      organization: ORG_UUID,
      target: { kind: "connection", action: "schema" },
      args: {},
    };
    const decodedMin: GatewayRpcRequest = decodeGatewayRpcRequest(withoutOptionals);
    expect(decodedMin.connection).toEqual(Option.none());
    expect(decodedMin.idempotencyKey).toEqual(Option.none());
    const encodedMin = encodeGatewayRpcRequest(decodedMin);
    expectWireEqual(encodedMin, withoutOptionals);
    expect(JSON.stringify(encodedMin)).not.toContain("null");
  });

  test("round-trips GatewayRpcResponse ok, refused, and error variants", () => {
    const wireResponses: ReadonlyArray<unknown> = [
      { version: 1, requestId: "req-1", status: "ok", result: { id: "acme/site" }, projectionVersion: 12 },
      { version: 1, requestId: "req-2", status: "ok", result: [] },
      { version: 1, requestId: "req-3", ...GATEWAY_NO_CONNECTION_REFUSAL },
      { version: 1, requestId: "req-4", status: "error", code: "rate_limited", message: "Retry later", retryable: true },
    ];
    for (const wire of wireResponses) {
      const decoded: GatewayRpcResponse = decodeGatewayRpcResponse(wire);
      const encoded = encodeGatewayRpcResponse(decoded);
      expectWireEqual(encoded, wire);
      expect(JSON.stringify(encoded)).not.toContain("null");
    }
  });
});

describe("ConnectionProjectionRecordSchema, ConnectionProjectionDeltaSchema, and sync schemas", () => {
  test("round-trips full and minimal ConnectionProjectionRecord payloads", () => {
    const decodedFull: ConnectionProjectionRecord = decodeConnectionProjectionRecord(fullProjectionWire);
    expect(decodedFull.method).toEqual(Option.some("personal-account"));
    expect(decodedFull.expiresAt).toEqual(Option.some(NOW_MS + 3_600_000));
    expectWireEqual(encodeConnectionProjectionRecord(decodedFull), fullProjectionWire);

    const decodedMin: ConnectionProjectionRecord = decodeConnectionProjectionRecord(minimalProjectionWire);
    expect(decodedMin.method).toEqual(Option.none());
    expect(decodedMin.expiresAt).toEqual(Option.none());
    const encodedMin = encodeConnectionProjectionRecord(decodedMin);
    expectWireEqual(encodedMin, minimalProjectionWire);
    expect(JSON.stringify(encodedMin)).not.toContain("null");

    const expiredWire = { ...minimalProjectionWire, status: { _tag: "SignInExpired" } };
    expectWireEqual(encodeConnectionProjectionRecord(decodeConnectionProjectionRecord(expiredWire)), expiredWire);
  });

  test("round-trips upsert, delete, and snapshot ConnectionProjectionDelta variants", () => {
    const orgWideSnapshotWire = {
      kind: "snapshot",
      sequence: 10,
      organization: ORG_UUID,
      records: [minimalProjectionWire, fullProjectionWire],
    };
    for (const wire of [upsertDeltaWire, deleteDeltaWire, snapshotDeltaWire, orgWideSnapshotWire]) {
      const decoded: ConnectionProjectionDelta = decodeConnectionProjectionDelta(wire);
      const encoded = encodeConnectionProjectionDelta(decoded);
      expectWireEqual(encoded, wire);
      expect(JSON.stringify(encoded)).not.toContain("null");
    }
  });

  test("round-trips GatewaySyncProjectionRequest and GatewaySyncProjectionResponse", () => {
    const snapshotReqWire = {
      version: 1,
      requestId: "sync-1",
      organization: ORG_UUID,
    };
    const decodedSnapshotReq: GatewaySyncProjectionRequest = decodeGatewaySyncProjectionRequest(snapshotReqWire);
    expect(decodedSnapshotReq.connector).toEqual(Option.none());
    expect(decodedSnapshotReq.sinceSequence).toEqual(Option.none());
    expect(decodedSnapshotReq.limit).toEqual(Option.none());
    expectWireEqual(encodeGatewaySyncProjectionRequest(decodedSnapshotReq), snapshotReqWire);

    const deltaReqWire = {
      version: 1,
      requestId: "sync-2",
      organization: ORG_UUID,
      connector: "github",
      sinceSequence: 7,
      limit: 100,
    };
    const decodedDeltaReq: GatewaySyncProjectionRequest = decodeGatewaySyncProjectionRequest(deltaReqWire);
    expect(decodedDeltaReq.sinceSequence).toEqual(Option.some(7));
    expectWireEqual(encodeGatewaySyncProjectionRequest(decodedDeltaReq), deltaReqWire);

    const syncRespWire = {
      version: 1,
      requestId: "sync-2",
      organization: ORG_UUID,
      mode: "delta",
      deltas: [upsertDeltaWire, deleteDeltaWire],
      headSequence: 8,
      hasMore: false,
    };
    const decodedResp: GatewaySyncProjectionResponse = decodeGatewaySyncProjectionResponse(syncRespWire);
    expectWireEqual(encodeGatewaySyncProjectionResponse(decodedResp), syncRespWire);
  });
});

describe("Gateway -> Organization callback schemas", () => {
  test("round-trips GatewayEventsCallbackRequest for webhook and poll sources", () => {
    const webhookWire = {
      version: 1,
      deliveryId: "cb-evt-1",
      connector: "github",
      organization: ORG_UUID,
      source: "webhook",
      events: [sampleEventWire],
      sentAt: NOW_MS,
    };
    const decodedWebhook: GatewayEventsCallbackRequest = decodeGatewayEventsCallbackRequest(webhookWire);
    expect(decodedWebhook.connection).toEqual(Option.none());
    expectWireEqual(encodeGatewayEventsCallbackRequest(decodedWebhook), webhookWire);

    const pollWire = {
      version: 1,
      deliveryId: "cb-evt-2",
      connector: "github",
      organization: ORG_UUID,
      connection: "account.octocat",
      source: "poll",
      events: [sampleEventWire],
      sentAt: NOW_MS + 1_000,
    };
    const decodedPoll: GatewayEventsCallbackRequest = decodeGatewayEventsCallbackRequest(pollWire);
    expect(decodedPoll.connection).toEqual(Option.some("account.octocat"));
    expectWireEqual(encodeGatewayEventsCallbackRequest(decodedPoll), pollWire);
  });

  test("round-trips GatewayProjectionSyncCallbackRequest", () => {
    const wire = {
      version: 1,
      deliveryId: "cb-proj-1",
      organization: ORG_UUID,
      deltas: [upsertDeltaWire, deleteDeltaWire],
      headSequence: 8,
      sentAt: NOW_MS,
    };
    const decoded: GatewayProjectionSyncCallbackRequest = decodeGatewayProjectionSyncCallbackRequest(wire);
    expectWireEqual(encodeGatewayProjectionSyncCallbackRequest(decoded), wire);
  });

  test("round-trips GatewayPasskeySignCallbackRequest and GatewayPasskeySignCallbackResponse", () => {
    const reqFullWire = {
      version: 1,
      requestId: "pk-1",
      connector: "npm",
      organization: ORG_UUID,
      connection: "account.alex",
      rpId: "www.npmjs.com",
      credentialId: "cred-1",
      signedBytesBase64Url: SIGNED_BYTES_B64U,
    };
    const decodedFull: GatewayPasskeySignCallbackRequest = decodeGatewayPasskeySignCallbackRequest(reqFullWire);
    expect(decodedFull.credentialId).toEqual(Option.some("cred-1"));
    expectWireEqual(encodeGatewayPasskeySignCallbackRequest(decodedFull), reqFullWire);

    const reqMinWire = {
      version: 1,
      requestId: "pk-2",
      connector: "npm",
      organization: ORG_UUID,
      rpId: "npmjs.com",
      signedBytesBase64Url: SIGNED_BYTES_B64U,
    };
    const decodedMin: GatewayPasskeySignCallbackRequest = decodeGatewayPasskeySignCallbackRequest(reqMinWire);
    expect(decodedMin.connection).toEqual(Option.none());
    expect(decodedMin.credentialId).toEqual(Option.none());
    expectWireEqual(encodeGatewayPasskeySignCallbackRequest(decodedMin), reqMinWire);

    const signedRespWire = {
      version: 1,
      requestId: "pk-1",
      status: "signed",
      credentialId: "cred-1",
      signatureBase64Url: SIGNATURE_B64U,
    };
    const decodedSigned: GatewayPasskeySignCallbackResponse = decodeGatewayPasskeySignCallbackResponse(signedRespWire);
    expectWireEqual(encodeGatewayPasskeySignCallbackResponse(decodedSigned), signedRespWire);

    const refusedRespWire = {
      version: 1,
      requestId: "pk-2",
      status: "refused",
      reason: "rpId is not permitted for this connector",
    };
    const decodedRefused: GatewayPasskeySignCallbackResponse = decodeGatewayPasskeySignCallbackResponse(refusedRespWire);
    expectWireEqual(encodeGatewayPasskeySignCallbackResponse(decodedRefused), refusedRespWire);
  });
});

describe("RpcCallContextSchema, ConnectorSideEffectsSchema, ConnectorRpcOutcomeSchema", () => {
  test("round-trips RpcCallContext with and without optional fields", () => {
    const fullWire = {
      requestId: "ctx-1",
      organization: ORG_UUID,
      connector: "github",
      connection: "account.octocat",
      reach: ["acme"],
      method: "personal-account",
      target: { kind: "resource", resourceType: "repository", operation: "update" },
      receivedAt: NOW_MS,
      idempotencyKey: "idem-ctx-1",
    };
    const decodedFull: RpcCallContext = decodeRpcCallContext(fullWire);
    expect(decodedFull.method).toEqual(Option.some("personal-account"));
    expectWireEqual(encodeRpcCallContext(decodedFull), fullWire);

    const minWire = {
      requestId: "ctx-2",
      organization: ORG_UUID,
      connector: "github",
      reach: ["*"],
      target: { kind: "connection", action: "options" },
      receivedAt: NOW_MS,
    };
    const decodedMin: RpcCallContext = decodeRpcCallContext(minWire);
    expect(decodedMin.connection).toEqual(Option.none());
    expect(decodedMin.method).toEqual(Option.none());
    expect(decodedMin.idempotencyKey).toEqual(Option.none());
    expectWireEqual(encodeRpcCallContext(decodedMin), minWire);
  });

  test("round-trips ConnectorSideEffects and ConnectorRpcOutcome variants", () => {
    const richSideEffectsWire = {
      projectionDeltas: [upsertDeltaWire],
      events: [sampleEventWire],
      markSignInExpired: {
        connection: "account.octocat",
        organization: ORG_UUID,
        observedAt: NOW_MS,
      },
      recordSetupSteps: [
        {
          connection: "account.octocat",
          organization: ORG_UUID,
          step: "passkey",
          completedAt: NOW_MS,
        },
      ],
    };
    const decodedEffects: ConnectorSideEffects = decodeConnectorSideEffects(richSideEffectsWire);
    expect(Option.isSome(decodedEffects.markSignInExpired)).toBe(true);
    expectWireEqual(encodeConnectorSideEffects(decodedEffects), richSideEffectsWire);

    const emptySideEffectsWire = {
      projectionDeltas: [],
      events: [],
      recordSetupSteps: [],
    };
    expect(decodeConnectorSideEffects(emptySideEffectsWire).markSignInExpired).toEqual(Option.none());

    const outcomes: ReadonlyArray<unknown> = [
      { status: "ok", result: { status: "found", resource: { id: "acme/site" } }, sideEffects: richSideEffectsWire },
      { status: "refused", reason: "the connection doesn't exist", sideEffects: emptySideEffectsWire },
      { status: "failed", code: "upstream_unavailable", message: "GitHub API returned 503", retryable: true, sideEffects: emptySideEffectsWire },
    ];
    for (const wire of outcomes) {
      const decoded: ConnectorRpcOutcome = decodeConnectorRpcOutcome(wire);
      const encoded = encodeConnectorRpcOutcome(decoded);
      expectWireEqual(encoded, wire);
      expect(JSON.stringify(encoded)).not.toContain("null");
    }
  });
});

describe("strict validation and excess-property rejections", () => {
  test("rejects excess properties across wire schemas", () => {
    expect(() =>
      decodeGatewayRpcRequest({
        version: 1,
        requestId: "req-1",
        connector: "github",
        organization: ORG_UUID,
        target: { kind: "connection", action: "schema" },
        args: {},
        unexpectedField: true,
      }),
    ).toThrow();

    expect(() =>
      decodeGatewayRpcRequest({
        version: 1,
        requestId: "req-1",
        connector: "github",
        organization: ORG_UUID,
        target: { kind: "connection", action: "schema", extra: "nope" },
        args: {},
      }),
    ).toThrow();

    expect(() =>
      decodeGatewayRpcResponse({
        version: 1,
        requestId: "req-1",
        status: "refused",
        reason: "denied",
        secretToken: "leaked",
      }),
    ).toThrow();

    expect(() =>
      decodeConnectionProjectionRecord({
        ...minimalProjectionWire,
        sealedCredential: "must-never-appear-in-projection",
      }),
    ).toThrow();

    expect(() =>
      decodeConnectionProjectionDelta({
        ...deleteDeltaWire,
        extra: 1,
      }),
    ).toThrow();

    expect(() =>
      decodeGatewaySyncProjectionRequest({
        version: 1,
        requestId: "sync-1",
        organization: ORG_UUID,
        bogus: "nope",
      }),
    ).toThrow();

    expect(() =>
      decodeGatewayEventsCallbackRequest({
        version: 1,
        deliveryId: "cb-1",
        connector: "github",
        organization: ORG_UUID,
        source: "webhook",
        events: [sampleEventWire],
        sentAt: NOW_MS,
        extraHeader: "nope",
      }),
    ).toThrow();

    expect(() =>
      decodeGatewayPasskeySignCallbackRequest({
        version: 1,
        requestId: "pk-1",
        connector: "npm",
        organization: ORG_UUID,
        rpId: "npmjs.com",
        signedBytesBase64Url: SIGNED_BYTES_B64U,
        privateKey: "nope",
      }),
    ).toThrow();

    expect(() =>
      decodeRpcCallContext({
        requestId: "ctx-1",
        organization: ORG_UUID,
        connector: "github",
        reach: ["*"],
        target: { kind: "events", action: "poll" },
        receivedAt: NOW_MS,
        token: "must-not-be-here",
      }),
    ).toThrow();

    expect(() =>
      decodeConnectorRpcOutcome({
        status: "ok",
        result: {},
        sideEffects: {
          projectionDeltas: [],
          events: [],
          recordSetupSteps: [],
          extraEffect: true,
        },
      }),
    ).toThrow();
  });

  test("rejects malformed fields, bad versions, invalid UUIDs/slugs/rpIds, empty push deltas, and non-finite numbers", () => {
    expect(() =>
      decodeGatewayRpcRequest({
        version: 2,
        requestId: "req-1",
        connector: "github",
        organization: ORG_UUID,
        target: { kind: "connection", action: "schema" },
        args: {},
      }),
    ).toThrow();

    expect(() =>
      decodeGatewayRpcRequest({
        version: 1,
        requestId: "req-1",
        connector: "GitHub",
        organization: ORG_UUID,
        target: { kind: "connection", action: "schema" },
        args: {},
      }),
    ).toThrow();

    expect(() =>
      decodeGatewayRpcRequest({
        version: 1,
        requestId: "req-1",
        connector: "github",
        organization: "not-a-uuid",
        target: { kind: "connection", action: "schema" },
        args: {},
      }),
    ).toThrow();

    expect(() =>
      decodeGatewayRpcTarget({
        kind: "connection",
        action: "configurePasskeySigner",
      }),
    ).toThrow();

    expect(() =>
      decodeConnectionProjectionRecord({
        ...minimalProjectionWire,
        version: -1,
      }),
    ).toThrow();

    expect(() =>
      decodeConnectionProjectionRecord({
        ...minimalProjectionWire,
        method: "Bad_Method",
      }),
    ).toThrow();

    expect(() =>
      decodeConnectionProjectionRecord({
        ...minimalProjectionWire,
        connectedAt: Number.NaN,
      }),
    ).toThrow();

    expect(() =>
      decodeGatewaySyncProjectionRequest({
        version: 1,
        requestId: "sync-1",
        organization: ORG_UUID,
        limit: 0,
      }),
    ).toThrow();

    expect(() =>
      decodeGatewayProjectionSyncCallbackRequest({
        version: 1,
        deliveryId: "cb-empty",
        organization: ORG_UUID,
        deltas: [],
        headSequence: 0,
        sentAt: NOW_MS,
      }),
    ).toThrow();

    expect(() =>
      decodeGatewayPasskeySignCallbackRequest({
        version: 1,
        requestId: "pk-bad-rp",
        connector: "npm",
        organization: ORG_UUID,
        rpId: "https://npmjs.com",
        signedBytesBase64Url: SIGNED_BYTES_B64U,
      }),
    ).toThrow();

    expect(() =>
      decodeGatewayPasskeySignCallbackRequest({
        version: 1,
        requestId: "pk-bad-b64",
        connector: "npm",
        organization: ORG_UUID,
        rpId: "npmjs.com",
        signedBytesBase64Url: "not+valid/base64=",
      }),
    ).toThrow();

    expect(() =>
      decodeGatewayRpcResponse({
        version: 1,
        requestId: "   ",
        status: "refused",
        reason: "denied",
      }),
    ).toThrow();
  });
});
