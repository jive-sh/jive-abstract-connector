import { Array as Arr, Option, Record, Result, Schema, Struct } from "effect";
import { WEBHOOK_CONNECTOR_SLUG_PATTERN, WebhookIngressDescriptorSchema } from "../webhook-ingress";

/**
 * Single-source manifest contract for Cloudflare Dynamic Worker (`env.LOADER`) connectors emitted into `package.json`
 * under `jive.connector.runtime` and `jive.connector.worker`, plus the `jive-sh/package-index/index.json` per-release
 * readiness contract (`connectorReleases`) supporting index-confirmed CI deploys (`REQ-7`).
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

/** Permitted `mainModule` paths for a pre-bundled Dynamic Worker ESM connector tarball. */
export const WORKER_MAIN_MODULES = ["dist/worker.mjs", "./dist/worker.mjs"] as const;

/** Maximum number of entries allowed in `jive.connector.worker.allowedHosts`. */
export const MAX_WORKER_ALLOWED_HOSTS = 64;

/** Legacy or privileged Worker manifest keys explicitly forbidden under the zero-binding Dynamic Workers contract. */
export const FORBIDDEN_WORKER_MANIFEST_FIELDS = ["bindings", "scriptName", "entrypoint", "readinessPath", "additionalModules"] as const;

/** Strict Schema parse options rejecting any excess property on Worker manifest and package-index schemas. */
export const WORKER_MANIFEST_STRICT_PARSE_OPTIONS = { onExcessProperty: "error" } as const;

/** Supported per-release readiness statuses published in `jive-sh/package-index/index.json` under `connectorReleases`. */
export const CONNECTOR_RELEASE_READINESS_STATUSES = ["ready", "failed", "superseded"] as const;

const WORKER_CONNECTOR_DEFAULT_RPC_PATH = "/rpc";
const WORKER_COMPATIBILITY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const WORKER_READINESS_PATH_PATTERN = /^\/[^\s?#]+$/;
const HOST_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST_TLD_PATTERN = /^(?:[a-z]{2,}|xn--[a-z0-9-]{1,59}[a-z0-9])$/;
const BUNDLE_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_HOSTNAME_LENGTH = 253;
const CONTROL_OR_WHITESPACE_PATTERN = /[\s\p{Cc}]/u;
const RESERVED_HOSTNAME_TLDS: ReadonlySet<string> = new Set([
  "localhost",
  "internal",
  "local",
  "localdomain",
  "intranet",
  "corp",
  "lan",
  "home",
  "arpa",
  "invalid",
]);

/**
 * Whether `value` is a strict lowercase public DNS hostname (no wildcards): rejects schemes, paths, ports, userinfo,
 * wildcards, IPv4/IPv6/hex/decimal IPs, reserved private/special-use TLDs (`localhost`, `.localhost`, `.internal`,
 * `.local`, `.localdomain`, `.intranet`, `.corp`, `.lan`, `.home`, `.arpa`, `.invalid`), uppercase, whitespace/CRLF,
 * empty labels, leading/trailing dots or hyphens, underscores, and oversized labels.
 */
export const isValidPublicHostname = (value: string): boolean => {
  if (value.length === 0 || value.length > MAX_HOSTNAME_LENGTH) return false;
  if (value !== value.trim() || value !== value.toLowerCase()) return false;
  if (CONTROL_OR_WHITESPACE_PATTERN.test(value)) return false;
  const labels = value.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!HOST_LABEL_PATTERN.test(label)) return false;
  }
  const maybeTld = Arr.last(labels);
  if (Option.isNone(maybeTld) || !HOST_TLD_PATTERN.test(maybeTld.value) || RESERVED_HOSTNAME_TLDS.has(maybeTld.value)) return false;
  try {
    const parsed = new URL(`https://${value}`);
    return parsed.hostname === value && parsed.host === value;
  } catch {
    return false;
  }
};

/**
 * Whether `value` is a valid `jive.connector.worker.allowedHosts` entry: either a strict lowercase public DNS hostname
 * (`api.github.com`) or a single-level wildcard (`*.example.com`, `*.atlassian.net`). Rejects bare `*`, `*.tld`,
 * multi-level or partial wildcards (`*.*.example.com`, `a.*.example.com`), IPs, reserved private/special-use TLDs
 * (`localhost`, `.internal`, `.local`, `.localdomain`, `.intranet`, `.corp`, `.lan`, `.home`, `.arpa`, `.invalid`),
 * schemes, paths, ports, uppercase, and whitespace/CRLF.
 */
