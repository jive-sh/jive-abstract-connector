import { Option, Predicate, Record, Result, Schema } from "effect";
import {
  isValidBundleSha256,
  isValidConnectorReleaseVersion,
  isValidReleaseUpdatedAt,
  validateConnectorReleaseReadinessMap,
  type ConnectorReleaseReadiness,
} from "./manifest";

/**
 * Pure, zero-credential CI deploy confirmation waiter against `jive-sh/package-index/index.json` (`#30` AC4 / `REQ-7`).
 *
 * After a connector publishes its tarball (with pre-bundled `dist/worker.mjs`) to npm, CI polls `package-index` via an
 * injected fetch port (defaulting to raw GitHub `index.json`, requiring ZERO Cloudflare deploy credentials), strictly
 * decodes the target package's `connectorReleases` map with {@link ConnectorReleaseReadinessMapSchema}, and confirms
 * exact-version readiness and optional `bundleSha256` integrity.
 */

type OptionalKeys<Fields extends object> = Schema.Struct<{
  readonly [Key in keyof Fields]: Schema.optionalKey<Schema.declare<Fields[Key]>>;
}>["Type"];

/** Default raw GitHub URL serving `jive-sh/package-index/index.json` (zero Cloudflare deploy credentials required). */
export const DEFAULT_PACKAGE_INDEX_URL = "https://raw.githubusercontent.com/jive-sh/package-index/main/index.json";

/** Expected top-level `schemaVersion` of `jive-sh/package-index/index.json`. */
export const PACKAGE_INDEX_SCHEMA_VERSION = 1;

/** Default wall-clock wait timeout (20 minutes, safely exceeding `edge`'s 15-minute `PACKAGE_INDEXER_CRON`) when polling `jive-sh/package-index/index.json`. */
export const DEFAULT_RELEASE_WAIT_TIMEOUT_MS = 1_200_000;

/** Default delay between poll attempts (15 seconds) when polling `jive-sh/package-index/index.json`. */
export const DEFAULT_RELEASE_WAIT_POLL_INTERVAL_MS = 15_000;

/** Default maximum number of poll attempts when polling `jive-sh/package-index/index.json` (covers the full 20-minute default window with headroom). */
export const DEFAULT_RELEASE_WAIT_MAX_ATTEMPTS = 120;

/** Environment variable overriding {@link DEFAULT_PACKAGE_INDEX_URL} in CLI commands. */
export const PACKAGE_INDEX_URL_ENV_VAR = "JIVE_PACKAGE_INDEX_URL";

/** Environment variable overriding {@link DEFAULT_RELEASE_WAIT_TIMEOUT_MS} in CLI commands (positive integer milliseconds). */
export const CONNECTOR_READY_TIMEOUT_MS_ENV_VAR = "JIVE_CONNECTOR_READY_TIMEOUT_MS";

const POSITIVE_INT_PATTERN = /^\d+$/;
const CONTROL_OR_WHITESPACE_PATTERN = /[\s\p{Cc}]/u;
const DIAGNOSTIC_CONTROL_PATTERN = /[\r\n\p{Cc}]+/gu;
const MAX_DIAGNOSTIC_DETAIL_LENGTH = 240;

const parseUrl = Option.liftThrowable((raw: string) => new URL(raw));
function parseJson(text: string): Result.Result<unknown, string> {
  return Result.try({
    try: (): unknown => JSON.parse(text),
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  });
}

const ReleaseUpdatedAtSchema = Schema.String.check(
  Schema.makeFilter((value) => (isValidReleaseUpdatedAt(value) ? true : `updatedAt ${JSON.stringify(value)} must be a valid ISO-8601 timestamp`)),
);

const PackageIndexEntrySchema = Schema.Struct({
  name: Schema.NonEmptyString,
  maybeConnectorReleases: Schema.OptionFromOptionalKey(Schema.Unknown),
}).pipe(Schema.encodeKeys({ maybeConnectorReleases: "connectorReleases" }));

const PackageIndexDocumentSchema = Schema.Struct({
  schemaVersion: Schema.Literal(PACKAGE_INDEX_SCHEMA_VERSION),
  maybeUpdatedAt: Schema.OptionFromNullOr(ReleaseUpdatedAtSchema),
  packages: Schema.Array(PackageIndexEntrySchema),
}).pipe(Schema.encodeKeys({ maybeUpdatedAt: "updatedAt" }));

