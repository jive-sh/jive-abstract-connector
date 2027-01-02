import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import {
  CONNECTOR_RUNTIMES,
  ConnectorRuntimeMetadataSchema,
  ConnectorRuntimeSchema,
  connectorRuntimeOf,
  decodeConnectorRuntimeMetadata,
  decodeWorkerBundleManifest,
  decodeWorkerReadinessResponse,
  DEFAULT_CONNECTOR_RUNTIME,
  encodeConnectorRuntimeMetadata,
  encodeWorkerBundleManifest,
  encodeWorkerReadinessResponse,
  isValidWorkerCompatibilityDate,
  isValidWorkerModulePath,
  isValidWorkerReadinessPath,
  validateConnectorRuntimeMetadata,
  validateWorkerBundleManifest,
  validateWorkerReadinessResponse,
  WORKER_CONNECTOR_READINESS_PATH,
  WorkerBundleManifestSchema,
  workerBundleModulesOf,
  workerReadinessPathOf,
  WorkerReadinessResponseSchema,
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
});
