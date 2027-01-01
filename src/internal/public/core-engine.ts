import type { GenericValidator, Infer } from "convex/values";
import { Array as Arr, Option, Predicate, Record, Schema, type Effect } from "effect";
import {
  isSafeId,
  operationExecutionOf,
  refused,
  SETUP_ACTION,
  type ParsedId,
  type ProviderDefinition,
  type ResourceTypeDefinition,
  type ResourceTypeRef,
} from "jive-abstract-resource-provider";
import { answered, inDeclaredWords, inItsWords, isRefused, refusedBecause, runSystem, type NotRan, type Refused } from "./answers";
import { DEFAULT_CONNECTION_OPTION_ID } from "./declaration";
import type { ConnectionAccessQuery, ConnectionSecretsStore, RefreshLockCoordinator, SealedConnectionRecord } from "./ports";
import { isAtCreationParent } from "./provider-schema";
import { openCredential, sealCredential, type SealingFailure } from "./sealing";
import type { ScopedIssuance, SystemCredential, SystemError, SystemFailure } from "./system";

/**
 * Runtime-neutral connector engine primitives: provider validation, reach/ID canonicalization, credential opening,
 * single-flight refresh with CAS protection, SignInExpired CAS marking, and secret-scrubbed execution (`withToken`).
 * Zero Convex `ctx.db` / `actionGeneric` dependency.
 */

type AnyType = ResourceTypeDefinition;
type AnyIdFormat = AnyType["id"];

/** How long one refresh holds its turn: four times what answers.ts lets a call to a system take. */
export const REFRESH_LEASE_MS = 120_000;
/** How long before its end a credential is refreshed. */
export const REFRESH_BEFORE_MS = 60_000;
export const REFRESH_WAIT_MS = 500;
export const REFRESH_WAITS = 60;
/** How often a disconnect starts again because the credential it ended was replaced meanwhile. */
export const DISCONNECT_TRIES = 5;

/** A part of a connection's reach: an organization's name, or "*" for all of it. */
export const REACH_EVERYTHING = "*";
/** Wildcard target refused by `issue`, since a job credential is made for one resource. */
export const EVERY_INSTANCE = "*";

export const NO_CONNECTION = "the connection doesn't exist";
export const NOTHING_REQUESTED = "a sign-in requests at least one resource type";
export const ACCOUNT_ADMISSION_CLOSED = "additional accounts are unavailable until activated for this organization";

export const SEALING_REASONS: Readonly<Record<SealingFailure, string>> = {
  keyUnusable: "CONNECTION_KEY isn't a usable key on this component",
  keyVersionDiffers: "the credential is sealed under another version of CONNECTION_KEY",
  unreadable: "the sealed credential can't be opened with CONNECTION_KEY",
};

/** The names every type's functions and calls already use, which an operation may not redefine. */
export const TYPE_FUNCTIONS: ReadonlyArray<string> = ["create", "get", "list", "update", "remove", "resolve", SETUP_ACTION];
export const CALL_ARGUMENTS: ReadonlyArray<string> = ["id", "parts", "connection", "organization", "reach", "token", "ctx", "spec", "changes", "parent"];

export const MAX_OPAQUE_ID_LENGTH = 256;

/**
 * What stands for an answer the contract doesn't allow. No shape the component answers with is a text, so it is always
 * refused, whatever the type's own validators take. A malformed answer is never wrapped or passed on in its place: a
 * validator can take what the checks here haven't read.
 */
export const NOT_AN_ANSWER = "not an answer";

/** Whether `part` (case-insensitive) falls within a connection's `reach` (`"*"` reaches every name). */
export const reachIncludes = (reach: ReadonlyArray<string>, part: string): boolean =>
  reach.some((entry) => entry === REACH_EVERYTHING || entry.toLowerCase() === part.toLowerCase());