const decodePackageIndexDocument = Schema.decodeUnknownResult(PackageIndexDocumentSchema);

/** Minimal pure fetch port for reading `jive-sh/package-index/index.json`. */
export type PackageIndexFetch = (input: string, init: RequestInit) => Promise<Response>;

/** Injected async sleep port used between readiness poll attempts. */
export type PackageIndexSleep = (ms: number) => Promise<void>;

/** Injected epoch/monotonic millisecond clock used for deadline tracking. */
export type PackageIndexClock = () => number;

/** Whether `value` is a non-empty npm package name without whitespace or control characters. */
export function isValidIndexedPackageName(value: string): boolean {
  return value.length > 0 && value.trim() === value && !CONTROL_OR_WHITESPACE_PATTERN.test(value);
}

const isLoopbackHost = (hostname: string): boolean => hostname === "127.0.0.1" || hostname === "localhost";

/** Validates the `package-index` URL: requires `https:` (or loopback `http:` only when `allowInsecureLoopback` is `true`). */
export function isValidPackageIndexUrl(rawUrl: string, allowInsecureLoopback: boolean): boolean {
  const maybeParsed = parseUrl(rawUrl);
  if (Option.isNone(maybeParsed)) return false;
  const parsed = maybeParsed.value;
  if (parsed.hostname.length === 0 || parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.protocol === "https:") return true;
  return allowInsecureLoopback && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
}

const invalidReadyTimeoutMessage = (raw: string): string =>
  `${CONNECTOR_READY_TIMEOUT_MS_ENV_VAR} must be a positive safe integer in milliseconds (got ${JSON.stringify(raw)})`;

/**
 * Parses optional {@link CONNECTOR_READY_TIMEOUT_MS_ENV_VAR} from an environment map as a positive safe integer (ms).
 * Returns `Option.none()` when unset or blank, and fails closed on non-numeric, non-integer, `<= 0`, or unsafe values.
 */
export function parseConnectorReadyTimeoutMs(env: Readonly<Record<string, string>>): Result.Result<Option.Option<number>, string> {
  const maybeRaw = Option.filter(Record.get(env, CONNECTOR_READY_TIMEOUT_MS_ENV_VAR), (value) => value.trim().length > 0);
  if (Option.isNone(maybeRaw)) {
    return Result.succeed(Option.none());
  }
  const trimmed = maybeRaw.value.trim();
  if (!POSITIVE_INT_PATTERN.test(trimmed)) {
    return Result.fail(invalidReadyTimeoutMessage(maybeRaw.value));
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return Result.fail(invalidReadyTimeoutMessage(maybeRaw.value));
  }
  return Result.succeed(Option.some(parsed));
}

const isRetryableHttpStatus = (status: number): boolean => status === 408 || status === 429 || (status >= 500 && status <= 599);

function sanitizeDetail(value: string): string {
  return value.replace(DIAGNOSTIC_CONTROL_PATTERN, " ").trim().slice(0, MAX_DIAGNOSTIC_DETAIL_LENGTH);
}

interface EvaluatePackageIndexDocumentOptional {
  /** Optional expected lowercase 64-character hex SHA-256 of `dist/worker.mjs` to enforce fail-closed verification. */
  readonly expectedBundleSha256: string;
}

/** Input to {@link evaluatePackageIndexDocument}. */
export interface EvaluatePackageIndexDocumentInput extends OptionalKeys<EvaluatePackageIndexDocumentOptional> {
  /** Published npm package name (e.g. `"jive-connector-github"`). */
  readonly packageName: string;
  /** Exact release version string to evaluate (e.g. `"0.42.0"`). */
  readonly version: string;
}

