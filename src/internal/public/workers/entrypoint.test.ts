import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { v } from "convex/values";
import { Effect, Option, Schema } from "effect";
import { defineProvider, defineResourceType, segmentedId } from "jive-abstract-resource-provider";
import { isRefused } from "../answers";
import { bindingOf, REFRESH_BEFORE_MS, type CredentialOperations, type RefreshTiming } from "../core-engine";
import type { ConnectorIdentity } from "../declaration";
import {
  inMemoryGatewayNonceStore,
  signGatewayRequest,
  verifyGatewayRequest,
  type GatewayKeyResolver,
  type GatewaySigningKey,
  type GatewayVerificationKey,
} from "../gateway/auth";
import { createInMemoryGatewayMappingStore, type OrgConnectorMapping } from "../gateway/mapping";
import {
  decodeConnectorRpcOutcome,
  decodeGatewayProjectionSyncCallbackRequest,
  decodeGatewayRpcResponse,
  encodeRpcCallContext,
  GATEWAY_NO_CONNECTION_REFUSAL,
  GATEWAY_PROTOCOL_VERSION,
  type ConnectionProjectionDelta,
  type ConnectorRpcOutcome,
  type RpcCallContext,
} from "../gateway/protocol";
import {
  createGatewayRpcHandler,
  createSignedOrganizationCallbackClient,
  GATEWAY_CALLBACK_PROJECTION_SYNC_PATH,
  type ConnectorWorkerDispatcher,
  type SignedOrganizationCallbackFetchInit,
} from "../gateway/rpc-handler";
import type { PasskeySignerClient, StoredConnectionRow } from "../ports";
import { sealCredential } from "../sealing";
import { signInExpired } from "../system";
import {
  createWorkerConnectorDispatcher,
  createWorkerConnectorFetchHandler,
  defineWorkerConnector,
  WORKER_CONNECTOR_READINESS_PATH,
  WORKER_CONNECTOR_RPC_PATH,
  type WorkerConnectorDefinition,
} from "./entrypoint";
import { decodeWorkerReadinessResponse } from "./manifest";
import {
  createDurableObjectRefreshLockHandler,
  createWorkerRefreshLockCoordinator,
  type DurableObjectKeyValueStorage,
  type DurableObjectRefreshLockStub,
} from "./refresh-lock";
import {
  createWorkerConnectionSecretsStore,
  upsertSealedConnection,
  WORKER_CONNECTIONS_SCHEMA_SQL,
  type WorkerSqlDatabase,
  type WorkerSqlStatement,
} from "./secrets-store";

