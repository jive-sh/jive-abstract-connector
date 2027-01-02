import { Option, Result, Schema } from "effect";
import type { ResourceTypeRef } from "jive-abstract-resource-provider";
import { refusedBecause, type Refused } from "../answers";
import { canonicalReach, idOf, NO_CONNECTION, reachIncludes, type ValidatedProviders } from "../core-engine";
import {
  validateConnectionMetadata,
  type ConnectionSecretsStore,
  type ConnectionUseEntry,
  type SealedConnectionRecord,
  type StoredConnectionRow,
} from "../ports";

/**
 * Secrets-only SQL/D1-compatible adapter implementing {@link ConnectionSecretsStore} for Cloudflare Workers.
 * Uses structural D1-compatible interfaces with zero `@cloudflare/workers-types` dependency and strict `?`-bound
 * parameterized SQL statements (zero SQL string interpolation).
 */

type OptionalKeys<Fields extends object> = Schema.Struct<{
  readonly [Key in keyof Fields]: Schema.optionalKey<Schema.declare<Fields[Key]>>;
}>["Type"];

export interface WorkerSqlRunMeta extends OptionalKeys<{ readonly changes: number }> {}

/** Minimal D1-compatible write result carrying the number of modified rows (`meta.changes`). */
export interface WorkerSqlRunResult extends OptionalKeys<{ readonly meta: WorkerSqlRunMeta }> {}

/** Minimal D1-compatible multi-row query result. */
export interface WorkerSqlAllResult {
  readonly results: ReadonlyArray<unknown>;
}

/** Minimal D1-compatible prepared statement interface (`bind`, `first`, `all`, `run`). */
export interface WorkerSqlStatement {
  readonly bind: (...values: ReadonlyArray<unknown>) => WorkerSqlStatement;
  readonly first: () => Promise<unknown>;
  readonly all: () => Promise<WorkerSqlAllResult>;
  readonly run: () => Promise<WorkerSqlRunResult>;
}

/** Minimal D1-compatible SQL database interface (`prepare`). Zero `@cloudflare/workers-types` dependency. */
export interface WorkerSqlDatabase {
  readonly prepare: (sql: string) => WorkerSqlStatement;
}