/** Pure single-snapshot evaluation result for one `index.json` payload. */
export type PackageIndexDocumentEvaluation =
  | {
      readonly status: "ready";
      readonly packageName: string;
      readonly version: string;
      readonly maybeBundleSha256: Option.Option<string>;
      readonly updatedAt: string;
    }
  | {
      readonly status: "superseded";
      readonly packageName: string;
      readonly version: string;
      readonly maybeBundleSha256: Option.Option<string>;
      readonly updatedAt: string;
    }
  | {
      readonly status: "failed";
      readonly packageName: string;
      readonly version: string;
      readonly maybeBundleSha256: Option.Option<string>;
      readonly updatedAt: string;
      readonly reason: string;
    }
  | {
      readonly status: "sha256_mismatch";
      readonly packageName: string;
      readonly version: string;
      readonly entryStatus: "ready" | "superseded";
      readonly expectedBundleSha256: string;
      readonly maybeActualBundleSha256: Option.Option<string>;
      readonly updatedAt: string;
      readonly reason: string;
    }
  | {
      readonly status: "pending";
      readonly packageName: string;
      readonly version: string;
      readonly reason: string;
    }
  | {
      readonly status: "malformed_index";
      readonly packageName: string;
      readonly version: string;
      readonly reason: string;
    }
  | {
      readonly status: "invalid_config";
      readonly packageName: string;
      readonly version: string;
      readonly reason: string;
    };

interface EvaluateReleaseEntryInput {
  readonly packageName: string;
  readonly version: string;
  readonly entry: ConnectorReleaseReadiness;
  readonly maybeExpectedBundleSha256: Option.Option<string>;
}

/** Evaluates a single validated {@link ConnectorReleaseReadiness} entry against exact version & optional SHA-256 expectation. */
function evaluateReleaseEntry(input: EvaluateReleaseEntryInput): PackageIndexDocumentEvaluation {
  const { packageName, version, entry, maybeExpectedBundleSha256 } = input;
  const maybeBundleSha256 = Option.fromUndefinedOr(entry.bundleSha256);

  if (entry.status === "failed") {
    return {
      status: "failed",
      packageName,
      version,
      maybeBundleSha256,
      updatedAt: entry.updatedAt,
      reason: `${packageName}@${version} reported status "failed" in package-index at ${entry.updatedAt}`,
    };
  }

  if (Option.isSome(maybeExpectedBundleSha256)) {
    const expected = maybeExpectedBundleSha256.value;
    if (Option.isNone(maybeBundleSha256)) {
      return {
        status: "sha256_mismatch",
        packageName,
        version,
        entryStatus: entry.status,
        expectedBundleSha256: expected,
        maybeActualBundleSha256: Option.none(),
        updatedAt: entry.updatedAt,
        reason: `${packageName}@${version} reported status "${entry.status}" without bundleSha256 (expected ${expected})`,
      };
    }
    if (maybeBundleSha256.value !== expected) {
      return {
        status: "sha256_mismatch",
        packageName,
        version,
        entryStatus: entry.status,
        expectedBundleSha256: expected,
        maybeActualBundleSha256: maybeBundleSha256,
        updatedAt: entry.updatedAt,
        reason: `${packageName}@${version} bundleSha256 mismatch: expected ${expected}, got ${maybeBundleSha256.value}`,
      };
    }
  }

  if (entry.status === "ready") {
    return {
      status: "ready",
      packageName,
      version,
      maybeBundleSha256,
      updatedAt: entry.updatedAt,
    };
  }

  return {
    status: "superseded",
    packageName,
    version,
    maybeBundleSha256,
    updatedAt: entry.updatedAt,
  };
}

/**
 * Purely validates a decoded `jive-sh/package-index/index.json` value and evaluates exact-version readiness for
 * `input.packageName` / `input.version` using strict {@link ConnectorReleaseReadinessMapSchema} decoding.
 */
