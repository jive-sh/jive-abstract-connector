import { Option, Predicate, Schema } from "effect";
import { WEBHOOK_CONNECTOR_SLUG_PATTERN } from "../webhook-ingress";
import { GATEWAY_KEY_ID_PATTERN, GATEWAY_UUID_PATTERN } from "./auth";

/**
 * Runtime-neutral authoritative mapping store for the Connector Gateway.
 *
 * Maps organizations (keyed by lowercase `organizationUuid`) to their active connectors and verified callback targets,
 * and maps verified external vendor accounts/installations to one or more `(organizationUuid, connection)` bindings
 * for post-signature webhook fan-out.
 *
 * Every `OrgConnectorMapping` explicitly preserves `organizationSlug` alongside `organizationUuid` so existing
 * `AAD = JSON.stringify([organization, system])` sealed credential blobs keep opening with zero forced re-auth.
 */

export interface OrgConnectorMapping {
  readonly organizationUuid: string;
  readonly organizationSlug: string;
  readonly connector: string;
  readonly active: boolean;
  readonly callbackUrl: string;
  readonly callbackKeyId: string;
  readonly callbackSecretRef: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ExternalAccountBinding {
  readonly connector: string;
  readonly externalAccountId: string;
  readonly organizationUuid: string;
  readonly connection: string;
  readonly active: boolean;
}

export interface OrganizationCallbackTarget {
  readonly organizationUuid: string;
  readonly organizationSlug: string;
  readonly callbackUrl: string;
  readonly callbackKeyId: string;
  readonly callbackSecretRef: string;
}

export interface GatewayMappingStore {
  readonly findOrgConnectorMapping: (organizationUuid: string, connector: string) => Promise<Option.Option<OrgConnectorMapping>>;
  readonly findExternalAccountBindings: (connector: string, externalAccountId: string) => Promise<ReadonlyArray<ExternalAccountBinding>>;
  readonly findOrganizationCallback: (organizationUuid: string) => Promise<Option.Option<OrganizationCallbackTarget>>;
}

/** Minimal structural subset of Cloudflare D1's `D1PreparedStatement` (no `@cloudflare/workers-types` dependency). */
export interface SqlPreparedStatement {
  bind(...values: Array<unknown>): SqlPreparedStatement;
  first(): Promise<unknown>;
  all(): Promise<{ readonly results: ReadonlyArray<unknown> }>;
}

/** Minimal structural subset of Cloudflare D1's `D1Database` (no `@cloudflare/workers-types` dependency). */
export interface SqlDatabase {
  prepare(query: string): SqlPreparedStatement;
}

/** Authoritative Cloudflare D1 DDL for Gateway org-connector mappings and external-account webhook bindings. */
export const GATEWAY_D1_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS org_connector_mappings (
  organization_uuid TEXT NOT NULL,
  organization_slug TEXT NOT NULL,
  connector TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  callback_url TEXT NOT NULL,
  callback_key_id TEXT NOT NULL,
  callback_secret_ref TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (organization_uuid, connector)
);

CREATE INDEX IF NOT EXISTS idx_org_connector_mappings_org_active
  ON org_connector_mappings (organization_uuid, active, updated_at DESC);

CREATE TABLE IF NOT EXISTS external_account_bindings (
  connector TEXT NOT NULL,
  external_account_id TEXT NOT NULL,
  organization_uuid TEXT NOT NULL,
  connection TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  PRIMARY KEY (connector, external_account_id, organization_uuid, connection)
);

CREATE INDEX IF NOT EXISTS idx_external_account_bindings_lookup
  ON external_account_bindings (connector, external_account_id, active);`;

const FIND_ORG_CONNECTOR_MAPPING_SQL = `SELECT
  organization_uuid, organization_slug, connector, active, callback_url, callback_key_id, callback_secret_ref, created_at, updated_at
FROM org_connector_mappings
WHERE organization_uuid = ? AND connector = ?
LIMIT 1`;

const FIND_EXTERNAL_ACCOUNT_BINDINGS_SQL = `SELECT connector, external_account_id, organization_uuid, connection, active
FROM external_account_bindings
WHERE connector = ? AND external_account_id = ? AND active = 1
ORDER BY organization_uuid ASC, connection ASC`;

const FIND_ORGANIZATION_CALLBACK_SQL = `SELECT organization_uuid, organization_slug, callback_url, callback_key_id, callback_secret_ref
FROM org_connector_mappings
WHERE organization_uuid = ? AND active = 1
ORDER BY updated_at DESC, connector ASC
LIMIT 1`;

const isValidHttpsCallbackUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname.length > 0 && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
};

const NonBlankStringSchema = Schema.String.check(Schema.makeFilter((value) => (value.trim().length > 0 ? true : "must be a non-empty string")));

const FiniteNumberSchema = Schema.Number.check(Schema.makeFilter((value) => (Number.isFinite(value) ? true : "must be a finite number")));

const OrganizationUuidSchema = Schema.String.check(
  Schema.makeFilter((value) => (GATEWAY_UUID_PATTERN.test(value) ? true : `organization_uuid ${JSON.stringify(value)} must be a lowercase UUID`)),
);

const ConnectorSlugSchema = Schema.String.check(
  Schema.makeFilter((value) => (WEBHOOK_CONNECTOR_SLUG_PATTERN.test(value) ? true : `connector ${JSON.stringify(value)} must be a valid connector slug`)),
);

const CallbackKeyIdSchema = Schema.String.check(
  Schema.makeFilter((value) => (GATEWAY_KEY_ID_PATTERN.test(value) ? true : `callback_key_id ${JSON.stringify(value)} must be a valid key ID`)),
);

const CallbackUrlSchema = Schema.String.check(
  Schema.makeFilter((value) => (isValidHttpsCallbackUrl(value) ? true : `callback_url ${JSON.stringify(value)} must be a valid https:// URL`)),
);

