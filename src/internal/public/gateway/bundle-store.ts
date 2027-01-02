import { Option, Predicate, Schema } from "effect";
import { WEBHOOK_CONNECTOR_SLUG_PATTERN } from "../webhook-ingress";
import { sha256Hex } from "./auth";
import { normalizeAllowedHostPattern } from "./global-outbound";
import type { SqlDatabase } from "./mapping";
import { GATEWAY_READINESS_PACKAGE_NAME_PATTERN } from "./readiness-handler";

/**
 * Immutable Cloudflare R2 (`CONNECTOR_BUNDLES`) + D1 (`connector_bundles`) bundle store for Dynamic Workers (`env.LOADER`),
 * schema-locked with `jive-sh/edge#2`.
 */

export const GATEWAY_DYNAMIC_VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,128}$/;
export const GATEWAY_DYNAMIC_COMPATIBILITY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const GATEWAY_CONNECTOR_BUNDLES_R2_BINDING = "CONNECTOR_BUNDLES" as const;
export const GATEWAY_CONNECTOR_BUNDLE_MAIN_MODULE = "worker.mjs" as const;
export const GATEWAY_BUNDLE_SHA256_PATTERN = /^[0-9a-f]{64}$/;

const MAX_NPM_PACKAGE_NAME_LENGTH = 214;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const parseJsonUnknown = (text: string): unknown => JSON.parse(text);

/** Immutable connector ESM bundle metadata loaded by the trusted Gateway. */
export interface ConnectorIsolateBundle {
  readonly connector: string;
  readonly version: string;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: ReadonlyArray<string>;
  readonly mainModule: string;
  readonly modules: Readonly<Record<string, string>>;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly allowDynamicConnectionHost: boolean;
}

