import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import {
  createConnectorReadinessEntrypoint,
  createDispatchNamespaceReadinessProber,
  createGatewayReadinessHandler,
  decodeGatewayReadinessRequest,
  decodeGatewayReadinessResponse,
  GATEWAY_READINESS_ENTRYPOINT,
  GATEWAY_READINESS_PATH,
  isValidReadinessPath,
  type ConnectorReadinessProber,
  type ConnectorReadinessProbeResult,
  type ConnectorReadinessProbeTarget,
  type DispatchWorkerResolveInput,
} from "./readiness-handler";

const READINESS_URL = "https://gateway.invalid/internal/readiness";

const VALID_REQUEST_PAYLOAD = {
  packageName: "jive-connector-github",
  connector: "github",
  scriptName: "jive-connector-github",
  dispatchNamespace: "jive-connectors-prod",
  entrypoint: "default",
  readinessPath: "/health",
} as const;

const parseJsonUnknown = (text: string): unknown => JSON.parse(text);
const expectWireEqual = (actual: unknown, expected: unknown) => expect(actual).toEqual(expected);

const postReadinessRequest = (body: string, url: string = READINESS_URL, contentType: string = "application/json; charset=utf-8"): Request =>
  new Request(url, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body,
  });

describe("Gateway ConnectorReadiness path and schema validation", () => {
  test("accepts clean canonical root-relative readiness paths and rejects traversal, host, scheme, query, and CRLF injections", () => {
    expect(isValidReadinessPath("/")).toBe(true);
    expect(isValidReadinessPath("/health")).toBe(true);
    expect(isValidReadinessPath("/internal/ready_v1")).toBe(true);
    expect(isValidReadinessPath("/_probe/healthz.json")).toBe(true);

    const unsafePaths: ReadonlyArray<string> = [
      "",
      "health",
      "//evil.example/health",
      "/a//b",
      "/../secret",
      "/health/..",
      "/a/./b",
      "/%2e%2e/secret",
      "https://evil.example/health",
      "http://169.254.169.254/latest/meta-data",
      "/\\evil.example/health",
      "/health?admin=1",
      "/health#fragment",
      "/@evil.example/health",
      "/health\r\nHost: evil.example",
      `/${"a".repeat(300)}`,
    ];
    for (const candidatePath of unsafePaths) {
      expect(isValidReadinessPath(candidatePath)).toBe(false);
    }
  });

  test("strictly decodes valid readiness requests and rejects excess properties such as expected version", () => {
    const decoded = decodeGatewayReadinessRequest(VALID_REQUEST_PAYLOAD);
    expectWireEqual(decoded, VALID_REQUEST_PAYLOAD);

    expect(() => decodeGatewayReadinessRequest({ ...VALID_REQUEST_PAYLOAD, version: "1.2.3" })).toThrow();

    expect(() => decodeGatewayReadinessRequest({ ...VALID_REQUEST_PAYLOAD, readinessPath: "//evil.example/health" })).toThrow();
  });
});

