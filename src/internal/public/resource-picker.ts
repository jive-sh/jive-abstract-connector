import { Option, Result, Schema, type Effect } from "effect";
import { carries, inItsWords, refusedBecause, runSystem, type NotRan, type Ran } from "./answers";
import { CONNECTION_OPTION_ID_PATTERN, isValidConnectionOptionId } from "./declaration";
import type { SystemError } from "./system";

/**
 * Runtime-neutral vendor resource-picker setup step contract (compatible with flat setup flows in `setup-flow.ts` and
 * both Convex and Cloudflare Workers runtimes). Lets a person choose the specific resources a connection may reach in
 * the vendor's own picker (for example, Google Picker under `drive.file`) so the chosen IDs become the connection's
 * exact `reach` instead of requesting account-wide access.
 */

/** Maximum number of resources a single picker session or selection may return. */
export const MAX_PICKED_RESOURCES = 500;

/** Unicode control characters: C0, DEL, and C1. */
const CONTROL_CHARACTER = /\p{Cc}/u;

/** Account-wide wildcard reach token that a narrowed picker selection must never produce. */
const WILDCARD_REACH = "*";

type OptionalKeys<Fields extends object> = Schema.Struct<{
  readonly [Key in keyof Fields]: Schema.optionalKey<Schema.declare<Fields[Key]>>;
}>["Type"];

/** Who may start or confirm a resource-picker step (`"connected-user-only"` is required whenever a browser token is returned). */
export const ResourcePickerAuthorizationSchema = Schema.Literals(["connected-user-only", "organization-admin"]);
export type ResourcePickerAuthorization = typeof ResourcePickerAuthorizationSchema.Type;

interface PickedReachOptionsFields {
  /** Maximum number of resources allowed (defaults to `MAX_PICKED_RESOURCES`). */
  readonly maxItems: number;
  /** Whether resource IDs are compared case-insensitively (defaults to `false`, preserving exact case). */
  readonly ignoresCase: boolean;
}

/** Options controlling limit and case-folding for picked-resource reach operations (`ignoresCase` defaults to `false`). */
export type PickedReachOptions = OptionalKeys<PickedReachOptionsFields>;

interface ResolvedPickedReachOptions {
  readonly maxItems: number;
  readonly ignoresCase: boolean;
}

const resolvePickedReachOptions = (options: number | PickedReachOptions): ResolvedPickedReachOptions => {
  if (typeof options === "number") {
    return { maxItems: options, ignoresCase: false };
  }
  return {
    maxItems: Option.getOrElse(Option.fromUndefinedOr(options.maxItems), () => MAX_PICKED_RESOURCES),
    ignoresCase: Option.getOrElse(Option.fromUndefinedOr(options.ignoresCase), () => false),
  };
};

const isNonEmptyTrimmedNoControl = (value: string): boolean => value.length > 0 && value.trim() === value && !CONTROL_CHARACTER.test(value);

const isValidHttpsUrl = (value: string): boolean => {
  if (!isNonEmptyTrimmedNoControl(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname.length > 0 && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
};

const isSafePickedResourceId = (value: string): boolean => {
  if (!isNonEmptyTrimmedNoControl(value)) return false;
  if (value.includes(WILDCARD_REACH) || value === "." || value.includes("..")) return false;
  return true;
};

const validateMaxItems = (maxItems: number): Result.Result<number, string> => {
  if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > MAX_PICKED_RESOURCES) {
    return Result.fail(`maxItems must be an integer between 1 and ${MAX_PICKED_RESOURCES} (got ${String(maxItems)})`);
  }
  return Result.succeed(maxItems);
};

const PickedResourceIdSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    if (isSafePickedResourceId(value)) return true;
    return `picked resource id ${JSON.stringify(value)} must be a non-empty trimmed string without control characters, "*", or ".."`;
  }),
);

const PickedResourceLabelSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    if (isNonEmptyTrimmedNoControl(value)) return true;
    return `picked resource label ${JSON.stringify(value)} must be a non-empty trimmed string without control characters`;
  }),
);

const HttpsUrlSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    if (isValidHttpsUrl(value)) return true;
    return `url ${JSON.stringify(value)} must be a valid https:// URL without embedded credentials or control characters`;
  }),
);

const NonEmptyTrimmedNoControlSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    if (isNonEmptyTrimmedNoControl(value)) return true;
    return `value ${JSON.stringify(value)} must be a non-empty trimmed string without control characters`;
  }),
);

const MaxPickedItemsSchema = Schema.Number.check(
  Schema.makeFilter((value) => {
    if (Number.isInteger(value) && value >= 1 && value <= MAX_PICKED_RESOURCES) return true;
    return `maxItems must be an integer between 1 and ${MAX_PICKED_RESOURCES} (got ${String(value)})`;
  }),
);

/**
 * One vendor resource chosen by a person in the vendor's own picker (for example, a Google Doc selected under
 * `drive.file`). Optional fields encode as omitted JSON keys (`url`, `kind`) and decode as Effect `Option`s.
 */
export const PickedResourceSchema = Schema.Struct({
  id: PickedResourceIdSchema,
  label: PickedResourceLabelSchema,
  maybeUrl: Schema.OptionFromOptionalKey(HttpsUrlSchema),
  maybeKind: Schema.OptionFromOptionalKey(NonEmptyTrimmedNoControlSchema),
}).pipe(Schema.encodeKeys({ maybeUrl: "url", maybeKind: "kind" }));

export type PickedResource = typeof PickedResourceSchema.Type;
export type EncodedPickedResource = typeof PickedResourceSchema.Encoded;

const PickedResourcesArraySchema = Schema.Array(PickedResourceSchema);

/** Decodes an unknown wire value into a validated {@link PickedResource}, throwing on schema failure. */
export const decodePickedResource = Schema.decodeUnknownSync(PickedResourceSchema);

/** Encodes a {@link PickedResource} into its validated JSON-serializable wire representation. */
export const encodePickedResource = Schema.encodeSync(PickedResourceSchema);

/** Validates an unknown wire value against {@link PickedResourceSchema}, returning `Result.succeed` or an error message. */
export const validatePickedResource = (value: unknown): Result.Result<PickedResource, string> =>
  Result.mapError(Schema.decodeUnknownResult(PickedResourceSchema)(value), (error) => error.message);

/**
 * Public, runtime-neutral descriptor handed to the client UI so it can launch the vendor's own file/resource picker.
 * Must strictly never expose the connection's own master OAuth refresh/session token (`runResourcePickerStart` refuses
 * any descriptor carrying a connection secret).
 */
export const ResourcePickerSessionDescriptorSchema = Schema.Struct({
  pickerUrl: HttpsUrlSchema,
  maybeAccessToken: Schema.OptionFromOptionalKey(NonEmptyTrimmedNoControlSchema),
  maybeAppId: Schema.OptionFromOptionalKey(NonEmptyTrimmedNoControlSchema),
  maybeDeveloperKey: Schema.OptionFromOptionalKey(NonEmptyTrimmedNoControlSchema),
  allowedKinds: Schema.Array(NonEmptyTrimmedNoControlSchema),
  maxItems: MaxPickedItemsSchema,
}).pipe(Schema.encodeKeys({ maybeAccessToken: "accessToken", maybeAppId: "appId", maybeDeveloperKey: "developerKey" }));

export type ResourcePickerSessionDescriptor = typeof ResourcePickerSessionDescriptorSchema.Type;
export type EncodedResourcePickerSessionDescriptor = typeof ResourcePickerSessionDescriptorSchema.Encoded;

/** Decodes an unknown wire value into a validated {@link ResourcePickerSessionDescriptor}, throwing on schema failure. */
export const decodeResourcePickerSessionDescriptor = Schema.decodeUnknownSync(ResourcePickerSessionDescriptorSchema);

