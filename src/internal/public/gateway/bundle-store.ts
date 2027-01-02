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
  r2_key TEXT NOT NULL,
  bundle_sha256 TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  allowed_hosts_json TEXT NOT NULL,
  webhook_ingress_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('ready', 'failed', 'superseded')),
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (package_name, version)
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

export interface ConnectorBundleRecord {
  readonly packageName: string;
  readonly version: string;
  readonly connector: string;
  readonly r2Key: string;
  readonly bundleSha256: string;
  readonly manifestJson: string;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly maybeWebhookIngressJson: Option.Option<string>;
  readonly status: ConnectorBundleStatus;
  readonly maybeErrorMessage: Option.Option<string>;
  readonly createdAt: number;
  readonly updatedAt: number;
}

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

const ConnectorBundleCoreRowSchema = Schema.Struct({
  package_name: BundlePackageNameSchema,
  version: BundleVersionSchema,
  connector: BundleConnectorSlugSchema,
  r2_key: BundleNonBlankStringSchema,
  bundle_sha256: BundleSha256Schema,
  manifest_json: BundleNonBlankStringSchema,
  allowed_hosts_json: BundleNonBlankStringSchema,
  status: ConnectorBundleStatusSchema,
  created_at: BundleFiniteNumberSchema,
  updated_at: BundleFiniteNumberSchema,
});

const decodeConnectorBundleCoreRow = Schema.decodeUnknownSync(ConnectorBundleCoreRowSchema);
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

/** Strictly decodes and validates a D1 `connector_bundles` row, verifying canonical `r2_key` and `allowed_hosts_json`. */
export function decodeConnectorBundleRow(rawRow: unknown): ConnectorBundleRecord {
  if (!Predicate.isObject(rawRow) || Array.isArray(rawRow)) {
    throw new Error("connector_bundles row must be an object");
  }
  const core = decodeConnectorBundleCoreRow(rawRow);
  const expectedR2Key = formatConnectorBundleR2Key({
    packageName: core.package_name,
    version: core.version,
    bundleSha256: core.bundle_sha256,
  });
  if (core.r2_key !== expectedR2Key) {
    throw new Error("connector_bundles r2_key does not match canonical package_name/version/bundle_sha256 key");
  }

  parseValidJsonString(core.manifest_json, "manifest_json");
  const rawAllowedHosts = decodeAllowedHostsArray(parseValidJsonString(core.allowed_hosts_json, "allowed_hosts_json"));
  const normalizedAllowedHosts: Array<string> = [];
  for (const hostPattern of rawAllowedHosts) {
    const maybeRule = normalizeAllowedHostPattern(hostPattern);
    if (Option.isNone(maybeRule)) {
      throw new Error(`Invalid allowed_hosts_json entry ${JSON.stringify(hostPattern)}`);
    }
    normalizedAllowedHosts.push(maybeRule.value.kind === "exact" ? maybeRule.value.host : `*.${maybeRule.value.baseDomain}`);
  }

  const maybeWebhookIngressJson = readOptionalNullableStringField(rawRow, "webhook_ingress_json");
  if (Option.isSome(maybeWebhookIngressJson)) {
    parseValidJsonString(maybeWebhookIngressJson.value, "webhook_ingress_json");
  }
  const maybeErrorMessage = readOptionalNullableStringField(rawRow, "error_message");

  return {
    packageName: core.package_name,
    version: core.version,
    connector: core.connector,
    r2Key: core.r2_key,
    bundleSha256: core.bundle_sha256,
    manifestJson: core.manifest_json,
    allowedHosts: normalizedAllowedHosts,
    maybeWebhookIngressJson,
    status: core.status,
    maybeErrorMessage,
    createdAt: core.created_at,
    updatedAt: core.updated_at,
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
  readonly record: ConnectorBundleRecord;
  readonly bundle: ConnectorIsolateBundle;
}

export interface ConnectorBundleLoadNotFound {
  readonly status: "not_found";
}

export interface ConnectorBundleLoadRefusedFailed {
  readonly status: "refused_failed_bundle";
  readonly record: ConnectorBundleRecord;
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

const manifestAllowsDynamicConnectionHost = (manifestJson: string): boolean => {
  try {
    const parsed = parseJsonUnknown(manifestJson);
    if (!Predicate.isObject(parsed) || Array.isArray(parsed)) {
      return false;
    }
    return Predicate.hasProperty(parsed, "allowDynamicConnectionHost") && parsed.allowDynamicConnectionHost === true;
  } catch {
    return false;
  }
};

/**
 * Creates a Cloudflare D1 + R2 (`CONNECTOR_BUNDLES`) immutable bundle store.
 * Loads ONLY `"ready"` / `"superseded"` bundles, refuses `"failed"` bundles before any R2 read, and verifies SHA-256
 * integrity of the R2 `worker.mjs` payload against `bundle_sha256`.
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

      if (!isLoadableConnectorBundleStatus(record.status)) {
        return { status: "refused_failed_bundle", record };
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

      const bundle: ConnectorIsolateBundle = {
        connector: record.connector,
        version: record.version,
        compatibilityDate: deps.compatibilityDate,
        compatibilityFlags: [...deps.compatibilityFlags],
        mainModule: GATEWAY_CONNECTOR_BUNDLE_MAIN_MODULE,
        modules: { [GATEWAY_CONNECTOR_BUNDLE_MAIN_MODULE]: workerSource },
        allowedHosts: record.allowedHosts,
        allowDynamicConnectionHost: manifestAllowsDynamicConnectionHost(record.manifestJson),
      };

      return { status: "ok", record, bundle };
    },
  };
}