const SqlActiveSchema = Schema.Union([Schema.Boolean, Schema.Literal(0), Schema.Literal(1)]);

const OrgConnectorMappingRowSchema = Schema.Struct({
  organization_uuid: OrganizationUuidSchema,
  organization_slug: NonBlankStringSchema,
  connector: ConnectorSlugSchema,
  active: SqlActiveSchema,
  callback_url: CallbackUrlSchema,
  callback_key_id: CallbackKeyIdSchema,
  callback_secret_ref: NonBlankStringSchema,
  created_at: FiniteNumberSchema,
  updated_at: FiniteNumberSchema,
});

const ExternalAccountBindingRowSchema = Schema.Struct({
  connector: ConnectorSlugSchema,
  external_account_id: NonBlankStringSchema,
  organization_uuid: OrganizationUuidSchema,
  connection: NonBlankStringSchema,
  active: SqlActiveSchema,
});

const OrganizationCallbackRowSchema = Schema.Struct({
  organization_uuid: OrganizationUuidSchema,
  organization_slug: NonBlankStringSchema,
  callback_url: CallbackUrlSchema,
  callback_key_id: CallbackKeyIdSchema,
  callback_secret_ref: NonBlankStringSchema,
});

const decodeOrgConnectorMappingRow = Schema.decodeUnknownSync(OrgConnectorMappingRowSchema);
const decodeExternalAccountBindingRow = Schema.decodeUnknownSync(ExternalAccountBindingRowSchema);
const decodeOrganizationCallbackRow = Schema.decodeUnknownSync(OrganizationCallbackRowSchema);

const toBooleanFlag = (value: boolean | 0 | 1): boolean => value === true || value === 1;

const isRowAbsent = (row: unknown): boolean => Predicate.isNull(row) || Predicate.isUndefined(row);