export function evaluatePackageIndexDocument(document: unknown, input: EvaluatePackageIndexDocumentInput): PackageIndexDocumentEvaluation {
  const { packageName, version } = input;
  if (!isValidIndexedPackageName(packageName)) {
    return {
      status: "invalid_config",
      packageName,
      version,
      reason: `packageName ${JSON.stringify(packageName)} must be a non-empty npm package name without whitespace`,
    };
  }
  if (!isValidConnectorReleaseVersion(version)) {
    return {
      status: "invalid_config",
      packageName,
      version,
      reason: `version ${JSON.stringify(version)} must be a non-empty release version without whitespace`,
    };
  }
  const maybeExpectedBundleSha256 = Option.fromUndefinedOr(input.expectedBundleSha256);
  if (Option.isSome(maybeExpectedBundleSha256) && !isValidBundleSha256(maybeExpectedBundleSha256.value)) {
    return {
      status: "invalid_config",
      packageName,
      version,
      reason: `expectedBundleSha256 ${JSON.stringify(maybeExpectedBundleSha256.value)} must be a 64-character lowercase hex SHA-256`,
    };
  }

  const decodedDocument = decodePackageIndexDocument(document);
  if (Result.isFailure(decodedDocument)) {
    return {
      status: "malformed_index",
      packageName,
      version,
      reason: `package-index document failed schema validation: ${sanitizeDetail(decodedDocument.failure.message)}`,
    };
  }

  const matches = decodedDocument.success.packages.filter((pkg) => pkg.name === packageName);
  if (matches.length === 0) {
    return {
      status: "pending",
      packageName,
      version,
      reason: `${packageName} is not yet listed in package-index`,
    };
  }
  if (!Predicate.isTupleOf(matches, 1)) {
    return {
      status: "malformed_index",
      packageName,
      version,
      reason: `package-index contains ${matches.length} duplicate entries for ${packageName}`,
    };
  }

  const [matchedPackage] = matches;
  if (Option.isNone(matchedPackage.maybeConnectorReleases)) {
    return {
      status: "pending",
      packageName,
      version,
      reason: `${packageName} does not yet have a connectorReleases map in package-index`,
    };
  }

  const validatedMap = validateConnectorReleaseReadinessMap(matchedPackage.maybeConnectorReleases.value);
  if (Result.isFailure(validatedMap)) {
    return {
      status: "malformed_index",
      packageName,
      version,
      reason: `${packageName} connectorReleases failed strict schema validation: ${sanitizeDetail(validatedMap.failure)}`,
    };
  }

  const maybeEntry = Record.get(validatedMap.success, version);
  if (Option.isNone(maybeEntry)) {
    return {
      status: "pending",
      packageName,
      version,
      reason: `${packageName}@${version} is not yet present in package-index connectorReleases`,
    };
  }

  return evaluateReleaseEntry({ packageName, version, entry: maybeEntry.value, maybeExpectedBundleSha256 });
}

interface WaitForConnectorReleaseReadyOptional {
  /** Optional expected lowercase 64-character hex SHA-256 of `dist/worker.mjs` to enforce fail-closed verification. */
  readonly expectedBundleSha256: string;
  /** URL serving `jive-sh/package-index/index.json`. Defaults to {@link DEFAULT_PACKAGE_INDEX_URL}. */
  readonly indexUrl: string;
  /** Delay between poll attempts in milliseconds. Defaults to {@link DEFAULT_RELEASE_WAIT_POLL_INTERVAL_MS}. */
  readonly pollIntervalMs: number;
  /** Maximum wall-clock wait timeout in milliseconds. Defaults to {@link DEFAULT_RELEASE_WAIT_TIMEOUT_MS}. */
  readonly timeoutMs: number;
  /** Maximum number of fetch attempts. Defaults to {@link DEFAULT_RELEASE_WAIT_MAX_ATTEMPTS}. */
  readonly maxAttempts: number;
  /** Injected pure fetch port (defaults to `globalThis.fetch`). */
  readonly fetch: PackageIndexFetch;
  /** Injected sleep port (defaults to `setTimeout`). */
  readonly sleep: PackageIndexSleep;
  /** Injected millisecond clock (defaults to `Date.now`). */
  readonly now: PackageIndexClock;
  /** Permits `http://127.0.0.1` / `http://localhost` index URLs for loopback tests only. Defaults to `false`. */
  readonly allowInsecureLoopback: boolean;
}

/** Configuration for {@link waitForConnectorReleaseReady}. */
export interface WaitForConnectorReleaseReadyOptions extends OptionalKeys<WaitForConnectorReleaseReadyOptional> {
  /** Published npm package name (e.g. `"jive-connector-github"`). */
  readonly packageName: string;
  /** Exact published release version to confirm (e.g. `"0.42.0"`). */
  readonly version: string;
}

