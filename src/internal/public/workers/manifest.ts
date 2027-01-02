import { Option, Result, Schema } from "effect";
import { WEBHOOK_CONNECTOR_SLUG_PATTERN } from "../webhook-ingress";

/**
 * Single-source manifest contract for Cloudflare Worker connectors emitted into `package.json` under
 * `jive.connector.runtime` and `jive.connector.worker`, plus the shared readiness/version probe response schema
 * consumed by `@jive-sh/edge` and the Connector Gateway.
 *
 * Plain-data TypeScript types (using `Schema.optionalKey` rather than `Option` fields) so npm registry metadata and
 * packed `package.json` match identically and stay lightweight to bundle.
 */

/** Supported connector execution runtimes declared under `jive.connector.runtime`. */
export const CONNECTOR_RUNTIMES = ["cloudflare-worker", "convex-component"] as const;

/** Default runtime assumed for backward compatibility when a published connector omits `jive.connector.runtime`. */
export const DEFAULT_CONNECTOR_RUNTIME = "convex-component" as const;

/** Default internal Service Binding pathname served for readiness/version probes alongside `/rpc`. */
export const WORKER_CONNECTOR_READINESS_PATH = "/readiness";

const WORKER_CONNECTOR_DEFAULT_RPC_PATH = "/rpc";
const WORKER_COMPATIBILITY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const WORKER_ENTRYPOINT_PATTERN = /^[A-Za-z_$][\w$]*$/;
const WORKER_READINESS_PATH_PATTERN = /^\/[^\s?#]+$/;

const normalizeWorkerModulePath = (value: string): string => (value.startsWith("./") ? value.slice(2) : value);

/** Whether `value` is a safe package-relative POSIX module path for a Cloudflare Worker bundle. */
export const isValidWorkerModulePath = (value: string): boolean => {
  if (value.length === 0 || value.trim() !== value) return false;
  if (value.includes("\0") || value.includes("\\") || value.startsWith("/")) return false;
  const normalized = normalizeWorkerModulePath(value);
  if (normalized.length === 0) return false;
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") return false;
  }
  return true;
};

/** Whether `value` is a valid `YYYY-MM-DD` Cloudflare Workers compatibility date. */
export const isValidWorkerCompatibilityDate = (value: string): boolean => {
  if (!WORKER_COMPATIBILITY_DATE_PATTERN.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
};

/** Whether `value` is a valid HTTP pathname for a Worker connector readiness probe (distinct from `/rpc`). */
export const isValidWorkerReadinessPath = (value: string): boolean => {
  if (!WORKER_READINESS_PATH_PATTERN.test(value)) return false;
  if (value === WORKER_CONNECTOR_DEFAULT_RPC_PATH) return false;
  const segments = value.slice(1).split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") return false;
  }
  return true;
};

const NonBlankStringSchema = Schema.String.check(Schema.makeFilter((value) => (value.trim().length > 0 ? true : "must be a non-empty string")));

const ConnectorSlugSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    WEBHOOK_CONNECTOR_SLUG_PATTERN.test(value)
      ? true
      : `connector slug ${JSON.stringify(value)} must be a lowercase slug matching ${WEBHOOK_CONNECTOR_SLUG_PATTERN.source}`,
  ),
);

const WorkerModulePathSchema = Schema.String.check(
  Schema.makeFilter((value) => (isValidWorkerModulePath(value) ? true : `${JSON.stringify(value)} is not a valid package-relative worker module path`)),
);

const WorkerAdditionalModulesSchema = Schema.Array(WorkerModulePathSchema).check(
  Schema.makeFilter((modules) => {
    const seen = new Set<string>();
    for (const modulePath of modules) {
      const normalized = normalizeWorkerModulePath(modulePath);
      if (seen.has(normalized)) {
        return `additionalModules contains duplicate module path ${JSON.stringify(modulePath)}`;
      }
      seen.add(normalized);
    }
    return true;
  }),
);

const WorkerCompatibilityDateSchema = Schema.String.check(
  Schema.makeFilter((value) => (isValidWorkerCompatibilityDate(value) ? true : `compatibilityDate ${JSON.stringify(value)} must be a valid YYYY-MM-DD date`)),
);

const WorkerCompatibilityFlagSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    value.length > 0 && value.trim() === value && !/\s/.test(value)
      ? true
      : `compatibilityFlag ${JSON.stringify(value)} must be a non-empty flag without whitespace`,
  ),
);

