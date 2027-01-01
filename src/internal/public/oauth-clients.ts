import { Option, Result, Schema } from "effect";
import { isRefused, refusedBecause, type Refused } from "./answers";
import { SEALING_REASONS } from "./core-engine";
import { CONNECTION_OPTION_ID_PATTERN, CONNECTOR_INPUT_MAX_LENGTH, isValidConnectionOptionId } from "./declaration";
import { openCredential, sealCredential, type SealedCredential } from "./sealing";

/**
 * Runtime-neutral organization-owned OAuth client credentials contract:
 * declaration schema, AES-256-GCM sealing with domain-separated AAD, secrets-only storage port (in-memory and D1 SQL
 * schema for Cloudflare Workers, and compatible with Convex component tables), manager operations, and flat setup step
 * descriptor builder.
 */

/** AAD namespace distinguishing sealed OAuth client blobs from user connection blobs (`[organization, system]`). */
export const OAUTH_CLIENT_BINDING_NAMESPACE = "oauth-client";

/** Maximum accepted character length for an OAuth client ID. */
export const MAX_OAUTH_CLIENT_ID_LENGTH = 2048;

/** Unicode control characters: C0, delete, and C1. */
const CONTROL_CHARACTER = /\p{Cc}/u;

const isNonEmptyTrimmedWithoutControls = (value: string): boolean => value.length > 0 && value.trim() === value && !CONTROL_CHARACTER.test(value);

const isValidHttpsDocsUrl = (value: string): boolean => {
  if (!isNonEmptyTrimmedWithoutControls(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname.length > 0 && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
};

const isValidOAuthRedirectPath = (value: string): boolean => {
  if (!isNonEmptyTrimmedWithoutControls(value)) return false;
  if (!value.startsWith("/") || value.startsWith("//")) return false;
  if (/\s/.test(value) || value.includes("?") || value.includes("#") || value.includes("\\")) return false;
  const segments = value.split("/");
  return !segments.includes(".") && !segments.includes("..");
};

const OAuthMethodSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    if (isValidConnectionOptionId(value)) return true;
    return `OAuth method ${JSON.stringify(value)} must be a lowercase slug matching ${CONNECTION_OPTION_ID_PATTERN.source}`;
  }),
);

const OAuthLabelSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    if (value.trim().length > 0 && !CONTROL_CHARACTER.test(value)) return true;
    return "OAuth declaration label must be a non-empty string";
  }),
);

const OAuthRedirectPathSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    if (isValidOAuthRedirectPath(value)) return true;
    return `OAuth redirect path ${JSON.stringify(value)} must be a clean relative path starting with "/"`;
  }),
);

const OAuthRedirectPathsSchema = Schema.Array(OAuthRedirectPathSchema).check(
  Schema.makeFilter((paths) => {
    if (paths.length === 0) return "OAuth declaration redirectPaths must contain at least one path";
    if (new Set(paths).size === paths.length) return true;
    return "OAuth declaration redirectPaths must not contain duplicates";
  }),
);

const OAuthDocsUrlSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    if (isValidHttpsDocsUrl(value)) return true;
    return `OAuth docsUrl ${JSON.stringify(value)} must be a valid https:// URL without embedded credentials`;
  }),
);

const OAuthSetupInstructionsSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    if (value.trim().length > 0) return true;
    return "OAuth declaration setupInstructions must be a non-empty string";
  }),
);

/** Schema validating a connector's declared organization-owned OAuth client setup metadata. */
export const ConnectorOAuthDeclarationSchema = Schema.Struct({
  method: OAuthMethodSchema,
  label: OAuthLabelSchema,
  redirectPaths: OAuthRedirectPathsSchema,
  docsUrl: OAuthDocsUrlSchema,
  requiresClientSecret: Schema.Boolean,
  setupInstructions: OAuthSetupInstructionsSchema,
});

/** Declarative metadata describing one organization-owned OAuth client supported by a connector method. */
export type ConnectorOAuthDeclaration = typeof ConnectorOAuthDeclarationSchema.Type;

/** Decodes an unknown value into a validated {@link ConnectorOAuthDeclaration}, throwing on schema failure. */
export const decodeConnectorOAuthDeclaration = Schema.decodeUnknownSync(ConnectorOAuthDeclarationSchema);

/** Encodes a {@link ConnectorOAuthDeclaration} into its validated JSON-serializable form. */
export const encodeConnectorOAuthDeclaration = Schema.encodeSync(ConnectorOAuthDeclarationSchema);

