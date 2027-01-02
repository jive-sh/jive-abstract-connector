import { describe, expect, test } from "bun:test";
import { Option, Result, Schema } from "effect";
import {
  allowedHostsOf,
  allowsDynamicHostOf,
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
  isConnectorReleaseReady,
  isConnectorReleaseReadyInMap,
  isHostAllowedForWorker,
  isValidAllowedHost,
  isValidConnectorReleaseVersion,
  isValidWorkerCompatibilityDate,
  isValidWorkerModulePath,
  isValidWorkerReadinessPath,
  validateConnectorReleaseReadiness,
  validateConnectorReleaseReadinessMap,
  validateConnectorRuntimeMetadata,
  validateWorkerBundleManifest,
  validateWorkerReadinessResponse,
  WORKER_CONNECTOR_READINESS_PATH,
  WorkerBundleManifestSchema,
  workerBundleModulesOf,
  workerReadinessPathOf,
  WorkerReadinessResponseSchema,
  type ConnectorReleaseReadiness,
  type ConnectorReleaseReadinessMap,
  type WorkerBundleManifest,
} from "./manifest";

const VALID_MINIMAL_WORKER: WorkerBundleManifest = {
  connector: "github",
  mainModule: "dist/worker/index.js",
  compatibilityDate: "2026-01-01",
};

const VALID_FULL_WORKER: WorkerBundleManifest = {
  connector: "google-workspace",
  mainModule: "./dist/worker/index.js",
  additionalModules: ["dist/worker/chunk.js", "dist/worker/crypto.wasm"],
  compatibilityDate: "2026-04-01",
  compatibilityFlags: ["nodejs_compat", "no_nodejs_compat_v2"],
  entrypoint: "GoogleWorkspaceConnectorWorker",
  readinessPath: "/internal/readiness",
};