const WorkerCompatibilityFlagsSchema = Schema.Array(WorkerCompatibilityFlagSchema).check(
  Schema.makeFilter((flags) => {
    const seen = new Set<string>();
    for (const flag of flags) {
      if (seen.has(flag)) {
        return `compatibilityFlags contains duplicate flag ${JSON.stringify(flag)}`;
      }
      seen.add(flag);
    }
    return true;
  }),
);

const WorkerEntrypointNameSchema = Schema.String.check(
  Schema.makeFilter((value) => (WORKER_ENTRYPOINT_PATTERN.test(value) ? true : `entrypoint ${JSON.stringify(value)} must be a valid JavaScript identifier`)),
);

const WorkerReadinessPathSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    isValidWorkerReadinessPath(value) ? true : `readinessPath ${JSON.stringify(value)} must be a valid HTTP pathname distinct from "/rpc"`,
  ),
);

/** Execution runtime declared under `jive.connector.runtime`. */
export const ConnectorRuntimeSchema = Schema.Literals(CONNECTOR_RUNTIMES);
export type ConnectorRuntime = typeof ConnectorRuntimeSchema.Type;

/** Cloudflare Worker bundle metadata declared under `jive.connector.worker`. */
export const WorkerBundleManifestSchema = Schema.Struct({
  /** Lowercase connector slug (e.g. `"github"`, `"npm"`). */
  connector: ConnectorSlugSchema,
  /** Package-relative POSIX path to the Worker's primary ES module (e.g. `"dist/worker/index.js"`). */
  mainModule: WorkerModulePathSchema,
  /** Optional package-relative POSIX paths to additional ES/Wasm/data modules bundled with the Worker. */
  additionalModules: Schema.optionalKey(WorkerAdditionalModulesSchema),
  /** Cloudflare Workers runtime compatibility date (`YYYY-MM-DD`). */
  compatibilityDate: WorkerCompatibilityDateSchema,
  /** Optional Cloudflare Workers runtime compatibility flags (e.g. `["nodejs_compat"]`). */
  compatibilityFlags: Schema.optionalKey(WorkerCompatibilityFlagsSchema),
  /** Optional exported `WorkerEntrypoint` class or handler identifier (defaults to the module's default export). */
  entrypoint: Schema.optionalKey(WorkerEntrypointNameSchema),
  /** Optional HTTP pathname served by the Worker for readiness/version probes (defaults to `"/readiness"`). */
  readinessPath: Schema.optionalKey(WorkerReadinessPathSchema),
}).check(
  Schema.makeFilter((bundle) => {
    const maybeAdditionalModules = Option.fromUndefinedOr(bundle.additionalModules);
    if (Option.isNone(maybeAdditionalModules)) return true;
    const normalizedMain = normalizeWorkerModulePath(bundle.mainModule);
    for (const modulePath of maybeAdditionalModules.value) {
      if (normalizeWorkerModulePath(modulePath) === normalizedMain) {
        return `additionalModules must not duplicate mainModule ${JSON.stringify(bundle.mainModule)}`;
      }
    }
    return true;
  }),
);
export type WorkerBundleManifest = typeof WorkerBundleManifestSchema.Type;

/** Reusable optional `runtime` and `worker` struct fields shared by `ConnectorRuntimeMetadataSchema` and `ConnectorManifestSchema`. */
export const OptionalConnectorRuntimeFields = Schema.Struct({
  /** Optional execution runtime (`"cloudflare-worker"` or `"convex-component"`). Defaults to `"convex-component"` when omitted. */
  runtime: Schema.optionalKey(ConnectorRuntimeSchema),
  /** Optional Cloudflare Worker bundle manifest. Required when `runtime` is `"cloudflare-worker"`, forbidden otherwise. */
  worker: Schema.optionalKey(WorkerBundleManifestSchema),
});

type ConnectorRuntimeFields = typeof OptionalConnectorRuntimeFields.Type;

/** Enforces that `jive.connector.worker` is present if and only if `jive.connector.runtime` is `"cloudflare-worker"`. */
export const validateConnectorRuntimeConsistency = (metadata: ConnectorRuntimeFields): true | string => {
  const maybeRuntime = Option.fromUndefinedOr(metadata.runtime);
  const maybeWorker = Option.fromUndefinedOr(metadata.worker);
  if (Option.contains(maybeRuntime, "cloudflare-worker") && Option.isNone(maybeWorker)) {
    return 'jive.connector.worker is required when jive.connector.runtime is "cloudflare-worker"';
  }
  if (Option.isSome(maybeWorker) && !Option.contains(maybeRuntime, "cloudflare-worker")) {
    return 'jive.connector.worker requires jive.connector.runtime to be "cloudflare-worker"';
  }
  return true;
};