/** Validates an unknown value against {@link ConnectorOAuthDeclarationSchema}, returning `Result.succeed` or an error message. */
export const validateConnectorOAuthDeclaration = (value: unknown): Result.Result<ConnectorOAuthDeclaration, string> =>
  Result.mapError(Schema.decodeUnknownResult(ConnectorOAuthDeclarationSchema)(value), (error) => error.message);

/** Decrypted organization-owned OAuth client credentials provided to connector runtime handlers. */
export interface OAuthClientCredentials {
  readonly clientId: string;
  readonly maybeClientSecret: Option.Option<string>;
}

/** Configured status view of an organization's OAuth client (never carries the raw client secret). */
export interface ConfiguredOAuthClientStatus {
  readonly configured: true;
  readonly clientId: string;
  readonly hasClientSecret: boolean;
  readonly updatedAt: number;
}

/** Unconfigured status view when an organization has not saved an OAuth client for a method. */
export interface UnconfiguredOAuthClientStatus {
  readonly configured: false;
}

/** Public status view of an organization's OAuth client configuration (secret-free). */
export type OAuthClientStatus = ConfiguredOAuthClientStatus | UnconfiguredOAuthClientStatus;

/** Extracts sensitive secret strings from opened OAuth client credentials for secret redaction lists. */
export const oauthClientSecretsOf = (credentials: OAuthClientCredentials): ReadonlyArray<string> =>
  Option.match(credentials.maybeClientSecret, {
    onNone: () => [],
    onSome: (secret) => [secret],
  });

/**
 * AES-256-GCM additional authenticated data binding a sealed OAuth client credential blob to its
 * `(organization, system, method)` owner under a distinct namespace from user connection blobs (`[organization, system]`).
 */
export const oauthClientBindingOf = (organization: string, system: string, method: string): string =>
  JSON.stringify([OAUTH_CLIENT_BINDING_NAMESPACE, organization, system, method]);

const SealedOAuthClientStruct = Schema.Struct({
  clientId: Schema.String,
  maybeClientSecret: Schema.OptionFromOptionalKey(Schema.String),
}).pipe(Schema.encodeKeys({ maybeClientSecret: "clientSecret" }));

const SealedOAuthClientPayloadSchema = Schema.fromJsonString(SealedOAuthClientStruct);

function validateClientId(clientId: string): Option.Option<Refused> {
  if (!isNonEmptyTrimmedWithoutControls(clientId)) {
    return Option.some(refusedBecause("OAuth client ID must be a non-empty trimmed string"));
  }
  if (clientId.length > MAX_OAUTH_CLIENT_ID_LENGTH) {
    return Option.some(refusedBecause(`OAuth client ID must be at most ${MAX_OAUTH_CLIENT_ID_LENGTH} characters`));
  }
  return Option.none();
}

function validateClientSecret(maybeClientSecret: Option.Option<string>, requiresClientSecret: boolean): Option.Option<Refused> {
  if (Option.isNone(maybeClientSecret)) {
    return requiresClientSecret ? Option.some(refusedBecause("OAuth client secret is required")) : Option.none();
  }
  const secret = maybeClientSecret.value;
  if (!isNonEmptyTrimmedWithoutControls(secret)) {
    return Option.some(refusedBecause("OAuth client secret must be a non-empty trimmed string"));
  }
  if (secret.length > CONNECTOR_INPUT_MAX_LENGTH) {
    return Option.some(refusedBecause(`OAuth client secret must be at most ${CONNECTOR_INPUT_MAX_LENGTH} characters`));
  }
  return Option.none();
}

function validateOwnerScope(organization: string, system: string, method: string): Option.Option<Refused> {
  if (!isNonEmptyTrimmedWithoutControls(organization)) {
    return Option.some(refusedBecause("organization must be a non-empty trimmed string"));
  }
  if (!isNonEmptyTrimmedWithoutControls(system)) {
    return Option.some(refusedBecause("system must be a non-empty trimmed string"));
  }
  if (!isValidConnectionOptionId(method)) {
    return Option.some(refusedBecause(`OAuth method ${JSON.stringify(method)} must be a valid lowercase slug`));
  }
  return Option.none();
}

/** Input to {@link sealOAuthClientCredentials}. */
export interface SealOAuthClientCredentialsInput {
  readonly maybeConnectionKey: Option.Option<string>;
  readonly organization: string;
  readonly system: string;
  readonly method: string;
  readonly credentials: OAuthClientCredentials;
  readonly requiresClientSecret: boolean;
}