/** Whether an opaque immutable ID is safe to pass through to a resource type implementing `resolve`. */
export const isSafeOpaqueId = (id: string): boolean => {
  if (id.length === 0 || id.length > MAX_OPAQUE_ID_LENGTH) return false;
  if (id !== id.trim() || id === "." || id === REACH_EVERYTHING) return false;
  if (id.includes("..") || id.includes("?") || id.includes("#") || id.includes("\\")) return false;
  for (let index = 0; index < id.length; index += 1) {
    const code = id.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
    if (code >= 0x80 && code <= 0x9f) return false;
  }
  return !/\s/.test(id);
};

/** The reach as stored, or none when it isn't one: "*" alone, or non-empty trimmed names lowercased. */
export const canonicalReach = (reach: ReadonlyArray<string>): Option.Option<Array<string>> => {
  const parts = reach.map((part) => part.toLowerCase());
  if (parts.length === 0 || parts.some((part) => part === "" || part !== part.trim())) return Option.none();
  return parts.includes(REACH_EVERYTHING) && parts.length > 1 ? Option.none() : Option.some(parts);
};

const isSameText = (a: string, b: string): boolean => a === b;
const areSameParts = Record.makeEquivalence<string, string>(isSameText);

/** Whether what a type wrote back reads as the very id that was checked. */
export const samePlace = (checked: ParsedId, maybeRead: Option.Option<ParsedId>): boolean =>
  Option.exists(maybeRead, (read) => read.id === checked.id && read.reach === checked.reach && areSameParts(read.parts, checked.parts));

/** A type's own parse, checked again: for what no id may hold, and that its parts make the id and the reach it claims. */
export const safe = (format: AnyIdFormat, maybeParsed: Option.Option<ParsedId>): Option.Option<ParsedId> =>
  Option.filter(maybeParsed, (parsed) => isSafeId(parsed) && samePlace(parsed, format.fromParts(parsed.parts)));

/** The id `text` is, or none where the format refuses it. */
export const idOf = (format: AnyIdFormat, text: string): Option.Option<ParsedId> => safe(format, format.parseId(text));

export const badId = (typeName: string): Refused => refusedBecause(`that is no ${typeName} id`);

/**
 * Whether an operation says what its id names and which arguments are ids. A provider built with
 * jive-abstract-resource-provider before 0.2.0 says so under another name, `authorizeAt`. Read as an operation on a
 * resource, one on a creation parent would take a grant on every resource, so such a provider is no definition at all. That
 * holds with `authorizeOn` beside the old name too: an operation that spreads the defaults has both.
 */
const isIdentified = Schema.is(Schema.Struct({ authorizeOn: Schema.Literals(["resource", "createdIn"]), idArguments: Schema.Array(Schema.Unknown) }));
const saysItsIds = (operation: unknown): boolean => isIdentified(operation) && !Predicate.hasProperty(operation, "authorizeAt");

/** Metadata summary for one declared resource type across a connector's providers. */
export interface ResourceTypeSummary {
  readonly provider: string;
  readonly resourceType: string;
  readonly label: string;
  readonly description: string;
  readonly permissions: ReadonlyArray<string>;
}

/** Validated resource type catalog produced from a connector's `providers` array. */
export interface ValidatedProviders {
  readonly types: ReadonlyMap<string, AnyType>;
  readonly typeByProviderAndName: ReadonlyMap<string, AnyType>;
  readonly resourceTypes: ReadonlyArray<ResourceTypeSummary>;
  readonly typeNamed: (name: string) => Option.Option<AnyType>;
  readonly resourceTypeNamed: (resourceType: string) => Option.Option<ResourceTypeSummary>;
  readonly hasResourceType: (asked: ResourceTypeRef) => boolean;
  readonly labelOf: (resourceType: string) => string;
}

