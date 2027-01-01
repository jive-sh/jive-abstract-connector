import { Predicate, Result, type Effect, type Option } from "effect";
import type { ResourceTypeRef } from "jive-abstract-resource-provider";
import { carries, type Refused } from "./answers";
import type { SystemFailure } from "./system";

/**
 * Runtime-neutral ports separating connector business logic from its backing host runtime (Convex component tables and
 * mutations today; Cloudflare Workers secrets-only storage, Durable Object refresh locks, and passkey RPC on Workers).
 */

/** Maximum serialized UTF-8 byte length of bounded O(1) connection-scoped metadata stored beside a sealed credential. */
export const MAX_CONNECTION_METADATA_BYTES = 4096;

/** A plain JSON value allowed inside bounded connection-scoped metadata (no binary buffers, functions, or non-finite numbers). */
export type ConnectionMetadataValue = string | number | boolean | ReadonlyArray<ConnectionMetadataValue> | BoundedConnectionMetadata;

/** Bounded O(1) connection-scoped metadata (plain JSON object, <= 4096 UTF-8 bytes, never holding secrets or bytes). */
export interface BoundedConnectionMetadata {
  readonly [key: string]: ConnectionMetadataValue;
}

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> => {
  if (!Predicate.isObject(value) || Array.isArray(value)) return false;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || Predicate.isNull(prototype);
};

function validateMetadataValue(value: unknown, seen: Set<unknown>): Result.Result<ConnectionMetadataValue, string> {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return Result.fail("connection metadata must not contain binary data");
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return Result.succeed(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? Result.succeed(value) : Result.fail("connection metadata numbers must be finite");
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return Result.fail("connection metadata must not contain circular references");
    seen.add(value);
    const items: Array<ConnectionMetadataValue> = [];
    for (const item of value) {
      const checked = validateMetadataValue(item, seen);
      if (Result.isFailure(checked)) {
        seen.delete(value);
        return checked;
      }
      items.push(checked.success);
    }
    seen.delete(value);
    return Result.succeed(items);
  }
  if (isPlainObject(value)) {
    return validateMetadataObject(value, seen);
  }
  return Result.fail("connection metadata must contain only plain JSON values");
}

function validateMetadataObject(value: Readonly<Record<string, unknown>>, seen: Set<unknown>): Result.Result<BoundedConnectionMetadata, string> {
  if (seen.has(value)) return Result.fail("connection metadata must not contain circular references");
  seen.add(value);
  const result: Record<string, ConnectionMetadataValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    const checked = validateMetadataValue(entry, seen);
    if (Result.isFailure(checked)) {
      seen.delete(value);
      return Result.fail(checked.failure);
    }
    result[key] = checked.success;
  }
  seen.delete(value);
  return Result.succeed(result);
}

/**
 * Validates bounded O(1) connection-scoped metadata:
 * - must be a plain JSON object (no class instances, arrays, primitives, non-finite numbers, or circular references)
 * - must contain no `ArrayBuffer` or `ArrayBufferView` anywhere
 * - serialized UTF-8 byte length must be <= `MAX_CONNECTION_METADATA_BYTES` (4096)
 * - must not carry any secret from `secrets` in keys or values (`carries`)
 */
export function validateConnectionMetadata(metadata: unknown, secrets: ReadonlyArray<string> = []): Result.Result<BoundedConnectionMetadata, string> {
  if (metadata instanceof ArrayBuffer || ArrayBuffer.isView(metadata)) {
    return Result.fail("connection metadata must not contain binary data");
  }
  if (!isPlainObject(metadata)) {
    return Result.fail("connection metadata must be a plain JSON object");
  }
  const checked = validateMetadataObject(metadata, new Set<unknown>());
  if (Result.isFailure(checked)) return checked;
  const serialized = JSON.stringify(checked.success);
  const byteLength = new TextEncoder().encode(serialized).byteLength;
  if (byteLength > MAX_CONNECTION_METADATA_BYTES) {
    return Result.fail(`connection metadata exceeds ${MAX_CONNECTION_METADATA_BYTES} bytes (${byteLength} bytes)`);
  }
  if (carries(checked.success, secrets)) {
    return Result.fail("connection metadata must not contain credential secrets");
  }
  return checked;
}

/** Sealed credential fields needed to open, refresh, CAS-update, or expire a stored connection. */
export interface SealedConnectionRecord {
  readonly organization: string;
  readonly sealed: string;
  readonly keyVersion: number;
  readonly maybeExpiresAt: Option.Option<number>;
  readonly refreshable: boolean;
  readonly shared: boolean;
}

/** Account identity recorded alongside a stored connection. */
export interface StoredConnectionAccount {
  readonly id: string;
  readonly name: string;
}

/** Per-organization attachment for a shared connection. */
export interface ConnectionUseEntry {
  readonly organization: string;
  readonly reach: ReadonlyArray<string>;
}

/**
 * Runtime-neutral representation of a stored connection record (secrets-only storage row).
 * Carries only the AES-256-GCM sealed credential plus bounded O(1) connection-scoped metadata.
 */