/** Confirmed readiness outcome (`"ready"` or `"superseded"` with matching SHA-256 when expected). */
export type ConnectorReleaseConfirmedOutcome =
  | {
      readonly status: "ready";
      readonly packageName: string;
      readonly version: string;
      readonly maybeBundleSha256: Option.Option<string>;
      readonly updatedAt: string;
      readonly attempts: number;
      readonly elapsedMs: number;
    }
  | {
      readonly status: "superseded";
      readonly packageName: string;
      readonly version: string;
      readonly maybeBundleSha256: Option.Option<string>;
      readonly updatedAt: string;
      readonly attempts: number;
      readonly elapsedMs: number;
    };

/** Full discriminated outcome returned by {@link waitForConnectorReleaseReady}. */
export type ConnectorReleaseWaitOutcome =
  | ConnectorReleaseConfirmedOutcome
  | {
      readonly status: "failed";
      readonly packageName: string;
      readonly version: string;
      readonly maybeBundleSha256: Option.Option<string>;
      readonly updatedAt: string;
      readonly attempts: number;
      readonly elapsedMs: number;
      readonly reason: string;
    }
  | {
      readonly status: "sha256_mismatch";
      readonly packageName: string;
      readonly version: string;
      readonly entryStatus: "ready" | "superseded";
      readonly expectedBundleSha256: string;
      readonly maybeActualBundleSha256: Option.Option<string>;
      readonly updatedAt: string;
      readonly attempts: number;
      readonly elapsedMs: number;
      readonly reason: string;
    }
  | {
      readonly status: "malformed_index";
      readonly packageName: string;
      readonly version: string;
      readonly attempts: number;
      readonly elapsedMs: number;
      readonly reason: string;
    }
  | {
      readonly status: "http_error";
      readonly packageName: string;
      readonly version: string;
      readonly httpStatus: number;
      readonly attempts: number;
      readonly elapsedMs: number;
      readonly reason: string;
    }
  | {
      readonly status: "timeout";
      readonly packageName: string;
      readonly version: string;
      readonly attempts: number;
      readonly elapsedMs: number;
      readonly lastObservation: string;
      readonly reason: string;
    }
  | {
      readonly status: "invalid_config";
      readonly packageName: string;
      readonly version: string;
      readonly reason: string;
    };

interface ConnectorReleaseWaitPolicyOptional {
  /** Whether `"superseded"` counts as confirmed (defaults to `true`, because R2 preserves older ingested bundles immutably). */
  readonly acceptSuperseded: boolean;
}

/** Caller policy controlling whether `"superseded"` counts as confirmed immutable ingestion. */
export type ConnectorReleaseWaitPolicy = OptionalKeys<ConnectorReleaseWaitPolicyOptional>;

/**
 * Returns `true` iff `outcome` confirms the exact connector version was immutably ingested in `package-index`.
 * `"ready"` always confirms; `"superseded"` confirms unless `policy.acceptSuperseded` is `false`.
 */
export function isConnectorReleaseConfirmed(
  outcome: ConnectorReleaseWaitOutcome,
  policy: ConnectorReleaseWaitPolicy = {},
): outcome is ConnectorReleaseConfirmedOutcome {
  if (outcome.status === "ready") return true;
  const acceptSuperseded = Option.getOrElse(Option.fromUndefinedOr(policy.acceptSuperseded), () => true);
  return acceptSuperseded && outcome.status === "superseded";
}

/** Formats a concise, secret-free diagnostic line describing any {@link ConnectorReleaseWaitOutcome}. */
export function formatConnectorReleaseWaitOutcome(outcome: ConnectorReleaseWaitOutcome): string {
  switch (outcome.status) {
    case "ready": {
      const shaDetail = Option.match(outcome.maybeBundleSha256, { onNone: () => "", onSome: (sha) => ` (bundleSha256=${sha})` });
      const target = `${outcome.packageName}@${outcome.version}`;
      const stats = `${outcome.attempts} attempt(s) (${outcome.elapsedMs}ms)`;
      return `${target} is ready in package-index at ${outcome.updatedAt}${shaDetail} after ${stats}`;
    }
    case "superseded": {
      const shaDetail = Option.match(outcome.maybeBundleSha256, { onNone: () => "", onSome: (sha) => ` (bundleSha256=${sha})` });
      const target = `${outcome.packageName}@${outcome.version}`;
      const stats = `${outcome.attempts} attempt(s), ${outcome.elapsedMs}ms`;
      return `${target} was superseded in package-index at ${outcome.updatedAt}${shaDetail} (immutable bundle ingested; ${stats})`;
    }
    case "failed":
    case "sha256_mismatch":
    case "malformed_index":
    case "http_error":
    case "timeout":
    case "invalid_config":
      return outcome.reason;
  }
}