/** Encodes a {@link ResourcePickerSessionDescriptor} into its validated JSON-serializable wire representation. */
export const encodeResourcePickerSessionDescriptor = Schema.encodeSync(ResourcePickerSessionDescriptorSchema);

/** Validates an unknown wire value against {@link ResourcePickerSessionDescriptorSchema}, returning `Result.succeed` or an error message. */
export const validateResourcePickerSessionDescriptor = (value: unknown): Result.Result<ResourcePickerSessionDescriptor, string> =>
  Result.mapError(Schema.decodeUnknownResult(ResourcePickerSessionDescriptorSchema)(value), (error) => error.message);

/** Runtime-neutral input passed to `ResourcePickerStepDefinition.startPicker`. */
export interface ResourcePickerStartInput<Token> {
  readonly token: Token;
  readonly connection: string;
  readonly organization: string;
  readonly account: { readonly id: string; readonly name: string };
  readonly currentReach: ReadonlyArray<string>;
}

/** Runtime-neutral input passed to `ResourcePickerStepDefinition.confirmPicked` after a person submits picker choices. */
export interface ResourcePickerConfirmInput<Token> extends ResourcePickerStartInput<Token> {
  readonly picked: ReadonlyArray<PickedResource>;
}

interface ResourcePickerStepOptional {
  /** Connection option IDs (methods) this step applies to. When omitted, the step applies to all connection methods. */
  readonly methods: ReadonlyArray<string>;
  /** Maximum number of picked resources allowed on the connection (defaults to `MAX_PICKED_RESOURCES`). */
  readonly maxItems: number;
  /** Whether picked resource IDs are compared case-insensitively (defaults to `false`, preserving exact case). */
  readonly ignoresCase: boolean;
}

/**
 * Declarative setup step for letting a person choose which vendor resources a connection may reach.
 * Runtime-neutral: carries no Convex-specific context so connectors on both Convex and Cloudflare Workers can share it.
 */
export interface ResourcePickerStepDefinition<Token> extends OptionalKeys<ResourcePickerStepOptional> {
  readonly _tag: "ResourcePicker";
  /** Unique setup step name in the connector (e.g. "pickDocuments"). */
  readonly step: string;
  /** Resource type chosen in this step (e.g. "document", "folder"). */
  readonly resourceType: string;
  /** Short human-readable title shown in setup flows (e.g. "Choose Google Docs"). */
  readonly label: string;
  /** Plain-language instructions shown to the person before launching the picker. */
  readonly instructions: string;
  /** Who may start and confirm this picker step (`"connected-user-only"` is mandatory when returning a browser access token). */
  readonly authorization: ResourcePickerAuthorization;
  /** Creates a public picker session descriptor without exposing the connection's master credential. */
  readonly startPicker: (input: ResourcePickerStartInput<Token>) => Effect.Effect<ResourcePickerSessionDescriptor, SystemError>;
  /** Verifies the person's picker selection against the vendor system and returns the confirmed resources. */
  readonly confirmPicked: (input: ResourcePickerConfirmInput<Token>) => Effect.Effect<ReadonlyArray<PickedResource>, SystemError>;
}

/** Flat setup step descriptor produced by {@link resourcePickerSetupStepDescriptor}, compatible with `setup-flow.ts`. */
export interface ResourcePickerFlatSetupStepDescriptor {
  readonly id: string;
  readonly kind: "resource-picker";
  readonly title: string;
  readonly doneTitle: string;
  readonly description: string;
  readonly setupStep: string;
  readonly resourceType: string;
  readonly authorization: ResourcePickerAuthorization;
}

