import { describe, expect, test } from "bun:test";
import { Option, Result } from "effect";
import {
  CONNECTOR_READY_TIMEOUT_MS_ENV_VAR,
  DEFAULT_PACKAGE_INDEX_URL,
  DEFAULT_RELEASE_WAIT_MAX_ATTEMPTS,
  DEFAULT_RELEASE_WAIT_POLL_INTERVAL_MS,
  DEFAULT_RELEASE_WAIT_TIMEOUT_MS,
  PACKAGE_INDEX_SCHEMA_VERSION,
  evaluatePackageIndexDocument,
  formatConnectorReleaseWaitOutcome,
  isConnectorReleaseConfirmed,
  isValidIndexedPackageName,
  isValidPackageIndexUrl,
  parseConnectorReadyTimeoutMs,
  serializeConnectorReleaseWaitOutcome,
  waitForConnectorReleaseReady,
  type PackageIndexFetch,
} from "./release-wait";

const PACKAGE_NAME = "jive-connector-github";
const TARGET_VERSION = "0.42.0";
const UPDATED_AT = "2027-01-02T06:15:00.000Z";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

const makeIndexDocument = (packages: ReadonlyArray<Readonly<Record<string, unknown>>>, updatedAt: string = UPDATED_AT): Readonly<Record<string, unknown>> => ({
  schemaVersion: PACKAGE_INDEX_SCHEMA_VERSION,
  updatedAt,
  packages,
});

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function createFakeClock(initialMs = 1_000) {
  let nowMs = initialMs;
  const sleeps: Array<number> = [];
  return {
    now: () => nowMs,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    sleeps,
  };
}