/** Validates all resource types, operations, execution modes, and id arguments across a connector's providers. */
export function validateProviders(providers: ReadonlyArray<ProviderDefinition>): ValidatedProviders {
  const types = new Map<string, AnyType>();
  const typeByProviderAndName = new Map<string, AnyType>();
  const typeNamed = (name: string): Option.Option<AnyType> => Option.fromUndefinedOr(types.get(name));
  for (const provider of providers) {
    for (const [name, type] of Object.entries<AnyType>(provider.resourceTypes)) {
      if (types.has(name)) throw new Error(`two providers of one connector have the resource type "${name}"`);
      typeByProviderAndName.set(`${provider.kind}\0${name}`, type);
      for (const [operationName, operation] of Object.entries(type.operations)) {
        if (!saysItsIds(operation)) {
          throw new Error(
            `the operation "${operationName}" of "${name}" doesn't say what its id names (authorizeOn) and which arguments are ids (idArguments): build its provider with jive-abstract-resource-provider 0.2.0 or later`,
          );
        }
        if (TYPE_FUNCTIONS.includes(operationName)) throw new Error(`the operation "${operationName}" of "${name}" has the name of a function every type has`);
        if (
          Predicate.hasProperty(operation, "execution") &&
          operation.execution !== "action" &&
          operation.execution !== "mutation" &&
          operation.execution !== "query"
        ) {
          throw new Error(`the operation "${operationName}" of "${name}" has invalid execution: expected "action", "mutation", or "query"`);
        }
        const execution = operationExecutionOf(operation);
        if (Predicate.hasProperty(operation, "watchable")) {
          if (typeof operation.watchable !== "boolean") {
            throw new Error(`the operation "${operationName}" of "${name}" has non-boolean watchable`);
          }
          if (execution !== "query") {
            throw new Error(`the operation "${operationName}" of "${name}" sets watchable, which is only allowed when execution is "query"`);
          }
        }
        for (const argument of Object.keys(operation.args)) {
          if (argument === "spec" && isAtCreationParent(operation)) continue;
          if (CALL_ARGUMENTS.includes(argument)) {
            throw new Error(`the operation "${operationName}" of "${name}" has an argument named "${argument}", which every call has`);
          }
        }
      }
      types.set(name, type);
    }
  }
  for (const [name, type] of types) {
    for (const [operationName, operation] of Object.entries(type.operations)) {
      const idArguments = new Set<string>();
      for (const { argument, resourceType: argumentType, permission } of operation.idArguments) {
        if (idArguments.has(argument)) throw new Error(`the operation "${operationName}" declares the id argument "${argument}" more than once`);
        idArguments.add(argument);
        // It holds one id's text, so it is a string or an optional one.
        if (!Option.exists(Record.get(operation.args, argument), (validator) => validator.kind === "string")) {
          throw new Error(`the operation "${operationName}" of "${name}" has no text argument "${argument}"`);
        }
        if (!Option.exists(typeNamed(argumentType), (targetType) => targetType.permissions.includes(permission))) {
          throw new Error(`the argument "${argument}" of "${operationName}" is of no resource type with the permission "${permission}"`);
        }
      }
    }
  }
  const resourceTypes: ReadonlyArray<ResourceTypeSummary> = providers.flatMap((provider) =>
    Object.entries<AnyType>(provider.resourceTypes).map(([resourceType, type]) => ({
      provider: provider.kind,
      resourceType,
      label: type.label,
      description: type.description,
      permissions: [...type.permissions],
    })),
  );
  const hasResourceType = (asked: ResourceTypeRef): boolean =>
    resourceTypes.some((one) => one.provider === asked.provider && one.resourceType === asked.resourceType);
  const resourceTypeNamed = (resourceType: string) => Arr.findFirst(resourceTypes, (one) => one.resourceType === resourceType);
  const labelOf = (resourceType: string): string => Option.match(resourceTypeNamed(resourceType), { onNone: () => resourceType, onSome: ({ label }) => label });
  return { types, typeByProviderAndName, resourceTypes, typeNamed, resourceTypeNamed, hasResourceType, labelOf };
}