describe("Gateway ConnectorReadiness handler (POST /internal/readiness)", () => {
  test("probes candidate in dispatchNamespace, validates { ok: true, version, ... }, and returns projected HTTP 200 payload", async () => {
    const probedTargets: Array<ConnectorReadinessProbeTarget> = [];
    const prober: ConnectorReadinessProber = {
      probe: async (target): Promise<ConnectorReadinessProbeResult> => {
        probedTargets.push(target);
        return {
          kind: "response",
          response: new Response(
            JSON.stringify({
              ok: true,
              version: "0.42.1-rc.1+build.9",
              connector: "github",
              internalSecret: "sk_live_must_never_be_returned",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        };
      },
    };

    const entrypoint = createConnectorReadinessEntrypoint({
      prober,
      maybeExpectedPath: Option.none(),
      maybeMaxBodyBytes: Option.none(),
      maybeMaxCandidateBodyBytes: Option.none(),
      maybeAllowedDispatchNamespaces: Option.some(["jive-connectors-prod"]),
    });

    expect(entrypoint.entrypoint).toBe(GATEWAY_READINESS_ENTRYPOINT);
    expect(entrypoint.path).toBe(GATEWAY_READINESS_PATH);

    const response = await entrypoint.fetch(postReadinessRequest(JSON.stringify(VALID_REQUEST_PAYLOAD)));
    expect(response.status).toBe(200);
    const rawBodyText = await response.text();
    expect(rawBodyText).not.toContain("sk_live_must_never_be_returned");
    expect(rawBodyText).not.toContain("null");

    const decoded = decodeGatewayReadinessResponse(parseJsonUnknown(rawBodyText));
    expectWireEqual(decoded, {
      ok: true,
      version: "0.42.1-rc.1+build.9",
      scriptName: "jive-connector-github",
      dispatchNamespace: "jive-connectors-prod",
      entrypoint: "default",
    });

    expect(probedTargets).toEqual([VALID_REQUEST_PAYLOAD]);
  });

  test("rejects non-POST (405), wrong path (404), non-JSON (415), oversized (413), invalid body (400), and disallowed namespace (403)", async () => {
    let probeCalls = 0;
    const prober: ConnectorReadinessProber = {
      probe: async () => {
        probeCalls += 1;
        return { kind: "response", response: new Response(JSON.stringify({ ok: true, version: "1.0.0" }), { status: 200 }) };
      },
    };

    const handler = createGatewayReadinessHandler({
      prober,
      maybeExpectedPath: Option.none(),
      maybeMaxBodyBytes: Option.some(512),
      maybeMaxCandidateBodyBytes: Option.none(),
      maybeAllowedDispatchNamespaces: Option.some(["jive-connectors-prod"]),
    });

    // Non-POST -> 405 with Allow: POST.
    const getRes = await handler(new Request(READINESS_URL, { method: "GET" }));
    expect(getRes.status).toBe(405);
    expect(Option.fromNullOr(getRes.headers.get("allow"))).toEqual(Option.some("POST"));
    expectWireEqual(parseJsonUnknown(await getRes.text()), { ok: false, error: "method_not_allowed" });

    // Wrong path -> 404.
    const wrongPathRes = await handler(postReadinessRequest(JSON.stringify(VALID_REQUEST_PAYLOAD), "https://gateway.invalid/v1/rpc"));
    expect(wrongPathRes.status).toBe(404);
    expectWireEqual(parseJsonUnknown(await wrongPathRes.text()), { ok: false, error: "not_found" });

    // Wrong Content-Type -> 415.
    const textRes = await handler(postReadinessRequest(JSON.stringify(VALID_REQUEST_PAYLOAD), READINESS_URL, "text/plain"));
    expect(textRes.status).toBe(415);
    expectWireEqual(parseJsonUnknown(await textRes.text()), { ok: false, error: "unsupported_media_type" });

    // Oversized body -> 413.
    const bigRes = await handler(postReadinessRequest(JSON.stringify({ pad: "x".repeat(600) })));
    expect(bigRes.status).toBe(413);
    expectWireEqual(parseJsonUnknown(await bigRes.text()), { ok: false, error: "payload_too_large" });

    // Malformed JSON -> 400.
    const badJsonRes = await handler(postReadinessRequest("{not-valid-json"));
    expect(badJsonRes.status).toBe(400);
    expectWireEqual(parseJsonUnknown(await badJsonRes.text()), { ok: false, error: "invalid_json" });

    // Excess property (including caller-supplied `version`) -> 400.
    const versionInjectedRes = await handler(postReadinessRequest(JSON.stringify({ ...VALID_REQUEST_PAYLOAD, version: "9.9.9" })));
    expect(versionInjectedRes.status).toBe(400);
    expectWireEqual(parseJsonUnknown(await versionInjectedRes.text()), { ok: false, error: "invalid_request" });

    // Invalid readinessPath (path traversal & host injection) -> 400.
    const traversalRes = await handler(postReadinessRequest(JSON.stringify({ ...VALID_REQUEST_PAYLOAD, readinessPath: "/../secrets" })));
    expect(traversalRes.status).toBe(400);
    expectWireEqual(parseJsonUnknown(await traversalRes.text()), { ok: false, error: "invalid_request" });

    const schemeBody = JSON.stringify({ ...VALID_REQUEST_PAYLOAD, readinessPath: "https://evil.example/health" });
    const schemeInjectedRes = await handler(postReadinessRequest(schemeBody));
    expect(schemeInjectedRes.status).toBe(400);
    expectWireEqual(parseJsonUnknown(await schemeInjectedRes.text()), { ok: false, error: "invalid_request" });

    // Disallowed dispatchNamespace -> 403.
    const disallowedNsRes = await handler(postReadinessRequest(JSON.stringify({ ...VALID_REQUEST_PAYLOAD, dispatchNamespace: "untrusted-namespace" })));
    expect(disallowedNsRes.status).toBe(403);
    expectWireEqual(parseJsonUnknown(await disallowedNsRes.text()), { ok: false, error: "dispatch_namespace_not_allowed" });

    expect(probeCalls).toBe(0);
  });

  test("fails closed with sanitized 502/503 and zero secret leaks on unhealthy, invalid, or oversized candidate replies", async () => {
    const scenarios: ReadonlyArray<{
      readonly label: string;
      readonly prober: ConnectorReadinessProber;
      readonly expectedStatus: number;
      readonly expectedError: string;
      readonly forbiddenSecret: string;
    }> = [
      {
        label: "prober throws secret-bearing error",
        prober: {
          probe: async () => {
            throw new Error("CF_API_TOKEN=super_secret_token_123 dispatch failed");
          },
        },
        expectedStatus: 502,
        expectedError: "candidate_probe_failed",
        forbiddenSecret: "super_secret_token_123",
      },
      {
        label: "unknown dispatch namespace",
        prober: {
          probe: async () => ({ kind: "unavailable", reason: "unknown_namespace" }),
        },
        expectedStatus: 503,
        expectedError: "dispatch_namespace_unavailable",
        forbiddenSecret: "jive-connectors-prod",
      },
      {
        label: "worker not found in namespace",
        prober: {
          probe: async () => ({ kind: "unavailable", reason: "worker_not_found" }),
        },
        expectedStatus: 503,
        expectedError: "candidate_worker_unavailable",
        forbiddenSecret: "jive-connector-github",
      },
      {
        label: "candidate returns HTTP 500 with secret body",
        prober: {
          probe: async () => ({
            kind: "response",
            response: new Response(JSON.stringify({ error: "DATABASE_URL=postgres://user:pass@db" }), { status: 500 }),
          }),
        },
        expectedStatus: 502,
        expectedError: "candidate_non_200",
        forbiddenSecret: "postgres://user:pass@db",
      },
      {
        label: "candidate returns HTTP 201 instead of 200",
        prober: {
          probe: async () => ({
            kind: "response",
            response: new Response(JSON.stringify({ ok: true, version: "1.0.0" }), { status: 201 }),
          }),
        },
        expectedStatus: 502,
        expectedError: "candidate_non_200",
        forbiddenSecret: "1.0.0",
      },
      {
        label: "candidate returns ok: false with secret reason",
        prober: {
          probe: async () => ({
            kind: "response",
            response: new Response(JSON.stringify({ ok: false, version: "1.0.0", reason: "ghp_secret_oauth_token" }), { status: 200 }),
          }),
        },
        expectedStatus: 503,
        expectedError: "candidate_not_ready",
        forbiddenSecret: "ghp_secret_oauth_token",
      },
      {
        label: "candidate returns non-boolean ok",
        prober: {
          probe: async () => ({
            kind: "response",
            response: new Response(JSON.stringify({ ok: "true", version: "1.0.0" }), { status: 200 }),
          }),
        },
        expectedStatus: 502,
        expectedError: "candidate_invalid_response",
        forbiddenSecret: "1.0.0",
      },
      {
        label: "candidate omits version",
        prober: {
          probe: async () => ({
            kind: "response",
            response: new Response(JSON.stringify({ ok: true }), { status: 200 }),
          }),
        },
        expectedStatus: 502,
        expectedError: "candidate_missing_version",
        forbiddenSecret: "scriptName",
      },
      {
        label: "candidate returns blank version",
        prober: {
          probe: async () => ({
            kind: "response",
            response: new Response(JSON.stringify({ ok: true, version: "   " }), { status: 200 }),
          }),
        },
        expectedStatus: 502,
        expectedError: "candidate_missing_version",
        forbiddenSecret: "scriptName",
      },
      {
        label: "candidate returns null version",
        prober: {
          probe: async () => ({
            kind: "response",
            response: new Response('{"ok":true,"version":null}', { status: 200 }),
          }),
        },
        expectedStatus: 502,
        expectedError: "candidate_missing_version",
        forbiddenSecret: "null",
      },
      {
        label: "candidate returns non-JSON body",
        prober: {
          probe: async () => ({
            kind: "response",
            response: new Response("<html>secret_stack_trace</html>", { status: 200 }),
          }),
        },
        expectedStatus: 502,
        expectedError: "candidate_invalid_response",
        forbiddenSecret: "secret_stack_trace",
      },
      {
        label: "candidate returns oversized JSON body",
        prober: {
          probe: async () => ({
            kind: "response",
            response: new Response(JSON.stringify({ ok: true, version: "1.0.0", pad: "z".repeat(400) }), { status: 200 }),
          }),
        },
        expectedStatus: 502,
        expectedError: "candidate_invalid_response",
        forbiddenSecret: "zzzz",
      },
    ];

    for (const scenario of scenarios) {
      const handler = createGatewayReadinessHandler({
        prober: scenario.prober,
        maybeExpectedPath: Option.none(),
        maybeMaxBodyBytes: Option.none(),
        maybeMaxCandidateBodyBytes: Option.some(256),
        maybeAllowedDispatchNamespaces: Option.none(),
      });

      const response = await handler(postReadinessRequest(JSON.stringify(VALID_REQUEST_PAYLOAD)));
      expect(response.status).toBe(scenario.expectedStatus);
      const rawBody = await response.text();
      expect(rawBody).not.toContain(scenario.forbiddenSecret);
      expectWireEqual(parseJsonUnknown(rawBody), { ok: false, error: scenario.expectedError });
    }
  });

  test("createDispatchNamespaceReadinessProber dispatches GET to readinessPath with zero secrets and maps missing/throwing workers", async () => {
    const resolvedInputs: Array<DispatchWorkerResolveInput> = [];
    const seenRequests: Array<{ readonly method: string; readonly url: string; readonly maybeConnectorHeader: Option.Option<string> }> = [];

    const prober = createDispatchNamespaceReadinessProber({
      resolveWorkerFetcher: (input) => {
        resolvedInputs.push(input);
        if (input.scriptName === "jive-connector-missing") {
          return Option.none();
        }
        return Option.some({
          fetch: async (request: Request) => {
            seenRequests.push({
              method: request.method,
              url: request.url,
              maybeConnectorHeader: Option.fromNullOr(request.headers.get("x-jive-readiness-connector")),
            });
            if (input.scriptName === "jive-connector-crash") {
              throw new Error("worker isolate crashed with internal_secret_xyz");
            }
            return new Response(JSON.stringify({ ok: true, version: "2.1.0" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          },
        });
      },
      maybeCandidateOrigin: Option.none(),
    });

    const handler = createGatewayReadinessHandler({
      prober,
      maybeExpectedPath: Option.none(),
      maybeMaxBodyBytes: Option.none(),
      maybeMaxCandidateBodyBytes: Option.none(),
      maybeAllowedDispatchNamespaces: Option.none(),
    });

    // Healthy worker in dispatch namespace succeeds end-to-end.
    const okRes = await handler(
      postReadinessRequest(
        JSON.stringify({
          ...VALID_REQUEST_PAYLOAD,
          entrypoint: "ConnectorWorker",
          readinessPath: "/internal/healthz",
        }),
      ),
    );
    expect(okRes.status).toBe(200);
    expectWireEqual(parseJsonUnknown(await okRes.text()), {
      ok: true,
      version: "2.1.0",
      scriptName: "jive-connector-github",
      dispatchNamespace: "jive-connectors-prod",
      entrypoint: "ConnectorWorker",
    });
    expect(resolvedInputs).toEqual([
      {
        dispatchNamespace: "jive-connectors-prod",
        scriptName: "jive-connector-github",
        entrypoint: "ConnectorWorker",
      },
    ]);
    expect(seenRequests).toEqual([
      {
        method: "GET",
        url: "https://connector.invalid/internal/healthz",
        maybeConnectorHeader: Option.some("github"),
      },
    ]);

    // Missing worker -> 503 candidate_worker_unavailable.
    const missingRes = await handler(postReadinessRequest(JSON.stringify({ ...VALID_REQUEST_PAYLOAD, scriptName: "jive-connector-missing" })));
    expect(missingRes.status).toBe(503);
    expectWireEqual(parseJsonUnknown(await missingRes.text()), { ok: false, error: "candidate_worker_unavailable" });

    // Throwing worker fetch -> 503 candidate_probe_unavailable with zero secret leak.
    const crashRes = await handler(postReadinessRequest(JSON.stringify({ ...VALID_REQUEST_PAYLOAD, scriptName: "jive-connector-crash" })));
    expect(crashRes.status).toBe(503);
    const crashBody = await crashRes.text();
    expect(crashBody).not.toContain("internal_secret_xyz");
    expectWireEqual(parseJsonUnknown(crashBody), { ok: false, error: "candidate_probe_unavailable" });
  });
});