export interface StoredConnectionRow extends SealedConnectionRecord {
  readonly connection: string;
  readonly system: string;
  readonly account: StoredConnectionAccount;
  readonly maybeMethod: Option.Option<string>;
  readonly reach: ReadonlyArray<string>;
  readonly connectedAt: number;
  readonly maybeResources: Option.Option<ReadonlyArray<ResourceTypeRef>>;
  readonly signInExpired: boolean;
  readonly metadata: BoundedConnectionMetadata;
}

/** What one call checks on a connection: the resource type it uses and the part of the reach it acts in. */
export interface ConnectionAccessCheck {
  readonly resourceType: string;
  readonly maybeReach: Option.Option<string>;
}

/** Recorded resource target checked during connector-owned cleanup. */
export interface StoredResourceTarget {
  readonly resourceType: string;
  readonly id: string;
}

/** Access check query issued before opening a connection's sealed credential. */
export interface ConnectionAccessQuery {
  readonly connection: string;
  readonly organization: string;
  readonly maybeTarget: Option.Option<StoredResourceTarget>;
  readonly checks: ReadonlyArray<ConnectionAccessCheck>;
}

/** Successful connection access check returning the sealed credential and permitted reach. */
export interface AllowedConnectionAccess {
  readonly status: "allowed";
  readonly connection: SealedConnectionRecord;
  readonly reach: ReadonlyArray<string>;
}

/** CAS-protected update replacing a connection's sealed credential after refresh. */
export interface ResealConnectionInput {
  readonly connection: string;
  readonly was: string;
  readonly sealed: string;
  readonly keyVersion: number;
  readonly maybeExpiresAt: Option.Option<number>;
  readonly refreshable: boolean;
}

/** Result of a CAS reseal attempt (`"gone"` when the connection was replaced or removed meanwhile). */
export type ResealConnectionResult = "kept" | "gone";

/** CAS-protected request to mark a connection's sign-in expired when `was` is still current. */
export interface ExpireSignInInput {
  readonly connection: string;
  readonly was: string;
}

/**
 * Secrets-only connection storage port. Implementations store only AES-256-GCM sealed credentials plus bounded O(1)
 * connection-scoped metadata — never general-purpose KV, cache, or unbounded connector state.
 */
export interface ConnectionSecretsStore {
  /** Checks organization ownership, optional target, reach, and enabled resources, returning the sealed credential. */
  readonly readAllowed: (query: ConnectionAccessQuery) => Promise<AllowedConnectionAccess | Refused>;
  /** Atomically replaces the sealed credential when its stored ciphertext still matches `input.was`. */
  readonly reseal: (input: ResealConnectionInput) => Promise<ResealConnectionResult>;
  /** Atomically marks the connection's sign-in expired when its stored ciphertext still matches `input.was`. */
  readonly expireSignIn: (input: ExpireSignInInput) => Promise<void>;
}

/** Lease claim request for single-flight OAuth credential refresh. */
export interface AcquireRefreshLockInput {
  readonly connection: string;
  readonly sealed: string;
  readonly now: number;
  readonly leaseMs: number;
}

/** Outcome of trying to claim the single-flight refresh turn for a connection. */
export type RefreshLockClaim = "mine" | "waiting";

/** Request to release an unfinished or completed refresh turn for `(connection, sealed)`. */
export interface ReleaseRefreshLockInput {
  readonly connection: string;
  readonly sealed: string;
}

/**
 * Single-flight OAuth refresh lock port.
 * Backed by `refreshLockedUntil` in Convex and by a short-lived per-connection Durable Object lease on Workers.
 */
export interface RefreshLockCoordinator {
  /** Claims the refresh turn for `(connection, sealed)` until `now + leaseMs`, or reports `"waiting"`. */
  readonly acquire: (input: AcquireRefreshLockInput) => Promise<RefreshLockClaim>;
  /** Releases a refresh turn for `(connection, sealed)` so another caller may proceed immediately. */
  readonly release: (input: ReleaseRefreshLockInput) => Promise<void>;
}

/** Signing request sent to an organization's passkey signer. */
export interface PasskeySignRequest {
  readonly organization: string;
  readonly rpId: string;
  readonly maybeCredentialId: Option.Option<string>;
  readonly signedBytes: ArrayBuffer;
}

/** Raw ECDSA P-256 signature returned by an organization's passkey signer. */
export interface PasskeySignatureResult {
  readonly credentialId: string;
  /** The raw 64-byte ECDSA P-256 signature, `r || s`. */
  readonly signature: ArrayBuffer;
}

/**
 * Organization passkey signing port.
 * Backed by Convex `FunctionHandle` (`passkeySigners`) in Convex components and by authenticated RPC on Workers.
 */
export interface PasskeySignerClient {
  /** Whether the organization has configured a passkey signer for this connector. */
  readonly isConfigured: (organization: string) => Promise<boolean>;
  /** Signs WebAuthn assertion bytes (`authenticatorData || sha256(clientDataJSON)`) for an approved `rpId`. */
  readonly sign: (request: PasskeySignRequest) => Effect.Effect<PasskeySignatureResult, SystemFailure>;
}