/** Individual DDL statements for the private connection store. */
export const WORKER_CONNECTIONS_SCHEMA_STATEMENTS: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS connector_connections (
  connection TEXT PRIMARY KEY,
  organization TEXT NOT NULL,
  system TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_name TEXT NOT NULL,
  method TEXT,
  reach_json TEXT NOT NULL,
  sealed TEXT NOT NULL,
  key_version INTEGER NOT NULL,
  expires_at INTEGER,
  refreshable INTEGER NOT NULL,
  shared INTEGER NOT NULL,
  connected_at INTEGER NOT NULL,
  resources_json TEXT,
  sign_in_expired INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);`,
  `CREATE INDEX IF NOT EXISTS idx_connector_connections_org_system
  ON connector_connections (organization, system);`,
  `CREATE INDEX IF NOT EXISTS idx_connector_connections_owner_system_account
  ON connector_connections (organization, system, account_id);`,
  `CREATE TABLE IF NOT EXISTS connector_connection_uses (
  connection TEXT NOT NULL,
  organization TEXT NOT NULL,
  reach_json TEXT NOT NULL,
  PRIMARY KEY (connection, organization),
  FOREIGN KEY (connection) REFERENCES connector_connections (connection) ON DELETE CASCADE
);`,
  `CREATE INDEX IF NOT EXISTS idx_connector_connection_uses_org
  ON connector_connection_uses (organization, connection);`,
  `CREATE TABLE IF NOT EXISTS connector_completed_setup_steps (
  connection TEXT NOT NULL,
  organization TEXT NOT NULL,
  step TEXT NOT NULL,
  completed_at INTEGER NOT NULL,
  PRIMARY KEY (connection, organization, step),
  FOREIGN KEY (connection) REFERENCES connector_connections (connection) ON DELETE CASCADE
);`,
  // Incumbency must survive deletion of the credential it names.
  `CREATE TABLE IF NOT EXISTS connector_account_admission (
  organization TEXT NOT NULL,
  system TEXT NOT NULL,
  incumbent TEXT,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  PRIMARY KEY (organization, system)
);`,
];

/** Complete SQL/D1 DDL for the private connection store. */
export const WORKER_CONNECTIONS_SCHEMA_SQL: string = WORKER_CONNECTIONS_SCHEMA_STATEMENTS.join("\n\n");

const SELECT_CONNECTION_SQL = `SELECT connection, organization, system, reach_json, sealed, key_version, expires_at, refreshable, shared, resources_json
FROM connector_connections
WHERE connection = ?`;

const SELECT_CONNECTION_USE_SQL = "SELECT reach_json FROM connector_connection_uses WHERE connection = ? AND organization = ?";

const RESEAL_CONNECTION_SQL =
  "UPDATE connector_connections SET sealed = ?, key_version = ?, expires_at = ?, refreshable = ?, sign_in_expired = 0 WHERE connection = ? AND sealed = ?";

const EXPIRE_SIGN_IN_SQL = "UPDATE connector_connections SET sign_in_expired = 1 WHERE connection = ? AND sealed = ?";

const UPSERT_CONNECTION_SQL = `INSERT INTO connector_connections (
  connection, organization, system, account_id, account_name, method, reach_json, sealed, key_version,
  expires_at, refreshable, shared, connected_at, resources_json, sign_in_expired, metadata_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(connection) DO UPDATE SET
  organization = excluded.organization,
  system = excluded.system,
  account_id = excluded.account_id,
  account_name = excluded.account_name,
  method = excluded.method,
  reach_json = excluded.reach_json,
  sealed = excluded.sealed,
  key_version = excluded.key_version,
  expires_at = excluded.expires_at,
  refreshable = excluded.refreshable,
  shared = excluded.shared,
  connected_at = excluded.connected_at,
  resources_json = excluded.resources_json,
  sign_in_expired = excluded.sign_in_expired,
  metadata_json = excluded.metadata_json`;

const UPSERT_CONNECTION_USE_SQL = `INSERT INTO connector_connection_uses (connection, organization, reach_json)
VALUES (?, ?, ?)
ON CONFLICT(connection, organization) DO UPDATE SET
  reach_json = excluded.reach_json`;

const SqlBoolSchema = Schema.Union([Schema.Boolean, Schema.Literals([0, 1])]);
const toBool = (value: boolean | 0 | 1): boolean => value === true || value === 1;

const ReachJsonSchema = Schema.fromJsonString(Schema.Array(Schema.String));
const ResourceTypeRefSchema = Schema.Struct({
  provider: Schema.String,
  resourceType: Schema.String,
});
const ResourcesJsonSchema = Schema.fromJsonString(Schema.Array(ResourceTypeRefSchema));

const RawConnectionRowSchema = Schema.Struct({
  connection: Schema.String,
  organization: Schema.String,
  system: Schema.String,
  reach_json: Schema.String,
  sealed: Schema.String,
  key_version: Schema.Number,
  expires_at: Schema.OptionFromNullOr(Schema.Number),
  refreshable: SqlBoolSchema,
  shared: SqlBoolSchema,
  resources_json: Schema.OptionFromNullOr(Schema.String),
});

const RawConnectionUseRowSchema = Schema.Struct({
  reach_json: Schema.String,
});

const decodeRawConnectionRow = Schema.decodeUnknownOption(RawConnectionRowSchema);
const decodeRawConnectionUseRow = Schema.decodeUnknownOption(RawConnectionUseRowSchema);
const decodeReachJson = Schema.decodeUnknownOption(ReachJsonSchema);
const decodeResourcesJson = Schema.decodeUnknownOption(ResourcesJsonSchema);
const encodeSqlNullable: (maybeValue: Option.Option<unknown>) => unknown = Schema.encodeSync(Schema.OptionFromNullOr(Schema.Unknown));

interface DecodedConnectionRow {
  readonly system: string;
  readonly record: SealedConnectionRecord;
  readonly reach: ReadonlyArray<string>;
  readonly maybeResources: Option.Option<ReadonlyArray<ResourceTypeRef>>;
}

function decodeConnectionRow(raw: unknown): Option.Option<DecodedConnectionRow> {
  const maybeRaw = decodeRawConnectionRow(raw);
  if (Option.isNone(maybeRaw)) return Option.none();
  const row = maybeRaw.value;
  const maybeReach = decodeReachJson(row.reach_json);
  if (Option.isNone(maybeReach)) return Option.none();
  const maybeExpiresAt = row.expires_at;
  const maybeResourcesText = row.resources_json;
  let maybeResources: Option.Option<ReadonlyArray<ResourceTypeRef>>;
  if (Option.isNone(maybeResourcesText)) {
    maybeResources = Option.none();
  } else {
    const maybeParsedResources = decodeResourcesJson(maybeResourcesText.value);
    if (Option.isNone(maybeParsedResources)) return Option.none();
    maybeResources = Option.some(maybeParsedResources.value);
  }
  return Option.some({
    system: row.system,
    record: {
      organization: row.organization,
      sealed: row.sealed,
      keyVersion: row.key_version,
      maybeExpiresAt,
      refreshable: toBool(row.refreshable),
      shared: toBool(row.shared),
    },
    reach: maybeReach.value,
    maybeResources,
  });
}

export interface WorkerConnectionSecretsStoreOptionalOptions {
  /** Optional connector system name; when set, rows belonging to other systems are refused as missing. */
  readonly system: string;
  /** Resource types served by connections stored without `resources_json` (legacy connections). Defaults to `[]`. */
  readonly legacyResources: ReadonlyArray<ResourceTypeRef>;
  /** Optional validated provider catalog used for provider-qualified resource checks, human-readable labels, and target IDs. */
  readonly providers: ValidatedProviders;
}

/** Configuration for {@link createWorkerConnectionSecretsStore}. */
export interface WorkerConnectionSecretsStoreOptions extends OptionalKeys<WorkerConnectionSecretsStoreOptionalOptions> {
  readonly db: WorkerSqlDatabase;
}

/**
 * Creates a secrets-only SQL/D1-backed {@link ConnectionSecretsStore} enforcing organization ownership (direct or via
 * `connector_connection_uses` for shared connections), enabled resource types, reach checks, and atomic CAS updates.
 */
export function createWorkerConnectionSecretsStore(options: WorkerConnectionSecretsStoreOptions): ConnectionSecretsStore {
  const { db } = options;
  const maybeSystem = Option.fromUndefinedOr(options.system);
  const legacyResources = Option.getOrElse(Option.fromUndefinedOr(options.legacyResources), (): ReadonlyArray<ResourceTypeRef> => []);
  const maybeProviders = Option.fromUndefinedOr(options.providers);

  const enabledOf = (maybeResources: Option.Option<ReadonlyArray<ResourceTypeRef>>): ReadonlyArray<ResourceTypeRef> =>
    Option.getOrElse(maybeResources, () => legacyResources);

  const enables = (maybeResources: Option.Option<ReadonlyArray<ResourceTypeRef>>, resourceType: string): boolean => {
    const enabled = enabledOf(maybeResources);
    if (Option.isSome(maybeProviders)) {
      return Option.exists(maybeProviders.value.resourceTypeNamed(resourceType), ({ provider }) =>
        enabled.some((one) => one.provider === provider && one.resourceType === resourceType),
      );
    }
    return enabled.some((one) => one.resourceType === resourceType);
  };

  const labelOf = (resourceType: string): string =>
    Option.match(maybeProviders, {
      onNone: () => resourceType,
      onSome: (providers) => providers.labelOf(resourceType),
    });

  return {
    readAllowed: async (query) => {
      const selectStatement = db.prepare(SELECT_CONNECTION_SQL);
      const rawRow = await selectStatement.bind(query.connection).first();
      const maybeDecoded = decodeConnectionRow(rawRow);
      if (Option.isNone(maybeDecoded)) return refusedBecause(NO_CONNECTION);
      const decoded = maybeDecoded.value;
      if (Option.isSome(maybeSystem) && decoded.system !== maybeSystem.value) {
        return refusedBecause(NO_CONNECTION);
      }

      let maybePermittedReach: Option.Option<ReadonlyArray<string>>;
      if (!decoded.record.shared) {
        maybePermittedReach = decoded.record.organization === query.organization ? Option.some(decoded.reach) : Option.none();
      } else {
        const useStatement = db.prepare(SELECT_CONNECTION_USE_SQL);
        const rawUse = await useStatement.bind(query.connection, query.organization).first();
        const maybeUseRow = decodeRawConnectionUseRow(rawUse);
        maybePermittedReach = Option.flatMap(maybeUseRow, (useRow) => decodeReachJson(useRow.reach_json));
      }
      // Return identical NO_CONNECTION wording for missing and cross-org connections so existence is never leaked.
      if (Option.isNone(maybePermittedReach)) return refusedBecause(NO_CONNECTION);
      const permittedReach = maybePermittedReach.value;

      if (Option.isSome(query.maybeTarget)) {
        const target = query.maybeTarget.value;
        if (!enables(decoded.maybeResources, target.resourceType)) {
          return refusedBecause(NO_CONNECTION);
        }
        if (Option.isSome(maybeProviders)) {
          const maybeParsedTarget = Option.flatMap(maybeProviders.value.typeNamed(target.resourceType), (type) => idOf(type.id, target.id));
          if (!Option.exists(maybeParsedTarget, (parsed) => parsed.id === target.id && reachIncludes(permittedReach, parsed.reach))) {
            return refusedBecause(NO_CONNECTION);
          }
        } else if (target.id.trim().length === 0) {
          return refusedBecause(NO_CONNECTION);
        }
      }

      for (const check of query.checks) {
        if (Option.isSome(check.maybeReach) && !reachIncludes(permittedReach, check.maybeReach.value)) {
          return refusedBecause(`the connection doesn't reach "${check.maybeReach.value}"`);
        }
        if (!enables(decoded.maybeResources, check.resourceType)) {
          return refusedBecause(`${labelOf(check.resourceType)} isn't enabled on this connection`);
        }
      }

      return {
        status: "allowed",
        connection: decoded.record,
        reach: permittedReach,
      };
    },

    reseal: async (input) => {
      const result = await db
        .prepare(RESEAL_CONNECTION_SQL)
        .bind(input.sealed, input.keyVersion, encodeSqlNullable(input.maybeExpiresAt), input.refreshable ? 1 : 0, input.connection, input.was)
        .run();
      const maybeMeta = Option.fromUndefinedOr(result.meta);
      const maybeChanges = Option.flatMap(maybeMeta, (meta) => Option.fromUndefinedOr(meta.changes));
      const changes = Option.getOrElse(maybeChanges, () => 0);
      return changes > 0 ? "kept" : "gone";
    },

    expireSignIn: async (input) => {
      const statement = db.prepare(EXPIRE_SIGN_IN_SQL);
      await statement.bind(input.connection, input.was).run();
    },
  };
}