const assertValidPickerMethods = (step: string, methods: ReadonlyArray<string>): void => {
  if (methods.length === 0) {
    throw new Error(`the setup step "${step}" methods must be a non-empty array of valid connection option IDs`);
  }
  const seen = new Set<string>();
  for (const method of methods) {
    if (!isValidConnectionOptionId(method)) {
      throw new Error(`the setup step "${step}" names invalid connection option id "${method}" (must match ${CONNECTION_OPTION_ID_PATTERN.source})`);
    }
    if (seen.has(method)) {
      throw new Error(`the setup step "${step}" lists duplicate connection option id "${method}"`);
    }
    seen.add(method);
  }
};

const formatPickerDoneTitle = (label: string): string => {
  const stripped = label.replace(/^choose\s+/i, "");
  const first = stripped.slice(0, 1).toUpperCase();
  const rest = stripped.slice(1);
  return `${first}${rest} selected`;
};

/**
 * Builds the flat setup step descriptor for a {@link ResourcePickerStepDefinition}, compatible with the flat setup flow
 * model in `setup-flow.ts`. Throws if any declared metadata field or optional `methods` list is invalid.
 */
export function resourcePickerSetupStepDescriptor<Token>(
  definition: Pick<ResourcePickerStepDefinition<Token>, "_tag" | "step" | "resourceType" | "label" | "instructions" | "authorization" | "methods">,
): ResourcePickerFlatSetupStepDescriptor {
  const { step, resourceType, label, instructions, authorization } = definition;
  if (!isNonEmptyTrimmedNoControl(step)) {
    throw new Error(`resource picker step ${JSON.stringify(step)} must be a non-empty trimmed string without control characters`);
  }
  if (!isNonEmptyTrimmedNoControl(resourceType)) {
    throw new Error(`resource picker step "${step}" has invalid resourceType ${JSON.stringify(resourceType)}`);
  }
  if (!isNonEmptyTrimmedNoControl(label)) {
    throw new Error(`resource picker step "${step}" label ${JSON.stringify(label)} must be a non-empty trimmed string without control characters`);
  }
  const trimmedInstructions = instructions.trim();
  if (trimmedInstructions.length === 0) {
    throw new Error(`resource picker step "${step}" instructions must be a non-empty string`);
  }
  if (!Schema.is(ResourcePickerAuthorizationSchema)(authorization)) {
    throw new Error(`resource picker step "${step}" has invalid authorization ${JSON.stringify(authorization)}`);
  }
  const maybeMethods = Option.fromUndefinedOr(definition.methods);
  if (Option.isSome(maybeMethods)) {
    assertValidPickerMethods(step, maybeMethods.value);
  }
  return {
    id: step,
    kind: "resource-picker",
    title: label,
    doneTitle: formatPickerDoneTitle(label),
    description: trimmedInstructions,
    setupStep: step,
    resourceType,
    authorization,
  };
}

interface OptionalMethodsOnly {
  readonly methods: ReadonlyArray<string>;
}

/** Whether a resource-picker setup step applies to the given connection method. Omitted `methods` applies to all methods. */
export const resourcePickerStepAppliesToMethod = (step: OptionalKeys<OptionalMethodsOnly>, maybeMethod: Option.Option<string>): boolean =>
  Option.match(Option.fromUndefinedOr(step.methods), {
    onNone: () => true,
    onSome: (methods) => Option.exists(maybeMethod, (method) => methods.includes(method)),
  });

const validateReachEntry = (id: string, ignoresCase: boolean): Result.Result<string, string> => {
  if (id.length === 0 || id.trim() !== id) {
    return Result.fail(`picked resource id ${JSON.stringify(id)} must be a non-empty trimmed string`);
  }
  if (CONTROL_CHARACTER.test(id)) {
    return Result.fail(`picked resource id ${JSON.stringify(id)} must not contain control characters`);
  }
  if (id.includes(WILDCARD_REACH)) {
    return Result.fail(`picked resource id ${JSON.stringify(id)} must not contain wildcard "*"`);
  }
  if (id === "." || id.includes("..")) {
    return Result.fail(`picked resource id ${JSON.stringify(id)} must not contain path traversal segments`);
  }
  return Result.succeed(ignoresCase ? id.toLowerCase() : id);
};