/** The requested types, in providers' order: refused when empty, when one isn't provided, or when one is asked twice. */
export function requestedOf(
  systemName: string,
  resourceTypes: ReadonlyArray<ResourceTypeSummary>,
  requested: ReadonlyArray<ResourceTypeRef>,
): Array<ResourceTypeRef> | Refused {
  if (requested.length === 0) return refusedBecause(NOTHING_REQUESTED);
  const hasResourceType = (asked: ResourceTypeRef): boolean =>
    resourceTypes.some((one) => one.provider === asked.provider && one.resourceType === asked.resourceType);
  const maybeUnknown = Arr.findFirst(requested, (asked) => !hasResourceType(asked));
  if (Option.isSome(maybeUnknown)) {
    return refusedBecause(`${systemName} provides no resource type "${maybeUnknown.value.resourceType}" of "${maybeUnknown.value.provider}"`);
  }
  const chosen = resourceTypes.filter((one) => requested.some((asked) => asked.provider === one.provider && asked.resourceType === one.resourceType));
  if (chosen.length !== requested.length) return refusedBecause("a resource type is requested more than once");
  return chosen.map(({ provider, resourceType }) => ({ provider, resourceType }));
}

/** Resolves an optional `method` argument against declared connection options, or refuses naming valid option IDs. */
export function resolvedMethodOf(systemName: string, optionIds: ReadonlyArray<string>, maybeMethod: Option.Option<string>): Option.Option<string> | Refused {
  if (optionIds.length === 0) {
    if (Option.isNone(maybeMethod) || maybeMethod.value === DEFAULT_CONNECTION_OPTION_ID) return Option.none();
    return refusedBecause(`${systemName} does not support connection option "${maybeMethod.value}"`);
  }
  if (optionIds.length === 1) {
    const only = Option.getOrThrow(Arr.head(optionIds));
    if (Option.isNone(maybeMethod) || maybeMethod.value === only) return Option.some(only);
    return refusedBecause(`${systemName} has no connection option "${maybeMethod.value}"; valid options: ${only}`);
  }
  if (Option.isNone(maybeMethod)) {
    return refusedBecause(`${systemName} requires a connection option (method); valid options: ${optionIds.join(", ")}`);
  }
  if (!optionIds.includes(maybeMethod.value)) {
    return refusedBecause(`${systemName} has no connection option "${maybeMethod.value}"; valid options: ${optionIds.join(", ")}`);
  }
  return maybeMethod;
}

/** AES-GCM additional authenticated data binding a sealed credential to its `(organization, system)` owner. */
export const bindingOf = (organization: string, systemName: string): string => JSON.stringify([organization, systemName]);

/** The whole blob is protected even when the connector reports only individual secrets inside it. */
export interface OpenedCredential<Token> {
  readonly blob: string;
  readonly token: Token;
  readonly tokenSecrets: ReadonlyArray<string>;
  readonly secrets: ReadonlyArray<string>;
}

/** System-specific credential decoding, refresh, and revocation hooks required by the core engine. */
export interface CredentialOperations<Token> {
  readonly system: string;
  readonly refusals: Readonly<Record<string, string>>;
  readonly maybeConnectionKey: () => Option.Option<string>;
  readonly tokenOf: (blob: string) => Token;
  readonly secretsOf: (token: Token) => ReadonlyArray<string>;
  readonly refresh: (input: { readonly blob: string }) => Effect.Effect<SystemCredential, SystemError>;
  readonly end: (input: { readonly token: Token }) => Effect.Effect<void, SystemFailure>;
}

/** An end that is a finite timestamp, or none for a credential that has none. */
export const isExpiry = (value: unknown): value is Option.Option<number> => Option.isOption(value) && (Option.isNone(value) || Number.isFinite(value.value));

export const hasBlob = (value: unknown): value is { readonly blob: string } => Predicate.hasProperty(value, "blob") && typeof value.blob === "string";

export const isSystemCredential = (value: unknown): value is SystemCredential =>
  hasBlob(value) &&
  Predicate.hasProperty(value, "maybeExpiresAt") &&
  isExpiry(value.maybeExpiresAt) &&
  Predicate.hasProperty(value, "refreshable") &&
  typeof value.refreshable === "boolean";