describe("jive.connector.runtime and jive.connector.worker manifest schemas", () => {
  test("accepts cloudflare-worker and convex-component runtimes and defaults omitted runtime to convex-component", () => {
    expect(CONNECTOR_RUNTIMES).toEqual(["cloudflare-worker", "convex-component"]);
    expect(DEFAULT_CONNECTOR_RUNTIME).toBe("convex-component");
    expect(Schema.is(ConnectorRuntimeSchema)("cloudflare-worker")).toBe(true);
    expect(Schema.is(ConnectorRuntimeSchema)("convex-component")).toBe(true);

    for (const invalidRuntime of ["", "   ", "node", "worker", "convex", "CLOUDFLARE-WORKER", 42, true]) {
      expect(Schema.is(ConnectorRuntimeSchema)(invalidRuntime)).toBe(false);
    }

    expect(connectorRuntimeOf({})).toBe("convex-component");
    expect(connectorRuntimeOf({ runtime: "convex-component" })).toBe("convex-component");
    expect(connectorRuntimeOf({ runtime: "cloudflare-worker" })).toBe("cloudflare-worker");
  });

  test("validates minimal and full WorkerBundleManifest values and resolves default helpers", () => {
    expect(validateWorkerBundleManifest(VALID_MINIMAL_WORKER)).toEqual(Result.succeed(VALID_MINIMAL_WORKER));
    expect(encodeWorkerBundleManifest(decodeWorkerBundleManifest(VALID_MINIMAL_WORKER))).toEqual(VALID_MINIMAL_WORKER);
    expect(workerReadinessPathOf(VALID_MINIMAL_WORKER)).toBe(WORKER_CONNECTOR_READINESS_PATH);
    expect(workerBundleModulesOf(VALID_MINIMAL_WORKER)).toEqual(["dist/worker/index.js"]);

    expect(validateWorkerBundleManifest(VALID_FULL_WORKER)).toEqual(Result.succeed(VALID_FULL_WORKER));
    expect(encodeWorkerBundleManifest(decodeWorkerBundleManifest(VALID_FULL_WORKER))).toEqual(VALID_FULL_WORKER);
    expect(workerReadinessPathOf(VALID_FULL_WORKER)).toBe("/internal/readiness");
    expect(workerBundleModulesOf(VALID_FULL_WORKER)).toEqual(["./dist/worker/index.js", "dist/worker/chunk.js", "dist/worker/crypto.wasm"]);

    const emptyOptionalArrays: WorkerBundleManifest = {
      ...VALID_MINIMAL_WORKER,
      additionalModules: [],
      compatibilityFlags: [],
      entrypoint: "default",
      readinessPath: "/readiness",
    };
    expect(Schema.is(WorkerBundleManifestSchema)(emptyOptionalArrays)).toBe(true);
    expect(workerBundleModulesOf(emptyOptionalArrays)).toEqual(["dist/worker/index.js"]);
  });

  test("validates module path, compatibilityDate, and readinessPath helpers", () => {
    for (const validPath of ["index.js", "dist/worker/index.js", "./dist/worker/index.mjs", "assets/data.wasm"]) {
      expect(isValidWorkerModulePath(validPath)).toBe(true);
    }
    for (const invalidPath of [
      "",
      "   ",
      " dist/index.js",
      "dist/index.js ",
      "/dist/index.js",
      "../escape.js",
      "dist/../escape.js",
      "dist/./index.js",
      "././index.js",
      ".",
      "./",
      "dist/",
      "dist//index.js",
      "dist\\index.js",
      "dist/index.js\0",
    ]) {
      expect(isValidWorkerModulePath(invalidPath)).toBe(false);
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

  test("rejects invalid WorkerBundleManifest fields and duplicate module or flag declarations", () => {
    const invalidCases: ReadonlyArray<{ readonly label: string; readonly value: unknown }> = [
      { label: "empty connector", value: { ...VALID_MINIMAL_WORKER, connector: "" } },
      { label: "uppercase connector", value: { ...VALID_MINIMAL_WORKER, connector: "GitHub" } },
      { label: "underscore connector", value: { ...VALID_MINIMAL_WORKER, connector: "bad_slug" } },
      { label: "missing mainModule", value: { connector: "github", compatibilityDate: "2026-01-01" } },
      { label: "absolute mainModule", value: { ...VALID_MINIMAL_WORKER, mainModule: "/dist/worker/index.js" } },
      { label: "traversal mainModule", value: { ...VALID_MINIMAL_WORKER, mainModule: "../worker.js" } },
      { label: "invalid additionalModule", value: { ...VALID_MINIMAL_WORKER, additionalModules: ["dist/ok.js", "dist/../bad.js"] } },
      { label: "duplicate additionalModules", value: { ...VALID_MINIMAL_WORKER, additionalModules: ["dist/a.js", "./dist/a.js"] } },
      { label: "additionalModules duplicates mainModule", value: { ...VALID_MINIMAL_WORKER, additionalModules: ["./dist/worker/index.js"] } },
      { label: "invalid compatibilityDate", value: { ...VALID_MINIMAL_WORKER, compatibilityDate: "2026-02-30" } },
      { label: "blank compatibilityFlag", value: { ...VALID_MINIMAL_WORKER, compatibilityFlags: ["  "] } },
      { label: "whitespace compatibilityFlag", value: { ...VALID_MINIMAL_WORKER, compatibilityFlags: ["nodejs compat"] } },
      { label: "duplicate compatibilityFlags", value: { ...VALID_MINIMAL_WORKER, compatibilityFlags: ["nodejs_compat", "nodejs_compat"] } },
      { label: "hyphenated entrypoint", value: { ...VALID_MINIMAL_WORKER, entrypoint: "github-worker" } },
      { label: "numeric-leading entrypoint", value: { ...VALID_MINIMAL_WORKER, entrypoint: "1Worker" } },
      { label: "readinessPath colliding with /rpc", value: { ...VALID_MINIMAL_WORKER, readinessPath: "/rpc" } },
      { label: "readinessPath missing leading slash", value: { ...VALID_MINIMAL_WORKER, readinessPath: "readiness" } },
    ];

    for (const { label, value } of invalidCases) {
      const checked = validateWorkerBundleManifest(value);
      expect({ label, failed: Result.isFailure(checked) }).toEqual({ label, failed: true });
    }
  });

  test("enforces cross-field consistency between jive.connector.runtime and jive.connector.worker", () => {
    // Legacy Convex component manifest omitting runtime and worker remains valid.
    const legacyDecoded = decodeConnectorRuntimeMetadata({ identity: "githubIdentity", component: "github", environment: ["CONNECTION_KEY"] });
    expect(legacyDecoded).toEqual({});
    expect(connectorRuntimeOf(legacyDecoded)).toBe("convex-component");

    const explicitConvex = { runtime: "convex-component" as const };
    expect(validateConnectorRuntimeMetadata(explicitConvex)).toEqual(Result.succeed(explicitConvex));
    expect(encodeConnectorRuntimeMetadata(explicitConvex)).toEqual(explicitConvex);

    const explicitWorker = { runtime: "cloudflare-worker" as const, worker: VALID_FULL_WORKER };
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

    expect(Schema.is(ConnectorRuntimeMetadataSchema)({ runtime: "cloudflare-worker", worker: { ...VALID_MINIMAL_WORKER, mainModule: "" } })).toBe(false);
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
    ]) {
      expect(Result.isFailure(validateWorkerReadinessResponse(invalid))).toBe(true);
    }
  });

  test("validates strict lowercase allowedHosts, allowsDynamicHost, and host policy helpers", () => {
    for (const validHost of [
      "api.github.com",
      "uploads.github.com",
      "oauth2.googleapis.com",
      "registry.npmjs.org",
      "my-tenant-1.atlassian.net",
      "a.co",
      "sub.xn--p1ai",
    ]) {
      expect(isValidAllowedHost(validHost)).toBe(true);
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
      "*.github.com",
      "api.*.github.com",
      "https://api.github.com",
      "http://api.github.com",
      "api.github.com/v1",
      "api.github.com:443",
      "user@api.github.com",
      "api.github.com?foo=1",
      "api.github.com#frag",
      "localhost",
      "api.localhost",
      "printer.local",
      "intranet",
      "127.0.0.1",
      "169.254.169.254",
      "10.0.0.1",
      "0.0.0.0",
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

    // Defaults remain backward compatible when allowedHosts and allowsDynamicHost are omitted.
    expect(allowedHostsOf(VALID_MINIMAL_WORKER)).toEqual([]);
    expect(allowsDynamicHostOf(VALID_MINIMAL_WORKER)).toBe(false);

    const staticWorker: WorkerBundleManifest = {
      ...VALID_MINIMAL_WORKER,
      allowedHosts: ["api.github.com", "uploads.github.com"],
      allowsDynamicHost: false,
    };
    expect(validateWorkerBundleManifest(staticWorker)).toEqual(Result.succeed(staticWorker));
    expect(allowedHostsOf(staticWorker)).toEqual(["api.github.com", "uploads.github.com"]);
    expect(allowsDynamicHostOf(staticWorker)).toBe(false);
    expect(isHostAllowedForWorker({ worker: staticWorker, host: "api.github.com", maybeDynamicHost: Option.none() })).toBe(true);
    expect(isHostAllowedForWorker({ worker: staticWorker, host: "evil.example.com", maybeDynamicHost: Option.some("evil.example.com") })).toBe(false);

    const dynamicWorker: WorkerBundleManifest = {
      ...VALID_MINIMAL_WORKER,
      connector: "jira",
      allowedHosts: ["auth.atlassian.com"],
      allowsDynamicHost: true,
    };
    expect(validateWorkerBundleManifest(dynamicWorker)).toEqual(Result.succeed(dynamicWorker));
    expect(allowsDynamicHostOf(dynamicWorker)).toBe(true);
    expect(isHostAllowedForWorker({ worker: dynamicWorker, host: "auth.atlassian.com", maybeDynamicHost: Option.none() })).toBe(true);
    expect(isHostAllowedForWorker({ worker: dynamicWorker, host: "acme.atlassian.net", maybeDynamicHost: Option.some("acme.atlassian.net") })).toBe(true);
    expect(isHostAllowedForWorker({ worker: dynamicWorker, host: "other.atlassian.net", maybeDynamicHost: Option.some("acme.atlassian.net") })).toBe(false);
    expect(isHostAllowedForWorker({ worker: dynamicWorker, host: "127.0.0.1", maybeDynamicHost: Option.some("127.0.0.1") })).toBe(false);
    expect(isHostAllowedForWorker({ worker: dynamicWorker, host: "localhost", maybeDynamicHost: Option.some("localhost") })).toBe(false);

    // Reject duplicate and invalid allowedHosts inside WorkerBundleManifestSchema.
    for (const badHosts of [["api.github.com", "api.github.com"], ["*.github.com"], ["https://api.github.com"], ["127.0.0.1"], ["localhost"]]) {
      expect(Result.isFailure(validateWorkerBundleManifest({ ...VALID_MINIMAL_WORKER, allowedHosts: badHosts }))).toBe(true);
    }
  });

  test("validates package-index ConnectorReleaseReadinessSchema and per-release readiness map helpers", () => {
    expect(CONNECTOR_RELEASE_READINESS_STATUSES).toEqual(["pending", "ready", "failed"]);
    expect(Schema.is(ConnectorReleaseReadinessStatusSchema)("pending")).toBe(true);
    expect(Schema.is(ConnectorReleaseReadinessStatusSchema)("ready")).toBe(true);
    expect(Schema.is(ConnectorReleaseReadinessStatusSchema)("failed")).toBe(true);
    expect(Schema.is(ConnectorReleaseReadinessStatusSchema)("deployed")).toBe(false);

    expect(isValidConnectorReleaseVersion("0.42.0")).toBe(true);
    expect(isValidConnectorReleaseVersion("1.0.0-rc.1+build.7")).toBe(true);
    for (const badVersion of ["", "   ", " 0.42.0", "0.42.0 ", "0.42.0\n", "0.42 0"]) {
      expect(isValidConnectorReleaseVersion(badVersion)).toBe(false);
    }

    const pendingEntry: ConnectorReleaseReadiness = { connector: "github", version: "0.42.0", status: "pending" };
    const readyEntry: ConnectorReleaseReadiness = { connector: "github", version: "0.42.0", status: "ready", updatedAt: 1_767_120_000_000 };
    const failedEntry: ConnectorReleaseReadiness = {
      connector: "github",
      version: "0.42.1",
      status: "failed",
      reason: "bundle verification failed",
      updatedAt: 1_767_120_100_000,
    };

    for (const validEntry of [pendingEntry, readyEntry, failedEntry]) {
      expect(Schema.is(ConnectorReleaseReadinessSchema)(validEntry)).toBe(true);
      expect(validateConnectorReleaseReadiness(validEntry)).toEqual(Result.succeed(validEntry));
      expect(encodeConnectorReleaseReadiness(decodeConnectorReleaseReadiness(validEntry))).toEqual(validEntry);
    }

    expect(isConnectorReleaseReady(readyEntry, { connector: "github", version: "0.42.0" })).toBe(true);
    expect(isConnectorReleaseReady(readyEntry, { connector: "github", version: "0.42.1" })).toBe(false);
    expect(isConnectorReleaseReady(readyEntry, { connector: "npm", version: "0.42.0" })).toBe(false);
    expect(isConnectorReleaseReady(pendingEntry, { connector: "github", version: "0.42.0" })).toBe(false);
    expect(isConnectorReleaseReady(failedEntry, { connector: "github", version: "0.42.1" })).toBe(false);

    const releaseMap: ConnectorReleaseReadinessMap = {
      "0.42.0": readyEntry,
      "0.42.1": failedEntry,
      "0.43.0": { connector: "github", version: "0.43.0", status: "pending" },
    };
    expect(Schema.is(ConnectorReleaseReadinessMapSchema)(releaseMap)).toBe(true);
    expect(validateConnectorReleaseReadinessMap(releaseMap)).toEqual(Result.succeed(releaseMap));
    expect(encodeConnectorReleaseReadinessMap(decodeConnectorReleaseReadinessMap(releaseMap))).toEqual(releaseMap);
    expect(isConnectorReleaseReadyInMap(releaseMap, { connector: "github", version: "0.42.0" })).toBe(true);
    expect(isConnectorReleaseReadyInMap(releaseMap, { connector: "github", version: "0.42.1" })).toBe(false);
    expect(isConnectorReleaseReadyInMap(releaseMap, { connector: "github", version: "0.43.0" })).toBe(false);
    expect(isConnectorReleaseReadyInMap(releaseMap, { connector: "github", version: "0.99.0" })).toBe(false);

    // Reject map key mismatch and invalid entries.
    const mismatchedMap = { "0.42.0": { connector: "github", version: "0.42.1", status: "ready" } };
    expect(Result.isFailure(validateConnectorReleaseReadinessMap(mismatchedMap))).toBe(true);

    for (const invalidEntry of [
      { connector: "GitHub", version: "0.42.0", status: "ready" },
      { connector: "github", version: "", status: "ready" },
      { connector: "github", version: "0.42.0 ", status: "ready" },
      { connector: "github", version: "0.42.0", status: "unknown" },
      { connector: "github", version: "0.42.0", status: "failed", reason: "   " },
      { connector: "github", version: "0.42.0", status: "ready", updatedAt: -1 },
    ]) {
      expect(Result.isFailure(validateConnectorReleaseReadiness(invalidEntry))).toBe(true);
    }
  });
});