/**
 * Validates a list of picked resources and returns their canonical, deduplicated reach entries so the person's picked
 * resource IDs become the connection's exact `reach`. Case-sensitive by default (`ignoresCase: false`, preserving exact
 * vendor IDs like Google Drive IDs); pass `{ ignoresCase: true }` for case-insensitive ID formats. Rejects empty
 * selections, `"*"` wildcard escalation, control characters, path traversal segments, and selections larger than
 * `maxItems`.
 */
export function canonicalPickedReach(
  picked: ReadonlyArray<PickedResource>,
  options: number | PickedReachOptions = {},
): Result.Result<ReadonlyArray<string>, string> {
  const { maxItems, ignoresCase } = resolvePickedReachOptions(options);
  const checkedLimit = validateMaxItems(maxItems);
  if (Result.isFailure(checkedLimit)) return Result.fail(checkedLimit.failure);
  if (picked.length === 0) return Result.fail("at least one resource must be selected");
  if (picked.length > checkedLimit.success) {
    return Result.fail(`picked resources count (${picked.length}) exceeds maximum of ${checkedLimit.success}`);
  }
  const seen = new Set<string>();
  const reach: Array<string> = [];
  for (const resource of picked) {
    const checkedId = validateReachEntry(resource.id, ignoresCase);
    if (Result.isFailure(checkedId)) return Result.fail(checkedId.failure);
    if (!seen.has(checkedId.success)) {
      seen.add(checkedId.success);
      reach.push(checkedId.success);
    }
  }
  return Result.succeed(reach);
}

/** How {@link mergePickedReach} updates an existing connection's `reach` when editing picked resources. */
export type MergePickedReachMode = "replace" | "add";

/**
 * Pure helper updating a connection's `reach` from newly picked resources:
 * - `"replace"` narrows or replaces the connection's reach with the canonicalized `nextPicked` entries (allowing removal
 *   of previously picked resources and narrowing away from wildcard `"*"`).
 * - `"add"` appends newly picked entries to `currentReach` (including empty starting reach `[]`) without duplicates,
 *   rejecting wildcard `"*"` in either `currentReach` or `nextPicked` so picked reach can never escalate to
 *   account-wide access.
 */
export function mergePickedReach(
  currentReach: ReadonlyArray<string>,
  nextPicked: ReadonlyArray<PickedResource>,
  mode: MergePickedReachMode,
  options: number | PickedReachOptions = {},
): Result.Result<ReadonlyArray<string>, string> {
  const { maxItems, ignoresCase } = resolvePickedReachOptions(options);
  const checkedNext = canonicalPickedReach(nextPicked, { maxItems, ignoresCase });
  if (Result.isFailure(checkedNext)) return Result.fail(checkedNext.failure);
  if (mode === "replace") return Result.succeed(checkedNext.success);

  const seen = new Set<string>();
  const merged: Array<string> = [];
  for (const entry of currentReach) {
    if (entry.includes(WILDCARD_REACH)) {
      return Result.fail('cannot add picked resources to wildcard "*" reach; use "replace" mode to narrow reach');
    }
    const checkedCurrent = validateReachEntry(entry, ignoresCase);
    if (Result.isFailure(checkedCurrent)) return Result.fail(checkedCurrent.failure);
    if (!seen.has(checkedCurrent.success)) {
      seen.add(checkedCurrent.success);
      merged.push(checkedCurrent.success);
    }
  }
  for (const entry of checkedNext.success) {
    if (!seen.has(entry)) {
      seen.add(entry);
      merged.push(entry);
    }
  }
  if (merged.length > maxItems) {
    return Result.fail(`merged picked resources count (${merged.length}) exceeds maximum of ${maxItems}`);
  }
  return Result.succeed(merged);
}