/** The token of a blob. A connector's own parsing throws with the blob in its words, so nothing of it gets out. */
export function openBlob<Token>(ops: Pick<CredentialOperations<Token>, "tokenOf" | "secretsOf">, blob: string): OpenedCredential<Token> | Refused {
  try {
    const token = ops.tokenOf(blob);
    const tokenSecrets = [...ops.secretsOf(token)];
    return { blob, token, tokenSecrets, secrets: [blob, ...tokenSecrets] };
  } catch {
    return refusedBecause("the credential can't be read");
  }
}

/** Opens an AES-GCM sealed credential bound to `(value.organization, ops.system)` and decodes its token. */
export async function openSealedCredential<Token>(
  ops: Pick<CredentialOperations<Token>, "system" | "maybeConnectionKey" | "tokenOf" | "secretsOf">,
  value: Pick<SealedConnectionRecord, "organization" | "sealed" | "keyVersion">,
): Promise<OpenedCredential<Token> | Refused> {
  const opened = await openCredential(
    ops.maybeConnectionKey(),
    { sealed: value.sealed, keyVersion: value.keyVersion },
    bindingOf(value.organization, ops.system),
  );
  return typeof opened === "string" ? refusedBecause(SEALING_REASONS[opened]) : openBlob(ops, opened.plaintext);
}

/** Ends a sign-in at the system. A refusal says why it couldn't, and the credential may still be valid. */
export async function endCredential<Token>(ops: Pick<CredentialOperations<Token>, "end">, opened: OpenedCredential<Token>): Promise<Option.Option<Refused>> {
  const ended = await runSystem("ending the sign-in", inItsWords("ending the sign-in", opened.secrets), () => ops.end({ token: opened.token }));
  return ended.ok ? Option.none() : Option.some(ended.refusal);
}

/** A usable blob can still have invalid metadata. End it before refusing to store the credential. */
export async function endMalformedCredential<Token>(ops: Pick<CredentialOperations<Token>, "tokenOf" | "secretsOf" | "end">, value: unknown): Promise<void> {
  if (!hasBlob(value)) return;
  const opened = openBlob(ops, value.blob);
  if (!isRefused(opened)) await endCredential(ops, opened);
}

/**
 * The refusal of a call that used `used`. When the system no longer accepts that sign-in, the account is marked expired
 * via CAS (`was: used.sealed`) first, unless another credential was stored since the call read it.
 */
export async function refusalOf(
  secretsStore: Pick<ConnectionSecretsStore, "expireSignIn">,
  connection: string,
  used: Pick<SealedConnectionRecord, "sealed">,
  ran: NotRan,
): Promise<Refused> {
  if (ran.signInExpired) await secretsStore.expireSignIn({ connection, was: used.sealed });
  return ran.refusal;
}

/** Clock and retry timing configuration for `openCurrent` (defaulted to production constants; injectable for unit tests). */
export interface RefreshTiming {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly waitMs: number;
  readonly maxWaits: number;
  readonly leaseMs: number;
}

export const DEFAULT_REFRESH_TIMING: RefreshTiming = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  waitMs: REFRESH_WAIT_MS,
  maxWaits: REFRESH_WAITS,
  leaseMs: REFRESH_LEASE_MS,
};