/** Converts a {@link ConnectorReleaseWaitOutcome} into a plain JSON-serializable record (omitting absent Option keys). */
export function serializeConnectorReleaseWaitOutcome(outcome: ConnectorReleaseWaitOutcome): Readonly<Record<string, unknown>> {
  switch (outcome.status) {
    case "ready":
    case "superseded":
      return {
        status: outcome.status,
        packageName: outcome.packageName,
        version: outcome.version,
        ...Option.match(outcome.maybeBundleSha256, { onNone: () => ({}), onSome: (bundleSha256) => ({ bundleSha256 }) }),
        updatedAt: outcome.updatedAt,
        attempts: outcome.attempts,
        elapsedMs: outcome.elapsedMs,
      };
    case "failed":
      return {
        status: outcome.status,
        packageName: outcome.packageName,
        version: outcome.version,
        ...Option.match(outcome.maybeBundleSha256, { onNone: () => ({}), onSome: (bundleSha256) => ({ bundleSha256 }) }),
        updatedAt: outcome.updatedAt,
        attempts: outcome.attempts,
        elapsedMs: outcome.elapsedMs,
        reason: outcome.reason,
      };
    case "sha256_mismatch":
      return {
        status: outcome.status,
        packageName: outcome.packageName,
        version: outcome.version,
        entryStatus: outcome.entryStatus,
        expectedBundleSha256: outcome.expectedBundleSha256,
        ...Option.match(outcome.maybeActualBundleSha256, { onNone: () => ({}), onSome: (actualBundleSha256) => ({ actualBundleSha256 }) }),
        updatedAt: outcome.updatedAt,
        attempts: outcome.attempts,
        elapsedMs: outcome.elapsedMs,
        reason: outcome.reason,
      };
    case "malformed_index":
      return {
        status: outcome.status,
        packageName: outcome.packageName,
        version: outcome.version,
        attempts: outcome.attempts,
        elapsedMs: outcome.elapsedMs,
        reason: outcome.reason,
      };
    case "http_error":
      return {
        status: outcome.status,
        packageName: outcome.packageName,
        version: outcome.version,
        httpStatus: outcome.httpStatus,
        attempts: outcome.attempts,
        elapsedMs: outcome.elapsedMs,
        reason: outcome.reason,
      };
    case "timeout":
      return {
        status: outcome.status,
        packageName: outcome.packageName,
        version: outcome.version,
        attempts: outcome.attempts,
        elapsedMs: outcome.elapsedMs,
        lastObservation: outcome.lastObservation,
        reason: outcome.reason,
      };
    case "invalid_config":
      return {
        status: outcome.status,
        packageName: outcome.packageName,
        version: outcome.version,
        reason: outcome.reason,
      };
  }
}

const defaultSleep: PackageIndexSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const defaultFetch: PackageIndexFetch = (input, init) => globalThis.fetch(input, init);
const defaultClock: PackageIndexClock = () => Date.now();

const cancelBodyBestEffort = async (response: Response): Promise<void> => {
  const maybeBody = Option.fromNullOr(response.body);
  if (Option.isSome(maybeBody)) {
    await maybeBody.value.cancel().catch(() => {});
  }
};

type FetchAttemptResult =
  | { readonly kind: "document"; readonly document: unknown }
  | { readonly kind: "retryable"; readonly observation: string }
  | { readonly kind: "http_error"; readonly httpStatus: number; readonly reason: string }
  | { readonly kind: "malformed_index"; readonly reason: string };