/** Authoritative Cloudflare D1 DDL for immutable connector ESM bundles stored in R2 (`CONNECTOR_BUNDLES`). */
export const GATEWAY_CONNECTOR_BUNDLES_D1_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS connector_bundles (
  package_name TEXT NOT NULL,
  version TEXT NOT NULL,
  connector TEXT NOT NULL,
  r2_key TEXT,
  bundle_sha256 TEXT,
  manifest_json TEXT,
  allowed_hosts_json TEXT,
  webhook_ingress_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('ready', 'failed', 'superseded')),
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (package_name, version),
  CHECK (status = 'failed' OR (r2_key IS NOT NULL AND bundle_sha256 IS NOT NULL AND manifest_json IS NOT NULL AND allowed_hosts_json IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_connector_bundles_connector_status
  ON connector_bundles (connector, status, updated_at DESC);`;

const FIND_CONNECTOR_BUNDLE_SQL = `SELECT
  package_name, version, connector, r2_key, bundle_sha256, manifest_json,
  allowed_hosts_json, webhook_ingress_json, status, error_message, created_at, updated_at
FROM connector_bundles
WHERE package_name = ? AND version = ?
LIMIT 1`;

const FIND_LATEST_LOADABLE_BUNDLE_BY_CONNECTOR_SQL = `SELECT
  package_name, version, connector, r2_key, bundle_sha256, manifest_json,
  allowed_hosts_json, webhook_ingress_json, status, error_message, created_at, updated_at
FROM connector_bundles
WHERE connector = ? AND status IN ('ready', 'superseded')
ORDER BY CASE WHEN status = 'ready' THEN 0 ELSE 1 END ASC, updated_at DESC, version DESC
LIMIT 1`;

export const ConnectorBundleStatusSchema = Schema.Literals(["ready", "failed", "superseded"]);
export type ConnectorBundleStatus = typeof ConnectorBundleStatusSchema.Type;

/** Returns `true` iff `status` is an immutable loadable bundle status (`"ready"` or `"superseded"`); refuses `"failed"`. */
export function isLoadableConnectorBundleStatus(status: ConnectorBundleStatus): boolean {
  return status === "ready" || status === "superseded";
}

export interface FormatConnectorBundleR2KeyInput {
  readonly packageName: string;
  readonly version: string;
  readonly bundleSha256: string;
}

const isValidBundlePackageName = (value: string): boolean => {
  if (value.length === 0 || value.length > MAX_NPM_PACKAGE_NAME_LENGTH || value.includes("..")) {
    return false;
  }
  return GATEWAY_READINESS_PACKAGE_NAME_PATTERN.test(value);
};

const isValidBundleVersion = (value: string): boolean => {
  if (value.includes("..")) {
    return false;
  }
  return GATEWAY_DYNAMIC_VERSION_PATTERN.test(value);
};

/** Formats the canonical immutable R2 key `connectors/${packageName}/${version}/${bundleSha256}/worker.mjs`. */
export function formatConnectorBundleR2Key(input: FormatConnectorBundleR2KeyInput): string {
  if (!isValidBundlePackageName(input.packageName)) {
    throw new Error("Invalid connector bundle packageName");
  }
  if (!isValidBundleVersion(input.version)) {
    throw new Error("Invalid connector bundle version");
  }
  if (!GATEWAY_BUNDLE_SHA256_PATTERN.test(input.bundleSha256)) {
    throw new Error("Invalid connector bundle bundleSha256");
  }
  return `connectors/${input.packageName}/${input.version}/${input.bundleSha256}/${GATEWAY_CONNECTOR_BUNDLE_MAIN_MODULE}`;
}

export interface LoadableConnectorBundleRecord {
  readonly packageName: string;
  readonly version: string;
  readonly connector: string;
  readonly r2Key: string;
  readonly bundleSha256: string;
  readonly manifestJson: string;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly maybeWebhookIngressJson: Option.Option<string>;
  readonly status: "ready" | "superseded";
  readonly maybeErrorMessage: Option.Option<string>;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface FailedConnectorBundleRecord {
  readonly packageName: string;
  readonly version: string;
  readonly connector: string;
  readonly maybeR2Key: Option.Option<string>;
  readonly maybeBundleSha256: Option.Option<string>;
  readonly maybeManifestJson: Option.Option<string>;
  readonly maybeAllowedHosts: Option.Option<ReadonlyArray<string>>;
  readonly maybeWebhookIngressJson: Option.Option<string>;
  readonly status: "failed";
  readonly maybeErrorMessage: Option.Option<string>;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type ConnectorBundleRecord = LoadableConnectorBundleRecord | FailedConnectorBundleRecord;

const filterBundlePackageName = (value: string): boolean | string => {
  return isValidBundlePackageName(value) ? true : `package_name ${JSON.stringify(value)} is invalid`;
};

const filterBundleVersion = (value: string): boolean | string => {
  return isValidBundleVersion(value) ? true : `version ${JSON.stringify(value)} is invalid`;
};

const filterBundleConnector = (value: string): boolean | string => {
  return WEBHOOK_CONNECTOR_SLUG_PATTERN.test(value) ? true : `connector ${JSON.stringify(value)} is invalid`;
};

const filterBundleSha256 = (value: string): boolean | string => {
  return GATEWAY_BUNDLE_SHA256_PATTERN.test(value) ? true : `bundle_sha256 ${JSON.stringify(value)} must be 64 lowercase hex chars`;
};

const BundlePackageNameSchema = Schema.String.check(Schema.makeFilter(filterBundlePackageName));
const BundleVersionSchema = Schema.String.check(Schema.makeFilter(filterBundleVersion));
const BundleConnectorSlugSchema = Schema.String.check(Schema.makeFilter(filterBundleConnector));
const BundleSha256Schema = Schema.String.check(Schema.makeFilter(filterBundleSha256));
const BundleNonBlankStringSchema = Schema.String.check(Schema.makeFilter((value) => (value.trim().length > 0 ? true : "must be a non-empty string")));
const BundleFiniteNumberSchema = Schema.Number.check(Schema.makeFilter((value) => (Number.isFinite(value) ? true : "must be a finite number")));

const ConnectorBundleBaseRowSchema = Schema.Struct({
  package_name: BundlePackageNameSchema,
  version: BundleVersionSchema,
  connector: BundleConnectorSlugSchema,
  status: ConnectorBundleStatusSchema,
  created_at: BundleFiniteNumberSchema,
  updated_at: BundleFiniteNumberSchema,
});

const ConnectorBundleLoadableFieldsSchema = Schema.Struct({
  r2_key: BundleNonBlankStringSchema,
  bundle_sha256: BundleSha256Schema,
  manifest_json: BundleNonBlankStringSchema,
  allowed_hosts_json: BundleNonBlankStringSchema,
});

const decodeConnectorBundleBaseRow = Schema.decodeUnknownSync(ConnectorBundleBaseRowSchema);
const decodeConnectorBundleLoadableFields = Schema.decodeUnknownSync(ConnectorBundleLoadableFieldsSchema);
const AllowedHostsArraySchema = Schema.Array(Schema.String);
const decodeAllowedHostsArray = Schema.decodeUnknownSync(AllowedHostsArraySchema);

const readOptionalNullableStringField = (rawRow: object, key: string): Option.Option<string> => {
  for (const [entryKey, rawValue] of Object.entries(rawRow)) {
    if (entryKey !== key) {
      continue;
    }
    const maybeValue = Option.fromNullishOr(rawValue);
    if (Option.isNone(maybeValue)) {
      return Option.none();
    }
    if (typeof maybeValue.value !== "string") {
      throw new Error(`Expected string or empty value for ${key}`);
    }
    const trimmed = maybeValue.value.trim();
    return trimmed.length > 0 ? Option.some(maybeValue.value) : Option.none();
  }
  return Option.none();
};

const parseValidJsonString = (rawJson: string, label: string): unknown => {
  try {
    return parseJsonUnknown(rawJson);
  } catch {
    throw new Error(`Invalid JSON in ${label}`);
  }
};

const decodeNormalizedAllowedHostsJson = (rawAllowedHostsJson: string): ReadonlyArray<string> => {
  const rawAllowedHosts = decodeAllowedHostsArray(parseValidJsonString(rawAllowedHostsJson, "allowed_hosts_json"));
  const normalizedAllowedHosts: Array<string> = [];
  for (const hostPattern of rawAllowedHosts) {
    const maybeRule = normalizeAllowedHostPattern(hostPattern);
    if (Option.isNone(maybeRule)) {
      throw new Error(`Invalid allowed_hosts_json entry ${JSON.stringify(hostPattern)}`);
    }
    normalizedAllowedHosts.push(maybeRule.value.kind === "exact" ? maybeRule.value.host : `*.${maybeRule.value.baseDomain}`);
  }
  return normalizedAllowedHosts;
};

/**
 * Strictly decodes and validates a D1 `connector_bundles` row.
 * For `"failed"` rows, `r2_key`, `bundle_sha256`, `manifest_json`, and `allowed_hosts_json` may be SQL `NULL` (zero R2
 * writes on failed ingestion). For `"ready"` and `"superseded"` rows, all four columns are required and validated
 * against canonical `r2_key` and `allowed_hosts_json` rules.
 */
export function decodeConnectorBundleRow(rawRow: unknown): ConnectorBundleRecord {
  if (!Predicate.isObject(rawRow) || Array.isArray(rawRow)) {
    throw new Error("connector_bundles row must be an object");
  }
  const base = decodeConnectorBundleBaseRow(rawRow);
  const maybeWebhookIngressJson = readOptionalNullableStringField(rawRow, "webhook_ingress_json");
  const maybeErrorMessage = readOptionalNullableStringField(rawRow, "error_message");

  if (base.status === "failed") {
    const maybeR2Key = readOptionalNullableStringField(rawRow, "r2_key");
    const maybeBundleSha256 = readOptionalNullableStringField(rawRow, "bundle_sha256");
    const maybeManifestJson = readOptionalNullableStringField(rawRow, "manifest_json");
    const maybeRawAllowedHostsJson = readOptionalNullableStringField(rawRow, "allowed_hosts_json");
    let maybeAllowedHosts = Option.none<ReadonlyArray<string>>();
    if (Option.isSome(maybeRawAllowedHostsJson)) {
      try {
        maybeAllowedHosts = Option.some(decodeNormalizedAllowedHostsJson(maybeRawAllowedHostsJson.value));
      } catch {
        maybeAllowedHosts = Option.none();
      }
    }
    return {
      packageName: base.package_name,
      version: base.version,
      connector: base.connector,
      maybeR2Key,
      maybeBundleSha256,
      maybeManifestJson,
      maybeAllowedHosts,
      maybeWebhookIngressJson,
      status: "failed",
      maybeErrorMessage,
      createdAt: base.created_at,
      updatedAt: base.updated_at,
    };
  }

  const loadable = decodeConnectorBundleLoadableFields(rawRow);
  const expectedR2Key = formatConnectorBundleR2Key({
    packageName: base.package_name,
    version: base.version,
    bundleSha256: loadable.bundle_sha256,
  });
  if (loadable.r2_key !== expectedR2Key) {
    throw new Error("connector_bundles r2_key does not match canonical package_name/version/bundle_sha256 key");
  }

  parseValidJsonString(loadable.manifest_json, "manifest_json");
  const normalizedAllowedHosts = decodeNormalizedAllowedHostsJson(loadable.allowed_hosts_json);
  if (Option.isSome(maybeWebhookIngressJson)) {
    parseValidJsonString(maybeWebhookIngressJson.value, "webhook_ingress_json");
  }

  return {
    packageName: base.package_name,
    version: base.version,
    connector: base.connector,
    r2Key: loadable.r2_key,
    bundleSha256: loadable.bundle_sha256,
    manifestJson: loadable.manifest_json,
    allowedHosts: normalizedAllowedHosts,
    maybeWebhookIngressJson,
    status: base.status,
    maybeErrorMessage,
    createdAt: base.created_at,
    updatedAt: base.updated_at,
  };
}

/** Minimal structural subset of a Cloudflare R2 object returned by `CONNECTOR_BUNDLES.get(key)`. */
export interface R2BundleObject {
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** Minimal structural subset of Cloudflare's `CONNECTOR_BUNDLES` R2 bucket binding. */
export interface R2BundleBucket {
  get(key: string): Promise<unknown>;
}

export interface ConnectorBundleLoadOk {
  readonly status: "ok";
  readonly record: LoadableConnectorBundleRecord;
  readonly bundle: ConnectorIsolateBundle;
}

export interface ConnectorBundleLoadNotFound {
  readonly status: "not_found";
}

export interface ConnectorBundleLoadRefusedFailed {
  readonly status: "refused_failed_bundle";
  readonly record: FailedConnectorBundleRecord;
}

export interface ConnectorBundleLoadInvalidRecord {
  readonly status: "invalid_record";
}

export interface ConnectorBundleLoadObjectMissing {
  readonly status: "r2_object_missing";
}

export interface ConnectorBundleLoadIntegrityMismatch {
  readonly status: "integrity_mismatch";
}

export type ConnectorBundleLoadResult =
  | ConnectorBundleLoadOk
  | ConnectorBundleLoadNotFound
  | ConnectorBundleLoadRefusedFailed
  | ConnectorBundleLoadInvalidRecord
  | ConnectorBundleLoadObjectMissing
  | ConnectorBundleLoadIntegrityMismatch;

export interface ConnectorBundleStore {
  findBundleRecord(packageName: string, version: string): Promise<Option.Option<ConnectorBundleRecord>>;
  findLatestLoadableBundleRecordByConnector(connector: string): Promise<Option.Option<ConnectorBundleRecord>>;
  loadIsolateBundle(packageName: string, version: string): Promise<ConnectorBundleLoadResult>;
}

export interface D1R2ConnectorBundleStoreDeps {
  readonly db: SqlDatabase;
  readonly bucket: R2BundleBucket;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: ReadonlyArray<string>;
}

const isRowAbsent = (row: unknown): boolean => Option.isNone(Option.fromNullishOr(row));

const isR2BundleObject = (value: unknown): value is R2BundleObject => {
  return Predicate.isObject(value) && Predicate.hasProperty(value, "arrayBuffer") && typeof value.arrayBuffer === "function";
};

interface BundleManifestRuntimeConfig {
  readonly maybeCompatibilityDate: Option.Option<string>;
  readonly maybeCompatibilityFlags: Option.Option<ReadonlyArray<string>>;
  readonly allowDynamicConnectionHost: boolean;
}

const parseBundleManifestRuntimeConfig = (manifestJson: string): Option.Option<BundleManifestRuntimeConfig> => {
  let parsed: unknown;
  try {
    parsed = parseJsonUnknown(manifestJson);
  } catch {
    return Option.none();
  }
  if (!Predicate.isObject(parsed) || Array.isArray(parsed)) {
    return Option.none();
  }

  let maybeCompatibilityDate = Option.none<string>();
  if (Predicate.hasProperty(parsed, "compatibilityDate")) {
    const maybeRawDate = Option.fromNullishOr(parsed.compatibilityDate);
    if (Option.isSome(maybeRawDate)) {
      if (typeof maybeRawDate.value !== "string" || !GATEWAY_DYNAMIC_COMPATIBILITY_DATE_PATTERN.test(maybeRawDate.value)) {
        return Option.none();
      }
      maybeCompatibilityDate = Option.some(maybeRawDate.value);
    }
  }

  let maybeCompatibilityFlags = Option.none<ReadonlyArray<string>>();
  if (Predicate.hasProperty(parsed, "compatibilityFlags")) {
    const maybeRawFlags = Option.fromNullishOr(parsed.compatibilityFlags);
    if (Option.isSome(maybeRawFlags)) {
      let decodedFlags: ReadonlyArray<string>;
      try {
        decodedFlags = decodeAllowedHostsArray(maybeRawFlags.value);
      } catch {
        return Option.none();
      }
      const validatedFlags: Array<string> = [];
      for (const rawFlag of decodedFlags) {
        if (rawFlag.trim().length === 0) {
          return Option.none();
        }
        validatedFlags.push(rawFlag);
      }
      maybeCompatibilityFlags = Option.some(validatedFlags);
    }
  }

  const allowDynamicConnectionHost = Predicate.hasProperty(parsed, "allowDynamicConnectionHost") && parsed.allowDynamicConnectionHost === true;
  return Option.some({ maybeCompatibilityDate, maybeCompatibilityFlags, allowDynamicConnectionHost });
};

/**
 * Creates a Cloudflare D1 + R2 (`CONNECTOR_BUNDLES`) immutable bundle store.
 * Loads ONLY `"ready"` / `"superseded"` bundles, refuses `"failed"` bundles before any R2 read (including rows where
 * `r2_key`/`bundle_sha256`/`manifest_json`/`allowed_hosts_json` are SQL `NULL`), verifies SHA-256 integrity of the R2
 * `worker.mjs` payload against `bundle_sha256`, and reads per-bundle `compatibilityDate`, `compatibilityFlags`, and
 * `allowDynamicConnectionHost` from `manifest_json` with fallback to `deps` defaults.
 */
export function createD1R2ConnectorBundleStore(deps: D1R2ConnectorBundleStoreDeps): ConnectorBundleStore {
  if (!GATEWAY_DYNAMIC_COMPATIBILITY_DATE_PATTERN.test(deps.compatibilityDate)) {
    throw new Error("Invalid compatibilityDate for connector bundle store");
  }

  return {
    findBundleRecord: async (packageName, version) => {
      if (!isValidBundlePackageName(packageName) || !isValidBundleVersion(version)) {
        return Option.none();
      }
      const statement = deps.db.prepare(FIND_CONNECTOR_BUNDLE_SQL);
      const rawRow = await statement.bind(packageName, version).first();
      if (isRowAbsent(rawRow)) {
        return Option.none();
      }
      return Option.some(decodeConnectorBundleRow(rawRow));
    },

    findLatestLoadableBundleRecordByConnector: async (connector) => {
      if (!WEBHOOK_CONNECTOR_SLUG_PATTERN.test(connector)) {
        return Option.none();
      }
      const statement = deps.db.prepare(FIND_LATEST_LOADABLE_BUNDLE_BY_CONNECTOR_SQL);
      const rawRow = await statement.bind(connector).first();
      if (isRowAbsent(rawRow)) {
        return Option.none();
      }
      const record = decodeConnectorBundleRow(rawRow);
      if (!isLoadableConnectorBundleStatus(record.status)) {
        return Option.none();
      }
      return Option.some(record);
    },

    loadIsolateBundle: async (packageName, version): Promise<ConnectorBundleLoadResult> => {
      if (!isValidBundlePackageName(packageName) || !isValidBundleVersion(version)) {
        return { status: "not_found" };
      }
      const statement = deps.db.prepare(FIND_CONNECTOR_BUNDLE_SQL);
      const rawRow = await statement.bind(packageName, version).first();
      if (isRowAbsent(rawRow)) {
        return { status: "not_found" };
      }

      let record: ConnectorBundleRecord;
      try {
        record = decodeConnectorBundleRow(rawRow);
      } catch {
        return { status: "invalid_record" };
      }

      if (record.status === "failed") {
        return { status: "refused_failed_bundle", record };
      }

      const maybeRuntimeConfig = parseBundleManifestRuntimeConfig(record.manifestJson);
      if (Option.isNone(maybeRuntimeConfig)) {
        return { status: "invalid_record" };
      }

      const rawObject = await deps.bucket.get(record.r2Key);
      const maybeObject = Option.fromNullishOr(rawObject);
      if (Option.isNone(maybeObject) || !isR2BundleObject(maybeObject.value)) {
        return { status: "r2_object_missing" };
      }

      const rawBytes = new Uint8Array(await maybeObject.value.arrayBuffer());
      const actualSha256 = await sha256Hex(rawBytes);
      if (actualSha256 !== record.bundleSha256) {
        return { status: "integrity_mismatch" };
      }

      let workerSource: string;
      try {
        workerSource = utf8Decoder.decode(rawBytes);
      } catch {
        return { status: "integrity_mismatch" };
      }
      if (workerSource.length === 0) {
        return { status: "integrity_mismatch" };
      }

      const runtimeConfig = maybeRuntimeConfig.value;
      const compatibilityDate = Option.getOrElse(runtimeConfig.maybeCompatibilityDate, () => deps.compatibilityDate);
      const compatibilityFlags = Option.getOrElse(runtimeConfig.maybeCompatibilityFlags, () => [...deps.compatibilityFlags]);

      const bundle: ConnectorIsolateBundle = {
        connector: record.connector,
        version: record.version,
        compatibilityDate,
        compatibilityFlags: [...compatibilityFlags],
        mainModule: GATEWAY_CONNECTOR_BUNDLE_MAIN_MODULE,
        modules: { [GATEWAY_CONNECTOR_BUNDLE_MAIN_MODULE]: workerSource },
        allowedHosts: record.allowedHosts,
        allowDynamicConnectionHost: runtimeConfig.allowDynamicConnectionHost,
      };

      return { status: "ok", record, bundle };
    },
  };
}
