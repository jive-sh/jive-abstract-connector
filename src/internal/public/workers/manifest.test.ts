import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import type { WebhookIngressDescriptor } from "../webhook-ingress";
import {
  allowedHostsOf,
  allowsDynamicConnectionHostOf,
  CONNECTOR_RELEASE_READINESS_STATUSES,
  CONNECTOR_RUNTIMES,
  ConnectorReleaseReadinessMapSchema,
  ConnectorReleaseReadinessSchema,
  ConnectorReleaseReadinessStatusSchema,
  ConnectorRuntimeMetadataSchema,
  ConnectorRuntimeSchema,
  connectorRuntimeOf,
  decodeConnectorReleaseReadiness,
  decodeConnectorReleaseReadinessMap,
  decodeConnectorRuntimeMetadata,
  decodeWorkerBundleManifest,
  decodeWorkerReadinessResponse,
  DEFAULT_CONNECTOR_RUNTIME,
  encodeConnectorReleaseReadiness,
  encodeConnectorReleaseReadinessMap,
  encodeConnectorRuntimeMetadata,
  encodeWorkerBundleManifest,
  encodeWorkerReadinessResponse,
  FORBIDDEN_WORKER_MANIFEST_FIELDS,
  isConnectorReleaseReady,
  isConnectorReleaseReadyInMap,
  isHostAllowedForWorker,
  isValidAllowedHost,
  isValidBundleSha256,
  isValidConnectorReleaseVersion,
  isValidPublicHostname,
  isValidReleaseUpdatedAt,
  isValidWorkerCompatibilityDate,
  isValidWorkerMainModule,
  isValidWorkerReadinessPath,
  matchesAllowedHost,
  MAX_WORKER_ALLOWED_HOSTS,
  validateConnectorReleaseReadiness,
  validateConnectorReleaseReadinessMap,
  validateConnectorRuntimeMetadata,
  validateWorkerBundleManifest,
  validateWorkerReadinessResponse,
  WORKER_MAIN_MODULES,
  WorkerBundleManifestSchema,
  WorkerReadinessResponseSchema,
  type ConnectorReleaseReadiness,
  type ConnectorReleaseReadinessMap,
  type WorkerBundleManifest,
} from "./manifest";

const VALID_MINIMAL_WORKER: WorkerBundleManifest = {
  connector: "github",
  mainModule: "dist/worker.mjs",
  compatibilityDate: "2026-01-01",
  allowedHosts: ["api.github.com"],
};

const VALID_FULL_WORKER: WorkerBundleManifest = {
  connector: "jira",
  mainModule: "./dist/worker.mjs",
  compatibilityDate: "2026-04-01",
  compatibilityFlags: ["nodejs_compat", "no_nodejs_compat_v2"],
  allowedHosts: ["auth.atlassian.com", "*.atlassian.net"],
  allowDynamicConnectionHost: true,
};

const SAMPLE_WEBHOOK_INGRESS: WebhookIngressDescriptor = {
  connector: "github",
  edgeVerify: {
    kind: "ip-allowlist-feed",
    url: "https://api.github.com/meta",
    jsonPath: ["hooks"],
    refreshIntervalSeconds: 3600,
  },
  handshake: { kind: "header-equals-ok", header: "x-github-event", value: "ping" },
  routingKey: { from: "jsonPath", path: ["installation", "id"] },
  deliveryId: { from: "header", name: "x-github-delivery" },
  maxBodyBytes: 1_048_576,
};

const SAMPLE_SHA256 = "a".repeat(64);
const SAMPLE_UPDATED_AT = "2027-01-02T05:35:00.000Z";

