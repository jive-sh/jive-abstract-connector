import { describe, expect, test } from "bun:test";
import { Option, Predicate } from "effect";
import {
  GATEWAY_HEADERS,
  inMemoryGatewayNonceStore,
  signGatewayRequest,
  verifyGatewayRequest,
  type GatewayKeyResolver,
  type GatewaySigningKey,
  type GatewayVerificationKey,
} from "./auth";
import {
  createD1GatewayMappingStore,
  createInMemoryGatewayMappingStore,
  GATEWAY_D1_SCHEMA_SQL,
  type ExternalAccountBinding,
  type GatewayMappingStore,
  type OrgConnectorMapping,
  type SqlDatabase,
  type SqlPreparedStatement,
} from "./mapping";
import {
  decodeGatewayEventsCallbackRequest,
  decodeGatewayProjectionSyncCallbackRequest,
  decodeGatewayRpcResponse,
  GATEWAY_NO_CONNECTION_REFUSAL,
  GATEWAY_PROTOCOL_VERSION,
  type ConnectionProjectionDelta,
  type ConnectorRpcOutcome,
  type GatewayResourceEvent,
  type RpcCallContext,
} from "./protocol";
import {
  createGatewayRpcHandler,
  createSignedOrganizationCallbackClient,
  GATEWAY_CALLBACK_EVENTS_PATH,
  GATEWAY_CALLBACK_PROJECTION_SYNC_PATH,
  type ConnectorWorkerDispatcher,
  type SignedOrganizationCallbackFetchInit,
} from "./rpc-handler";
import { createGatewayWebhookHandler, createWebhookAdapterRegistry, type WebhookConnectorAdapter, type WebhookTranslateInput } from "./webhook-handler";

const ORG_A_UUID = "550e8400-e29b-41d4-a716-446655440000";
const ORG_B_UUID = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
const ORG_C_UUID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const BASE_TIME_MS = 1_767_120_000_000;
const RPC_URL = "https://gateway.jive.sh/v1/rpc";
const GITHUB_WEBHOOK_URL = "https://gateway.jive.sh/v1/webhooks/github";

const ORG_A_SECRET = new TextEncoder().encode("org-a-shared-hmac-secret-32-bytes-key!");
const ORG_B_SECRET = new TextEncoder().encode("org-b-shared-hmac-secret-32-bytes-key!");
const VENDOR_WEBHOOK_SECRET = new TextEncoder().encode("github-vendor-webhook-signing-secret!");

const expectWireEqual = (actual: unknown, expected: unknown) => expect(actual).toEqual(expected);
const parseJsonUnknown = (text: string): unknown => JSON.parse(text);
const SQL_NO_ROW: unknown = parseJsonUnknown("null");

const ORG_A_GITHUB_MAPPING: OrgConnectorMapping = {
  organizationUuid: ORG_A_UUID,
  organizationSlug: "acme-corp",
  connector: "github",
  active: true,
  callbackUrl: "https://org-a.jive.sh",
  callbackKeyId: "org-a-k1",
  callbackSecretRef: "secret:org-a:k1",
  createdAt: BASE_TIME_MS - 100_000,
  updatedAt: BASE_TIME_MS - 10_000,
};

const ORG_B_GITHUB_MAPPING: OrgConnectorMapping = {
  organizationUuid: ORG_B_UUID,
  organizationSlug: "beta-labs",
  connector: "github",
  active: true,
  callbackUrl: "https://org-b.jive.sh",
  callbackKeyId: "org-b-k1",
  callbackSecretRef: "secret:org-b:k1",
  createdAt: BASE_TIME_MS - 90_000,
  updatedAt: BASE_TIME_MS - 5_000,
};

const ORG_C_INACTIVE_MAPPING: OrgConnectorMapping = {
  organizationUuid: ORG_C_UUID,
  organizationSlug: "paused-org",
  connector: "github",
  active: false,
  callbackUrl: "https://org-c.jive.sh",
  callbackKeyId: "org-c-k1",
  callbackSecretRef: "secret:org-c:k1",
  createdAt: BASE_TIME_MS - 80_000,
  updatedAt: BASE_TIME_MS - 2_000,
};

const sampleUpsertDelta = (organizationUuid: string, sequence: number): ConnectionProjectionDelta => ({
  kind: "upsert",
  sequence,
  record: {
    connection: "account.octocat",
    connector: "github",
    organization: organizationUuid,
    account: { id: "12345", name: "octocat" },
    method: Option.some("personal-account"),
    reach: ["acme"],
    resources: [{ provider: "git-host", resourceType: "repository" }],
    status: { _tag: "Connected" },
    setup: [],
    connectedAt: BASE_TIME_MS - 60_000,
    updatedAt: BASE_TIME_MS,
    expiresAt: Option.none(),
    version: sequence,
  },
});

const sampleEvent = (eventId: string, instance: string): GatewayResourceEvent => ({
  provider: "git-host",
  resourceType: "repository",
  instance,
  eventType: "push",
  eventId,
  occurredAt: BASE_TIME_MS,
  payload: { ref: "refs/heads/main" },
});

const makeOrgKeyResolver = (): GatewayKeyResolver => {
  const keys: ReadonlyArray<{ readonly orgUuid: string; readonly key: GatewayVerificationKey }> = [
    {
      orgUuid: ORG_A_UUID,
      key: { keyId: "org-a-k1", scheme: "hmac-sha256", key: ORG_A_SECRET, status: "active", maybeExpiresAtMs: Option.none() },
    },
    {
      orgUuid: ORG_B_UUID,
      key: { keyId: "org-b-k1", scheme: "hmac-sha256", key: ORG_B_SECRET, status: "active", maybeExpiresAtMs: Option.none() },
    },
    {
      orgUuid: ORG_C_UUID,
      key: { keyId: "org-c-k1", scheme: "hmac-sha256", key: ORG_A_SECRET, status: "active", maybeExpiresAtMs: Option.none() },
    },
  ];
  return ({ orgUuid, keyId }) => {
    for (const entry of keys) {
      if (entry.orgUuid === orgUuid && entry.key.keyId === keyId) {
        return Option.some(entry.key);
      }
    }
    return Option.none();
  };
};