async function refreshOrRefuse<Token>(input: {
  readonly secretsStore: ConnectionSecretsStore;
  readonly credentials: CredentialOperations<Token>;
  readonly connection: string;
  readonly stored: SealedConnectionRecord;
}): Promise<"stored" | Refused> {
  const { secretsStore, credentials, connection, stored } = input;
  const previous = await openSealedCredential(credentials, stored);
  if (isRefused(previous)) return previous;
  const ran = await runSystem("refreshing the sign-in", inDeclaredWords("refreshing the sign-in", credentials.refusals), () =>
    credentials.refresh({ blob: previous.blob }),
  );
  if (!ran.ok) return await refusalOf(secretsStore, connection, stored, ran);
  const renewed = ran.value;
  if (!isSystemCredential(renewed)) {
    await endMalformedCredential(credentials, renewed);
    return refusedBecause("refreshing the sign-in gave no credential");
  }
  const abandon = async (reason: string): Promise<Refused> => {
    const opened = openBlob(credentials, renewed.blob);
    if (!isRefused(opened)) await endCredential(credentials, opened);
    return refusedBecause(reason);
  };
  const sealed = await sealCredential(credentials.maybeConnectionKey(), renewed.blob, bindingOf(stored.organization, credentials.system));
  if (typeof sealed === "string") return await abandon(SEALING_REASONS[sealed]);
  const kept = await secretsStore
    .reseal({
      connection,
      was: stored.sealed,
      sealed: sealed.sealed,
      keyVersion: sealed.keyVersion,
      maybeExpiresAt: renewed.maybeExpiresAt,
      refreshable: renewed.refreshable,
    })
    .catch(() => "unstored" as const);
  if (kept === "unstored") return await abandon("the refreshed credential couldn't be stored");
  return kept === "kept" ? "stored" : await abandon("the connection was replaced or ended while its credential was refreshed");
}

async function refresh<Token>(input: {
  readonly secretsStore: ConnectionSecretsStore;
  readonly refreshLock: RefreshLockCoordinator;
  readonly credentials: CredentialOperations<Token>;
  readonly connection: string;
  readonly stored: SealedConnectionRecord;
}): Promise<Option.Option<Refused>> {
  const { secretsStore, refreshLock, credentials, connection, stored } = input;
  try {
    const refreshed = await refreshOrRefuse({ secretsStore, credentials, connection, stored });
    return refreshed === "stored" ? Option.none() : Option.some(refreshed);
  } finally {
    // Always release the lease for `stored.sealed` (a no-op if `reseal` already replaced `sealed` in Convex,
    // and required for decoupled lock coordinators such as a Cloudflare Durable Object).
    await refreshLock.release({ connection, sealed: stored.sealed }).catch(() => {});
  }
}

/** Input to `openCurrent`. */
export interface OpenCurrentInput<Token, A extends { readonly connection: SealedConnectionRecord }> {
  readonly secretsStore: ConnectionSecretsStore;
  readonly refreshLock: RefreshLockCoordinator;
  readonly credentials: CredentialOperations<Token>;
  readonly connection: string;
  readonly read: () => Promise<A | Refused>;
}

/**
 * Opens the current valid credential for `connection`, refreshing via single-flight lock + CAS only when needed
 * (0 lock calls on the fast path), and repeating the same ownership, reach, and enabled-resource read after every wait
 * and refresh before opening the credential.
 */
export async function openCurrent<Token, A extends { readonly connection: SealedConnectionRecord }>(
  input: OpenCurrentInput<Token, A>,
  timing: RefreshTiming = DEFAULT_REFRESH_TIMING,
): Promise<{ readonly opened: OpenedCredential<Token>; readonly allowed: A } | Refused> {
  const { secretsStore, refreshLock, credentials, connection, read } = input;
  let refreshedOnce = false;
  for (let waits = 0; ; waits += 1) {
    const allowed = await read();
    if (isRefused(allowed)) return allowed;
    const { refreshable, sealed, maybeExpiresAt } = allowed.connection;
    const lasts = Option.match(maybeExpiresAt, {
      onNone: () => true,
      onSome: (expiresAt) => expiresAt - timing.now() >= REFRESH_BEFORE_MS,
    });
    if (refreshedOnce || !refreshable || lasts) {
      const opened = await openSealedCredential(credentials, allowed.connection);
      return isRefused(opened) ? opened : { opened, allowed };
    }
    const claim = await refreshLock.acquire({ connection, sealed, now: timing.now(), leaseMs: timing.leaseMs });
    if (claim === "mine") {
      const maybeFailed = await refresh({ secretsStore, refreshLock, credentials, connection, stored: allowed.connection });
      if (Option.isSome(maybeFailed)) return maybeFailed.value;
      refreshedOnce = true;
    } else {
      if (waits >= timing.maxWaits) return refusedBecause("another call is refreshing the connection's credential");
      await timing.sleep(timing.waitMs);
    }
  }
}