export const isValidAllowedHost = (value: string): boolean => {
  if (value.length === 0 || value.length > MAX_HOSTNAME_LENGTH) return false;
  if (value.startsWith("*.")) {
    return isValidPublicHostname(value.slice(2));
  }
  return isValidPublicHostname(value);
};

/**
 * Whether a concrete request `hostname` matches a validated `allowedHosts` entry (exact match or single-level
 * `*.example.com` wildcard matching exactly one DNS label).
 */
export const matchesAllowedHost = (pattern: string, hostname: string): boolean => {
  if (!isValidAllowedHost(pattern) || !isValidPublicHostname(hostname)) return false;
  if (!pattern.startsWith("*.")) return pattern === hostname;
  const suffix = pattern.slice(1);
  if (!hostname.endsWith(suffix)) return false;
  const prefix = hostname.slice(0, hostname.length - suffix.length);
  return prefix.length > 0 && !prefix.includes(".");
};

/** Whether `value` is one of the allowed pre-bundled Worker main module paths (`"dist/worker.mjs"` or `"./dist/worker.mjs"`). */
export const isValidWorkerMainModule = (value: string): boolean => value === "dist/worker.mjs" || value === "./dist/worker.mjs";

/** Whether `value` is a valid non-empty exact release version string without whitespace or control characters. */
export const isValidConnectorReleaseVersion = (value: string): boolean =>
  value.length > 0 && value.trim() === value && !CONTROL_OR_WHITESPACE_PATTERN.test(value);

/** Whether `value` is a lowercase 64-character hexadecimal SHA-256 digest. */
export const isValidBundleSha256 = (value: string): boolean => BUNDLE_SHA256_PATTERN.test(value);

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

/** Whether `value` is a valid ISO-8601 timestamp with explicit timezone offset or `Z`. */
export const isValidReleaseUpdatedAt = (value: string): boolean => {
  if (!ISO_TIMESTAMP_PATTERN.test(value)) return false;
  if (!isValidWorkerCompatibilityDate(value.slice(0, 10))) return false;
  return !Number.isNaN(Date.parse(value));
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

const ConnectorReleaseVersionSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    isValidConnectorReleaseVersion(value) ? true : `version ${JSON.stringify(value)} must be a non-empty release version without whitespace`,
  ),
);

const BundleSha256Schema = Schema.String.check(
  Schema.makeFilter((value) => (isValidBundleSha256(value) ? true : `bundleSha256 ${JSON.stringify(value)} must be a 64-character lowercase hex SHA-256`)),
);

const ReleaseUpdatedAtSchema = Schema.String.check(
  Schema.makeFilter((value) => (isValidReleaseUpdatedAt(value) ? true : `updatedAt ${JSON.stringify(value)} must be a valid ISO-8601 timestamp`)),
);

/** Schema validating a pre-bundled Worker main module path (`"dist/worker.mjs"` or `"./dist/worker.mjs"`). */
export const WorkerMainModuleSchema = Schema.Literals(WORKER_MAIN_MODULES);
export type WorkerMainModule = typeof WorkerMainModuleSchema.Type;

/** Schema validating a single `allowedHosts` entry (strict lowercase public DNS hostname or single-level `*.example.com`). */
export const WorkerAllowedHostSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    isValidAllowedHost(value)
      ? true
      : `allowedHost ${JSON.stringify(value)} must be a lowercase public hostname or single-level *.example.com wildcard without scheme, path, port, or IP`,
  ),
);