const resolveCallbackSigningKey = ({
  organizationUuid,
  callbackKeyId,
}: {
  readonly organizationUuid: string;
  readonly callbackKeyId: string;
  readonly callbackSecretRef: string;
}): Option.Option<GatewaySigningKey> => {
  if (organizationUuid === ORG_A_UUID && callbackKeyId === "org-a-k1") {
    return Option.some({ keyId: "org-a-k1", scheme: "hmac-sha256", key: ORG_A_SECRET });
  }
  if (organizationUuid === ORG_B_UUID && callbackKeyId === "org-b-k1") {
    return Option.some({ keyId: "org-b-k1", scheme: "hmac-sha256", key: ORG_B_SECRET });
  }
  return Option.none();
};

interface RecordedCallbackRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly verifiedOrgUuid: string;
}

const createSignedCallbackHarness = (failingOrigins: ReadonlySet<string> = new Set()) => {
  const recorded: Array<RecordedCallbackRequest> = [];
  const callbackNonceStore = inMemoryGatewayNonceStore();
  const resolveKey = makeOrgKeyResolver();

  const client = createSignedOrganizationCallbackClient({
    resolveSigningKey: resolveCallbackSigningKey,
    fetchImpl: async (url: string, init: SignedOrganizationCallbackFetchInit) => {
      const verified = await verifyGatewayRequest({
        expectedDirection: "gateway->org",
        method: init.method,
        url,
        headers: init.headers,
        body: init.body,
        resolveKey,
        nonceStore: callbackNonceStore,
        maybeNowMs: Option.some(BASE_TIME_MS),
        maybeMaxClockSkewMs: Option.none(),
        maybeNonceTtlMs: Option.none(),
      });
      if (verified.status !== "verified") {
        throw new Error(`Outbound callback failed verification: ${verified.code}`);
      }
      const origin = new URL(url).origin;
      recorded.push({ url, headers: init.headers, body: init.body, verifiedOrgUuid: verified.orgUuid });
      if (failingOrigins.has(origin)) {
        return new Response(JSON.stringify({ error: "org_unavailable" }), { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    maybeNowMs: Option.some(() => BASE_TIME_MS),
    maybeEventsPath: Option.none(),
    maybeProjectionSyncPath: Option.none(),
  });

  return { client, recorded };
};

const createSpyMappingStore = (inner: GatewayMappingStore) => {
  const calls = {
    findOrgConnectorMapping: 0,
    findExternalAccountBindings: 0,
    findOrganizationCallback: 0,
  };
  const store: GatewayMappingStore = {
    findOrgConnectorMapping: async (organizationUuid, connector) => {
      calls.findOrgConnectorMapping += 1;
      return await inner.findOrgConnectorMapping(organizationUuid, connector);
    },
    findExternalAccountBindings: async (connector, externalAccountId) => {
      calls.findExternalAccountBindings += 1;
      return await inner.findExternalAccountBindings(connector, externalAccountId);
    },
    findOrganizationCallback: async (organizationUuid) => {
      calls.findOrganizationCallback += 1;
      return await inner.findOrganizationCallback(organizationUuid);
    },
  };
  return { store, calls };
};

const signRpcRequest = async (input: {
  readonly url: string;
  readonly orgUuid: string;
  readonly body: string;
  readonly signingKey: GatewaySigningKey;
  readonly nonce: string;
}): Promise<Request> => {
  const authHeaders = await signGatewayRequest({
    direction: "org->gateway",
    method: "POST",
    url: input.url,
    orgUuid: input.orgUuid,
    body: input.body,
    signingKey: input.signingKey,
    maybeTimestampMs: Option.some(BASE_TIME_MS),
    maybeNonce: Option.some(input.nonce),
  });
  return new Request(input.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...authHeaders,
    },
    body: input.body,
  });
};

const computeVendorHmacHex = async (secret: Uint8Array, rawBody: Uint8Array): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", Uint8Array.from(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, Uint8Array.from(rawBody));
  return Array.from(new Uint8Array(sig), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const createGitHubTestAdapter = (
  onTranslate: (input: WebhookTranslateInput) => ReadonlyArray<GatewayResourceEvent>,
  maybeMaxBodyBytes: Option.Option<number> = Option.none(),
): WebhookConnectorAdapter => ({
  connector: "github",
  maybeMaxBodyBytes,
  verifySignature: async (headers, rawBody) => {
    const maybeSig = Option.fromNullOr(headers.get("x-hub-signature-256"));
    if (Option.isNone(maybeSig)) {
      return false;
    }
    const expected = `sha256=${await computeVendorHmacHex(VENDOR_WEBHOOK_SECRET, rawBody)}`;
    return maybeSig.value === expected;
  },
  extractDeliveryId: (headers) => Option.fromNullOr(headers.get("x-github-delivery")),
  extractExternalAccountId: (headers, rawBody) => {
    const maybeEventType = Option.fromNullOr(headers.get("x-github-event"));
    if (Option.isSome(maybeEventType) && maybeEventType.value === "ping") {
      return Option.none();
    }
    const parsed = parseJsonUnknown(new TextDecoder().decode(rawBody));
    if (!Predicate.isObject(parsed) || !Predicate.hasProperty(parsed, "installation")) {
      return Option.none();
    }
    const installation = parsed.installation;
    if (!Predicate.isObject(installation) || !Predicate.hasProperty(installation, "id")) {
      return Option.none();
    }
    const id = installation.id;
    return typeof id === "string" || typeof id === "number" ? Option.some(String(id)) : Option.none();
  },
  translateWebhook: onTranslate,
});

describe("D1 gateway mapping store", () => {
  test("GATEWAY_D1_SCHEMA_SQL defines org_connector_mappings (with organization_slug) and external_account_bindings tables", () => {
    expect(GATEWAY_D1_SCHEMA_SQL).toContain("CREATE TABLE IF NOT EXISTS org_connector_mappings");
    expect(GATEWAY_D1_SCHEMA_SQL).toContain("organization_uuid TEXT NOT NULL");
    expect(GATEWAY_D1_SCHEMA_SQL).toContain("organization_slug TEXT NOT NULL");
    expect(GATEWAY_D1_SCHEMA_SQL).toContain("CREATE TABLE IF NOT EXISTS external_account_bindings");
    expect(GATEWAY_D1_SCHEMA_SQL).toContain("idx_org_connector_mappings_org_active");
    expect(GATEWAY_D1_SCHEMA_SQL).toContain("idx_external_account_bindings_lookup");
  });

  test("executes strictly parameterized SQL queries and preserves organizationSlug alongside organizationUuid", async () => {
    const queries: Array<{ readonly sql: string; readonly params: ReadonlyArray<unknown> }> = [];
    const mockDb: SqlDatabase = {
      prepare(query: string): SqlPreparedStatement {
        let boundParams: Array<unknown> = [];
        const statement: SqlPreparedStatement = {
          bind(...values: Array<unknown>) {
            boundParams = values;
            return statement;
          },
          first: async () => {
            queries.push({ sql: query, params: boundParams });
            if (query.includes("WHERE organization_uuid = ? AND connector = ?")) {
              if (boundParams[0] === ORG_A_UUID && boundParams[1] === "github") {
                return {
                  organization_uuid: ORG_A_UUID,
                  organization_slug: "acme-corp",
                  connector: "github",
                  active: 1,
                  callback_url: "https://org-a.jive.sh",
                  callback_key_id: "org-a-k1",
                  callback_secret_ref: "secret:org-a:k1",
                  created_at: BASE_TIME_MS - 100_000,
                  updated_at: BASE_TIME_MS - 10_000,
                };
              }
              return SQL_NO_ROW;
            }
            if (query.includes("WHERE organization_uuid = ? AND active = 1")) {
              return {
                organization_uuid: ORG_A_UUID,
                organization_slug: "acme-corp",
                callback_url: "https://org-a.jive.sh",
                callback_key_id: "org-a-k1",
                callback_secret_ref: "secret:org-a:k1",
              };
            }
            return SQL_NO_ROW;
          },
          all: async () => {
            queries.push({ sql: query, params: boundParams });
            return {
              results: [
                {
                  connector: "github",
                  external_account_id: "inst-42",
                  organization_uuid: ORG_A_UUID,
                  connection: "jive-app.42",
                  active: 1,
                },
                {
                  connector: "github",
                  external_account_id: "inst-42",
                  organization_uuid: ORG_B_UUID,
                  connection: "jive-app.42",
                  active: 1,
                },
              ],
            };
          },
        };
        return statement;
      },
    };

    const store = createD1GatewayMappingStore(mockDb);

    const maybeMapping = await store.findOrgConnectorMapping(ORG_A_UUID, "github");
    expect(Option.isSome(maybeMapping)).toBe(true);
    if (Option.isSome(maybeMapping)) {
      expect(maybeMapping.value).toEqual(ORG_A_GITHUB_MAPPING);
      expect(JSON.stringify([maybeMapping.value.organizationSlug, "github"])).toBe('["acme-corp","github"]');
    }

    const maybeMissing = await store.findOrgConnectorMapping(ORG_B_UUID, "github");
    expect(Option.isNone(maybeMissing)).toBe(true);

    // Malformed UUID/slug fails closed without touching D1.
    const countBeforeInvalid = queries.length;
    expect(Option.isNone(await store.findOrgConnectorMapping("not-a-uuid", "github"))).toBe(true);
    expect(Option.isNone(await store.findOrgConnectorMapping(ORG_A_UUID, "GitHub!"))).toBe(true);
    expect(queries.length).toBe(countBeforeInvalid);

    // SQL injection payload is bound strictly as a parameter, never interpolated into SQL text.
    const injectionAccountId = "inst-42' OR 1=1 --";
    const bindings = await store.findExternalAccountBindings("github", injectionAccountId);
    expect(bindings.length).toBe(2);
    expect(Option.fromUndefinedOr(bindings[0])).toEqual(
      Option.some({
        connector: "github",
        externalAccountId: "inst-42",
        organizationUuid: ORG_A_UUID,
        connection: "jive-app.42",
        active: true,
      }),
    );

    const maybeCallback = await store.findOrganizationCallback(ORG_A_UUID);
    expect(maybeCallback).toEqual(
      Option.some({
        organizationUuid: ORG_A_UUID,
        organizationSlug: "acme-corp",
        callbackUrl: "https://org-a.jive.sh",
        callbackKeyId: "org-a-k1",
        callbackSecretRef: "secret:org-a:k1",
      }),
    );

    for (const executed of queries) {
      expect(executed.sql).toContain("?");
      expect(executed.sql).not.toContain(ORG_A_UUID);
      expect(executed.sql).not.toContain(injectionAccountId);
    }
    const maybeBindingQuery = Option.fromUndefinedOr(queries[2]);
    expect(Option.isSome(maybeBindingQuery)).toBe(true);
    if (Option.isSome(maybeBindingQuery)) {
      expect(maybeBindingQuery.value.params).toEqual(["github", injectionAccountId]);
    }
  });

  test("in-memory mapping store mirrors D1 query semantics including inactive mappings and callback fallback", async () => {
    const bindings: ReadonlyArray<ExternalAccountBinding> = [
      { connector: "github", externalAccountId: "inst-9", organizationUuid: ORG_B_UUID, connection: "app.b", active: true },
      { connector: "github", externalAccountId: "inst-9", organizationUuid: ORG_A_UUID, connection: "app.a", active: true },
      { connector: "github", externalAccountId: "inst-9", organizationUuid: ORG_C_UUID, connection: "app.c", active: false },
    ];
    const store = createInMemoryGatewayMappingStore({
      mappings: [ORG_A_GITHUB_MAPPING, ORG_C_INACTIVE_MAPPING],
      bindings,
      maybeCallbacks: Option.none(),
    });

    expect(await store.findOrgConnectorMapping(ORG_A_UUID, "github")).toEqual(Option.some(ORG_A_GITHUB_MAPPING));
    expect(await store.findOrgConnectorMapping(ORG_C_UUID, "github")).toEqual(Option.some(ORG_C_INACTIVE_MAPPING));
    expect(await store.findOrganizationCallback(ORG_C_UUID)).toEqual(Option.none());
    expect(await store.findExternalAccountBindings("github", "inst-9")).toEqual([
      { connector: "github", externalAccountId: "inst-9", organizationUuid: ORG_A_UUID, connection: "app.a", active: true },
      { connector: "github", externalAccountId: "inst-9", organizationUuid: ORG_B_UUID, connection: "app.b", active: true },
    ]);
  });
});

describe("Gateway RPC handler (POST /v1/rpc)", () => {
  const orgASigningKey: GatewaySigningKey = { keyId: "org-a-k1", scheme: "hmac-sha256", key: ORG_A_SECRET };
  const orgCSigningKey: GatewaySigningKey = { keyId: "org-c-k1", scheme: "hmac-sha256", key: ORG_A_SECRET };

  test("round-trips valid signed RPC, preserves organizationSlug, and delivers signed projection + event callbacks", async () => {
    const callbackHarness = createSignedCallbackHarness();
    const mappingStore = createInMemoryGatewayMappingStore({
      mappings: [ORG_A_GITHUB_MAPPING],
      bindings: [],
      maybeCallbacks: Option.none(),
    });

    const dispatched: Array<{ readonly context: RpcCallContext; readonly mapping: OrgConnectorMapping }> = [];
    const dispatcher: ConnectorWorkerDispatcher = {
      dispatch: async (context, args, mapping): Promise<ConnectorRpcOutcome> => {
        dispatched.push({ context, mapping });
        return {
          status: "ok",
          result: { repository: args["id"], slug: mapping.organizationSlug },
          sideEffects: {
            projectionDeltas: [sampleUpsertDelta(mapping.organizationUuid, 7)],
            events: [sampleEvent("evt-rpc-1", "acme/site")],
            markSignInExpired: Option.none(),
            recordSetupSteps: [],
          },
        };
      },
    };

    const handler = createGatewayRpcHandler({
      resolveKey: makeOrgKeyResolver(),
      nonceStore: inMemoryGatewayNonceStore(),
      mappingStore,
      dispatcher,
      callbackClient: callbackHarness.client,
      maybeMaxBodyBytes: Option.none(),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
      maybeExpectedPath: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    const body = JSON.stringify({
      version: GATEWAY_PROTOCOL_VERSION,
      requestId: "req-100",
      connector: "github",
      organization: ORG_A_UUID,
      target: { kind: "resource", resourceType: "repository", operation: "get" },
      connection: "account.octocat",
      args: { id: "acme/site" },
    });
    const request = await signRpcRequest({
      url: RPC_URL,
      orgUuid: ORG_A_UUID,
      body,
      signingKey: orgASigningKey,
      nonce: "nonce_rpc_valid_0001",
    });

    const response = await handler(request);
    expect(response.status).toBe(200);
    const rawResponseText = await response.text();
    expect(rawResponseText).not.toContain("null");
    const decoded = decodeGatewayRpcResponse(parseJsonUnknown(rawResponseText));
    expectWireEqual(decoded, {
      version: 1,
      requestId: "req-100",
      status: "ok",
      result: { repository: "acme/site", slug: "acme-corp" },
      projectionVersion: Option.some(7),
    });

    expect(dispatched.length).toBe(1);
    const maybeFirstDispatch = Option.fromUndefinedOr(dispatched[0]);
    expect(Option.isSome(maybeFirstDispatch)).toBe(true);
    if (Option.isSome(maybeFirstDispatch)) {
      expect(maybeFirstDispatch.value.mapping.organizationSlug).toBe("acme-corp");
      expect(maybeFirstDispatch.value.context.connection).toEqual(Option.some("account.octocat"));
    }

    expect(callbackHarness.recorded.length).toBe(2);
    const maybeProjectionCall = Option.fromUndefinedOr(callbackHarness.recorded[0]);
    const maybeEventsCall = Option.fromUndefinedOr(callbackHarness.recorded[1]);
    expect(Option.isSome(maybeProjectionCall)).toBe(true);
    expect(Option.isSome(maybeEventsCall)).toBe(true);
    if (Option.isSome(maybeProjectionCall) && Option.isSome(maybeEventsCall)) {
      expect(maybeProjectionCall.value.url).toBe(`https://org-a.jive.sh${GATEWAY_CALLBACK_PROJECTION_SYNC_PATH}`);
      expect(maybeProjectionCall.value.verifiedOrgUuid).toBe(ORG_A_UUID);
      const projectionCallback = decodeGatewayProjectionSyncCallbackRequest(parseJsonUnknown(maybeProjectionCall.value.body));
      expect(projectionCallback.headSequence).toBe(7);
      expect(projectionCallback.organization).toBe(ORG_A_UUID);

      expect(maybeEventsCall.value.url).toBe(`https://org-a.jive.sh${GATEWAY_CALLBACK_EVENTS_PATH}`);
      expect(maybeEventsCall.value.verifiedOrgUuid).toBe(ORG_A_UUID);
      const eventsCallback = decodeGatewayEventsCallbackRequest(parseJsonUnknown(maybeEventsCall.value.body));
      expect(eventsCallback.source).toBe("poll");
      expect(eventsCallback.events.length).toBe(1);
    }
  });

  test("rejects missing/invalid HMAC (401), replayed nonce (401), and org claim mismatch (403) before mapping lookup", async () => {
    const spyStore = createSpyMappingStore(
      createInMemoryGatewayMappingStore({
        mappings: [ORG_A_GITHUB_MAPPING, ORG_B_GITHUB_MAPPING],
        bindings: [],
        maybeCallbacks: Option.none(),
      }),
    );
    let dispatchCount = 0;
    const dispatcher: ConnectorWorkerDispatcher = {
      dispatch: async (): Promise<ConnectorRpcOutcome> => {
        dispatchCount += 1;
        return {
          status: "ok",
          result: {},
          sideEffects: { projectionDeltas: [], events: [], markSignInExpired: Option.none(), recordSetupSteps: [] },
        };
      },
    };
    const callbackHarness = createSignedCallbackHarness();
    const handler = createGatewayRpcHandler({
      resolveKey: makeOrgKeyResolver(),
      nonceStore: inMemoryGatewayNonceStore(),
      mappingStore: spyStore.store,
      dispatcher,
      callbackClient: callbackHarness.client,
      maybeMaxBodyBytes: Option.none(),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
      maybeExpectedPath: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    const validBody = JSON.stringify({
      version: 1,
      requestId: "req-auth-1",
      connector: "github",
      organization: ORG_A_UUID,
      target: { kind: "connection", action: "schema" },
      args: {},
    });

    // Missing HMAC headers -> 401 uniform safe error.
    const unsignedRes = await handler(
      new Request(RPC_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: validBody,
      }),
    );
    expect(unsignedRes.status).toBe(401);
    expectWireEqual(parseJsonUnknown(await unsignedRes.text()), { error: "unauthorized" });

    // Invalid HMAC signature -> 401 uniform safe error.
    const badKeyRes = await handler(
      await signRpcRequest({
        url: RPC_URL,
        orgUuid: ORG_A_UUID,
        body: validBody,
        signingKey: { keyId: "org-a-k1", scheme: "hmac-sha256", key: ORG_B_SECRET },
        nonce: "nonce_bad_sig_00001",
      }),
    );
    expect(badKeyRes.status).toBe(401);
    expectWireEqual(parseJsonUnknown(await badKeyRes.text()), { error: "unauthorized" });

    // Authenticated as ORG_A, but body tries to forge ORG_B -> 403 before mappingStore/dispatcher.
    const forgedOrgBody = JSON.stringify({
      version: 1,
      requestId: "req-forge-1",
      connector: "github",
      organization: ORG_B_UUID,
      target: { kind: "connection", action: "forOrganization" },
      args: {},
    });
    const forgedOrgRes = await handler(
      await signRpcRequest({
        url: RPC_URL,
        orgUuid: ORG_A_UUID,
        body: forgedOrgBody,
        signingKey: orgASigningKey,
        nonce: "nonce_forged_org_001",
      }),
    );
    expect(forgedOrgRes.status).toBe(403);
    expect(spyStore.calls.findOrgConnectorMapping).toBe(0);
    expect(dispatchCount).toBe(0);

    // First valid request succeeds, exact replay with same nonce is rejected (401) without dispatching again.
    const replayNonce = "nonce_replay_guard_01";
    const firstReq = await signRpcRequest({
      url: RPC_URL,
      orgUuid: ORG_A_UUID,
      body: validBody,
      signingKey: orgASigningKey,
      nonce: replayNonce,
    });
    const secondReq = await signRpcRequest({
      url: RPC_URL,
      orgUuid: ORG_A_UUID,
      body: validBody,
      signingKey: orgASigningKey,
      nonce: replayNonce,
    });
    expect((await handler(firstReq)).status).toBe(200);
    expect(dispatchCount).toBe(1);
    const replayRes = await handler(secondReq);
    expect(replayRes.status).toBe(401);
    expect(dispatchCount).toBe(1);
  });

  test("returns uniform GATEWAY_NO_CONNECTION_REFUSAL (200) for both missing and inactive org-connector mappings", async () => {
    const mappingStore = createInMemoryGatewayMappingStore({
      mappings: [ORG_C_INACTIVE_MAPPING],
      bindings: [],
      maybeCallbacks: Option.none(),
    });
    let dispatchCount = 0;
    const dispatcher: ConnectorWorkerDispatcher = {
      dispatch: async (): Promise<ConnectorRpcOutcome> => {
        dispatchCount += 1;
        return {
          status: "ok",
          result: {},
          sideEffects: { projectionDeltas: [], events: [], markSignInExpired: Option.none(), recordSetupSteps: [] },
        };
      },
    };
    const callbackHarness = createSignedCallbackHarness();
    const handler = createGatewayRpcHandler({
      resolveKey: makeOrgKeyResolver(),
      nonceStore: inMemoryGatewayNonceStore(),
      mappingStore,
      dispatcher,
      callbackClient: callbackHarness.client,
      maybeMaxBodyBytes: Option.none(),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
      maybeExpectedPath: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    // Missing mapping (ORG_A has no github mapping).
    const missingBody = JSON.stringify({
      version: 1,
      requestId: "req-missing-1",
      connector: "github",
      organization: ORG_A_UUID,
      target: { kind: "connection", action: "forOrganization" },
      args: {},
    });
    const missingRes = await handler(
      await signRpcRequest({
        url: RPC_URL,
        orgUuid: ORG_A_UUID,
        body: missingBody,
        signingKey: orgASigningKey,
        nonce: "nonce_missing_map_01",
      }),
    );
    expect(missingRes.status).toBe(200);
    expectWireEqual(parseJsonUnknown(await missingRes.text()), {
      version: 1,
      requestId: "req-missing-1",
      ...GATEWAY_NO_CONNECTION_REFUSAL,
    });

    // Inactive mapping (ORG_C has active: false) returns the exact same refusal shape.
    const inactiveBody = JSON.stringify({
      version: 1,
      requestId: "req-inactive-1",
      connector: "github",
      organization: ORG_C_UUID,
      target: { kind: "connection", action: "forOrganization" },
      args: {},
    });
    const inactiveRes = await handler(
      await signRpcRequest({
        url: RPC_URL,
        orgUuid: ORG_C_UUID,
        body: inactiveBody,
        signingKey: orgCSigningKey,
        nonce: "nonce_inactive_map_1",
      }),
    );
    expect(inactiveRes.status).toBe(200);
    expectWireEqual(parseJsonUnknown(await inactiveRes.text()), {
      version: 1,
      requestId: "req-inactive-1",
      ...GATEWAY_NO_CONNECTION_REFUSAL,
    });
    expect(dispatchCount).toBe(0);
  });

  test("enforces method (405), content-type (415), body size cap (413), malformed JSON/schema (400), and cross-org delta guard", async () => {
    const callbackHarness = createSignedCallbackHarness();
    const mappingStore = createInMemoryGatewayMappingStore({
      mappings: [ORG_A_GITHUB_MAPPING],
      bindings: [],
      maybeCallbacks: Option.none(),
    });
    const dispatcher: ConnectorWorkerDispatcher = {
      dispatch: async (): Promise<ConnectorRpcOutcome> => ({
        status: "ok",
        result: { leaked: false },
        sideEffects: {
          projectionDeltas: [sampleUpsertDelta(ORG_B_UUID, 1)],
          events: [],
          markSignInExpired: Option.none(),
          recordSetupSteps: [],
        },
      }),
    };
    const handler = createGatewayRpcHandler({
      resolveKey: makeOrgKeyResolver(),
      nonceStore: inMemoryGatewayNonceStore(),
      mappingStore,
      dispatcher,
      callbackClient: callbackHarness.client,
      maybeMaxBodyBytes: Option.some(256),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
      maybeExpectedPath: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    // Non-POST -> 405 with Allow: POST.
    const getRes = await handler(new Request(RPC_URL, { method: "GET" }));
    expect(getRes.status).toBe(405);
    expect(Option.fromNullOr(getRes.headers.get("allow"))).toEqual(Option.some("POST"));

    // Wrong Content-Type -> 415.
    const textRes = await handler(new Request(RPC_URL, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" }));
    expect(textRes.status).toBe(415);

    // Oversized body (> 256 bytes) -> 413.
    const bigBody = JSON.stringify({ pad: "x".repeat(300) });
    const bigRes = await handler(new Request(RPC_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: bigBody }));
    expect(bigRes.status).toBe(413);

    // Malformed JSON -> 400.
    const badJsonRes = await handler(
      await signRpcRequest({
        url: RPC_URL,
        orgUuid: ORG_A_UUID,
        body: "{not-json",
        signingKey: orgASigningKey,
        nonce: "nonce_malformed_json",
      }),
    );
    expect(badJsonRes.status).toBe(400);

    // Schema error (excess property) -> 400.
    const excessPropRes = await handler(
      await signRpcRequest({
        url: RPC_URL,
        orgUuid: ORG_A_UUID,
        body: JSON.stringify({
          version: 1,
          requestId: "req-bad-schema",
          connector: "github",
          organization: ORG_A_UUID,
          target: { kind: "connection", action: "schema" },
          args: {},
          unexpected: true,
        }),
        signingKey: orgASigningKey,
        nonce: "nonce_bad_schema_001",
      }),
    );
    expect(excessPropRes.status).toBe(400);

    // Cross-org projection delta emitted by buggy connector is blocked before callback delivery.
    const crossOrgDeltaRes = await handler(
      await signRpcRequest({
        url: RPC_URL,
        orgUuid: ORG_A_UUID,
        body: JSON.stringify({
          version: 1,
          requestId: "req-cross-delta",
          connector: "github",
          organization: ORG_A_UUID,
          target: { kind: "connection", action: "schema" },
          args: {},
        }),
        signingKey: orgASigningKey,
        nonce: "nonce_cross_delta_01",
      }),
    );
    expect(crossOrgDeltaRes.status).toBe(500);
    expect(callbackHarness.recorded.length).toBe(0);
  });
});

describe("Gateway 10-stage webhook handler (POST /v1/webhooks/:connector)", () => {
  const signedWebhookRequest = async (input: {
    readonly url: string;
    readonly deliveryId: string;
    readonly eventType: string;
    readonly body: string;
    readonly secret: Uint8Array;
  }): Promise<Request> => {
    const rawBytes = new TextEncoder().encode(input.body);
    const sigHex = await computeVendorHmacHex(input.secret, rawBytes);
    return new Request(input.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": input.eventType,
        "X-GitHub-Delivery": input.deliveryId,
        "X-Hub-Signature-256": `sha256=${sigHex}`,
      },
      body: input.body,
    });
  };

  test("rejects invalid vendor signature (401) with ZERO calls to mappingStore, dedupStore, translateWebhook, or callbacks", async () => {
    const spyStore = createSpyMappingStore(
      createInMemoryGatewayMappingStore({
        mappings: [ORG_A_GITHUB_MAPPING],
        bindings: [{ connector: "github", externalAccountId: "99", organizationUuid: ORG_A_UUID, connection: "app.99", active: true }],
        maybeCallbacks: Option.none(),
      }),
    );
    let dedupCalls = 0;
    let translateCalls = 0;
    const callbackHarness = createSignedCallbackHarness();
    const adapter = createGitHubTestAdapter(() => {
      translateCalls += 1;
      return [sampleEvent("evt-1", "acme/site")];
    });

    const handler = createGatewayWebhookHandler({
      resolveAdapter: createWebhookAdapterRegistry([adapter]),
      mappingStore: spyStore.store,
      dedupStore: {
        recordIfFresh: () => {
          dedupCalls += 1;
          return true;
        },
      },
      callbackClient: callbackHarness.client,
      maybeMaxBodyBytes: Option.none(),
      maybeDedupTtlMs: Option.none(),
      maybeRoutePrefix: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    const badSigRequest = await signedWebhookRequest({
      url: GITHUB_WEBHOOK_URL,
      deliveryId: "gh-deliv-forged-1",
      eventType: "push",
      body: JSON.stringify({ installation: { id: 99 }, ref: "refs/heads/main" }),
      secret: new TextEncoder().encode("wrong-vendor-secret"),
    });
    const res = await handler(badSigRequest);
    expect(res.status).toBe(401);
    expectWireEqual(parseJsonUnknown(await res.text()), { error: "invalid_webhook_signature" });
    expect(spyStore.calls.findExternalAccountBindings).toBe(0);
    expect(spyStore.calls.findOrgConnectorMapping).toBe(0);
    expect(spyStore.calls.findOrganizationCallback).toBe(0);
    expect(dedupCalls).toBe(0);
    expect(translateCalls).toBe(0);
    expect(callbackHarness.recorded.length).toBe(0);
  });

  test("fans out shared external account binding to active orgs with per-org signed callbacks, skips inactive mappings, and deduplicates replays", async () => {
    const spyStore = createSpyMappingStore(
      createInMemoryGatewayMappingStore({
        mappings: [ORG_A_GITHUB_MAPPING, ORG_B_GITHUB_MAPPING, ORG_C_INACTIVE_MAPPING],
        bindings: [
          { connector: "github", externalAccountId: "777", organizationUuid: ORG_A_UUID, connection: "app.a.777", active: true },
          { connector: "github", externalAccountId: "777", organizationUuid: ORG_B_UUID, connection: "app.b.777", active: true },
          { connector: "github", externalAccountId: "777", organizationUuid: ORG_C_UUID, connection: "app.c.777", active: true },
        ],
        maybeCallbacks: Option.none(),
      }),
    );
    const translatedFor: Array<{ readonly orgUuid: string; readonly slug: string; readonly connection: string }> = [];
    const callbackHarness = createSignedCallbackHarness();
    const adapter = createGitHubTestAdapter((input) => {
      translatedFor.push({ orgUuid: input.organizationUuid, slug: input.organizationSlug, connection: input.connection });
      return [sampleEvent(`${input.deliveryId}:${input.organizationSlug}`, `${input.organizationSlug}/repo`)];
    });

    const handler = createGatewayWebhookHandler({
      resolveAdapter: createWebhookAdapterRegistry([adapter]),
      mappingStore: spyStore.store,
      dedupStore: inMemoryGatewayNonceStore(),
      callbackClient: callbackHarness.client,
      maybeMaxBodyBytes: Option.none(),
      maybeDedupTtlMs: Option.none(),
      maybeRoutePrefix: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    const payloadBody = JSON.stringify({ installation: { id: 777 }, ref: "refs/heads/main" });
    const firstRes = await handler(
      await signedWebhookRequest({
        url: GITHUB_WEBHOOK_URL,
        deliveryId: "gh-deliv-fanout-1",
        eventType: "push",
        body: payloadBody,
        secret: VENDOR_WEBHOOK_SECRET,
      }),
    );
    expect(firstRes.status).toBe(200);
    expectWireEqual(parseJsonUnknown(await firstRes.text()), {
      status: "delivered",
      deliveryId: "gh-deliv-fanout-1",
      deliveredCount: 2,
      failedCount: 0,
    });

    // ORG_A and ORG_B received scoped translations + signed callbacks; inactive ORG_C was skipped.
    expect(translatedFor).toEqual([
      { orgUuid: ORG_A_UUID, slug: "acme-corp", connection: "app.a.777" },
      { orgUuid: ORG_B_UUID, slug: "beta-labs", connection: "app.b.777" },
    ]);
    expect(callbackHarness.recorded.length).toBe(2);
    const deliveredOrgs = callbackHarness.recorded.map((entry) => entry.verifiedOrgUuid);
    expect(deliveredOrgs).toEqual([ORG_A_UUID, ORG_B_UUID]);
    const maybeCallA = Option.fromUndefinedOr(callbackHarness.recorded[0]);
    const maybeCallB = Option.fromUndefinedOr(callbackHarness.recorded[1]);
    if (Option.isSome(maybeCallA) && Option.isSome(maybeCallB)) {
      expect(Option.fromUndefinedOr(maybeCallA.value.headers[GATEWAY_HEADERS.orgId])).toEqual(Option.some(ORG_A_UUID));
      expect(Option.fromUndefinedOr(maybeCallB.value.headers[GATEWAY_HEADERS.orgId])).toEqual(Option.some(ORG_B_UUID));
      expect(decodeGatewayEventsCallbackRequest(parseJsonUnknown(maybeCallA.value.body)).connection).toEqual(Option.some("app.a.777"));
      expect(decodeGatewayEventsCallbackRequest(parseJsonUnknown(maybeCallB.value.body)).connection).toEqual(Option.some("app.b.777"));
    }

    // Duplicate delivery ID returns 200 idempotently with zero additional mapping lookups or callbacks.
    const lookupsAfterFirst = spyStore.calls.findExternalAccountBindings;
    const duplicateRes = await handler(
      await signedWebhookRequest({
        url: GITHUB_WEBHOOK_URL,
        deliveryId: "gh-deliv-fanout-1",
        eventType: "push",
        body: payloadBody,
        secret: VENDOR_WEBHOOK_SECRET,
      }),
    );
    expect(duplicateRes.status).toBe(200);
    expectWireEqual(parseJsonUnknown(await duplicateRes.text()), {
      status: "duplicate",
      deliveryId: "gh-deliv-fanout-1",
    });
    expect(spyStore.calls.findExternalAccountBindings).toBe(lookupsAfterFirst);
    expect(callbackHarness.recorded.length).toBe(2);
  });

  test("isolates per-org callback failures so healthy orgs still receive events while returning 502 for vendor retry", async () => {
    const mappingStore = createInMemoryGatewayMappingStore({
      mappings: [ORG_A_GITHUB_MAPPING, ORG_B_GITHUB_MAPPING],
      bindings: [
        { connector: "github", externalAccountId: "888", organizationUuid: ORG_A_UUID, connection: "app.a.888", active: true },
        { connector: "github", externalAccountId: "888", organizationUuid: ORG_B_UUID, connection: "app.b.888", active: true },
      ],
      maybeCallbacks: Option.none(),
    });
    // ORG_A callback returns HTTP 500, ORG_B succeeds.
    const callbackHarness = createSignedCallbackHarness(new Set(["https://org-a.jive.sh"]));
    const adapter = createGitHubTestAdapter((input) => [sampleEvent(`${input.deliveryId}:${input.organizationSlug}`, `${input.organizationSlug}/repo`)]);

    const handler = createGatewayWebhookHandler({
      resolveAdapter: createWebhookAdapterRegistry([adapter]),
      mappingStore,
      dedupStore: inMemoryGatewayNonceStore(),
      callbackClient: callbackHarness.client,
      maybeMaxBodyBytes: Option.none(),
      maybeDedupTtlMs: Option.none(),
      maybeRoutePrefix: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    const res = await handler(
      await signedWebhookRequest({
        url: GITHUB_WEBHOOK_URL,
        deliveryId: "gh-deliv-partial-1",
        eventType: "push",
        body: JSON.stringify({ installation: { id: 888 } }),
        secret: VENDOR_WEBHOOK_SECRET,
      }),
    );
    expect(res.status).toBe(502);
    expectWireEqual(parseJsonUnknown(await res.text()), {
      status: "delivery_failed",
      deliveryId: "gh-deliv-partial-1",
      deliveredCount: 1,
      failedCount: 1,
    });
    // Healthy ORG_B still received its verified signed callback despite ORG_A failing.
    expect(callbackHarness.recorded.map((entry) => entry.verifiedOrgUuid)).toEqual([ORG_A_UUID, ORG_B_UUID]);
  });

  test("handles ping (202), unmatched account (202), oversized body (413), unknown connector (404), bad slug (400), and non-POST (405)", async () => {
    const spyStore = createSpyMappingStore(
      createInMemoryGatewayMappingStore({
        mappings: [ORG_A_GITHUB_MAPPING],
        bindings: [],
        maybeCallbacks: Option.none(),
      }),
    );
    let verifyCalls = 0;
    const callbackHarness = createSignedCallbackHarness();
    const baseAdapter = createGitHubTestAdapter(() => []);
    const adapter: WebhookConnectorAdapter = {
      ...baseAdapter,
      verifySignature: async (headers, rawBody) => {
        verifyCalls += 1;
        return await baseAdapter.verifySignature(headers, rawBody);
      },
    };

    const handler = createGatewayWebhookHandler({
      resolveAdapter: createWebhookAdapterRegistry([adapter]),
      mappingStore: spyStore.store,
      dedupStore: inMemoryGatewayNonceStore(),
      callbackClient: callbackHarness.client,
      maybeMaxBodyBytes: Option.some(256),
      maybeDedupTtlMs: Option.none(),
      maybeRoutePrefix: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    // Non-POST -> 405.
    const getRes = await handler(new Request(GITHUB_WEBHOOK_URL, { method: "GET" }));
    expect(getRes.status).toBe(405);
    expect(Option.fromNullOr(getRes.headers.get("allow"))).toEqual(Option.some("POST"));

    // Bad connector slug -> 400.
    const badSlugRes = await handler(new Request("https://gateway.jive.sh/v1/webhooks/GitHub!", { method: "POST", body: "{}" }));
    expect(badSlugRes.status).toBe(400);

    // Unknown connector -> 404.
    const unknownRes = await handler(new Request("https://gateway.jive.sh/v1/webhooks/gitlab", { method: "POST", body: "{}" }));
    expect(unknownRes.status).toBe(404);

    // Oversized body -> 413 BEFORE verifySignature or mapping lookup.
    const bigRes = await handler(new Request(GITHUB_WEBHOOK_URL, { method: "POST", body: "x".repeat(300) }));
    expect(bigRes.status).toBe(413);
    expect(verifyCalls).toBe(0);

    // Signed ping event -> 202 ignored without hitting mappingStore.
    const pingRes = await handler(
      await signedWebhookRequest({
        url: GITHUB_WEBHOOK_URL,
        deliveryId: "gh-deliv-ping-1",
        eventType: "ping",
        body: JSON.stringify({ zen: "Keep it logically awesome." }),
        secret: VENDOR_WEBHOOK_SECRET,
      }),
    );
    expect(pingRes.status).toBe(202);
    expect(spyStore.calls.findExternalAccountBindings).toBe(0);

    // Signed event for unmapped external account -> 202 ignored (never leaks org existence).
    const unmappedRes = await handler(
      await signedWebhookRequest({
        url: GITHUB_WEBHOOK_URL,
        deliveryId: "gh-deliv-unmapped-1",
        eventType: "push",
        body: JSON.stringify({ installation: { id: 99999 } }),
        secret: VENDOR_WEBHOOK_SECRET,
      }),
    );
    expect(unmappedRes.status).toBe(202);
    expect(callbackHarness.recorded.length).toBe(0);
  });
});