describe("package-index exact-version release readiness waiter", () => {
  test("validates defaults, package names, and index URLs", () => {
    expect(DEFAULT_PACKAGE_INDEX_URL).toBe("https://raw.githubusercontent.com/jive-sh/package-index/main/index.json");
    expect(PACKAGE_INDEX_SCHEMA_VERSION).toBe(1);
    expect(DEFAULT_RELEASE_WAIT_TIMEOUT_MS).toBe(1_200_000);
    expect(DEFAULT_RELEASE_WAIT_TIMEOUT_MS).toBe(20 * 60 * 1000);
    expect(DEFAULT_RELEASE_WAIT_POLL_INTERVAL_MS).toBe(15_000);
    expect(DEFAULT_RELEASE_WAIT_MAX_ATTEMPTS).toBe(120);
    expect(CONNECTOR_READY_TIMEOUT_MS_ENV_VAR).toBe("JIVE_CONNECTOR_READY_TIMEOUT_MS");

    expect(isValidIndexedPackageName("jive-connector-github")).toBe(true);
    expect(isValidIndexedPackageName("@jive-sh/connector-github")).toBe(true);
    for (const badName of ["", "   ", "jive connector", "jive-connector\n"]) {
      expect(isValidIndexedPackageName(badName)).toBe(false);
    }

    expect(isValidPackageIndexUrl(DEFAULT_PACKAGE_INDEX_URL, false)).toBe(true);
    expect(isValidPackageIndexUrl("http://127.0.0.1:8787/index.json", false)).toBe(false);
    expect(isValidPackageIndexUrl("http://127.0.0.1:8787/index.json", true)).toBe(true);
    expect(isValidPackageIndexUrl("http://localhost:8787/index.json", true)).toBe(true);
    expect(isValidPackageIndexUrl("http://example.com/index.json", true)).toBe(false);
    expect(isValidPackageIndexUrl("https://user:pass@raw.githubusercontent.com/index.json", false)).toBe(false);
    expect(isValidPackageIndexUrl("not-a-url", false)).toBe(false);
  });

  test("returns ready immediately on first attempt without sleeping or sending Cloudflare credentials", async () => {
    const clock = createFakeClock(10_000);
    const seenRequests: Array<{ readonly url: string; readonly method: string; readonly hasAuth: boolean }> = [];
    const fetchFn: PackageIndexFetch = async (url, init) => {
      const headers = Option.match(Option.fromUndefinedOr(init.headers), {
        onNone: () => new Headers(),
        onSome: (rawHeaders) => new Headers(rawHeaders),
      });
      seenRequests.push({
        url,
        method: Option.getOrElse(Option.fromUndefinedOr(init.method), () => "GET"),
        hasAuth: headers.has("authorization") || headers.has("cf-access-client-id"),
      });
      return jsonResponse(
        makeIndexDocument([
          {
            name: PACKAGE_NAME,
            kind: "connector",
            version: TARGET_VERSION,
            description: "GitHub connector",
            npmUrl: "https://www.npmjs.com/package/jive-connector-github",
            hasWebhookIngress: true,
            connectorReleases: {
              "0.41.0": { status: "superseded", bundleSha256: SHA_B, updatedAt: "2027-01-01T00:00:00.000Z" },
              [TARGET_VERSION]: { status: "ready", bundleSha256: SHA_A, updatedAt: UPDATED_AT },
            },
          },
        ]),
      );
    };

    const outcome = await waitForConnectorReleaseReady({
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      expectedBundleSha256: SHA_A,
      fetch: fetchFn,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(outcome).toEqual({
      status: "ready",
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      maybeBundleSha256: Option.some(SHA_A),
      updatedAt: UPDATED_AT,
      attempts: 1,
      elapsedMs: 0,
    });
    expect(clock.sleeps).toEqual([]);
    expect(seenRequests).toEqual([{ url: DEFAULT_PACKAGE_INDEX_URL, method: "GET", hasAuth: false }]);
    expect(isConnectorReleaseConfirmed(outcome)).toBe(true);
    expect(isConnectorReleaseConfirmed(outcome, { acceptSuperseded: false })).toBe(true);
    expect(formatConnectorReleaseWaitOutcome(outcome)).toContain(`${PACKAGE_NAME}@${TARGET_VERSION} is ready`);
    expect(serializeConnectorReleaseWaitOutcome(outcome)).toEqual({
      status: "ready",
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      bundleSha256: SHA_A,
      updatedAt: UPDATED_AT,
      attempts: 1,
      elapsedMs: 0,
    });
  });

  test("retries absent package, missing connectorReleases, absent exact version, and transient HTTP 5xx/429/network errors until ready", async () => {
    const clock = createFakeClock(0);
    let callCount = 0;

    const fetchFn: PackageIndexFetch = async () => {
      callCount += 1;
      if (callCount === 1) {
        // Initial empty index.json (updatedAt: null, packages: [])
        return new Response('{"schemaVersion":1,"updatedAt":null,"packages":[]}', {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (callCount === 2) {
        // Package exists, no connectorReleases yet
        return jsonResponse(makeIndexDocument([{ name: PACKAGE_NAME, version: "0.41.0" }]));
      }
      if (callCount === 3) {
        // Older version is ready, target version still absent
        return jsonResponse(
          makeIndexDocument([
            {
              name: PACKAGE_NAME,
              connectorReleases: {
                "0.41.0": { status: "ready", bundleSha256: SHA_B, updatedAt: UPDATED_AT },
              },
            },
          ]),
        );
      }
      if (callCount === 4) {
        // Transient GitHub raw 503
        return new Response("upstream unavailable", { status: 503 });
      }
      if (callCount === 5) {
        // Transient rate-limit 429
        return new Response("rate limited", { status: 429 });
      }
      if (callCount === 6) {
        // Transient network error
        throw new Error("ECONNRESET");
      }
      // Attempt 7: exact version is now ready
      return jsonResponse(
        makeIndexDocument([
          {
            name: PACKAGE_NAME,
            connectorReleases: {
              "0.41.0": { status: "superseded", bundleSha256: SHA_B, updatedAt: UPDATED_AT },
              [TARGET_VERSION]: { status: "ready", bundleSha256: SHA_A, updatedAt: UPDATED_AT },
            },
          },
        ]),
      );
    };

    const outcome = await waitForConnectorReleaseReady({
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      expectedBundleSha256: SHA_A,
      pollIntervalMs: 2_500,
      timeoutMs: 60_000,
      maxAttempts: 10,
      fetch: fetchFn,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(outcome).toEqual({
      status: "ready",
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      maybeBundleSha256: Option.some(SHA_A),
      updatedAt: UPDATED_AT,
      attempts: 7,
      elapsedMs: 15_000,
    });
    expect(clock.sleeps).toEqual([2_500, 2_500, 2_500, 2_500, 2_500, 2_500]);
  });

  test("fast-fails immediately on status failed without burning timeout budget", async () => {
    const clock = createFakeClock(500);
    let calls = 0;

    const fetchFn: PackageIndexFetch = async () => {
      calls += 1;
      return jsonResponse(
        makeIndexDocument([
          {
            name: PACKAGE_NAME,
            connectorReleases: {
              [TARGET_VERSION]: { status: "failed", updatedAt: UPDATED_AT },
            },
          },
        ]),
      );
    };

    const outcome = await waitForConnectorReleaseReady({
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      expectedBundleSha256: SHA_A,
      pollIntervalMs: 5_000,
      timeoutMs: 180_000,
      maxAttempts: 60,
      fetch: fetchFn,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(calls).toBe(1);
    expect(clock.sleeps).toEqual([]);
    expect(outcome.status).toBe("failed");
    expect(isConnectorReleaseConfirmed(outcome)).toBe(false);
    if (outcome.status === "failed") {
      expect(outcome.maybeBundleSha256).toEqual(Option.none());
      expect(outcome.attempts).toBe(1);
      expect(outcome.elapsedMs).toBe(0);
      expect(outcome.reason).toContain('status "failed"');
    }
  });

  test("handles superseded status cleanly and supports caller confirmation policy", async () => {
    const clock = createFakeClock(0);
    const fetchFn: PackageIndexFetch = async () =>
      jsonResponse(
        makeIndexDocument([
          {
            name: PACKAGE_NAME,
            connectorReleases: {
              [TARGET_VERSION]: { status: "superseded", bundleSha256: SHA_A, updatedAt: UPDATED_AT },
              "0.43.0": { status: "ready", bundleSha256: SHA_B, updatedAt: "2027-01-02T06:20:00.000Z" },
            },
          },
        ]),
      );

    const outcome = await waitForConnectorReleaseReady({
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      expectedBundleSha256: SHA_A,
      fetch: fetchFn,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(outcome).toEqual({
      status: "superseded",
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      maybeBundleSha256: Option.some(SHA_A),
      updatedAt: UPDATED_AT,
      attempts: 1,
      elapsedMs: 0,
    });
    expect(clock.sleeps).toEqual([]);
    expect(isConnectorReleaseConfirmed(outcome)).toBe(true);
    expect(isConnectorReleaseConfirmed(outcome, { acceptSuperseded: true })).toBe(true);
    expect(isConnectorReleaseConfirmed(outcome, { acceptSuperseded: false })).toBe(false);
    expect(formatConnectorReleaseWaitOutcome(outcome)).toContain("was superseded");
  });

  test("rejects SHA-256 mismatch and missing bundleSha256 fail-closed on both ready and superseded entries", async () => {
    const clock = createFakeClock(0);

    // Mismatched SHA-256 on ready entry
    const mismatchReady = await waitForConnectorReleaseReady({
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      expectedBundleSha256: SHA_A,
      fetch: async () =>
        jsonResponse(
          makeIndexDocument([
            {
              name: PACKAGE_NAME,
              connectorReleases: {
                [TARGET_VERSION]: { status: "ready", bundleSha256: SHA_B, updatedAt: UPDATED_AT },
              },
            },
          ]),
        ),
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(mismatchReady.status).toBe("sha256_mismatch");
    expect(clock.sleeps).toEqual([]);
    expect(isConnectorReleaseConfirmed(mismatchReady)).toBe(false);
    if (mismatchReady.status === "sha256_mismatch") {
      expect(mismatchReady.entryStatus).toBe("ready");
      expect(mismatchReady.expectedBundleSha256).toBe(SHA_A);
      expect(mismatchReady.maybeActualBundleSha256).toEqual(Option.some(SHA_B));
      expect(mismatchReady.reason).toContain("bundleSha256 mismatch");
    }

    // Missing bundleSha256 when expectedBundleSha256 was requested on superseded entry
    const missingShaSuperseded = await waitForConnectorReleaseReady({
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      expectedBundleSha256: SHA_A,
      fetch: async () =>
        jsonResponse(
          makeIndexDocument([
            {
              name: PACKAGE_NAME,
              connectorReleases: {
                [TARGET_VERSION]: { status: "superseded", updatedAt: UPDATED_AT },
              },
            },
          ]),
        ),
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(missingShaSuperseded.status).toBe("sha256_mismatch");
    expect(isConnectorReleaseConfirmed(missingShaSuperseded)).toBe(false);
    if (missingShaSuperseded.status === "sha256_mismatch") {
      expect(missingShaSuperseded.entryStatus).toBe("superseded");
      expect(missingShaSuperseded.maybeActualBundleSha256).toEqual(Option.none());
      expect(missingShaSuperseded.reason).toContain("without bundleSha256");
    }
  });

  test("fails closed immediately on malformed JSON, invalid index schema, invalid connectorReleases, excess keys, or duplicate package entries", async () => {
    const clock = createFakeClock(0);

    // Non-JSON body
    const invalidJson = await waitForConnectorReleaseReady({
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      fetch: async () => new Response("{not valid json", { status: 200 }),
      sleep: clock.sleep,
      now: clock.now,
    });
    expect(invalidJson.status).toBe("malformed_index");
    expect(clock.sleeps).toEqual([]);

    // Invalid top-level schemaVersion
    const wrongSchemaVersion = evaluatePackageIndexDocument(
      { schemaVersion: 2, updatedAt: UPDATED_AT, packages: [] },
      { packageName: PACKAGE_NAME, version: TARGET_VERSION },
    );
    expect(wrongSchemaVersion.status).toBe("malformed_index");

    // Duplicate package entries
    const duplicatePackage = evaluatePackageIndexDocument(
      makeIndexDocument([
        { name: PACKAGE_NAME, connectorReleases: { [TARGET_VERSION]: { status: "ready", updatedAt: UPDATED_AT } } },
        { name: PACKAGE_NAME, connectorReleases: { [TARGET_VERSION]: { status: "failed", updatedAt: UPDATED_AT } } },
      ]),
      { packageName: PACKAGE_NAME, version: TARGET_VERSION },
    );
    expect(duplicatePackage.status).toBe("malformed_index");
    if (duplicatePackage.status === "malformed_index") {
      expect(duplicatePackage.reason).toContain("duplicate entries");
    }

    // Strict ConnectorReleaseReadinessMapSchema violations (excess key, bad status, bad sha256, non-object map)
    const badReleasesList: ReadonlyArray<unknown> = [
      "not-a-map",
      [],
      { [TARGET_VERSION]: { status: "pending", updatedAt: UPDATED_AT } },
      { [TARGET_VERSION]: { status: "ready", updatedAt: UPDATED_AT, extraField: true } },
      { [TARGET_VERSION]: { status: "ready", bundleSha256: "NOT_HEX", updatedAt: UPDATED_AT } },
      { [TARGET_VERSION]: { status: "ready", updatedAt: "2027-01-02" } },
    ];
    for (const badReleases of badReleasesList) {
      const evaluated = evaluatePackageIndexDocument(makeIndexDocument([{ name: PACKAGE_NAME, connectorReleases: badReleases }]), {
        packageName: PACKAGE_NAME,
        version: TARGET_VERSION,
      });
      expect(evaluated.status).toBe("malformed_index");
    }
  });

  test("fast-fails on non-retryable HTTP 4xx errors", async () => {
    const clock = createFakeClock(0);
    const outcome = await waitForConnectorReleaseReady({
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      fetch: async () => new Response("not found", { status: 404 }),
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(outcome.status).toBe("http_error");
    expect(clock.sleeps).toEqual([]);
    if (outcome.status === "http_error") {
      expect(outcome.httpStatus).toBe(404);
      expect(outcome.attempts).toBe(1);
    }
  });

  test("times out cleanly with clear diagnostic when maxAttempts or timeoutMs budget expires", async () => {
    // 1. Timeout budget expiry with capped final sleep
    const clock = createFakeClock(0);
    const timedOutByBudget = await waitForConnectorReleaseReady({
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      pollIntervalMs: 4_000,
      timeoutMs: 10_000,
      maxAttempts: 20,
      fetch: async () => jsonResponse(makeIndexDocument([{ name: PACKAGE_NAME, connectorReleases: {} }])),
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(timedOutByBudget.status).toBe("timeout");
    expect(clock.sleeps).toEqual([4_000, 4_000, 2_000]);
    if (timedOutByBudget.status === "timeout") {
      expect(timedOutByBudget.attempts).toBe(4);
      expect(timedOutByBudget.elapsedMs).toBe(10_000);
      expect(timedOutByBudget.lastObservation).toContain(`${PACKAGE_NAME}@${TARGET_VERSION} is not yet present`);
      expect(timedOutByBudget.reason).toContain("Timed out waiting");
    }

    // 2. maxAttempts cap reached on persistent 503
    const attemptsClock = createFakeClock(0);
    const timedOutByAttempts = await waitForConnectorReleaseReady({
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      pollIntervalMs: 1_000,
      timeoutMs: 60_000,
      maxAttempts: 3,
      fetch: async () => new Response("error", { status: 502 }),
      sleep: attemptsClock.sleep,
      now: attemptsClock.now,
    });

    expect(timedOutByAttempts.status).toBe("timeout");
    expect(attemptsClock.sleeps).toEqual([1_000, 1_000]);
    if (timedOutByAttempts.status === "timeout") {
      expect(timedOutByAttempts.attempts).toBe(3);
      expect(timedOutByAttempts.lastObservation).toContain("HTTP 502");
    }
  });

  test("rejects invalid configuration fail-closed before issuing any fetch call", async () => {
    let fetchCalls = 0;
    const fetchFn: PackageIndexFetch = async () => {
      fetchCalls += 1;
      return jsonResponse(makeIndexDocument([]));
    };

    const badConfigs = [
      { packageName: "", version: TARGET_VERSION },
      { packageName: PACKAGE_NAME, version: "0.42 0" },
      { packageName: PACKAGE_NAME, version: TARGET_VERSION, expectedBundleSha256: "bad" },
      { packageName: PACKAGE_NAME, version: TARGET_VERSION, indexUrl: "http://127.0.0.1:8080/index.json" },
      { packageName: PACKAGE_NAME, version: TARGET_VERSION, pollIntervalMs: -1 },
      { packageName: PACKAGE_NAME, version: TARGET_VERSION, timeoutMs: -5 },
      { packageName: PACKAGE_NAME, version: TARGET_VERSION, maxAttempts: 0 },
    ] as const;

    for (const config of badConfigs) {
      const outcome = await waitForConnectorReleaseReady({ ...config, fetch: fetchFn });
      expect(outcome.status).toBe("invalid_config");
    }
    expect(fetchCalls).toBe(0);
  });

  test("default 20-minute window exceeds edge's 15-minute cron and polls the full window cleanly", async () => {
    // Package becomes ready at 16 minutes (after a 15-minute PACKAGE_INDEXER_CRON cycle)
    const readyClock = createFakeClock(0);
    const readyOutcome = await waitForConnectorReleaseReady({
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      expectedBundleSha256: SHA_A,
      fetch: async () => {
        if (readyClock.now() < 16 * 60 * 1000) {
          return jsonResponse(makeIndexDocument([{ name: PACKAGE_NAME, connectorReleases: {} }]));
        }
        return jsonResponse(
          makeIndexDocument([
            {
              name: PACKAGE_NAME,
              connectorReleases: {
                [TARGET_VERSION]: { status: "ready", bundleSha256: SHA_A, updatedAt: UPDATED_AT },
              },
            },
          ]),
        );
      },
      sleep: readyClock.sleep,
      now: readyClock.now,
    });

    expect(readyOutcome.status).toBe("ready");
    if (readyOutcome.status === "ready") {
      expect(readyOutcome.elapsedMs).toBe(16 * 60 * 1000);
      expect(readyOutcome.attempts).toBe(65);
    }

    // Never ready: default polling covers the entire 20-minute timeout without hitting maxAttempts early
    const timeoutClock = createFakeClock(0);
    const timeoutOutcome = await waitForConnectorReleaseReady({
      packageName: PACKAGE_NAME,
      version: TARGET_VERSION,
      fetch: async () => jsonResponse(makeIndexDocument([{ name: PACKAGE_NAME, connectorReleases: {} }])),
      sleep: timeoutClock.sleep,
      now: timeoutClock.now,
    });

    expect(timeoutOutcome.status).toBe("timeout");
    if (timeoutOutcome.status === "timeout") {
      expect(timeoutOutcome.elapsedMs).toBe(DEFAULT_RELEASE_WAIT_TIMEOUT_MS);
      expect(timeoutOutcome.attempts).toBe(81);
    }
  });

  test("parseConnectorReadyTimeoutMs parses positive safe integer overrides and rejects invalid values", () => {
    expect(parseConnectorReadyTimeoutMs({})).toEqual(Result.succeed(Option.none()));
    expect(parseConnectorReadyTimeoutMs({ [CONNECTOR_READY_TIMEOUT_MS_ENV_VAR]: "" })).toEqual(Result.succeed(Option.none()));
    expect(parseConnectorReadyTimeoutMs({ [CONNECTOR_READY_TIMEOUT_MS_ENV_VAR]: "   " })).toEqual(Result.succeed(Option.none()));
    expect(parseConnectorReadyTimeoutMs({ [CONNECTOR_READY_TIMEOUT_MS_ENV_VAR]: "1" })).toEqual(Result.succeed(Option.some(1)));
    expect(parseConnectorReadyTimeoutMs({ [CONNECTOR_READY_TIMEOUT_MS_ENV_VAR]: "1500000" })).toEqual(Result.succeed(Option.some(1_500_000)));
    expect(parseConnectorReadyTimeoutMs({ [CONNECTOR_READY_TIMEOUT_MS_ENV_VAR]: " 300000 " })).toEqual(Result.succeed(Option.some(300_000)));

    for (const invalid of ["0", "00", "-1", "-60000", "1.5", "abc", "100ms", "1e5", "+100", "NaN", "Infinity", "9007199254740992"]) {
      const parsed = parseConnectorReadyTimeoutMs({ [CONNECTOR_READY_TIMEOUT_MS_ENV_VAR]: invalid });
      expect(Result.isFailure(parsed)).toBe(true);
      if (Result.isFailure(parsed)) {
        expect(parsed.failure).toContain(CONNECTOR_READY_TIMEOUT_MS_ENV_VAR);
      }
    }
  });
});