/**
 * Validates `row.metadata` (plain JSON, <= 4096 UTF-8 bytes, zero binary data, zero leaked `secrets`) and `row.reach`
 * BEFORE upserting into `connector_connections`. Refuses without writing when validation fails.
 */
export async function upsertSealedConnection(
  db: WorkerSqlDatabase,
  row: StoredConnectionRow,
  secrets: ReadonlyArray<string> = [],
): Promise<{ readonly status: "stored"; readonly connection: string } | Refused> {
  const checkedMetadata = validateConnectionMetadata(row.metadata, secrets);
  if (Result.isFailure(checkedMetadata)) {
    return refusedBecause(checkedMetadata.failure);
  }
  const maybeReach = canonicalReach(row.reach);
  if (Option.isNone(maybeReach)) {
    return refusedBecause("the connection reach is invalid");
  }
  const maybeResourcesJson = Option.map(row.maybeResources, (resources) => JSON.stringify(resources));
  await db
    .prepare(UPSERT_CONNECTION_SQL)
    .bind(
      row.connection,
      row.organization,
      row.system,
      row.account.id,
      row.account.name,
      encodeSqlNullable(row.maybeMethod),
      JSON.stringify(maybeReach.value),
      row.sealed,
      row.keyVersion,
      encodeSqlNullable(row.maybeExpiresAt),
      row.refreshable ? 1 : 0,
      row.shared ? 1 : 0,
      row.connectedAt,
      encodeSqlNullable(maybeResourcesJson),
      row.signInExpired ? 1 : 0,
      JSON.stringify(checkedMetadata.success),
    )
    .run();
  return { status: "stored", connection: row.connection };
}

/** Validates and upserts a shared-connection attachment row into `connector_connection_uses`. */
export async function upsertConnectionUse(
  db: WorkerSqlDatabase,
  connection: string,
  use: ConnectionUseEntry,
): Promise<{ readonly status: "stored" } | Refused> {
  const maybeReach = canonicalReach(use.reach);
  if (Option.isNone(maybeReach)) {
    return refusedBecause("the connection reach is invalid");
  }
  const statement = db.prepare(UPSERT_CONNECTION_USE_SQL);
  await statement.bind(connection, use.organization, JSON.stringify(maybeReach.value)).run();
  return { status: "stored" };
}