/** Creates a Cloudflare D1-backed `GatewayMappingStore` using strictly parameterized SQL queries. */
export function createD1GatewayMappingStore(db: SqlDatabase): GatewayMappingStore {
  return {
    findOrgConnectorMapping: async (organizationUuid, connector) => {
      if (!GATEWAY_UUID_PATTERN.test(organizationUuid) || !WEBHOOK_CONNECTOR_SLUG_PATTERN.test(connector)) {
        return Option.none();
      }
      const rawRow = await db.prepare(FIND_ORG_CONNECTOR_MAPPING_SQL).bind(organizationUuid, connector).first();
      if (isRowAbsent(rawRow)) {
        return Option.none();
      }
      const row = decodeOrgConnectorMappingRow(rawRow);
      return Option.some({
        organizationUuid: row.organization_uuid,
        organizationSlug: row.organization_slug,
        connector: row.connector,
        active: toBooleanFlag(row.active),
        callbackUrl: row.callback_url,
        callbackKeyId: row.callback_key_id,
        callbackSecretRef: row.callback_secret_ref,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    },

    findExternalAccountBindings: async (connector, externalAccountId) => {
      if (!WEBHOOK_CONNECTOR_SLUG_PATTERN.test(connector) || externalAccountId.trim().length === 0) {
        return [];
      }
      const result = await db.prepare(FIND_EXTERNAL_ACCOUNT_BINDINGS_SQL).bind(connector, externalAccountId).all();
      return result.results.map((rawRow) => {
        const row = decodeExternalAccountBindingRow(rawRow);
        return {
          connector: row.connector,
          externalAccountId: row.external_account_id,
          organizationUuid: row.organization_uuid,
          connection: row.connection,
          active: toBooleanFlag(row.active),
        };
      });
    },

    findOrganizationCallback: async (organizationUuid) => {
      if (!GATEWAY_UUID_PATTERN.test(organizationUuid)) {
        return Option.none();
      }
      const rawRow = await db.prepare(FIND_ORGANIZATION_CALLBACK_SQL).bind(organizationUuid).first();
      if (isRowAbsent(rawRow)) {
        return Option.none();
      }
      const row = decodeOrganizationCallbackRow(rawRow);
      return Option.some({
        organizationUuid: row.organization_uuid,
        organizationSlug: row.organization_slug,
        callbackUrl: row.callback_url,
        callbackKeyId: row.callback_key_id,
        callbackSecretRef: row.callback_secret_ref,
      });
    },
  };
}

export interface InMemoryGatewayMappingStoreInput {
  readonly mappings: ReadonlyArray<OrgConnectorMapping>;
  readonly bindings: ReadonlyArray<ExternalAccountBinding>;
  readonly maybeCallbacks: Option.Option<ReadonlyArray<OrganizationCallbackTarget>>;
}

const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** Creates an in-memory `GatewayMappingStore` for unit tests and local reference harnesses. */
export function createInMemoryGatewayMappingStore(input: InMemoryGatewayMappingStoreInput): GatewayMappingStore {
  const mappings = [...input.mappings];
  const bindings = [...input.bindings];
  const maybeExplicitCallbacks = Option.map(input.maybeCallbacks, (entries) => [...entries]);

  return {
    findOrgConnectorMapping: async (organizationUuid, connector) => {
      if (!GATEWAY_UUID_PATTERN.test(organizationUuid) || !WEBHOOK_CONNECTOR_SLUG_PATTERN.test(connector)) {
        return Option.none();
      }
      for (const mapping of mappings) {
        if (mapping.organizationUuid === organizationUuid && mapping.connector === connector) {
          return Option.some(mapping);
        }
      }
      return Option.none();
    },

    findExternalAccountBindings: async (connector, externalAccountId) => {
      if (!WEBHOOK_CONNECTOR_SLUG_PATTERN.test(connector) || externalAccountId.trim().length === 0) {
        return [];
      }
      return bindings
        .filter((binding) => binding.active && binding.connector === connector && binding.externalAccountId === externalAccountId)
        .sort((left, right) => {
          const orgOrder = compareCodeUnits(left.organizationUuid, right.organizationUuid);
          return orgOrder !== 0 ? orgOrder : compareCodeUnits(left.connection, right.connection);
        });
    },

    findOrganizationCallback: async (organizationUuid) => {
      if (!GATEWAY_UUID_PATTERN.test(organizationUuid)) {
        return Option.none();
      }
      if (Option.isSome(maybeExplicitCallbacks)) {
        for (const callback of maybeExplicitCallbacks.value) {
          if (callback.organizationUuid === organizationUuid) {
            return Option.some(callback);
          }
        }
      }
      const activeForOrg = mappings
        .filter((mapping) => mapping.organizationUuid === organizationUuid && mapping.active)
        .sort((left, right) => {
          const updatedOrder = right.updatedAt - left.updatedAt;
          return updatedOrder !== 0 ? updatedOrder : compareCodeUnits(left.connector, right.connector);
        });
      const maybeFirst = Option.fromUndefinedOr(activeForOrg[0]);
      return Option.map(maybeFirst, (mapping) => ({
        organizationUuid: mapping.organizationUuid,
        organizationSlug: mapping.organizationSlug,
        callbackUrl: mapping.callbackUrl,
        callbackKeyId: mapping.callbackKeyId,
        callbackSecretRef: mapping.callbackSecretRef,
      }));
    },
  };
}