/**
 * Explicit pure helper removing specific resource IDs from a connection's picked `reach` (never called by
 * `confirmPicked`). Rejects `"*"` and empty/invalid IDs, preserves the order of remaining entries, respects
 * `ignoresCase` (default `false`), and allows resulting in `[]` when all picked items are explicitly removed.
 */
export function removePickedReach(
  currentReach: ReadonlyArray<string>,
  removeIds: ReadonlyArray<string>,
  options: PickedReachOptions = {},
): Result.Result<ReadonlyArray<string>, string> {
  const { maxItems, ignoresCase } = resolvePickedReachOptions(options);
  const checkedLimit = validateMaxItems(maxItems);
  if (Result.isFailure(checkedLimit)) return Result.fail(checkedLimit.failure);
  if (removeIds.length === 0) return Result.fail("at least one resource id must be specified to remove");
  const toRemove = new Set<string>();
  for (const id of removeIds) {
    const checkedId = validateReachEntry(id, ignoresCase);
    if (Result.isFailure(checkedId)) return Result.fail(checkedId.failure);
    toRemove.add(checkedId.success);
  }
  const seen = new Set<string>();
  const remaining: Array<string> = [];
  for (const entry of currentReach) {
    if (entry.includes(WILDCARD_REACH)) {
      return Result.fail('cannot remove picked resources from wildcard "*" reach');
    }
    const checkedCurrent = validateReachEntry(entry, ignoresCase);
    if (Result.isFailure(checkedCurrent)) return Result.fail(checkedCurrent.failure);
    if (!toRemove.has(checkedCurrent.success) && !seen.has(checkedCurrent.success)) {
      seen.add(checkedCurrent.success);
      remaining.push(checkedCurrent.success);
    }
  }
  return Result.succeed(remaining);
}

/** Input to {@link runResourcePickerStart}. */
export interface RunResourcePickerStartInput<Token> {
  readonly step: ResourcePickerStepDefinition<Token>;
  readonly input: ResourcePickerStartInput<Token>;
  readonly tokenSecrets: ReadonlyArray<string>;
}

/** Input to {@link runResourcePickerConfirm}. */
export interface RunResourcePickerConfirmInput<Token> {
  readonly step: ResourcePickerStepDefinition<Token>;
  readonly input: ResourcePickerConfirmInput<Token>;
  readonly tokenSecrets: ReadonlyArray<string>;
}

/** Verified picker selection, its newly added reach entries, and the resulting full additive connection `reach`. */
export interface ConfirmedPickedResources {
  readonly picked: ReadonlyArray<PickedResource>;
  readonly addedReach: ReadonlyArray<string>;
  readonly reach: ReadonlyArray<string>;
}

const pickerRefusal = (reason: string): NotRan => ({ ok: false, refusal: refusedBecause(reason), signInExpired: false });

const resolveConfirmOptions = <Token>(
  options: number | PickedReachOptions,
  step: Pick<ResourcePickerStepDefinition<Token>, "maxItems" | "ignoresCase">,
): ResolvedPickedReachOptions => {
  if (typeof options === "number") {
    return {
      maxItems: options,
      ignoresCase: Option.getOrElse(Option.fromUndefinedOr(step.ignoresCase), () => false),
    };
  }
  const maybeMaxItems = Option.orElse(Option.fromUndefinedOr(options.maxItems), () => Option.fromUndefinedOr(step.maxItems));
  const maybeIgnoresCase = Option.orElse(Option.fromUndefinedOr(options.ignoresCase), () => Option.fromUndefinedOr(step.ignoresCase));
  return {
    maxItems: Option.getOrElse(maybeMaxItems, () => MAX_PICKED_RESOURCES),
    ignoresCase: Option.getOrElse(maybeIgnoresCase, () => false),
  };
};

/**
 * Runs `step.startPicker` inside the `runSystem` boundary, validates the returned session descriptor against
 * {@link ResourcePickerSessionDescriptorSchema}, fails closed if a browser access token is returned without
 * `"connected-user-only"` authorization, and refuses any descriptor or failure message carrying a connection secret
 * from `tokenSecrets`.
 */