async function fetchPackageIndexDocument(fetchFn: PackageIndexFetch, indexUrl: string): Promise<FetchAttemptResult> {
  const headers = new Headers();
  headers.set("accept", "application/json");
  headers.set("cache-control", "no-cache");

  try {
    const response = await fetchFn(indexUrl, { method: "GET", headers });
    if (!response.ok) {
      await cancelBodyBestEffort(response);
      if (isRetryableHttpStatus(response.status)) {
        return {
          kind: "retryable",
          observation: `package-index returned transient HTTP ${response.status}`,
        };
      }
      return {
        kind: "http_error",
        httpStatus: response.status,
        reason: `package-index returned non-retryable HTTP ${response.status}`,
      };
    }

    const bodyText = await response.text();
    const parsed = parseJson(bodyText);
    if (Result.isFailure(parsed)) {
      return {
        kind: "malformed_index",
        reason: `package-index returned invalid JSON: ${sanitizeDetail(parsed.failure)}`,
      };
    }

    return { kind: "document", document: parsed.success };
  } catch (error) {
    const detail = sanitizeDetail(error instanceof Error ? error.message : String(error));
    return {
      kind: "retryable",
      observation: detail.length > 0 ? `network error fetching package-index: ${detail}` : "network error fetching package-index",
    };
  }
}

/**
 * Polls `jive-sh/package-index/index.json` until `packageName@version` reports `status: "ready"` (or `"superseded"`),
 * fast-failing cleanly on `"failed"`, SHA-256 mismatch, malformed index JSON, or non-retryable HTTP 4xx errors, and
 * retrying absent versions or transient HTTP 5xx/429/408/network errors up to `maxAttempts` / `timeoutMs`.
 *
 * Requires ZERO Cloudflare deploy credentials.
 */