describe("jive.connector.runtime and jive.connector.worker Dynamic Workers manifest schemas", () => {
  test("accepts cloudflare-worker and convex-component runtimes and defaults omitted runtime to convex-component", () => {
    expect(CONNECTOR_RUNTIMES).toEqual(["cloudflare-worker", "convex-component"]);
    expect(DEFAULT_CONNECTOR_RUNTIME).toBe("convex-component");
    expect(WORKER_MAIN_MODULES).toEqual(["dist/worker.mjs", "./dist/worker.mjs"]);
    expect(MAX_WORKER_ALLOWED_HOSTS).toBe(64);
    expect(FORBIDDEN_WORKER_MANIFEST_FIELDS).toEqual(["bindings", "scriptName", "entrypoint", "readinessPath", "additionalModules"]);
    expect(Schema.is(ConnectorRuntimeSchema)("cloudflare-worker")).toBe(true);
    expect(Schema.is(ConnectorRuntimeSchema)("convex-component")).toBe(true);

    for (const invalidRuntime of ["", "   ", "node", "worker", "convex", "CLOUDFLARE-WORKER", 42, true]) {
      expect(Schema.is(ConnectorRuntimeSchema)(invalidRuntime)).toBe(false);
    }

    expect(connectorRuntimeOf({})).toBe("convex-component");
    expect(connectorRuntimeOf({ runtime: "convex-component" })).toBe("convex-component");
    expect(connectorRuntimeOf({ runtime: "cloudflare-worker" })).toBe("cloudflare-worker");
  });

  test("validates minimal and full Dynamic Workers WorkerBundleManifest values", () => {
    expect(validateWorkerBundleManifest(VALID_MINIMAL_WORKER)).toEqual(Result.succeed(VALID_MINIMAL_WORKER));
    expect(encodeWorkerBundleManifest(decodeWorkerBundleManifest(VALID_MINIMAL_WORKER))).toEqual(VALID_MINIMAL_WORKER);
    expect(allowedHostsOf(VALID_MINIMAL_WORKER)).toEqual(["api.github.com"]);
    expect(allowsDynamicConnectionHostOf(VALID_MINIMAL_WORKER)).toBe(false);

    expect(validateWorkerBundleManifest(VALID_FULL_WORKER)).toEqual(Result.succeed(VALID_FULL_WORKER));
    expect(encodeWorkerBundleManifest(decodeWorkerBundleManifest(VALID_FULL_WORKER))).toEqual(VALID_FULL_WORKER);
    expect(allowedHostsOf(VALID_FULL_WORKER)).toEqual(["auth.atlassian.com", "*.atlassian.net"]);
    expect(allowsDynamicConnectionHostOf(VALID_FULL_WORKER)).toBe(true);

    const explicitFalseDynamic: WorkerBundleManifest = {
      ...VALID_MINIMAL_WORKER,
      allowDynamicConnectionHost: false,
    };
    expect(validateWorkerBundleManifest(explicitFalseDynamic)).toEqual(Result.succeed(explicitFalseDynamic));
    expect(allowsDynamicConnectionHostOf(explicitFalseDynamic)).toBe(false);

    const emptyAllowedAndFlags: WorkerBundleManifest = {
      ...VALID_MINIMAL_WORKER,
      compatibilityFlags: [],
      allowedHosts: [],
    };
    expect(Schema.is(WorkerBundleManifestSchema)(emptyAllowedAndFlags)).toBe(true);
    expect(validateWorkerBundleManifest(emptyAllowedAndFlags)).toEqual(Result.succeed(emptyAllowedAndFlags));

    const maxAllowedHosts = Array.from({ length: MAX_WORKER_ALLOWED_HOSTS }, (_, index) => `h${index}.example.com`);
    expect(Result.isSuccess(validateWorkerBundleManifest({ ...VALID_MINIMAL_WORKER, allowedHosts: maxAllowedHosts }))).toBe(true);
  });

  test("validates mainModule, compatibilityDate, and readinessPath helpers", () => {
    expect(isValidWorkerMainModule("dist/worker.mjs")).toBe(true);
    expect(isValidWorkerMainModule("./dist/worker.mjs")).toBe(true);
    for (const invalidMain of ["", "dist/worker/index.js", "dist/worker.js", "/dist/worker.mjs", "../dist/worker.mjs", "././dist/worker.mjs"]) {
      expect(isValidWorkerMainModule(invalidMain)).toBe(false);
    }

    for (const validDate of ["2024-02-29", "2025-12-31", "2026-01-01"]) {
      expect(isValidWorkerCompatibilityDate(validDate)).toBe(true);
    }
    for (const invalidDate of ["", "latest", "2026-1-1", "2026/01/01", "2026-00-10", "2026-13-01", "2026-02-30", "2025-02-29", "2026-01-01T00:00:00Z"]) {
      expect(isValidWorkerCompatibilityDate(invalidDate)).toBe(false);
    }

    for (const validReadiness of ["/readiness", "/internal/readiness", "/_health/ready", "/v1/ready"]) {
      expect(isValidWorkerReadinessPath(validReadiness)).toBe(true);
    }
    for (const invalidReadiness of [
      "",
      "   ",
      "/",
      "readiness",
      "/rpc",
      "/readiness/",
      "//readiness",
      "/readiness?probe=1",
      "/readiness#section",
      "/readi ness",
      "/../readiness",
      "/./readiness",
    ]) {
      expect(isValidWorkerReadinessPath(invalidReadiness)).toBe(false);
    }
  });

  test("rejects forbidden legacy/binding keys and excess properties on WorkerBundleManifestSchema", () => {
    const forbiddenCases: ReadonlyArray<{ readonly label: string; readonly value: unknown }> = [
      { label: "bindings", value: { ...VALID_MINIMAL_WORKER, bindings: { DB: "d1" } } },
      { label: "scriptName", value: { ...VALID_MINIMAL_WORKER, scriptName: "jive-connector-github" } },
      { label: "entrypoint", value: { ...VALID_MINIMAL_WORKER, entrypoint: "GithubWorker" } },
      { label: "readinessPath", value: { ...VALID_MINIMAL_WORKER, readinessPath: "/readiness" } },
      { label: "additionalModules", value: { ...VALID_MINIMAL_WORKER, additionalModules: ["dist/chunk.mjs"] } },
      { label: "arbitrary excess property", value: { ...VALID_MINIMAL_WORKER, unexpectedKey: true } },
    ];

    for (const { label, value } of forbiddenCases) {
      const checked = validateWorkerBundleManifest(value);
      expect({ label, failed: Result.isFailure(checked) }).toEqual({ label, failed: true });
      expect(() => decodeWorkerBundleManifest(value)).toThrow();
    }

    // Forbidden zero-binding keys are also rejected by Schema.is without explicit parse options.
    for (const key of FORBIDDEN_WORKER_MANIFEST_FIELDS) {
      expect(Schema.is(WorkerBundleManifestSchema)({ ...VALID_MINIMAL_WORKER, [key]: "forbidden" })).toBe(false);
    }
  });

  test("rejects invalid WorkerBundleManifest fields, duplicate flags/hosts, and >64 allowedHosts", () => {
    const tooManyHosts = Array.from({ length: MAX_WORKER_ALLOWED_HOSTS + 1 }, (_, index) => `h${index}.example.com`);
    const invalidCases: ReadonlyArray<{ readonly label: string; readonly value: unknown }> = [
      { label: "empty connector", value: { ...VALID_MINIMAL_WORKER, connector: "" } },
      { label: "uppercase connector", value: { ...VALID_MINIMAL_WORKER, connector: "GitHub" } },
      { label: "underscore connector", value: { ...VALID_MINIMAL_WORKER, connector: "bad_slug" } },
      { label: "missing mainModule", value: { connector: "github", compatibilityDate: "2026-01-01", allowedHosts: [] } },
      { label: "legacy mainModule path", value: { ...VALID_MINIMAL_WORKER, mainModule: "dist/worker/index.js" } },
      { label: "absolute mainModule", value: { ...VALID_MINIMAL_WORKER, mainModule: "/dist/worker.mjs" } },
      { label: "traversal mainModule", value: { ...VALID_MINIMAL_WORKER, mainModule: "../worker.mjs" } },
      { label: "invalid compatibilityDate", value: { ...VALID_MINIMAL_WORKER, compatibilityDate: "2026-02-30" } },
      { label: "blank compatibilityFlag", value: { ...VALID_MINIMAL_WORKER, compatibilityFlags: ["  "] } },
      { label: "whitespace compatibilityFlag", value: { ...VALID_MINIMAL_WORKER, compatibilityFlags: ["nodejs compat"] } },
      { label: "duplicate compatibilityFlags", value: { ...VALID_MINIMAL_WORKER, compatibilityFlags: ["nodejs_compat", "nodejs_compat"] } },
      { label: "missing allowedHosts", value: { connector: "github", mainModule: "dist/worker.mjs", compatibilityDate: "2026-01-01" } },
      { label: "duplicate allowedHosts", value: { ...VALID_MINIMAL_WORKER, allowedHosts: ["api.github.com", "api.github.com"] } },
      { label: "more than 64 allowedHosts", value: { ...VALID_MINIMAL_WORKER, allowedHosts: tooManyHosts } },
      { label: "string allowDynamicConnectionHost", value: { ...VALID_MINIMAL_WORKER, allowDynamicConnectionHost: "true" } },
      { label: "numeric allowDynamicConnectionHost", value: { ...VALID_MINIMAL_WORKER, allowDynamicConnectionHost: 1 } },
      { label: "null allowDynamicConnectionHost", value: { ...VALID_MINIMAL_WORKER, allowDynamicConnectionHost: JSON.parse("null") } },
    ];

    for (const { label, value } of invalidCases) {
      const checked = validateWorkerBundleManifest(value);
      expect({ label, failed: Result.isFailure(checked) }).toEqual({ label, failed: true });
    }
  });

  test("accepts public DNS hostnames and single-level *.example.com wildcards while rejecting unsafe hosts", () => {
    for (const validPublicHost of [
      "api.github.com",
      "uploads.github.com",
      "oauth2.googleapis.com",
      "registry.npmjs.org",
      "my-tenant-1.atlassian.net",
      "a.co",
      "sub.xn--p1ai",
    ]) {
      expect(isValidPublicHostname(validPublicHost)).toBe(true);
      expect(isValidAllowedHost(validPublicHost)).toBe(true);
    }

    for (const validWildcard of ["*.example.com", "*.atlassian.net", "*.convex.cloud", "*.sub.example.com", "*.example.xn--p1ai"]) {
      expect(isValidPublicHostname(validWildcard)).toBe(false);
      expect(isValidAllowedHost(validWildcard)).toBe(true);
    }

    const longLabel = `${"a".repeat(64)}.example.com`;
    const longHost = `${"a".repeat(50)}.${"b".repeat(50)}.${"c".repeat(50)}.${"d".repeat(50)}.${"e".repeat(50)}.com`;
    for (const invalidHost of [
      "",
      "   ",
      " api.github.com",
      "api.github.com ",
      "api.github.com\r\n",
      "api.github.com\n",
      "api.github.com\t",
      "API.GITHUB.COM",
      "Api.Github.Com",
      "*.Example.Com",
      "*",
      "*.",
      "*.com",
      "*.tld",
      "*.sh",
      "*.xn--p1ai",
      "*.*.example.com",
      "a.*.example.com",
      "foo*.example.com",
      "*foo.example.com",
      "https://api.github.com",
      "http://api.github.com",
      "https://*.example.com",
      "api.github.com/v1",
      "*.example.com/v1",
      "api.github.com:443",
      "*.example.com:443",
      "user@api.github.com",
      "api.github.com?foo=1",
      "api.github.com#frag",
      "localhost",
      "api.localhost",
      "*.localhost",
      "*.sub.localhost",
      "metadata.google.internal",
      "service.internal",
      "*.internal",
      "*.corp.internal",
      "*.sub.internal",
      "printer.local",
      "*.local",
      "*.sub.local",
      "host.localdomain",
      "*.localdomain",
      "*.sub.localdomain",
      "intranet",
      "portal.intranet",
      "*.intranet",
      "*.sub.intranet",
      "sso.corp",
      "*.corp",
      "*.sub.corp",
      "api.printer.lan",
      "*.lan",
      "*.sub.lan",
      "router.home",
      "*.home",
      "*.sub.home",
      "1.0.0.127.in-addr.arpa",
      "*.arpa",
      "*.sub.arpa",
      "foo.invalid",
      "*.invalid",
      "*.sub.invalid",
      "127.0.0.1",
      "169.254.169.254",
      "10.0.0.1",
      "0.0.0.0",
      "*.127.0.0.1",
      "0x7f.0x0.0x0.0x1",
      "2130706433",
      "::1",
      "[::1]",
      ".api.github.com",
      "api.github.com.",
      "api..github.com",
      "-api.github.com",
      "api-.github.com",
      "api_v1.github.com",
      "api.github.c",
      "api.github.123",
      longLabel,
      longHost,
    ]) {
      expect({ invalidHost, valid: isValidAllowedHost(invalidHost) }).toEqual({ invalidHost, valid: false });
    }

    // Single-level wildcard matching checks.
    expect(matchesAllowedHost("api.github.com", "api.github.com")).toBe(true);
    expect(matchesAllowedHost("api.github.com", "uploads.github.com")).toBe(false);
    expect(matchesAllowedHost("*.atlassian.net", "acme.atlassian.net")).toBe(true);
    expect(matchesAllowedHost("*.atlassian.net", "a.b.atlassian.net")).toBe(false);
    expect(matchesAllowedHost("*.atlassian.net", "atlassian.net")).toBe(false);
    expect(matchesAllowedHost("*.atlassian.net", "evil-atlassian.net")).toBe(false);
    expect(matchesAllowedHost("*.atlassian.net", "*.atlassian.net")).toBe(false);

    expect(isHostAllowedForWorker(VALID_FULL_WORKER, "auth.atlassian.com")).toBe(true);
    expect(isHostAllowedForWorker(VALID_FULL_WORKER, "acme.atlassian.net")).toBe(true);
    expect(isHostAllowedForWorker(VALID_FULL_WORKER, "deep.acme.atlassian.net")).toBe(false);
    expect(isHostAllowedForWorker(VALID_FULL_WORKER, "127.0.0.1")).toBe(false);
    expect(isHostAllowedForWorker(VALID_FULL_WORKER, "metadata.google.internal")).toBe(false);
    for (const reservedHost of [
      "api.localhost",
      "service.internal",
      "printer.local",
      "host.localdomain",
      "portal.intranet",
      "sso.corp",
      "api.printer.lan",
      "router.home",
      "1.0.0.127.in-addr.arpa",
      "foo.invalid",
    ]) {
      expect({ reservedHost, validPublic: isValidPublicHostname(reservedHost) }).toEqual({ reservedHost, validPublic: false });
      expect({ reservedHost, allowed: isHostAllowedForWorker(VALID_FULL_WORKER, reservedHost) }).toEqual({ reservedHost, allowed: false });
    }
  });

  test("enforces cross-field consistency between runtime, worker, and webhookIngress.connector", () => {
    const legacyDecoded = decodeConnectorRuntimeMetadata({});
    expect(legacyDecoded).toEqual({});
    expect(connectorRuntimeOf(legacyDecoded)).toBe("convex-component");

    const explicitConvex = { runtime: "convex-component" as const };
    expect(validateConnectorRuntimeMetadata(explicitConvex)).toEqual(Result.succeed(explicitConvex));
    expect(encodeConnectorRuntimeMetadata(explicitConvex)).toEqual(explicitConvex);

    const explicitWorker = { runtime: "cloudflare-worker" as const, worker: VALID_MINIMAL_WORKER, webhookIngress: SAMPLE_WEBHOOK_INGRESS };
    expect(validateConnectorRuntimeMetadata(explicitWorker)).toEqual(Result.succeed(explicitWorker));
    expect(encodeConnectorRuntimeMetadata(explicitWorker)).toEqual(explicitWorker);

    const missingWorker = validateConnectorRuntimeMetadata({ runtime: "cloudflare-worker" });
    expect(Result.isFailure(missingWorker)).toBe(true);
    expect(Result.isFailure(missingWorker) && missingWorker.failure).toContain("jive.connector.worker is required");

    const convexWithWorker = validateConnectorRuntimeMetadata({ runtime: "convex-component", worker: VALID_MINIMAL_WORKER });
    expect(Result.isFailure(convexWithWorker)).toBe(true);
    expect(Result.isFailure(convexWithWorker) && convexWithWorker.failure).toContain('requires jive.connector.runtime to be "cloudflare-worker"');

    const omittedRuntime = validateConnectorRuntimeMetadata({ worker: VALID_MINIMAL_WORKER });
    expect(Result.isFailure(omittedRuntime)).toBe(true);
    expect(Result.isFailure(omittedRuntime) && omittedRuntime.failure).toContain('requires jive.connector.runtime to be "cloudflare-worker"');

    const mismatchedWebhook = validateConnectorRuntimeMetadata({
      runtime: "cloudflare-worker",
      worker: VALID_FULL_WORKER,
      webhookIngress: SAMPLE_WEBHOOK_INGRESS,
    });
    expect(Result.isFailure(mismatchedWebhook)).toBe(true);
    expect(Result.isFailure(mismatchedWebhook) && mismatchedWebhook.failure).toContain("must match jive.connector.worker.connector");

    expect(Schema.is(ConnectorRuntimeMetadataSchema)({ runtime: "cloudflare-worker", worker: { ...VALID_MINIMAL_WORKER, mainModule: "bad.js" } })).toBe(false);
  });

  test("validates WorkerReadinessResponseSchema payloads", () => {
    const valid = { ok: true as const, version: "0.42.0", connector: "github" };
    expect(Schema.is(WorkerReadinessResponseSchema)(valid)).toBe(true);
    expect(validateWorkerReadinessResponse(valid)).toEqual(Result.succeed(valid));
    expect(encodeWorkerReadinessResponse(decodeWorkerReadinessResponse(valid))).toEqual(valid);

    for (const invalid of [
      { ok: false, version: "0.42.0", connector: "github" },
      { ok: true, version: "   ", connector: "github" },
      { ok: true, version: "0.42.0", connector: "Bad_Slug" },
      { ok: true, version: "0.42.0" },
      { ok: true, version: "0.42.0", connector: "github", extra: true },
    ]) {
      expect(Result.isFailure(validateWorkerReadinessResponse(invalid))).toBe(true);
    }
  });

  test("validates package-index connectorReleases readiness schema matching #4 index.json shape", () => {
    expect(CONNECTOR_RELEASE_READINESS_STATUSES).toEqual(["ready", "failed", "superseded"]);
    expect(Schema.is(ConnectorReleaseReadinessStatusSchema)("ready")).toBe(true);
    expect(Schema.is(ConnectorReleaseReadinessStatusSchema)("failed")).toBe(true);
    expect(Schema.is(ConnectorReleaseReadinessStatusSchema)("superseded")).toBe(true);
    expect(Schema.is(ConnectorReleaseReadinessStatusSchema)("pending")).toBe(false);

    expect(isValidConnectorReleaseVersion("0.42.0")).toBe(true);
    expect(isValidConnectorReleaseVersion("1.0.0-rc.1+build.7")).toBe(true);
    for (const badVersion of ["", "   ", " 0.42.0", "0.42.0 ", "0.42.0\n", "0.42 0"]) {
      expect(isValidConnectorReleaseVersion(badVersion)).toBe(false);
    }

    expect(isValidBundleSha256(SAMPLE_SHA256)).toBe(true);
    for (const badSha of ["", "abc", "A".repeat(64), "g".repeat(64), "a".repeat(63), "a".repeat(65)]) {
      expect(isValidBundleSha256(badSha)).toBe(false);
    }

    expect(isValidReleaseUpdatedAt(SAMPLE_UPDATED_AT)).toBe(true);
    expect(isValidReleaseUpdatedAt("2027-01-02T05:35:00Z")).toBe(true);
    expect(isValidReleaseUpdatedAt("2027-01-02T05:35:00+00:00")).toBe(true);
    for (const badTimestamp of ["", "2027-01-02", "2027-02-30T00:00:00Z", "not-a-timestamp", "2027-01-02T05:35:00"]) {
      expect(isValidReleaseUpdatedAt(badTimestamp)).toBe(false);
    }

    const readyEntry: ConnectorReleaseReadiness = { status: "ready", bundleSha256: SAMPLE_SHA256, updatedAt: SAMPLE_UPDATED_AT };
    const failedEntry: ConnectorReleaseReadiness = { status: "failed", updatedAt: "2027-01-02T05:36:00.000Z" };
    const supersededEntry: ConnectorReleaseReadiness = {
      status: "superseded",
      bundleSha256: "b".repeat(64),
      updatedAt: "2027-01-02T05:37:00.000Z",
    };

    for (const validEntry of [readyEntry, failedEntry, supersededEntry]) {
      expect(Schema.is(ConnectorReleaseReadinessSchema)(validEntry)).toBe(true);
      expect(validateConnectorReleaseReadiness(validEntry)).toEqual(Result.succeed(validEntry));
      expect(encodeConnectorReleaseReadiness(decodeConnectorReleaseReadiness(validEntry))).toEqual(validEntry);
    }

    expect(isConnectorReleaseReady(readyEntry)).toBe(true);
    expect(isConnectorReleaseReady(failedEntry)).toBe(false);
    expect(isConnectorReleaseReady(supersededEntry)).toBe(false);

    const connectorReleases: ConnectorReleaseReadinessMap = {
      "0.41.0": supersededEntry,
      "0.42.0": readyEntry,
      "0.42.1": failedEntry,
    };
    expect(Schema.is(ConnectorReleaseReadinessMapSchema)(connectorReleases)).toBe(true);
    expect(validateConnectorReleaseReadinessMap(connectorReleases)).toEqual(Result.succeed(connectorReleases));
    expect(encodeConnectorReleaseReadinessMap(decodeConnectorReleaseReadinessMap(connectorReleases))).toEqual(connectorReleases);

    expect(isConnectorReleaseReadyInMap(connectorReleases, "0.42.0")).toBe(true);
    expect(isConnectorReleaseReadyInMap(connectorReleases, "0.42.1")).toBe(false);
    expect(isConnectorReleaseReadyInMap(connectorReleases, "0.41.0")).toBe(false);
    expect(isConnectorReleaseReadyInMap(connectorReleases, "0.99.0")).toBe(false);

    for (const invalidEntry of [
      { status: "pending", updatedAt: SAMPLE_UPDATED_AT },
      { status: "ready", updatedAt: 1_767_120_000_000 },
      { status: "ready", updatedAt: "2027-01-02" },
      { status: "ready", bundleSha256: "not-a-sha", updatedAt: SAMPLE_UPDATED_AT },
      { status: "ready", bundleSha256: "A".repeat(64), updatedAt: SAMPLE_UPDATED_AT },
      { status: "ready", updatedAt: SAMPLE_UPDATED_AT, extraField: "forbidden" },
    ]) {
      expect(Result.isFailure(validateConnectorReleaseReadiness(invalidEntry))).toBe(true);
    }
  });
});