export async function runResourcePickerStart<Token>(params: RunResourcePickerStartInput<Token>): Promise<Ran<ResourcePickerSessionDescriptor>> {
  const { step, input, tokenSecrets } = params;
  const doing = `starting resource picker "${step.step}"`;
  const ran = await runSystem(doing, inItsWords(doing, tokenSecrets), () => step.startPicker(input));
  if (!ran.ok) return ran;
  try {
    if (carries(ran.value, tokenSecrets)) return pickerRefusal(`${doing} gave an answer that can't be returned`);
    if (!Schema.is(ResourcePickerSessionDescriptorSchema)(ran.value)) return pickerRefusal(`${doing} gave an invalid picker session descriptor`);
    const encoded = Schema.encodeSync(ResourcePickerSessionDescriptorSchema)(ran.value);
    if (carries(encoded, tokenSecrets)) return pickerRefusal(`${doing} gave an answer that can't be returned`);
    const clean = Schema.decodeUnknownSync(ResourcePickerSessionDescriptorSchema)(encoded);
    if (Option.isSome(clean.maybeAccessToken) && step.authorization !== "connected-user-only") {
      return pickerRefusal("a resource picker that returns a browser access token must require connected-user-only authorization");
    }
    return { ok: true, value: clean };
  } catch {
    return pickerRefusal(`${doing} gave an answer that can't be returned`);
  }
}

/**
 * Runs `step.confirmPicked` inside the `runSystem` boundary, validates the confirmed resources against
 * {@link PickedResourceSchema}, and ALWAYS adds newly confirmed picks to `input.currentReach` via
 * {@link mergePickedReach} in `"add"` mode (never replacing or removing prior picks). Refuses any selection or failure
 * message carrying a connection secret from `tokenSecrets`.
 */
export async function runResourcePickerConfirm<Token>(
  params: RunResourcePickerConfirmInput<Token>,
  options: number | PickedReachOptions = {},
): Promise<Ran<ConfirmedPickedResources>> {
  const { step, input, tokenSecrets } = params;
  const doing = `confirming resource picker "${step.step}"`;
  const ran = await runSystem(doing, inItsWords(doing, tokenSecrets), () => step.confirmPicked(input));
  if (!ran.ok) return ran;
  try {
    if (carries(ran.value, tokenSecrets)) return pickerRefusal(`${doing} gave an answer that can't be returned`);
    if (!Schema.is(PickedResourcesArraySchema)(ran.value)) return pickerRefusal(`${doing} gave an invalid resource selection`);
    const encoded = Schema.encodeSync(PickedResourcesArraySchema)(ran.value);
    if (carries(encoded, tokenSecrets)) return pickerRefusal(`${doing} gave an answer that can't be returned`);
    const cleanPicked = Schema.decodeUnknownSync(PickedResourcesArraySchema)(encoded);
    const resolved = resolveConfirmOptions(options, step);
    const addedResult = canonicalPickedReach(cleanPicked, resolved);
    if (Result.isFailure(addedResult)) {
      if (carries(addedResult.failure, tokenSecrets)) return pickerRefusal(`${doing} gave an answer that can't be returned`);
      return pickerRefusal(`${doing} failed: ${addedResult.failure}`);
    }
    const mergedResult = mergePickedReach(input.currentReach, cleanPicked, "add", resolved);
    if (Result.isFailure(mergedResult)) {
      if (carries(mergedResult.failure, tokenSecrets)) return pickerRefusal(`${doing} gave an answer that can't be returned`);
      return pickerRefusal(`${doing} failed: ${mergedResult.failure}`);
    }
    return { ok: true, value: { picked: cleanPicked, addedReach: addedResult.success, reach: mergedResult.success } };
  } catch {
    return pickerRefusal(`${doing} gave an answer that can't be returned`);
  }
}