/** Result of sealing OAuth client credentials (carries only ciphertext and secret-free metadata). */
export interface SealedOAuthClientCredentials extends SealedCredential {
  readonly clientId: string;
  readonly hasClientSecret: boolean;
}

/**
 * Validates and seals an organization's OAuth client credentials under `CONNECTION_KEY` with domain-separated AAD
 * `oauthClientBindingOf(organization, system, method)`. All refusals are strictly secret-free.
 */
export async function sealOAuthClientCredentials(input: SealOAuthClientCredentialsInput): Promise<SealedOAuthClientCredentials | Refused> {
  const maybeScopeRefusal = validateOwnerScope(input.organization, input.system, input.method);
  if (Option.isSome(maybeScopeRefusal)) return maybeScopeRefusal.value;

  const maybeClientIdRefusal = validateClientId(input.credentials.clientId);
  if (Option.isSome(maybeClientIdRefusal)) return maybeClientIdRefusal.value;

  const maybeClientSecretRefusal = validateClientSecret(input.credentials.maybeClientSecret, input.requiresClientSecret);
  if (Option.isSome(maybeClientSecretRefusal)) return maybeClientSecretRefusal.value;

  const plaintext = Schema.encodeSync(SealedOAuthClientPayloadSchema)({
    clientId: input.credentials.clientId,
    maybeClientSecret: input.credentials.maybeClientSecret,
  });
  const sealed = await sealCredential(input.maybeConnectionKey, plaintext, oauthClientBindingOf(input.organization, input.system, input.method));
  if (typeof sealed === "string") return refusedBecause(SEALING_REASONS[sealed]);

  return {
    sealed: sealed.sealed,
    keyVersion: sealed.keyVersion,
    clientId: input.credentials.clientId,
    hasClientSecret: Option.isSome(input.credentials.maybeClientSecret),
  };
}

/** Input to {@link openOAuthClientCredentials}. */
export interface OpenOAuthClientCredentialsInput {
  readonly maybeConnectionKey: Option.Option<string>;
  readonly organization: string;
  readonly system: string;
  readonly method: string;
  readonly value: SealedCredential;
}

/**
 * Opens an AES-256-GCM sealed OAuth client blob bound to `oauthClientBindingOf(organization, system, method)`.
 * Fails closed with secret-free refusals when the key, version, AAD binding, or payload format does not match.
 */
export async function openOAuthClientCredentials(input: OpenOAuthClientCredentialsInput): Promise<OAuthClientCredentials | Refused> {
  const opened = await openCredential(input.maybeConnectionKey, input.value, oauthClientBindingOf(input.organization, input.system, input.method));
  if (typeof opened === "string") return refusedBecause(SEALING_REASONS[opened]);

  const decoded = Schema.decodeUnknownResult(SealedOAuthClientPayloadSchema)(opened.plaintext);
  if (Result.isFailure(decoded)) return refusedBecause("the sealed OAuth client credentials can't be read");

  const credentials = decoded.success;
  if (Option.isSome(validateClientId(credentials.clientId)) || Option.isSome(validateClientSecret(credentials.maybeClientSecret, false))) {
    return refusedBecause("the sealed OAuth client credentials can't be read");
  }
  return credentials;
}

/** Secrets-only storage row for one organization's sealed OAuth client credentials (never stores plaintext secret). */
export interface StoredOAuthClientRecord extends SealedCredential {
  readonly organization: string;
  readonly system: string;
  readonly method: string;
  readonly clientId: string;
  readonly hasClientSecret: boolean;
  readonly updatedAt: number;
}

/**
 * Runtime-neutral secrets-only storage port for per-`(organization, system, method)` OAuth client credentials.
 * Backed by a Convex component table on Convex and by D1/SQLite (`connector_oauth_clients`) on Cloudflare Workers.
 */
export interface OAuthClientSecretsStore {
  readonly read: (organization: string, system: string, method: string) => Promise<Option.Option<StoredOAuthClientRecord>>;
  readonly upsert: (record: StoredOAuthClientRecord) => Promise<void>;
  readonly remove: (organization: string, system: string, method: string) => Promise<boolean>;
}

const storeKeyOf = (organization: string, system: string, method: string): string => JSON.stringify([organization, system, method]);

