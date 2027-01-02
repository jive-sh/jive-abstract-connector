import { Array as Arr, Option, Record, Result, Schema } from "effect";
import { WEBHOOK_CONNECTOR_SLUG_PATTERN } from "../webhook-ingress";

/**
 * Single-source manifest contract for Cloudflare Worker connectors emitted into `package.json` under
 * `jive.connector.runtime` and `jive.connector.worker`, plus the shared readiness/version probe response schema
 * consumed by `@jive-sh/edge` and the Connector Gateway, and the `jive-sh/package-index` per-release readiness status
 * schema supporting index-confirmed CI deploys.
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

/** Supported per-release readiness statuses published in `jive-sh/package-index`. */
export const CONNECTOR_RELEASE_READINESS_STATUSES = ["pending", "ready", "failed"] as const;

const WORKER_CONNECTOR_DEFAULT_RPC_PATH = "/rpc";
const WORKER_COMPATIBILITY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const WORKER_ENTRYPOINT_PATTERN = /^[A-Za-z_$][\w$]*$/;
const WORKER_READINESS_PATH_PATTERN = /^\/[^\s?#]+$/;
const HOST_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST_TLD_PATTERN = /^(?:[a-z]{2,}|xn--[a-z0-9-]{1,59}[a-z0-9])$/;
const MAX_HOSTNAME_LENGTH = 253;
const CONTROL_OR_WHITESPACE_PATTERN = /[\s\p{Cc}]/u;

const normalizeWorkerModulePath = (value: string): string => (value.startsWith("./") ? value.slice(2) : value);

/**
 * Whether `value` is a strict lowercase public FQDN allowed in `jive.connector.worker.allowedHosts`:
 * rejects schemes, paths, ports, userinfo, wildcards, IPv4/IPv6 literals, localhost/`.localhost`/`.local`,
 * uppercase characters, whitespace/CRLF, empty labels, leading/trailing dots or hyphens, and oversized labels.
 */
export const isValidAllowedHost = (value: string): boolean => {
  if (value.length === 0 || value.length > MAX_HOSTNAME_LENGTH) return false;
  if (value !== value.trim() || value !== value.toLowerCase()) return false;
  if (CONTROL_OR_WHITESPACE_PATTERN.test(value)) return false;
  if (value === "localhost" || value.endsWith(".localhost") || value.endsWith(".local")) return false;
  const labels = value.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!HOST_LABEL_PATTERN.test(label)) return false;
  }
  const maybeTld = Arr.last(labels);
  if (Option.isNone(maybeTld) || !HOST_TLD_PATTERN.test(maybeTld.value)) return false;
  try {
    const parsed = new URL(`https://${value}`);
    return parsed.hostname === value && parsed.host === value;
  } catch {
    return false;
  }
};

/** Whether `value` is a valid non-empty exact release version string without whitespace or control characters. */
export const isValidConnectorReleaseVersion = (value: string): boolean =>
  value.length > 0 && value.trim() === value && !CONTROL_OR_WHITESPACE_PATTERN.test(value);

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

const NonNegativeEpochMsSchema = Schema.Number.check(
  Schema.makeFilter((value) => (Number.isSafeInteger(value) && value >= 0 ? true : "updatedAt must be a non-negative safe integer")),
);

const ConnectorSlugSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    WEBHOOK_CONNECTOR_SLUG_PATTERN.test(value)
      ? true
      : `connector slug ${JSON.stringify(value)} must be a lowercase slug matching ${WEBHOOK_CONNECTOR_SLUG_PATTERN.source}`,
  ),
);

const ConnectorReleaseVersionSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    isValidConnectorReleaseVersion(value) ? true : `version ${JSON.stringify(value)} must be a non-empty release version without whitespace`,
  ),
);

/** Schema validating a single strict lowercase public hostname for `jive.connector.worker.allowedHosts`. */
export const WorkerAllowedHostSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    isValidAllowedHost(value) ? true : `allowedHost ${JSON.stringify(value)} must be a lowercase public hostname without scheme, path, port, wildcard, or IP`,
  ),
);