/**
 * Validated runtime & Worker bundle metadata slice of `jive.connector` in a published `package.json`.
 * Accepts legacy Convex component manifests that omit both `runtime` and `worker`.
 */
export const ConnectorRuntimeMetadataSchema = OptionalConnectorRuntimeFields.check(Schema.makeFilter(validateConnectorRuntimeConsistency));
export type ConnectorRuntimeMetadata = typeof ConnectorRuntimeMetadataSchema.Type;

/** Secret-free JSON payload returned with HTTP 200 by a Worker connector's readiness/version probe. */
export const WorkerReadinessResponseSchema = Schema.Struct({
  ok: Schema.Literal(true),
  version: NonBlankStringSchema,
  connector: ConnectorSlugSchema,
});
export type WorkerReadinessResponse = typeof WorkerReadinessResponseSchema.Type;

/** Returns the effective connector runtime, defaulting omitted `runtime` to `"convex-component"` for backward compatibility. */
export const connectorRuntimeOf = (metadata: Pick<ConnectorRuntimeMetadata, "runtime">): ConnectorRuntime =>
  Option.getOrElse(Option.fromUndefinedOr(metadata.runtime), () => DEFAULT_CONNECTOR_RUNTIME);

/** Returns the effective readiness probe pathname for a Worker bundle manifest, defaulting to `"/readiness"`. */
export const workerReadinessPathOf = (worker: Pick<WorkerBundleManifest, "readinessPath">): string =>
  Option.getOrElse(Option.fromUndefinedOr(worker.readinessPath), () => WORKER_CONNECTOR_READINESS_PATH);

/** Returns all package-relative module paths (`[mainModule, ...additionalModules]`) declared by a Worker bundle manifest. */
export const workerBundleModulesOf = (worker: Pick<WorkerBundleManifest, "mainModule" | "additionalModules">): ReadonlyArray<string> => [
  worker.mainModule,
  ...Option.getOrElse(Option.fromUndefinedOr(worker.additionalModules), () => []),
];

/** Decodes an unknown value into a validated {@link WorkerBundleManifest}, throwing on schema failure. */
export const decodeWorkerBundleManifest = Schema.decodeUnknownSync(WorkerBundleManifestSchema);

/** Encodes a {@link WorkerBundleManifest} into its validated JSON-serializable manifest form. */
export const encodeWorkerBundleManifest = Schema.encodeSync(WorkerBundleManifestSchema);

/** Validates an unknown value against {@link WorkerBundleManifestSchema}, returning `Result.succeed` or a readable error message. */
export const validateWorkerBundleManifest = (value: unknown): Result.Result<WorkerBundleManifest, string> =>
  Result.mapError(Schema.decodeUnknownResult(WorkerBundleManifestSchema)(value), (error) => error.message);

/** Decodes an unknown `jive.connector` value into a validated {@link ConnectorRuntimeMetadata}, throwing on schema failure. */
export const decodeConnectorRuntimeMetadata = Schema.decodeUnknownSync(ConnectorRuntimeMetadataSchema);

/** Encodes a {@link ConnectorRuntimeMetadata} into its validated JSON-serializable manifest form. */
export const encodeConnectorRuntimeMetadata = Schema.encodeSync(ConnectorRuntimeMetadataSchema);

/** Validates an unknown `jive.connector` value against {@link ConnectorRuntimeMetadataSchema}. */
export const validateConnectorRuntimeMetadata = (value: unknown): Result.Result<ConnectorRuntimeMetadata, string> =>
  Result.mapError(Schema.decodeUnknownResult(ConnectorRuntimeMetadataSchema)(value), (error) => error.message);

/** Decodes an unknown JSON response body into a validated {@link WorkerReadinessResponse}, throwing on schema failure. */
export const decodeWorkerReadinessResponse = Schema.decodeUnknownSync(WorkerReadinessResponseSchema);

/** Encodes a {@link WorkerReadinessResponse} into its validated JSON payload form. */
export const encodeWorkerReadinessResponse = Schema.encodeSync(WorkerReadinessResponseSchema);

/** Validates an unknown JSON response body against {@link WorkerReadinessResponseSchema}. */
export const validateWorkerReadinessResponse = (value: unknown): Result.Result<WorkerReadinessResponse, string> =>
  Result.mapError(Schema.decodeUnknownResult(WorkerReadinessResponseSchema)(value), (error) => error.message);