export async function waitForConnectorReleaseReady(options: WaitForConnectorReleaseReadyOptions): Promise<ConnectorReleaseWaitOutcome> {
  const { packageName, version } = options;
  const maybeExpectedBundleSha256 = Option.fromUndefinedOr(options.expectedBundleSha256);
  const indexUrl = Option.getOrElse(Option.fromUndefinedOr(options.indexUrl), () => DEFAULT_PACKAGE_INDEX_URL);
  const pollIntervalMs = Option.getOrElse(Option.fromUndefinedOr(options.pollIntervalMs), () => DEFAULT_RELEASE_WAIT_POLL_INTERVAL_MS);
  const timeoutMs = Option.getOrElse(Option.fromUndefinedOr(options.timeoutMs), () => DEFAULT_RELEASE_WAIT_TIMEOUT_MS);
  const maybeExplicitMaxAttempts = Option.fromUndefinedOr(options.maxAttempts);
  const fetchFn = Option.getOrElse(Option.fromUndefinedOr(options.fetch), () => defaultFetch);
  const sleepFn = Option.getOrElse(Option.fromUndefinedOr(options.sleep), () => defaultSleep);
  const nowFn = Option.getOrElse(Option.fromUndefinedOr(options.now), () => defaultClock);
  const allowInsecureLoopback = Option.getOrElse(Option.fromUndefinedOr(options.allowInsecureLoopback), () => false);

  if (!isValidIndexedPackageName(packageName)) {
    return {
      status: "invalid_config",
      packageName,
      version,
      reason: `packageName ${JSON.stringify(packageName)} must be a non-empty npm package name without whitespace`,
    };
  }
  if (!isValidConnectorReleaseVersion(version)) {
    return {
      status: "invalid_config",
      packageName,
      version,
      reason: `version ${JSON.stringify(version)} must be a non-empty release version without whitespace`,
    };
  }
  if (Option.isSome(maybeExpectedBundleSha256) && !isValidBundleSha256(maybeExpectedBundleSha256.value)) {
    return {
      status: "invalid_config",
      packageName,
      version,
      reason: `expectedBundleSha256 ${JSON.stringify(maybeExpectedBundleSha256.value)} must be a 64-character lowercase hex SHA-256`,
    };
  }
  if (!isValidPackageIndexUrl(indexUrl, allowInsecureLoopback)) {
    return {
      status: "invalid_config",
      packageName,
      version,
      reason: `indexUrl ${JSON.stringify(indexUrl)} must be a valid https URL`,
    };
  }
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 0) {
    return {
      status: "invalid_config",
      packageName,
      version,
      reason: `pollIntervalMs must be a non-negative integer (got ${pollIntervalMs})`,
    };
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
    return {
      status: "invalid_config",
      packageName,
      version,
      reason: `timeoutMs must be a non-negative integer (got ${timeoutMs})`,
    };
  }
  const defaultMaxAttempts =
    pollIntervalMs > 0
      ? Math.max(DEFAULT_RELEASE_WAIT_MAX_ATTEMPTS, Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(timeoutMs / pollIntervalMs) + 1))
      : DEFAULT_RELEASE_WAIT_MAX_ATTEMPTS;
  const maxAttempts = Option.getOrElse(maybeExplicitMaxAttempts, () => defaultMaxAttempts);
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    return {
      status: "invalid_config",
      packageName,
      version,
      reason: `maxAttempts must be a positive integer (got ${maxAttempts})`,
    };
  }

  const startMs = nowFn();
  const deadlineMs = startMs + timeoutMs;
  let lastObservation = `${packageName}@${version} was not observed in package-index`;
  let attempts = 0;

  const evalInput: EvaluatePackageIndexDocumentInput = {
    packageName,
    version,
    ...Option.match(maybeExpectedBundleSha256, { onNone: () => ({}), onSome: (expectedBundleSha256) => ({ expectedBundleSha256 }) }),
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    attempts = attempt;
    const fetched = await fetchPackageIndexDocument(fetchFn, indexUrl);
    const elapsedMs = Math.max(0, nowFn() - startMs);

    if (fetched.kind === "http_error") {
      return {
        status: "http_error",
        packageName,
        version,
        httpStatus: fetched.httpStatus,
        attempts,
        elapsedMs,
        reason: fetched.reason,
      };
    }

    if (fetched.kind === "malformed_index") {
      return {
        status: "malformed_index",
        packageName,
        version,
        attempts,
        elapsedMs,
        reason: fetched.reason,
      };
    }

    if (fetched.kind === "document") {
      const evaluated = evaluatePackageIndexDocument(fetched.document, evalInput);
      switch (evaluated.status) {
        case "ready":
          return {
            status: "ready",
            packageName: evaluated.packageName,
            version: evaluated.version,
            maybeBundleSha256: evaluated.maybeBundleSha256,
            updatedAt: evaluated.updatedAt,
            attempts,
            elapsedMs,
          };
        case "superseded":
          return {
            status: "superseded",
            packageName: evaluated.packageName,
            version: evaluated.version,
            maybeBundleSha256: evaluated.maybeBundleSha256,
            updatedAt: evaluated.updatedAt,
            attempts,
            elapsedMs,
          };
        case "failed":
          return {
            status: "failed",
            packageName: evaluated.packageName,
            version: evaluated.version,
            maybeBundleSha256: evaluated.maybeBundleSha256,
            updatedAt: evaluated.updatedAt,
            attempts,
            elapsedMs,
            reason: evaluated.reason,
          };
        case "sha256_mismatch":
          return {
            status: "sha256_mismatch",
            packageName: evaluated.packageName,
            version: evaluated.version,
            entryStatus: evaluated.entryStatus,
            expectedBundleSha256: evaluated.expectedBundleSha256,
            maybeActualBundleSha256: evaluated.maybeActualBundleSha256,
            updatedAt: evaluated.updatedAt,
            attempts,
            elapsedMs,
            reason: evaluated.reason,
          };
        case "malformed_index":
          return {
            status: "malformed_index",
            packageName: evaluated.packageName,
            version: evaluated.version,
            attempts,
            elapsedMs,
            reason: evaluated.reason,
          };
        case "invalid_config":
          return {
            status: "invalid_config",
            packageName: evaluated.packageName,
            version: evaluated.version,
            reason: evaluated.reason,
          };
        case "pending":
          lastObservation = evaluated.reason;
          break;
      }
    } else {
      lastObservation = fetched.observation;
    }

    if (attempt >= maxAttempts) {
      break;
    }
    const remainingMs = deadlineMs - nowFn();
    if (remainingMs <= 0) {
      break;
    }
    await sleepFn(Math.min(pollIntervalMs, remainingMs));
  }

  const finalElapsedMs = Math.max(0, nowFn() - startMs);
  return {
    status: "timeout",
    packageName,
    version,
    attempts,
    elapsedMs: finalElapsedMs,
    lastObservation,
    reason: `Timed out waiting for ${packageName}@${version} in package-index after ${attempts} attempt(s) (${finalElapsedMs}ms): ${lastObservation}`,
  };
}