/** Creates an in-memory {@link OAuthClientSecretsStore} for tests and local runtime wiring. */
export function createInMemoryOAuthClientSecretsStore(): OAuthClientSecretsStore {
  const rows = new Map<string, StoredOAuthClientRecord>();
  return {
    read: (organization, system, method) => Promise.resolve(Option.fromUndefinedOr(rows.get(storeKeyOf(organization, system, method)))),
    upsert: (record) => {
      rows.set(storeKeyOf(record.organization, record.system, record.method), record);
      return Promise.resolve();
    },
    remove: (organization, system, method) => Promise.resolve(rows.delete(storeKeyOf(organization, system, method))),
  };
}

/** D1/SQLite DDL for storing sealed per-`(organization, system, method)` OAuth client credentials on Cloudflare Workers. */
export const OAUTH_CLIENTS_SCHEMA_SQL = [
  "CREATE TABLE IF NOT EXISTS connector_oauth_clients (",
  "  organization TEXT NOT NULL,",
  "  system TEXT NOT NULL,",
  "  method TEXT NOT NULL,",
  "  client_id TEXT NOT NULL,",
  "  has_client_secret INTEGER NOT NULL CHECK (has_client_secret IN (0, 1)),",
  "  sealed TEXT NOT NULL,",
  "  key_version INTEGER NOT NULL,",
  "  updated_at INTEGER NOT NULL,",
  "  PRIMARY KEY (organization, system, method)",
  ");",
].join("\n");

/** Dependencies required by {@link createOAuthClientManager}. */
export interface OAuthClientManagerDeps {
  readonly system: string;
  readonly declarations: ReadonlyArray<ConnectorOAuthDeclaration>;
  readonly store: OAuthClientSecretsStore;
  readonly maybeConnectionKey: () => Option.Option<string>;
}

/** Input to `OAuthClientManager.configure`. */
export interface ConfigureOAuthClientInput {
  readonly organization: string;
  readonly method: string;
  readonly clientId: string;
  readonly maybeClientSecret: Option.Option<string>;
}

/** Input to `OAuthClientManager.status`, `remove`, and `resolveForRuntime`. */
export interface OAuthClientLookupInput {
  readonly organization: string;
  readonly method: string;
}

/** Runtime-neutral manager for configuring, inspecting, removing, and opening organization-owned OAuth clients. */
export interface OAuthClientManager {
  readonly declarations: ReadonlyArray<ConnectorOAuthDeclaration>;
  readonly declarationFor: (method: string) => Option.Option<ConnectorOAuthDeclaration>;
  readonly configure: (input: ConfigureOAuthClientInput) => Promise<ConfiguredOAuthClientStatus | Refused>;
  readonly status: (input: OAuthClientLookupInput) => Promise<OAuthClientStatus | Refused>;
  readonly remove: (input: OAuthClientLookupInput) => Promise<{ readonly removed: boolean } | Refused>;
  readonly resolveForRuntime: (input: OAuthClientLookupInput) => Promise<Option.Option<OAuthClientCredentials> | Refused>;
}

const statusOfRecord = (maybeRecord: Option.Option<StoredOAuthClientRecord>): OAuthClientStatus =>
  Option.match(maybeRecord, {
    onNone: (): OAuthClientStatus => ({ configured: false }),
    onSome: (record): OAuthClientStatus => ({
      configured: true,
      clientId: record.clientId,
      hasClientSecret: record.hasClientSecret,
      updatedAt: record.updatedAt,
    }),
  });

/**
 * Creates a runtime-neutral OAuth client manager enforcing declared OAuth methods, `requiresClientSecret`,
 * domain-separated AES-256-GCM sealing, secret-free status reporting, and integrity checks on open.
 */