export type WithAnswer<Shape extends GenericValidator> = {
  readonly answer: unknown;
  readonly validator: Shape | typeof refused;
};

export type FinishedAnswer<Shape extends GenericValidator> = WithAnswer<Shape> & typeof ScopedIssuance.Type;

export type TokenExecutionMode<Token> = { readonly kind: "local" } | { readonly kind: "external"; readonly credentials: CredentialOperations<Token> };

export interface WithTokenInput<Token, Answer, Shape extends GenericValidator> {
  readonly mode: TokenExecutionMode<Token>;
  readonly secretsStore: ConnectionSecretsStore;
  readonly refreshLock: RefreshLockCoordinator;
  readonly query: ConnectionAccessQuery;
  readonly doing: string;
  readonly runLocal: (reach: ReadonlyArray<string>) => Effect.Effect<Answer, SystemError>;
  readonly runExternal: (input: { readonly token: Token; readonly reach: ReadonlyArray<string> }) => Effect.Effect<Answer, SystemError>;
  readonly finish: (answer: Answer, reach: ReadonlyArray<string>) => FinishedAnswer<Shape>;
}

/**
 * Checks organization ownership, reach, and enabled resource types via `secretsStore`, opens/refreshes the credential
 * when external, runs the system handler inside `runSystem` (30s timeout), marks `SignInExpired` via CAS when reported,
 * and validates + secret-scrubs the answer before returning.
 */
export async function withToken<Token, Answer, Shape extends GenericValidator>(
  input: WithTokenInput<Token, Answer, Shape>,
  timing: RefreshTiming = DEFAULT_REFRESH_TIMING,
): Promise<Infer<Shape> | Refused> {
  const { mode, secretsStore, refreshLock, query, doing, runLocal, runExternal, finish } = input;
  if (mode.kind === "local") {
    const allowed = await secretsStore.readAllowed(query);
    if (isRefused(allowed)) return allowed;
    const ran = await runSystem(doing, inItsWords(doing, []), () => runLocal(allowed.reach));
    if (!ran.ok) return ran.refusal;
    try {
      if (isRefused(ran.value)) return answered(doing, refused, [], refusedBecause(ran.value.reason));
      const finished = finish(ran.value, allowed.reach);
      return answered(doing, finished.validator, [], finished.answer);
    } catch {
      return refusedBecause(`${doing} gave an answer that can't be returned`);
    }
  }
  const current = await openCurrent(
    {
      secretsStore,
      refreshLock,
      credentials: mode.credentials,
      connection: query.connection,
      read: () => secretsStore.readAllowed(query),
    },
    timing,
  );
  if (isRefused(current)) return current;
  const {
    allowed,
    opened: { token, secrets, tokenSecrets },
  } = current;
  const ran = await runSystem(doing, inItsWords(doing, secrets), () => runExternal({ token, reach: allowed.reach }));
  if (!ran.ok) return await refusalOf(secretsStore, query.connection, allowed.connection, ran);
  try {
    // A refusal the system answers with is built anew, so nothing else it put there goes with it.
    if (isRefused(ran.value)) return answered(doing, refused, secrets, refusedBecause(ran.value.reason));
    const finished = finish(ran.value, allowed.reach);
    return answered(doing, finished.validator, secrets, finished.answer, {
      names: Option.getOrElse(Option.fromUndefinedOr(finished.allowScopedSecrets), () => []),
      tokenSecrets,
    });
  } catch {
    return refusedBecause(`${doing} gave an answer that can't be returned`);
  }
}