/** Schema validating `<= 64` unique allowed upstream egress host patterns. */
export const WorkerAllowedHostsSchema = Schema.Array(WorkerAllowedHostSchema).check(
  Schema.makeFilter((hosts) => {
    if (hosts.length > MAX_WORKER_ALLOWED_HOSTS) {
      return `allowedHosts must contain at most ${MAX_WORKER_ALLOWED_HOSTS} entries (got ${hosts.length})`;
    }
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

const forbiddenWorkerManifestFields = Struct.Record(FORBIDDEN_WORKER_MANIFEST_FIELDS, Schema.optionalKey(Schema.Never));

/** Execution runtime declared under `jive.connector.runtime`. */
export const ConnectorRuntimeSchema = Schema.Literals(CONNECTOR_RUNTIMES);
export type ConnectorRuntime = typeof ConnectorRuntimeSchema.Type;

/**
 * Cloudflare Dynamic Workers (`env.LOADER`) zero-binding bundle metadata declared under `jive.connector.worker`.
 *
 * Strictly rejects `bindings`, `scriptName`, `entrypoint`, `readinessPath`, `additionalModules`, and any other excess
 * property when decoded with {@link WORKER_MANIFEST_STRICT_PARSE_OPTIONS}.
 */
export const WorkerBundleManifestSchema = Schema.Struct({
  /** Lowercase connector slug (e.g. `"github"`, `"npm"`). */
  connector: ConnectorSlugSchema,
  /** Package-relative path to the pre-bundled ESM Worker module (`"dist/worker.mjs"` or `"./dist/worker.mjs"`). */
  mainModule: WorkerMainModuleSchema,
  /** Cloudflare Workers runtime compatibility date (`YYYY-MM-DD`). */
  compatibilityDate: WorkerCompatibilityDateSchema,
  /** Optional Cloudflare Workers runtime compatibility flags (e.g. `["nodejs_compat"]`). */
  compatibilityFlags: Schema.optionalKey(WorkerCompatibilityFlagsSchema),
  /** Strict upstream egress allowlist (`<= 64` unique public hostnames or single-level `*.example.com` wildcards). */
  allowedHosts: WorkerAllowedHostsSchema,
  /** Optional flag opting into verified per-connection dynamic hosts (e.g. Jira Cloud, Convex deployments). Defaults to `false`. */
  allowDynamicConnectionHost: Schema.optionalKey(Schema.Boolean),
  ...forbiddenWorkerManifestFields,
});
export type WorkerBundleManifest = typeof WorkerBundleManifestSchema.Type;

/** Reusable optional `runtime` and `worker` struct fields shared by `ConnectorRuntimeMetadataSchema` and `ConnectorManifestSchema`. */
export const OptionalConnectorRuntimeFields = Schema.Struct({
  /** Optional execution runtime (`"cloudflare-worker"` or `"convex-component"`). Defaults to `"convex-component"` when omitted. */
  runtime: Schema.optionalKey(ConnectorRuntimeSchema),
  /** Optional Cloudflare Worker bundle manifest. Required when `runtime` is `"cloudflare-worker"`, forbidden otherwise. */
  worker: Schema.optionalKey(WorkerBundleManifestSchema),
});

const ConnectorRuntimeConsistencyStruct = Schema.Struct({
  ...OptionalConnectorRuntimeFields.fields,
  /** Optional validated secret-free webhook ingress contract whose `connector` slug must match `worker.connector` when present. */
  webhookIngress: Schema.optionalKey(WebhookIngressDescriptorSchema),
});

type ConnectorRuntimeConsistencyFields = typeof ConnectorRuntimeConsistencyStruct.Type;

/**
 * Enforces cross-field consistency on `jive.connector`:
 * 1. `jive.connector.worker` is present if and only if `jive.connector.runtime` is `"cloudflare-worker"`.
 * 2. When both `jive.connector.worker` and `jive.connector.webhookIngress` are present, their `connector` slugs match.
 */
export const validateConnectorRuntimeConsistency = (metadata: ConnectorRuntimeConsistencyFields): true | string => {
  const maybeRuntime = Option.fromUndefinedOr(metadata.runtime);
  const maybeWorker = Option.fromUndefinedOr(metadata.worker);
  if (Option.contains(maybeRuntime, "cloudflare-worker") && Option.isNone(maybeWorker)) {
    return 'jive.connector.worker is required when jive.connector.runtime is "cloudflare-worker"';
  }
  if (Option.isSome(maybeWorker) && !Option.contains(maybeRuntime, "cloudflare-worker")) {
    return 'jive.connector.worker requires jive.connector.runtime to be "cloudflare-worker"';
  }
  const maybeWebhookIngress = Option.fromUndefinedOr(metadata.webhookIngress);
  if (Option.isSome(maybeWorker) && Option.isSome(maybeWebhookIngress) && maybeWebhookIngress.value.connector !== maybeWorker.value.connector) {
    const webhookSlug = JSON.stringify(maybeWebhookIngress.value.connector);
    const workerSlug = JSON.stringify(maybeWorker.value.connector);
    return `jive.connector.webhookIngress.connector ${webhookSlug} must match jive.connector.worker.connector ${workerSlug}`;
  }
  return true;
};

/**
 * Validated runtime, Worker bundle, and optional webhook ingress metadata slice of `jive.connector` in a published
 * `package.json`. Accepts legacy Convex component manifests that omit `runtime` and `worker`.
 */
export const ConnectorRuntimeMetadataSchema = ConnectorRuntimeConsistencyStruct.check(Schema.makeFilter(validateConnectorRuntimeConsistency));
export type ConnectorRuntimeMetadata = typeof ConnectorRuntimeMetadataSchema.Type;

/** Secret-free JSON payload returned with HTTP 200 by a Worker connector's readiness/version probe. */
export const WorkerReadinessResponseSchema = Schema.Struct({
  ok: Schema.Literal(true),
  version: NonBlankStringSchema,
  connector: ConnectorSlugSchema,
});
export type WorkerReadinessResponse = typeof WorkerReadinessResponseSchema.Type;

/** Per-release readiness status recorded in `jive-sh/package-index/index.json` under `connectorReleases` (`REQ-7`). */
export const ConnectorReleaseReadinessStatusSchema = Schema.Literals(CONNECTOR_RELEASE_READINESS_STATUSES);
export type ConnectorReleaseReadinessStatus = typeof ConnectorReleaseReadinessStatusSchema.Type;

/** Declarative `jive-sh/package-index/index.json` per-release readiness entry for one exact connector version. */
export const ConnectorReleaseReadinessSchema = Schema.Struct({
  /** Current ingestion/deployment readiness state (`"ready"`, `"failed"`, or `"superseded"`). */
  status: ConnectorReleaseReadinessStatusSchema,
  /** Optional lowercase 64-character hex SHA-256 digest of the ingested `dist/worker.mjs` bundle. */
  bundleSha256: Schema.optionalKey(BundleSha256Schema),
  /** ISO-8601 timestamp when this release readiness entry was recorded. */
  updatedAt: ReleaseUpdatedAtSchema,
});
export type ConnectorReleaseReadiness = typeof ConnectorReleaseReadinessSchema.Type;

/** Per-release readiness map (`connectorReleases`) keyed by exact release version string in `jive-sh/package-index/index.json`. */
export const ConnectorReleaseReadinessMapSchema = Schema.Record(ConnectorReleaseVersionSchema, ConnectorReleaseReadinessSchema);
export type ConnectorReleaseReadinessMap = typeof ConnectorReleaseReadinessMapSchema.Type;

/** Returns the effective connector runtime, defaulting omitted `runtime` to `"convex-component"` for backward compatibility. */
export const connectorRuntimeOf = (metadata: Pick<ConnectorRuntimeMetadata, "runtime">): ConnectorRuntime =>
  Option.getOrElse(Option.fromUndefinedOr(metadata.runtime), () => DEFAULT_CONNECTOR_RUNTIME);

/** Returns the declared upstream egress host allowlist for a Worker bundle manifest. */
export const allowedHostsOf = (worker: Pick<WorkerBundleManifest, "allowedHosts">): ReadonlyArray<string> => worker.allowedHosts;

/** Returns whether a Worker bundle manifest opts into verified per-connection dynamic hosts, defaulting to `false`. */
export const allowsDynamicConnectionHostOf = (worker: Pick<WorkerBundleManifest, "allowDynamicConnectionHost">): boolean =>
  Option.getOrElse(Option.fromUndefinedOr(worker.allowDynamicConnectionHost), () => false);

/** Checks whether a concrete upstream `hostname` is permitted by a Worker bundle manifest's `allowedHosts`. */
export const isHostAllowedForWorker = (worker: Pick<WorkerBundleManifest, "allowedHosts">, hostname: string): boolean =>
  isValidPublicHostname(hostname) && worker.allowedHosts.some((pattern) => matchesAllowedHost(pattern, hostname));

/** Returns `true` iff a `package-index` `connectorReleases` entry has `status: "ready"`. */
export const isConnectorReleaseReady = (entry: ConnectorReleaseReadiness): boolean => entry.status === "ready";

/** Returns `true` iff the exact `version` exists in a `package-index` `connectorReleases` map with `status: "ready"`. */
export const isConnectorReleaseReadyInMap = (connectorReleases: ConnectorReleaseReadinessMap, version: string): boolean =>
  Option.exists(Record.get(connectorReleases, version), isConnectorReleaseReady);

/** Decodes an unknown value into a validated {@link WorkerBundleManifest} with strict excess-property rejection. */
export const decodeWorkerBundleManifest = Schema.decodeUnknownSync(WorkerBundleManifestSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS);

/** Encodes a {@link WorkerBundleManifest} into its validated JSON-serializable manifest form. */
export const encodeWorkerBundleManifest = Schema.encodeSync(WorkerBundleManifestSchema);

/** Validates an unknown value against {@link WorkerBundleManifestSchema} with strict excess-property rejection. */
export const validateWorkerBundleManifest = (value: unknown): Result.Result<WorkerBundleManifest, string> =>
  Result.mapError(Schema.decodeUnknownResult(WorkerBundleManifestSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS)(value), (error) => error.message);

/** Decodes an unknown runtime metadata block into a validated {@link ConnectorRuntimeMetadata} with strict excess-property rejection. */
export const decodeConnectorRuntimeMetadata = Schema.decodeUnknownSync(ConnectorRuntimeMetadataSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS);

/** Encodes a {@link ConnectorRuntimeMetadata} into its validated JSON-serializable manifest form. */
export const encodeConnectorRuntimeMetadata = Schema.encodeSync(ConnectorRuntimeMetadataSchema);

/** Validates an unknown runtime metadata block against {@link ConnectorRuntimeMetadataSchema} with strict excess-property rejection. */
export const validateConnectorRuntimeMetadata = (value: unknown): Result.Result<ConnectorRuntimeMetadata, string> =>
  Result.mapError(Schema.decodeUnknownResult(ConnectorRuntimeMetadataSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS)(value), (error) => error.message);

/** Decodes an unknown JSON response body into a validated {@link WorkerReadinessResponse}, throwing on schema failure. */
export const decodeWorkerReadinessResponse = Schema.decodeUnknownSync(WorkerReadinessResponseSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS);

/** Encodes a {@link WorkerReadinessResponse} into its validated JSON payload form. */
export const encodeWorkerReadinessResponse = Schema.encodeSync(WorkerReadinessResponseSchema);

/** Validates an unknown JSON response body against {@link WorkerReadinessResponseSchema}. */
export const validateWorkerReadinessResponse = (value: unknown): Result.Result<WorkerReadinessResponse, string> =>
  Result.mapError(Schema.decodeUnknownResult(WorkerReadinessResponseSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS)(value), (error) => error.message);

/** Decodes an unknown value into a validated {@link ConnectorReleaseReadiness} with strict excess-property rejection. */
export const decodeConnectorReleaseReadiness = Schema.decodeUnknownSync(ConnectorReleaseReadinessSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS);

/** Encodes a {@link ConnectorReleaseReadiness} into its validated JSON-serializable form. */
export const encodeConnectorReleaseReadiness = Schema.encodeSync(ConnectorReleaseReadinessSchema);

/** Validates an unknown value against {@link ConnectorReleaseReadinessSchema} with strict excess-property rejection. */
export const validateConnectorReleaseReadiness = (value: unknown): Result.Result<ConnectorReleaseReadiness, string> =>
  Result.mapError(Schema.decodeUnknownResult(ConnectorReleaseReadinessSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS)(value), (error) => error.message);

/** Decodes an unknown value into a validated {@link ConnectorReleaseReadinessMap} with strict excess-property rejection. */
export const decodeConnectorReleaseReadinessMap = Schema.decodeUnknownSync(ConnectorReleaseReadinessMapSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS);

/** Encodes a {@link ConnectorReleaseReadinessMap} into its validated JSON-serializable form. */
export const encodeConnectorReleaseReadinessMap = Schema.encodeSync(ConnectorReleaseReadinessMapSchema);

/** Validates an unknown value against {@link ConnectorReleaseReadinessMapSchema} with strict excess-property rejection. */
export const validateConnectorReleaseReadinessMap = (value: unknown): Result.Result<ConnectorReleaseReadinessMap, string> =>
  Result.mapError(Schema.decodeUnknownResult(ConnectorReleaseReadinessMapSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS)(value), (error) => error.message);