/** Schema validating a deduplicated list of allowed upstream egress hostnames. */
export const WorkerAllowedHostsSchema = Schema.Array(WorkerAllowedHostSchema).check(
  Schema.makeFilter((hosts) => {
    const seen = new Set<string>();
    for (const host of hosts) {
      if (seen.has(host)) {
        return `allowedHosts contains duplicate host ${JSON.stringify(host)}`;
      }
      seen.add(host);
    }
    return true;
  }),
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
  /** Package-relative POSIX path to the Worker's primary ES module (e.g. `"dist/worker/index.js"` or `"dist/worker.mjs"`). */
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
  /** Optional strict lowercase upstream egress hostname allowlist enforced by the Gateway `globalOutbound` handler. */
  allowedHosts: Schema.optionalKey(WorkerAllowedHostsSchema),
  /** Optional flag permitting a per-connection validated dynamic upstream host (e.g. Jira Cloud, Convex deployments). */
  allowsDynamicHost: Schema.optionalKey(Schema.Boolean),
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

/** Per-release readiness status recorded in `jive-sh/package-index` for index-confirmed CI deploys (`REQ-7`). */
export const ConnectorReleaseReadinessStatusSchema = Schema.Literals(CONNECTOR_RELEASE_READINESS_STATUSES);
export type ConnectorReleaseReadinessStatus = typeof ConnectorReleaseReadinessStatusSchema.Type;

/** Declarative `jive-sh/package-index` per-release readiness entry for one exact connector version. */
export const ConnectorReleaseReadinessSchema = Schema.Struct({
  /** Lowercase connector slug (e.g. `"github"`). */
  connector: ConnectorSlugSchema,
  /** Exact published npm package version (e.g. `"0.42.0"`). */
  version: ConnectorReleaseVersionSchema,
  /** Current ingestion/deployment readiness state in `jive-sh/package-index`. */
  status: ConnectorReleaseReadinessStatusSchema,
  /** Optional human-readable diagnostic summary (typically populated when `status` is `"failed"`). */
  reason: Schema.optionalKey(NonBlankStringSchema),
  /** Optional epoch millisecond timestamp when this status was recorded. */
  updatedAt: Schema.optionalKey(NonNegativeEpochMsSchema),
});
export type ConnectorReleaseReadiness = typeof ConnectorReleaseReadinessSchema.Type;

/** Per-release readiness map keyed by exact release version string, ensuring each map key matches `entry.version`. */
export const ConnectorReleaseReadinessMapSchema = Schema.Record(ConnectorReleaseVersionSchema, ConnectorReleaseReadinessSchema).check(
  Schema.makeFilter((releases) => {
    for (const [versionKey, entry] of Object.entries(releases)) {
      if (entry.version !== versionKey) {
        return `readiness map key ${JSON.stringify(versionKey)} does not match entry.version ${JSON.stringify(entry.version)}`;
      }
    }
    return true;
  }),
);
export type ConnectorReleaseReadinessMap = typeof ConnectorReleaseReadinessMapSchema.Type;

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

/** Returns the declared upstream egress host allowlist for a Worker bundle manifest, defaulting to `[]`. */
export const allowedHostsOf = (worker: Pick<WorkerBundleManifest, "allowedHosts">): ReadonlyArray<string> =>
  Option.getOrElse(Option.fromUndefinedOr(worker.allowedHosts), () => []);

/** Returns whether a Worker bundle manifest allows a per-connection validated dynamic host, defaulting to `false`. */
export const allowsDynamicHostOf = (worker: Pick<WorkerBundleManifest, "allowsDynamicHost">): boolean =>
  Option.getOrElse(Option.fromUndefinedOr(worker.allowsDynamicHost), () => false);

/**
 * Checks whether an upstream `host` is permitted by a Worker bundle manifest's `allowedHosts` and optional
 * `allowsDynamicHost` policy (always rejecting invalid/non-public hostnames).
 */
export const isHostAllowedForWorker = (input: {
  readonly worker: Pick<WorkerBundleManifest, "allowedHosts" | "allowsDynamicHost">;
  readonly host: string;
  readonly maybeDynamicHost: Option.Option<string>;
}): boolean => {
  if (!isValidAllowedHost(input.host)) return false;
  if (allowedHostsOf(input.worker).includes(input.host)) return true;
  if (!allowsDynamicHostOf(input.worker)) return false;
  return Option.exists(input.maybeDynamicHost, (dynamicHost) => isValidAllowedHost(dynamicHost) && dynamicHost === input.host);
};

/** Returns `true` iff a `package-index` readiness entry matches the exact expected connector and version with `status: "ready"`. */
export const isConnectorReleaseReady = (
  entry: ConnectorReleaseReadiness,
  expected: { readonly connector: string; readonly version: string },
): boolean => entry.status === "ready" && entry.connector === expected.connector && entry.version === expected.version;

/** Returns `true` iff the exact expected `(connector, version)` exists in a `package-index` readiness map with `status: "ready"`. */
export const isConnectorReleaseReadyInMap = (
  releases: ConnectorReleaseReadinessMap,
  expected: { readonly connector: string; readonly version: string },
): boolean => Option.exists(Record.get(releases, expected.version), (entry) => isConnectorReleaseReady(entry, expected));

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

/** Decodes an unknown value into a validated {@link ConnectorReleaseReadiness}, throwing on schema failure. */
export const decodeConnectorReleaseReadiness = Schema.decodeUnknownSync(ConnectorReleaseReadinessSchema);

/** Encodes a {@link ConnectorReleaseReadiness} into its validated JSON-serializable form. */
export const encodeConnectorReleaseReadiness = Schema.encodeSync(ConnectorReleaseReadinessSchema);

/** Validates an unknown value against {@link ConnectorReleaseReadinessSchema}. */
export const validateConnectorReleaseReadiness = (value: unknown): Result.Result<ConnectorReleaseReadiness, string> =>
  Result.mapError(Schema.decodeUnknownResult(ConnectorReleaseReadinessSchema)(value), (error) => error.message);

/** Decodes an unknown value into a validated {@link ConnectorReleaseReadinessMap}, throwing on schema failure. */
export const decodeConnectorReleaseReadinessMap = Schema.decodeUnknownSync(ConnectorReleaseReadinessMapSchema);

/** Encodes a {@link ConnectorReleaseReadinessMap} into its validated JSON-serializable form. */
export const encodeConnectorReleaseReadinessMap = Schema.encodeSync(ConnectorReleaseReadinessMapSchema);

/** Validates an unknown value against {@link ConnectorReleaseReadinessMapSchema}. */
export const validateConnectorReleaseReadinessMap = (value: unknown): Result.Result<ConnectorReleaseReadinessMap, string> =>
  Result.mapError(Schema.decodeUnknownResult(ConnectorReleaseReadinessMapSchema)(value), (error) => error.message);