export function createOAuthClientManager(deps: OAuthClientManagerDeps, now: () => number = () => Date.now()): OAuthClientManager {
  if (!isNonEmptyTrimmedWithoutControls(deps.system)) {
    throw new Error("OAuth client manager system must be a non-empty trimmed string");
  }
  const declarationsByMethod = new Map<string, ConnectorOAuthDeclaration>();
  const validatedDeclarations: Array<ConnectorOAuthDeclaration> = [];
  for (const candidate of deps.declarations) {
    const declaration = decodeConnectorOAuthDeclaration(candidate);
    if (declarationsByMethod.has(declaration.method)) {
      throw new Error(`duplicate OAuth client declaration for method "${declaration.method}"`);
    }
    declarationsByMethod.set(declaration.method, declaration);
    validatedDeclarations.push(declaration);
  }

  const lookupDeclaration = (organization: string, method: string): ConnectorOAuthDeclaration | Refused => {
    if (!isNonEmptyTrimmedWithoutControls(organization)) {
      return refusedBecause("organization must be a non-empty trimmed string");
    }
    const maybeDeclaration = Option.fromUndefinedOr(declarationsByMethod.get(method));
    return Option.match(maybeDeclaration, {
      onNone: () => refusedBecause(`${deps.system} has no OAuth client declaration for method "${method}"`),
      onSome: (declaration) => declaration,
    });
  };

  return {
    declarations: validatedDeclarations,
    declarationFor: (method) => Option.fromUndefinedOr(declarationsByMethod.get(method)),
    configure: async (input) => {
      const declaration = lookupDeclaration(input.organization, input.method);
      if (isRefused(declaration)) return declaration;

      const sealed = await sealOAuthClientCredentials({
        maybeConnectionKey: deps.maybeConnectionKey(),
        organization: input.organization,
        system: deps.system,
        method: input.method,
        credentials: {
          clientId: input.clientId,
          maybeClientSecret: input.maybeClientSecret,
        },
        requiresClientSecret: declaration.requiresClientSecret,
      });
      if (isRefused(sealed)) return sealed;

      const updatedAt = now();
      const record: StoredOAuthClientRecord = {
        organization: input.organization,
        system: deps.system,
        method: input.method,
        clientId: sealed.clientId,
        hasClientSecret: sealed.hasClientSecret,
        sealed: sealed.sealed,
        keyVersion: sealed.keyVersion,
        updatedAt,
      };
      await deps.store.upsert(record);

      return {
        configured: true,
        clientId: record.clientId,
        hasClientSecret: record.hasClientSecret,
        updatedAt: record.updatedAt,
      };
    },
    status: async (input) => {
      const declaration = lookupDeclaration(input.organization, input.method);
      if (isRefused(declaration)) return declaration;

      const maybeRecord = await deps.store.read(input.organization, deps.system, input.method);
      return statusOfRecord(maybeRecord);
    },
    remove: async (input) => {
      const declaration = lookupDeclaration(input.organization, input.method);
      if (isRefused(declaration)) return declaration;

      const removed = await deps.store.remove(input.organization, deps.system, input.method);
      return { removed };
    },
    resolveForRuntime: async (input) => {
      const declaration = lookupDeclaration(input.organization, input.method);
      if (isRefused(declaration)) return declaration;

      const maybeRecord = await deps.store.read(input.organization, deps.system, input.method);
      if (Option.isNone(maybeRecord)) return Option.none();

      const record = maybeRecord.value;
      const opened = await openOAuthClientCredentials({
        maybeConnectionKey: deps.maybeConnectionKey(),
        organization: input.organization,
        system: deps.system,
        method: input.method,
        value: { sealed: record.sealed, keyVersion: record.keyVersion },
      });
      if (isRefused(opened)) return opened;

      if (opened.clientId !== record.clientId || Option.isSome(opened.maybeClientSecret) !== record.hasClientSecret) {
        return refusedBecause("the sealed OAuth client credentials don't match the stored record");
      }
      if (declaration.requiresClientSecret && Option.isNone(opened.maybeClientSecret)) {
        return refusedBecause("OAuth client secret is required");
      }
      return Option.some(opened);
    },
  };
}

/**
 * Flat setup step descriptor for configuring an organization-owned OAuth client (placed after `"connection-type"` in
 * flat setup flows compatible with `setup-flow.ts`).
 */
export interface OAuthClientFlatSetupStepDescriptor {
  readonly id: "oauth-client";
  readonly kind: "oauth-client";
  readonly title: string;
  readonly doneTitle: string;
  readonly description: string;
  readonly method: string;
  readonly redirectPaths: ReadonlyArray<string>;
  readonly docsUrl: string;
  readonly requiresClientSecret: boolean;
  readonly setupInstructions: string;
}

/** Builds the flat `"oauth-client"` setup step descriptor for a validated {@link ConnectorOAuthDeclaration}. */
export function oauthClientSetupStep(declaration: ConnectorOAuthDeclaration): OAuthClientFlatSetupStepDescriptor {
  const validated = decodeConnectorOAuthDeclaration(declaration);
  return {
    id: "oauth-client",
    kind: "oauth-client",
    title: `Configure ${validated.label} OAuth client`,
    doneTitle: `${validated.label} OAuth client configured`,
    description: validated.setupInstructions,
    method: validated.method,
    redirectPaths: [...validated.redirectPaths],
    docsUrl: validated.docsUrl,
    requiresClientSecret: validated.requiresClientSecret,
    setupInstructions: validated.setupInstructions,
  };
}