const CONNECTOR_SLUG = "github";
const TEST_KEY = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(11)))}`;
const ORG_A_UUID = "550e8400-e29b-41d4-a716-446655440000";
const ORG_B_UUID = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
const ORG_C_UUID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const ORG_A_SLUG = "acme-corp";
const ORG_B_SLUG = "beta-labs";
const ORG_C_SLUG = "paused-org";
const ORG_A_CONNECTION = "account.octocat";
const BASE_TIME_MS = 1_767_120_000_000;
const RPC_URL = "https://gateway.jive.sh/v1/rpc";

const ORG_A_SECRET = new TextEncoder().encode("org-a-worker-e2e-hmac-secret-32b!");
const ORG_B_SECRET = new TextEncoder().encode("org-b-worker-e2e-hmac-secret-32b!");
const ORG_C_SECRET = new TextEncoder().encode("org-c-worker-e2e-hmac-secret-32b!");

const expectEqual = (actual: unknown, expected: unknown) => expect(actual).toEqual(expected);
const parseJsonUnknown = (text: string): unknown => JSON.parse(text);
const TEST_JOB: unknown = parseJsonUnknown('{"repository":{"id":"1","owner":"acme","name":"site"},"environment":"latest","step":"deploy","idToken":null}');

const repoId = segmentedId({
  parts: [
    { name: "owner", allowed: /^[A-Za-z0-9-]+$/ },
    { name: "name", allowed: /^[A-Za-z0-9._-]+$/ },
  ],
  ignoresCase: true,
  reach: "owner",
});

const ownerId = segmentedId({
  parts: [{ name: "owner", allowed: /^[A-Za-z0-9-]+$/ }],
  ignoresCase: true,
  reach: "owner",
});

const sampleGitProvider = defineProvider({
  kind: "git-host",
  resourceTypes: {
    repository: defineResourceType({
      module: "repositories",
      label: "Repositories",
      description: "Git repositories",
      spec: v.object({ owner: v.string(), name: v.string() }),
      resource: v.object({ id: v.string(), name: v.string(), tokenHint: v.string() }),
      changes: v.object({ name: v.optional(v.string()) }),
      parent: v.object({ owner: v.string() }),
      id: repoId,
      createdIn: {
        id: repoId,
        readId: ({ owner, name }) => repoId.fromParts({ owner, name }),
        write: (spec, { parts }) => ({ ...spec, owner: parts.owner, name: parts.name }),
      },
      listedIn: {
        id: ownerId,
        readId: ({ owner }) => ownerId.parseId(owner),
        write: (parent, { parts }) => ({ ...parent, owner: parts.owner }),
      },
      idAfterChanges: ({ parts }, changes) =>
        Option.match(Option.fromUndefinedOr(changes.name), {
          onNone: () => "unchanged",
          onSome: (name) => repoId.fromParts({ owner: parts.owner, name }),
        }),
      permissions: ["read", "write", "admin"],
      requires: { create: "write", get: "read", list: "read", update: "admin", remove: "admin" },
      operations: {
        archiveLink: {
          authorizeOn: "resource",
          args: { ref: v.string() },
          returns: v.object({ url: v.string() }),
          requires: "read",
          idArguments: [],
        },
      },
    }),
  },
});

const SAMPLE_DECLARATION: ConnectorIdentity = {
  system: CONNECTOR_SLUG,
  name: "GitHub",
  reach: "repositoryOwner",
  passkeySites: [],
  signIn: {
    _tag: "Options",
    options: [
      {
        id: "personal-account",
        label: "Personal account",
        description: "Connect with a personal OAuth token.",
        declaration: {
          signInHost: "github.com",
          inputs: [],
          steps: [{ kind: "oauth-pkce" }, { kind: "done" }],
        },
      },
      {
        id: "github-app",
        label: "GitHub App",
        description: "Connect with an organization GitHub App installation.",
        declaration: {
          signInHost: "github.com",
          inputs: [{ name: "installationId", input: { _tag: "FreeText" } }],
          steps: [{ kind: "done" }],
        },
      },
    ],
  },
};

interface SampleToken {
  readonly accessToken: string;
  readonly deployToken: string;
}

const TokenBlobSchema = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    deployToken: Schema.String,
  }),
);

const decodeTokenBlob = (blob: string): SampleToken => Schema.decodeUnknownSync(TokenBlobSchema)(blob);

async function sealLegacyBlob(organizationSlug: string, token: SampleToken): Promise<{ readonly sealed: string; readonly keyVersion: number }> {
  const sealed = await sealCredential(Option.some(TEST_KEY), JSON.stringify(token), bindingOf(organizationSlug, CONNECTOR_SLUG));
  if (typeof sealed === "string") throw new Error(`unexpected sealing failure: ${sealed}`);
  return sealed;
}

const SqlPrimitiveSchema = Schema.Union([Schema.String, Schema.Number, Schema.Boolean]);
const SqlBindingsSchema = Schema.Array(Schema.OptionFromNullOr(SqlPrimitiveSchema));
const decodeSqlPrimitive = Schema.decodeUnknownSync(SqlPrimitiveSchema);
const encodeSqlBindings = Schema.encodeSync(SqlBindingsSchema);

const toSqlBindings = (values: ReadonlyArray<unknown>) =>
  encodeSqlBindings(values.map((value) => Option.map(Option.fromNullOr(value), (nonNull) => decodeSqlPrimitive(nonNull))));

function createSqliteWorkerDb(): { readonly sqlite: Database; readonly db: WorkerSqlDatabase } {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec(WORKER_CONNECTIONS_SCHEMA_SQL);

  const makeStatement = (sql: string, params: ReadonlyArray<unknown>): WorkerSqlStatement => ({
    bind: (...values) => makeStatement(sql, values),
    first: async () => {
      const bound = toSqlBindings(params);
      return sqlite.prepare(sql).get(...bound);
    },
    all: async () => {
      const bound = toSqlBindings(params);
      return { results: sqlite.prepare(sql).all(...bound) };
    },
    run: async () => {
      const bound = toSqlBindings(params);
      const outcome = sqlite.prepare(sql).run(...bound);
      return { meta: { changes: outcome.changes } };
    },
  });

  return {
    sqlite,
    db: { prepare: (sql) => makeStatement(sql, []) },
  };
}

function createMemoryDoStorage(): DurableObjectKeyValueStorage {
  const map = new Map<string, unknown>();
  return {
    get: async (key) => map.get(key),
    put: async (key, value) => {
      map.set(key, value);
    },
    delete: async (key) => map.delete(key),
  };
}

const ORG_A_MAPPING: OrgConnectorMapping = {
  organizationUuid: ORG_A_UUID,
  organizationSlug: ORG_A_SLUG,
  connector: CONNECTOR_SLUG,
  active: true,
  callbackUrl: "https://org-a.jive.sh",
  callbackKeyId: "org-a-k1",
  callbackSecretRef: "secret:org-a:k1",
  createdAt: BASE_TIME_MS - 100_000,
  updatedAt: BASE_TIME_MS - 10_000,
};

const ORG_B_MAPPING: OrgConnectorMapping = {
  organizationUuid: ORG_B_UUID,
  organizationSlug: ORG_B_SLUG,
  connector: CONNECTOR_SLUG,
  active: true,
  callbackUrl: "https://org-b.jive.sh",
  callbackKeyId: "org-b-k1",
  callbackSecretRef: "secret:org-b:k1",
  createdAt: BASE_TIME_MS - 90_000,
  updatedAt: BASE_TIME_MS - 5_000,
};

const ORG_C_INACTIVE_MAPPING: OrgConnectorMapping = {
  organizationUuid: ORG_C_UUID,
  organizationSlug: ORG_C_SLUG,
  connector: CONNECTOR_SLUG,
  active: false,
  callbackUrl: "https://org-c.jive.sh",
  callbackKeyId: "org-c-k1",
  callbackSecretRef: "secret:org-c:k1",
  createdAt: BASE_TIME_MS - 80_000,
  updatedAt: BASE_TIME_MS - 2_000,
};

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
      key: { keyId: "org-c-k1", scheme: "hmac-sha256", key: ORG_C_SECRET, status: "active", maybeExpiresAtMs: Option.none() },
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

const signRpcRequest = async (input: {
  readonly orgUuid: string;
  readonly signingKey: GatewaySigningKey;
  readonly body: unknown;
  readonly nonce: string;
  readonly timestampMs: number;
}): Promise<Request> => {
  const serialized = JSON.stringify(input.body);
  const authHeaders = await signGatewayRequest({
    direction: "org->gateway",
    method: "POST",
    url: RPC_URL,
    orgUuid: input.orgUuid,
    body: serialized,
    signingKey: input.signingKey,
    maybeTimestampMs: Option.some(input.timestampMs),
    maybeNonce: Option.some(input.nonce),
  });
  return new Request(RPC_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders,
    },
    body: serialized,
  });
};

const StoredRowCheckSchema = Schema.Struct({
  sign_in_expired: Schema.Number,
  sealed: Schema.String,
  expires_at: Schema.OptionFromNullOr(Schema.Number),
});

interface RecordedCallback {
  readonly url: string;
  readonly body: string;
  readonly verifiedOrgUuid: string;
}

const SchemaResultShape = Schema.Struct({
  system: Schema.String,
  providers: Schema.Array(Schema.Unknown),
  resourceTypes: Schema.Array(Schema.Unknown),
  connectionOptions: Schema.Array(Schema.Unknown),
});

const OptionIdArrayShape = Schema.Array(Schema.Struct({ id: Schema.String }));

async function createEndToEndHarness(options: {
  readonly initialToken: SampleToken;
  readonly maybeExpiresAt: Option.Option<number>;
  readonly refreshable: boolean;
  readonly getMode: "normal" | "expired" | "leak_result" | "leak_failure";
  readonly issueMode: "scoped_ok" | "leak_unlisted" | "leak_embedded";
  readonly refreshedToken: SampleToken;
  readonly emitProjectionOnSignInExpired: boolean;
  readonly useServiceBinding: boolean;
}) {
  const nowMs = BASE_TIME_MS;
  const { sqlite, db } = createSqliteWorkerDb();
  const sealedInitial = await sealLegacyBlob(ORG_A_SLUG, options.initialToken);
  const initialRow: StoredConnectionRow = {
    connection: ORG_A_CONNECTION,
    organization: ORG_A_SLUG,
    system: CONNECTOR_SLUG,
    account: { id: "12345", name: "octocat" },
    maybeMethod: Option.some("personal-account"),
    reach: ["acme"],
    sealed: sealedInitial.sealed,
    keyVersion: sealedInitial.keyVersion,
    maybeExpiresAt: options.maybeExpiresAt,
    refreshable: options.refreshable,
    shared: false,
    connectedAt: BASE_TIME_MS - 60_000,
    maybeResources: Option.some([{ provider: "git-host", resourceType: "repository" }]),
    signInExpired: false,
    metadata: { accountLogin: "octocat" },
  };
  const stored = await upsertSealedConnection(db, initialRow, [options.initialToken.accessToken, options.initialToken.deployToken]);
  if (isRefused(stored)) throw new Error(`seed failed: ${stored.reason}`);

  const stats = {
    lockAcquireCalls: 0,
    lockReleaseCalls: 0,
    refreshCalls: 0,
    handlerCalls: 0,
  };
  const observedCalls: Array<{ readonly organization: string; readonly organizationUuid: string; readonly id: string }> = [];
  const recordedOutcomes: Array<ConnectorRpcOutcome> = [];
  const recordedCallbacks: Array<RecordedCallback> = [];

  const doHandler = createDurableObjectRefreshLockHandler(createMemoryDoStorage());
  const countedStub: DurableObjectRefreshLockStub = {
    acquire: async (input) => {
      stats.lockAcquireCalls += 1;
      return await doHandler.acquire(input);
    },
    release: async (input) => {
      stats.lockReleaseCalls += 1;
      await doHandler.release(input);
    },
  };
  const refreshLock = createWorkerRefreshLockCoordinator(() => countedStub);

  const credentials: CredentialOperations<SampleToken> = {
    system: CONNECTOR_SLUG,
    refusals: { revoked: "the token was revoked" },
    maybeConnectionKey: () => Option.some(TEST_KEY),
    tokenOf: decodeTokenBlob,
    secretsOf: (token) => [token.accessToken, token.deployToken],
    refresh: () => {
      stats.refreshCalls += 1;
      return Effect.succeed({
        blob: JSON.stringify(options.refreshedToken),
        maybeExpiresAt: Option.some(nowMs + 3_600_000),
        refreshable: true,
      });
    },
    end: () => Effect.void,
  };

  const definition: WorkerConnectorDefinition<SampleToken> = {
    mode: "external",
    system: CONNECTOR_SLUG,
    providers: [sampleGitProvider],
    declaration: SAMPLE_DECLARATION,
    credentials,
    issue: ({ token }) => {
      stats.handlerCalls += 1;
      if (options.issueMode === "leak_unlisted") {
        return Effect.succeed({
          status: "issued",
          variables: { DEPLOY_TOKEN: token.deployToken, LEAKED: token.accessToken },
          maybeExpiresAt: Option.some(nowMs + 300_000),
          allowScopedSecrets: ["DEPLOY_TOKEN"],
        });
      }
      if (options.issueMode === "leak_embedded") {
        return Effect.succeed({
          status: "issued",
          variables: { DEPLOY_TOKEN: `${token.deployToken}:${token.accessToken}` },
          maybeExpiresAt: Option.some(nowMs + 300_000),
          allowScopedSecrets: ["DEPLOY_TOKEN"],
        });
      }
      return Effect.succeed({
        status: "issued",
        variables: { DEPLOY_TOKEN: token.deployToken },
        maybeExpiresAt: Option.some(nowMs + 300_000),
        allowScopedSecrets: ["DEPLOY_TOKEN"],
      });
    },
    resources: {
      repository: {
        get: ({ id, parts, token, organization, organizationUuid }) => {
          stats.handlerCalls += 1;
          observedCalls.push({ organization, organizationUuid, id });
          if (options.getMode === "expired") {
            return Effect.fail(signInExpired);
          }
          if (options.getMode === "leak_result") {
            return Effect.succeed({
              status: "found",
              resource: { id, name: Option.getOrElse(Option.fromUndefinedOr(parts["name"]), () => "site"), tokenHint: token.accessToken },
            });
          }
          if (options.getMode === "leak_failure") {
            return Effect.fail({
              _tag: "SystemFailure",
              message: `upstream rejected bearer ${token.accessToken}`,
              maybeCode: Option.none(),
            });
          }
          const hint = token.accessToken.slice(0, 6);
          return Effect.succeed({
            status: "found",
            resource: { id, name: Option.getOrElse(Option.fromUndefinedOr(parts["name"]), () => "site"), tokenHint: hint },
          });
        },
        operations: {
          archiveLink: ({ id, args }) => {
            stats.handlerCalls += 1;
            const ref = typeof args["ref"] === "string" ? args["ref"] : "main";
            return Effect.succeed({ url: `https://codeload.github.com/${id}/tar.gz/${ref}` });
          },
        },
      },
    },
  };

  const definedConnector = defineWorkerConnector(definition);
  const secretsStore = createWorkerConnectionSecretsStore({
    db,
    system: CONNECTOR_SLUG,
    providers: definedConnector.validatedProviders,
  });
  const passkeySigner: PasskeySignerClient = {
    isConfigured: async () => false,
    sign: () => Effect.fail({ _tag: "SystemFailure", message: "passkey signer unused", maybeCode: Option.none() }),
  };
  const timing: RefreshTiming = {
    now: () => nowMs,
    sleep: async () => {},
    waitMs: 5,
    maxWaits: 4,
    leaseMs: 60_000,
  };

  const rawDispatcher = createWorkerConnectorDispatcher(definition, {
    secretsStore,
    refreshLock,
    passkeySigner,
    timing,
  });

  const workerFetchHandler = createWorkerConnectorFetchHandler(rawDispatcher);
  let transportDispatcher: ConnectorWorkerDispatcher;
  if (options.useServiceBinding) {
    transportDispatcher = {
      dispatch: async (context, args, mapping) => {
        const response = await workerFetchHandler(
          new Request(`https://worker.internal${WORKER_CONNECTOR_RPC_PATH}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              context: encodeRpcCallContext(context),
              args,
              mapping,
            }),
          }),
        );
        const rawJson: unknown = await response.json();
        return decodeConnectorRpcOutcome(rawJson);
      },
    };
  } else {
    transportDispatcher = rawDispatcher;
  }

  const observingDispatcher: ConnectorWorkerDispatcher = {
    dispatch: async (context, args, mapping) => {
      const outcome = await transportDispatcher.dispatch(context, args, mapping);
      recordedOutcomes.push(outcome);
      if (options.emitProjectionOnSignInExpired && Option.isSome(outcome.sideEffects.markSignInExpired)) {
        const expired = outcome.sideEffects.markSignInExpired.value;
        const delta: ConnectionProjectionDelta = {
          kind: "upsert",
          sequence: 2,
          record: {
            connection: expired.connection,
            connector: mapping.connector,
            organization: expired.organization,
            account: { id: "12345", name: "octocat" },
            method: Option.some("personal-account"),
            reach: ["acme"],
            resources: [{ provider: "git-host", resourceType: "repository" }],
            status: { _tag: "SignInExpired" },
            setup: [],
            connectedAt: BASE_TIME_MS - 60_000,
            updatedAt: expired.observedAt,
            expiresAt: Option.none(),
            version: 2,
          },
        };
        return {
          ...outcome,
          sideEffects: {
            ...outcome.sideEffects,
            projectionDeltas: [delta],
          },
        };
      }
      return outcome;
    },
  };

  const resolveKey = makeOrgKeyResolver();
  const callbackNonceStore = inMemoryGatewayNonceStore();
  const callbackClient = createSignedOrganizationCallbackClient({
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
        maybeNowMs: Option.some(nowMs),
        maybeMaxClockSkewMs: Option.none(),
        maybeNonceTtlMs: Option.none(),
      });
      if (verified.status !== "verified") {
        throw new Error(`outbound callback verification failed: ${verified.code}`);
      }
      recordedCallbacks.push({ url, body: init.body, verifiedOrgUuid: verified.orgUuid });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    maybeNowMs: Option.some(() => nowMs),
    maybeEventsPath: Option.none(),
    maybeProjectionSyncPath: Option.none(),
  });

  const mappingStore = createInMemoryGatewayMappingStore({
    mappings: [ORG_A_MAPPING, ORG_B_MAPPING, ORG_C_INACTIVE_MAPPING],
    bindings: [],
    maybeCallbacks: Option.none(),
  });

  const gatewayHandler = createGatewayRpcHandler({
    resolveKey,
    nonceStore: inMemoryGatewayNonceStore(),
    mappingStore,
    dispatcher: observingDispatcher,
    callbackClient,
    maybeMaxBodyBytes: Option.none(),
    maybeMaxClockSkewMs: Option.none(),
    maybeNonceTtlMs: Option.none(),
    maybeExpectedPath: Option.none(),
    maybeNowMs: Option.some(() => nowMs),
  });

  const readStoredRow = () =>
    Schema.decodeUnknownSync(StoredRowCheckSchema)(
      sqlite.prepare("SELECT sign_in_expired, sealed, expires_at FROM connector_connections WHERE connection = ?").get(ORG_A_CONNECTION),
    );

  return {
    sqlite,
    sealedInitial,
    stats,
    observedCalls,
    recordedOutcomes,
    recordedCallbacks,
    gatewayHandler,
    workerFetchHandler,
    readStoredRow,
  };
}

const ORG_A_SIGNING_KEY: GatewaySigningKey = { keyId: "org-a-k1", scheme: "hmac-sha256", key: ORG_A_SECRET };
const ORG_B_SIGNING_KEY: GatewaySigningKey = { keyId: "org-b-k1", scheme: "hmac-sha256", key: ORG_B_SECRET };
const ORG_C_SIGNING_KEY: GatewaySigningKey = { keyId: "org-c-k1", scheme: "hmac-sha256", key: ORG_C_SECRET };

const INITIAL_TOKEN: SampleToken = { accessToken: "gho_initial_secret_token_alpha", deployToken: "ghs_scoped_deploy_token_beta" };
const REFRESHED_TOKEN: SampleToken = { accessToken: "gho_fresh_secret_token_gamma", deployToken: "ghs_fresh_deploy_token_delta" };

describe("defineWorkerConnector end-to-end Gateway <-> Worker integration", () => {
  test("1. signed Org -> Gateway -> resource:get opens legacy AAD [organizationSlug, system] with 0 refresh-lock calls", async () => {
    const harness = await createEndToEndHarness({
      initialToken: INITIAL_TOKEN,
      maybeExpiresAt: Option.some(BASE_TIME_MS + 3_600_000),
      refreshable: true,
      getMode: "normal",
      issueMode: "scoped_ok",
      refreshedToken: REFRESHED_TOKEN,
      emitProjectionOnSignInExpired: false,
      useServiceBinding: false,
    });
    try {
      const request = await signRpcRequest({
        orgUuid: ORG_A_UUID,
        signingKey: ORG_A_SIGNING_KEY,
        nonce: "nonce-e2e-fast-path-0001",
        timestampMs: BASE_TIME_MS,
        body: {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: "req-fast-1",
          connector: CONNECTOR_SLUG,
          organization: ORG_A_UUID,
          target: { kind: "resource", resourceType: "repository", operation: "get" },
          connection: ORG_A_CONNECTION,
          args: { id: "Acme/Site" },
        },
      });

      const response = await harness.gatewayHandler(request);
      expect(response.status).toBe(200);
      const decoded = decodeGatewayRpcResponse(await response.json());
      expect(decoded.status).toBe("ok");
      if (decoded.status === "ok") {
        expectEqual(decoded.result, {
          status: "found",
          resource: { id: "acme/site", name: "Site", tokenHint: "gho_in" },
        });
      }
      expect(harness.stats.lockAcquireCalls).toBe(0);
      expect(harness.stats.lockReleaseCalls).toBe(0);
      expect(harness.stats.refreshCalls).toBe(0);
      expect(harness.observedCalls).toEqual([{ organization: ORG_A_SLUG, organizationUuid: ORG_A_UUID, id: "acme/site" }]);
    } finally {
      harness.sqlite.close();
    }
  });

  test("2. expired token refresh through Gateway acquires single-flight DO lock, CAS-reseals SQLite, and returns fresh result", async () => {
    const harness = await createEndToEndHarness({
      initialToken: INITIAL_TOKEN,
      maybeExpiresAt: Option.some(BASE_TIME_MS + REFRESH_BEFORE_MS - 1_000),
      refreshable: true,
      getMode: "normal",
      issueMode: "scoped_ok",
      refreshedToken: REFRESHED_TOKEN,
      emitProjectionOnSignInExpired: false,
      useServiceBinding: false,
    });
    try {
      const firstRequest = await signRpcRequest({
        orgUuid: ORG_A_UUID,
        signingKey: ORG_A_SIGNING_KEY,
        nonce: "nonce-e2e-refresh-0001",
        timestampMs: BASE_TIME_MS,
        body: {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: "req-refresh-1",
          connector: CONNECTOR_SLUG,
          organization: ORG_A_UUID,
          target: { kind: "resource", resourceType: "repository", operation: "get" },
          connection: ORG_A_CONNECTION,
          args: { id: "acme/site" },
        },
      });

      const firstResponse = await harness.gatewayHandler(firstRequest);
      expect(firstResponse.status).toBe(200);
      const firstDecoded = decodeGatewayRpcResponse(await firstResponse.json());
      expect(firstDecoded.status).toBe("ok");
      if (firstDecoded.status === "ok") {
        expectEqual(firstDecoded.result, {
          status: "found",
          resource: { id: "acme/site", name: "site", tokenHint: "gho_fr" },
        });
      }
      expect(harness.stats.lockAcquireCalls).toBe(1);
      expect(harness.stats.lockReleaseCalls).toBe(1);
      expect(harness.stats.refreshCalls).toBe(1);

      const storedAfterRefresh = harness.readStoredRow();
      expect(storedAfterRefresh.sealed).not.toBe(harness.sealedInitial.sealed);
      expect(storedAfterRefresh.sign_in_expired).toBe(0);
      expect(storedAfterRefresh.expires_at).toEqual(Option.some(BASE_TIME_MS + 3_600_000));

      // Subsequent request uses the freshly resealed credential on the fast path with 0 extra lock calls.
      const secondRequest = await signRpcRequest({
        orgUuid: ORG_A_UUID,
        signingKey: ORG_A_SIGNING_KEY,
        nonce: "nonce-e2e-refresh-0002",
        timestampMs: BASE_TIME_MS,
        body: {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: "req-refresh-2",
          connector: CONNECTOR_SLUG,
          organization: ORG_A_UUID,
          target: { kind: "resource", resourceType: "repository", operation: "get" },
          connection: ORG_A_CONNECTION,
          args: { id: "acme/site" },
        },
      });
      const secondResponse = await harness.gatewayHandler(secondRequest);
      expect(secondResponse.status).toBe(200);
      expect(harness.stats.lockAcquireCalls).toBe(1);
      expect(harness.stats.refreshCalls).toBe(1);
    } finally {
      harness.sqlite.close();
    }
  });

  test("3. SignInExpired CAS-marks SQLite row expired, emits markSignInExpired side effect, and signs outbound callback", async () => {
    const harness = await createEndToEndHarness({
      initialToken: INITIAL_TOKEN,
      maybeExpiresAt: Option.none(),
      refreshable: false,
      getMode: "expired",
      issueMode: "scoped_ok",
      refreshedToken: REFRESHED_TOKEN,
      emitProjectionOnSignInExpired: true,
      useServiceBinding: false,
    });
    try {
      const request = await signRpcRequest({
        orgUuid: ORG_A_UUID,
        signingKey: ORG_A_SIGNING_KEY,
        nonce: "nonce-e2e-expired-0001",
        timestampMs: BASE_TIME_MS,
        body: {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: "req-expired-1",
          connector: CONNECTOR_SLUG,
          organization: ORG_A_UUID,
          target: { kind: "resource", resourceType: "repository", operation: "get" },
          connection: ORG_A_CONNECTION,
          args: { id: "acme/site" },
        },
      });

      const response = await harness.gatewayHandler(request);
      expect(response.status).toBe(200);
      const decoded = decodeGatewayRpcResponse(await response.json());
      expect(decoded.status).toBe("refused");
      if (decoded.status === "refused") {
        expect(decoded.reason).toContain("sign-in is no longer accepted");
      }

      const storedAfter = harness.readStoredRow();
      expect(storedAfter.sign_in_expired).toBe(1);

      expect(harness.recordedOutcomes).toHaveLength(1);
      const maybeFirstOutcome = Option.fromUndefinedOr(harness.recordedOutcomes[0]);
      expect(Option.isSome(maybeFirstOutcome)).toBe(true);
      if (Option.isSome(maybeFirstOutcome)) {
        expect(maybeFirstOutcome.value.sideEffects.markSignInExpired).toEqual(
          Option.some({
            connection: ORG_A_CONNECTION,
            organization: ORG_A_UUID,
            observedAt: BASE_TIME_MS,
          }),
        );
      }

      expect(harness.recordedCallbacks).toHaveLength(1);
      const maybeCallback = Option.fromUndefinedOr(harness.recordedCallbacks[0]);
      expect(Option.isSome(maybeCallback)).toBe(true);
      if (Option.isSome(maybeCallback)) {
        expect(maybeCallback.value.url).toBe(`https://org-a.jive.sh${GATEWAY_CALLBACK_PROJECTION_SYNC_PATH}`);
        expect(maybeCallback.value.verifiedOrgUuid).toBe(ORG_A_UUID);
        const decodedCallback = decodeGatewayProjectionSyncCallbackRequest(parseJsonUnknown(maybeCallback.value.body));
        expect(decodedCallback.organization).toBe(ORG_A_UUID);
        expect(decodedCallback.deltas).toHaveLength(1);
      }
    } finally {
      harness.sqlite.close();
    }
  });

  test("4. secret leak attempt in resource handler or failure message is scrubbed and refused before leaving Worker", async () => {
    const leakResultHarness = await createEndToEndHarness({
      initialToken: INITIAL_TOKEN,
      maybeExpiresAt: Option.none(),
      refreshable: false,
      getMode: "leak_result",
      issueMode: "scoped_ok",
      refreshedToken: REFRESHED_TOKEN,
      emitProjectionOnSignInExpired: false,
      useServiceBinding: false,
    });
    try {
      const request = await signRpcRequest({
        orgUuid: ORG_A_UUID,
        signingKey: ORG_A_SIGNING_KEY,
        nonce: "nonce-e2e-leak-result-01",
        timestampMs: BASE_TIME_MS,
        body: {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: "req-leak-1",
          connector: CONNECTOR_SLUG,
          organization: ORG_A_UUID,
          target: { kind: "resource", resourceType: "repository", operation: "get" },
          connection: ORG_A_CONNECTION,
          args: { id: "acme/site" },
        },
      });
      const response = await leakResultHarness.gatewayHandler(request);
      expect(response.status).toBe(200);
      const rawText = await response.text();
      expect(rawText).not.toContain(INITIAL_TOKEN.accessToken);
      const decoded = decodeGatewayRpcResponse(parseJsonUnknown(rawText));
      expect(decoded.status).toBe("refused");
      if (decoded.status === "refused") {
        expect(decoded.reason).toContain("can't be returned");
      }
    } finally {
      leakResultHarness.sqlite.close();
    }

    const leakFailureHarness = await createEndToEndHarness({
      initialToken: INITIAL_TOKEN,
      maybeExpiresAt: Option.none(),
      refreshable: false,
      getMode: "leak_failure",
      issueMode: "scoped_ok",
      refreshedToken: REFRESHED_TOKEN,
      emitProjectionOnSignInExpired: false,
      useServiceBinding: false,
    });
    try {
      const request = await signRpcRequest({
        orgUuid: ORG_A_UUID,
        signingKey: ORG_A_SIGNING_KEY,
        nonce: "nonce-e2e-leak-failure-1",
        timestampMs: BASE_TIME_MS,
        body: {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: "req-leak-2",
          connector: CONNECTOR_SLUG,
          organization: ORG_A_UUID,
          target: { kind: "resource", resourceType: "repository", operation: "get" },
          connection: ORG_A_CONNECTION,
          args: { id: "acme/site" },
        },
      });
      const response = await leakFailureHarness.gatewayHandler(request);
      expect(response.status).toBe(200);
      const rawText = await response.text();
      expect(rawText).not.toContain(INITIAL_TOKEN.accessToken);
      const decoded = decodeGatewayRpcResponse(parseJsonUnknown(rawText));
      expect(decoded.status).toBe("refused");
      if (decoded.status === "refused") {
        expect(decoded.reason).toBe("get on the repository failed");
      }
    } finally {
      leakFailureHarness.sqlite.close();
    }
  });

  test("5. cross-org isolation returns uniform GATEWAY_NO_CONNECTION_REFUSAL and never invokes upstream handler", async () => {
    const harness = await createEndToEndHarness({
      initialToken: INITIAL_TOKEN,
      maybeExpiresAt: Option.none(),
      refreshable: false,
      getMode: "normal",
      issueMode: "scoped_ok",
      refreshedToken: REFRESHED_TOKEN,
      emitProjectionOnSignInExpired: false,
      useServiceBinding: false,
    });
    try {
      const orgBRequest = await signRpcRequest({
        orgUuid: ORG_B_UUID,
        signingKey: ORG_B_SIGNING_KEY,
        nonce: "nonce-e2e-cross-org-0001",
        timestampMs: BASE_TIME_MS,
        body: {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: "req-cross-org-b",
          connector: CONNECTOR_SLUG,
          organization: ORG_B_UUID,
          target: { kind: "resource", resourceType: "repository", operation: "get" },
          connection: ORG_A_CONNECTION,
          args: { id: "acme/site" },
        },
      });
      const orgBResponse = await harness.gatewayHandler(orgBRequest);
      expect(orgBResponse.status).toBe(200);
      const orgBDecoded = decodeGatewayRpcResponse(await orgBResponse.json());
      expectEqual(orgBDecoded, {
        version: GATEWAY_PROTOCOL_VERSION,
        requestId: "req-cross-org-b",
        ...GATEWAY_NO_CONNECTION_REFUSAL,
      });

      const orgCRequest = await signRpcRequest({
        orgUuid: ORG_C_UUID,
        signingKey: ORG_C_SIGNING_KEY,
        nonce: "nonce-e2e-cross-org-0002",
        timestampMs: BASE_TIME_MS,
        body: {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: "req-cross-org-c",
          connector: CONNECTOR_SLUG,
          organization: ORG_C_UUID,
          target: { kind: "resource", resourceType: "repository", operation: "get" },
          connection: ORG_A_CONNECTION,
          args: { id: "acme/site" },
        },
      });
      const orgCResponse = await harness.gatewayHandler(orgCRequest);
      expect(orgCResponse.status).toBe(200);
      const orgCDecoded = decodeGatewayRpcResponse(await orgCResponse.json());
      expectEqual(orgCDecoded, {
        version: GATEWAY_PROTOCOL_VERSION,
        requestId: "req-cross-org-c",
        ...GATEWAY_NO_CONNECTION_REFUSAL,
      });

      expect(harness.stats.handlerCalls).toBe(0);
      expect(harness.observedCalls).toHaveLength(0);
    } finally {
      harness.sqlite.close();
    }
  });

  test("6. connection:schema, types, options, issue (allowScopedSecrets), and Service Binding HTTP /rpc round-trip", async () => {
    const harness = await createEndToEndHarness({
      initialToken: INITIAL_TOKEN,
      maybeExpiresAt: Option.none(),
      refreshable: false,
      getMode: "normal",
      issueMode: "scoped_ok",
      refreshedToken: REFRESHED_TOKEN,
      emitProjectionOnSignInExpired: false,
      useServiceBinding: true,
    });
    try {
      // connection:schema over Service Binding HTTP /rpc
      const schemaReq = await signRpcRequest({
        orgUuid: ORG_A_UUID,
        signingKey: ORG_A_SIGNING_KEY,
        nonce: "nonce-e2e-meta-schema-01",
        timestampMs: BASE_TIME_MS,
        body: {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: "req-schema",
          connector: CONNECTOR_SLUG,
          organization: ORG_A_UUID,
          target: { kind: "connection", action: "schema" },
          args: {},
        },
      });
      const schemaHttp = await harness.gatewayHandler(schemaReq);
      expect(schemaHttp.status).toBe(200);
      const schemaRes = decodeGatewayRpcResponse(await schemaHttp.json());
      expect(schemaRes.status).toBe("ok");
      if (schemaRes.status === "ok") {
        const schemaObj = Schema.decodeUnknownSync(SchemaResultShape)(schemaRes.result);
        expect(schemaObj.system).toBe(CONNECTOR_SLUG);
        expect(schemaObj.providers).toHaveLength(1);
        expect(schemaObj.resourceTypes).toHaveLength(1);
        expect(schemaObj.connectionOptions).toHaveLength(2);
      }

      // connection:types
      const typesReq = await signRpcRequest({
        orgUuid: ORG_A_UUID,
        signingKey: ORG_A_SIGNING_KEY,
        nonce: "nonce-e2e-meta-types-001",
        timestampMs: BASE_TIME_MS,
        body: {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: "req-types",
          connector: CONNECTOR_SLUG,
          organization: ORG_A_UUID,
          target: { kind: "connection", action: "types" },
          args: {},
        },
      });
      const typesHttp = await harness.gatewayHandler(typesReq);
      expect(typesHttp.status).toBe(200);
      const typesRes = decodeGatewayRpcResponse(await typesHttp.json());
      expect(typesRes.status).toBe("ok");
      if (typesRes.status === "ok") {
        expectEqual(typesRes.result, [
          {
            provider: "git-host",
            resourceType: "repository",
            label: "Repositories",
            description: "Git repositories",
            permissions: ["read", "write", "admin"],
          },
        ]);
      }

      // connection:options
      const optionsReq = await signRpcRequest({
        orgUuid: ORG_A_UUID,
        signingKey: ORG_A_SIGNING_KEY,
        nonce: "nonce-e2e-meta-options-1",
        timestampMs: BASE_TIME_MS,
        body: {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: "req-options",
          connector: CONNECTOR_SLUG,
          organization: ORG_A_UUID,
          target: { kind: "connection", action: "options" },
          args: {},
        },
      });
      const optionsHttp = await harness.gatewayHandler(optionsReq);
      expect(optionsHttp.status).toBe(200);
      const optionsRes = decodeGatewayRpcResponse(await optionsHttp.json());
      expect(optionsRes.status).toBe("ok");
      if (optionsRes.status === "ok") {
        const decodedOptions = Schema.decodeUnknownSync(OptionIdArrayShape)(optionsRes.result);
        const optionIds = decodedOptions.map((item) => item.id);
        expect(optionIds).toEqual(["personal-account", "github-app"]);
      }

      // connection:issue allowing scoped deploy token while stripping allowScopedSecrets
      const issueReq = await signRpcRequest({
        orgUuid: ORG_A_UUID,
        signingKey: ORG_A_SIGNING_KEY,
        nonce: "nonce-e2e-issue-scoped-1",
        timestampMs: BASE_TIME_MS,
        body: {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: "req-issue-ok",
          connector: CONNECTOR_SLUG,
          organization: ORG_A_UUID,
          target: { kind: "connection", action: "issue" },
          connection: ORG_A_CONNECTION,
          args: {
            grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
            job: TEST_JOB,
          },
        },
      });
      const issueHttp = await harness.gatewayHandler(issueReq);
      expect(issueHttp.status).toBe(200);
      const issueRes = decodeGatewayRpcResponse(await issueHttp.json());
      expect(issueRes.status).toBe("ok");
      if (issueRes.status === "ok") {
        expectEqual(issueRes.result, {
          status: "issued",
          variables: { DEPLOY_TOKEN: INITIAL_TOKEN.deployToken },
          expiresAt: BASE_TIME_MS + 300_000,
        });
      }

      // Custom resource operation over Service Binding HTTP /rpc
      const customOpReq = await signRpcRequest({
        orgUuid: ORG_A_UUID,
        signingKey: ORG_A_SIGNING_KEY,
        nonce: "nonce-e2e-custom-op-0001",
        timestampMs: BASE_TIME_MS,
        body: {
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: "req-custom-op",
          connector: CONNECTOR_SLUG,
          organization: ORG_A_UUID,
          target: { kind: "resource", resourceType: "repository", operation: "archiveLink" },
          connection: ORG_A_CONNECTION,
          args: { id: "acme/site", ref: "v1.0.0" },
        },
      });
      const customOpHttp = await harness.gatewayHandler(customOpReq);
      expect(customOpHttp.status).toBe(200);
      const customOpRes = decodeGatewayRpcResponse(await customOpHttp.json());
      expect(customOpRes.status).toBe("ok");
      if (customOpRes.status === "ok") {
        expectEqual(customOpRes.result, { url: "https://codeload.github.com/acme/site/tar.gz/v1.0.0" });
      }

      // Direct Service Binding HTTP error handling checks
      const wrongMethod = await harness.workerFetchHandler(new Request("https://worker.internal/rpc", { method: "GET" }));
      expect(wrongMethod.status).toBe(405);
      const wrongPath = await harness.workerFetchHandler(
        new Request("https://worker.internal/other", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }),
      );
      expect(wrongPath.status).toBe(404);
      const badContentType = await harness.workerFetchHandler(
        new Request("https://worker.internal/rpc", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" }),
      );
      expect(badContentType.status).toBe(415);
      const badEnvelope = await harness.workerFetchHandler(
        new Request("https://worker.internal/rpc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ context: { bad: true }, args: {}, mapping: ORG_A_MAPPING }),
        }),
      );
      expect(badEnvelope.status).toBe(400);

      // Direct Service Binding HTTP POST /rpc round-trip for unsupported action returns clean refusal
      const unsupportedContext: RpcCallContext = {
        requestId: "req-unsupported-1",
        organization: ORG_A_UUID,
        connector: CONNECTOR_SLUG,
        connection: Option.none(),
        reach: [],
        method: Option.none(),
        target: { kind: "connection", action: "setupSteps" },
        receivedAt: BASE_TIME_MS,
        idempotencyKey: Option.none(),
      };
      const directRes = await harness.workerFetchHandler(
        new Request("https://worker.internal/rpc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ context: encodeRpcCallContext(unsupportedContext), args: {}, mapping: ORG_A_MAPPING }),
        }),
      );
      expect(directRes.status).toBe(200);
      const directOutcome = decodeConnectorRpcOutcome(await directRes.json());
      expect(directOutcome.status).toBe("refused");
    } finally {
      harness.sqlite.close();
    }

    // connection:issue refuses leaked connection accessToken in unlisted variable and embedded inside allowed variable
    const leakModes: ReadonlyArray<"leak_unlisted" | "leak_embedded"> = ["leak_unlisted", "leak_embedded"];
    for (const issueMode of leakModes) {
      const leakHarness = await createEndToEndHarness({
        initialToken: INITIAL_TOKEN,
        maybeExpiresAt: Option.none(),
        refreshable: false,
        getMode: "normal",
        issueMode,
        refreshedToken: REFRESHED_TOKEN,
        emitProjectionOnSignInExpired: false,
        useServiceBinding: true,
      });
      try {
        const leakIssueReq = await signRpcRequest({
          orgUuid: ORG_A_UUID,
          signingKey: ORG_A_SIGNING_KEY,
          nonce: `nonce-e2e-issue-${issueMode}`,
          timestampMs: BASE_TIME_MS,
          body: {
            version: GATEWAY_PROTOCOL_VERSION,
            requestId: `req-issue-${issueMode}`,
            connector: CONNECTOR_SLUG,
            organization: ORG_A_UUID,
            target: { kind: "connection", action: "issue" },
            connection: ORG_A_CONNECTION,
            args: {
              grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
              job: TEST_JOB,
            },
          },
        });
        const leakIssueRes = await leakHarness.gatewayHandler(leakIssueReq);
        expect(leakIssueRes.status).toBe(200);
        const rawText = await leakIssueRes.text();
        expect(rawText).not.toContain(INITIAL_TOKEN.accessToken);
        const decoded = decodeGatewayRpcResponse(parseJsonUnknown(rawText));
        expect(decoded.status).toBe("refused");
      } finally {
        leakHarness.sqlite.close();
      }
    }
  });

  test("7. readiness/version probe serves default and custom paths without auth or storage while leaving /rpc untouched", async () => {
    const harness = await createEndToEndHarness({
      initialToken: INITIAL_TOKEN,
      maybeExpiresAt: Option.none(),
      refreshable: false,
      getMode: "normal",
      issueMode: "scoped_ok",
      refreshedToken: REFRESHED_TOKEN,
      emitProjectionOnSignInExpired: false,
      useServiceBinding: true,
    });
    try {
      // Without readiness configured, /readiness returns 404.
      const disabledGet = await harness.workerFetchHandler(new Request(`https://worker.internal${WORKER_CONNECTOR_READINESS_PATH}`, { method: "GET" }));
      expect(disabledGet.status).toBe(404);
      const disabledPost = await harness.workerFetchHandler(new Request(`https://worker.internal${WORKER_CONNECTOR_READINESS_PATH}`, { method: "POST" }));
      expect(disabledPost.status).toBe(404);

      // Spy dispatcher ensures readiness probes never invoke RPC dispatch, auth, or connector storage.
      let dispatchCalls = 0;
      const spyDispatcher: ConnectorWorkerDispatcher = {
        dispatch: async (context, args, mapping) => {
          dispatchCalls += 1;
          const rpcRes = await harness.workerFetchHandler(
            new Request(`https://worker.internal${WORKER_CONNECTOR_RPC_PATH}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ context: encodeRpcCallContext(context), args, mapping }),
            }),
          );
          return decodeConnectorRpcOutcome(await rpcRes.json());
        },
      };

      const defaultReadinessHandler = createWorkerConnectorFetchHandler(spyDispatcher, { readiness: { version: "0.42.0", connector: CONNECTOR_SLUG } });

      const getRes = await defaultReadinessHandler(new Request(`https://worker.internal${WORKER_CONNECTOR_READINESS_PATH}?probe=1`, { method: "GET" }));
      expect(getRes.status).toBe(200);
      expect(Option.fromNullOr(getRes.headers.get("content-type"))).toEqual(Option.some("application/json"));
      expect(Option.fromNullOr(getRes.headers.get("cache-control"))).toEqual(Option.some("no-store"));
      const getRaw = await getRes.text();
      expect(getRaw).not.toContain(INITIAL_TOKEN.accessToken);
      expect(getRaw).not.toContain(INITIAL_TOKEN.deployToken);
      expect(getRaw).not.toContain(TEST_KEY);
      expect(decodeWorkerReadinessResponse(parseJsonUnknown(getRaw))).toEqual({ ok: true, version: "0.42.0", connector: CONNECTOR_SLUG });

      const postRes = await defaultReadinessHandler(
        new Request(`https://worker.internal${WORKER_CONNECTOR_READINESS_PATH}`, { method: "POST", body: "ignored" }),
      );
      expect(postRes.status).toBe(200);
      expect(Option.fromNullOr(postRes.headers.get("cache-control"))).toEqual(Option.some("no-store"));
      expect(decodeWorkerReadinessResponse(await postRes.json())).toEqual({ ok: true, version: "0.42.0", connector: CONNECTOR_SLUG });

      for (const disallowedMethod of ["PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]) {
        const rejected = await defaultReadinessHandler(
          new Request(`https://worker.internal${WORKER_CONNECTOR_READINESS_PATH}`, { method: disallowedMethod }),
        );
        expect(rejected.status).toBe(405);
        expect(Option.fromNullOr(rejected.headers.get("allow"))).toEqual(Option.some("GET, POST"));
      }

      // Zero dispatcher, lock, refresh, or resource handler calls happened during readiness probing.
      expect(dispatchCalls).toBe(0);
      expect(harness.stats.handlerCalls).toBe(0);
      expect(harness.stats.lockAcquireCalls).toBe(0);
      expect(harness.stats.refreshCalls).toBe(0);

      // /rpc still rejects GET with 405 and handles POST normally.
      const rpcGet = await defaultReadinessHandler(new Request(`https://worker.internal${WORKER_CONNECTOR_RPC_PATH}`, { method: "GET" }));
      expect(rpcGet.status).toBe(405);
      expect(Option.fromNullOr(rpcGet.headers.get("allow"))).toEqual(Option.some("POST"));

      const schemaContext: RpcCallContext = {
        requestId: "req-after-readiness-1",
        organization: ORG_A_UUID,
        connector: CONNECTOR_SLUG,
        connection: Option.none(),
        reach: [],
        method: Option.none(),
        target: { kind: "connection", action: "types" },
        receivedAt: BASE_TIME_MS,
        idempotencyKey: Option.none(),
      };
      const rpcPost = await defaultReadinessHandler(
        new Request(`https://worker.internal${WORKER_CONNECTOR_RPC_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ context: encodeRpcCallContext(schemaContext), args: {}, mapping: ORG_A_MAPPING }),
        }),
      );
      expect(rpcPost.status).toBe(200);
      expect(dispatchCalls).toBe(1);
      expect(decodeConnectorRpcOutcome(await rpcPost.json()).status).toBe("ok");

      // Custom readiness path serves probes there and leaves default /readiness as 404.
      const customReadinessHandler = createWorkerConnectorFetchHandler(spyDispatcher, {
        readiness: { version: "1.2.3-rc.1", connector: CONNECTOR_SLUG, path: "/internal/readiness" },
      });
      const customGet = await customReadinessHandler(new Request("https://worker.internal/internal/readiness", { method: "GET" }));
      expect(customGet.status).toBe(200);
      expect(decodeWorkerReadinessResponse(await customGet.json())).toEqual({ ok: true, version: "1.2.3-rc.1", connector: CONNECTOR_SLUG });

      const customPost = await customReadinessHandler(new Request("https://worker.internal/internal/readiness", { method: "POST" }));
      expect(customPost.status).toBe(200);
      expect(decodeWorkerReadinessResponse(await customPost.json())).toEqual({ ok: true, version: "1.2.3-rc.1", connector: CONNECTOR_SLUG });

      const customDisallowed = await customReadinessHandler(new Request("https://worker.internal/internal/readiness", { method: "DELETE" }));
      expect(customDisallowed.status).toBe(405);
      expect(Option.fromNullOr(customDisallowed.headers.get("allow"))).toEqual(Option.some("GET, POST"));

      const defaultPathMiss = await customReadinessHandler(new Request(`https://worker.internal${WORKER_CONNECTOR_READINESS_PATH}`, { method: "GET" }));
      expect(defaultPathMiss.status).toBe(404);
      expect(dispatchCalls).toBe(1);

      // Invalid readiness configs fail eagerly when constructing the handler.
      expect(() => createWorkerConnectorFetchHandler(spyDispatcher, { readiness: { version: "   ", connector: CONNECTOR_SLUG } })).toThrow();
      expect(() => createWorkerConnectorFetchHandler(spyDispatcher, { readiness: { version: "1.0.0", connector: "Bad_Slug" } })).toThrow();
      expect(() =>
        createWorkerConnectorFetchHandler(spyDispatcher, { readiness: { version: "1.0.0", connector: CONNECTOR_SLUG, path: "readiness" } }),
      ).toThrow();
      expect(() => createWorkerConnectorFetchHandler(spyDispatcher, { readiness: { version: "1.0.0", connector: CONNECTOR_SLUG, path: "/rpc" } })).toThrow();
      expect(() =>
        createWorkerConnectorFetchHandler(spyDispatcher, {
          expectedPath: "/internal/rpc",
          readiness: { version: "1.0.0", connector: CONNECTOR_SLUG, path: "/internal/rpc" },
        }),
      ).toThrow();
    } finally {
      harness.sqlite.close();
    }
  });
});
