import { v, type Infer } from "convex/values";
import { Array as Arr, Option } from "effect";
import { connection, missing, refused, resourceTypeRef } from "jive-abstract-resource-provider";
import { resourcePickerAuthorization } from "./setup-flow";

/**
 * What an organization is told about each account it connected, returned by `connection.forOrganization`:
 * - `Connected`: signed in, with nothing left to do.
 * - `SetupIncomplete`: signed in, with the steps named in `missing` still to do.
 * - `SignInExpired`: the system no longer accepts the sign-in, so a person signs in again. It outranks a missing step,
 *   because a step is completed with a working sign-in.
 */
export const accountStatus = v.union(
  v.object({ _tag: v.literal("Connected") }),
  v.object({ _tag: v.literal("SetupIncomplete"), missing: v.array(v.string()) }),
  v.object({ _tag: v.literal("SignInExpired") }),
);
export type AccountStatus = Infer<typeof accountStatus>;

/**
 * One setup step of one account, completed or not:
 * - `OrganizationPasskey`: the person adds the organization's passkey to the account at the system's site (`rpId`), on
 *   the page at `url` where there is one. `signerConfigured` says whether the organization's server gave this connector
 *   its signer yet.
 * - `OrganizationSshKey`: the person adds the organization's SSH public key (`sshPublicKey`, supplied by the organization
 *   server) to the account titled `keyTitle`, on the page at `url` where there is one. A connector that can install
 *   the key with temporary permission also reports `canAutomate: true`.
 * `completedAt` is absent until the step is proven.
 */
export const organizationPasskeyStepState = v.object({
  _tag: v.literal("OrganizationPasskey"),
  step: v.string(),
  rpId: v.string(),
  instructions: v.string(),
  url: v.optional(v.string()),
  signerConfigured: v.boolean(),
  completedAt: v.optional(v.number()),
});

export const organizationSshKeyStepState = v.object({
  _tag: v.literal("OrganizationSshKey"),
  step: v.string(),
  keyTitle: v.string(),
  instructions: v.string(),
  url: v.optional(v.string()),
  sshPublicKey: v.optional(v.string()),
  canAutomate: v.optional(v.boolean()),
  completedAt: v.optional(v.number()),
});

export const resourcePickerStepState = v.object({
  _tag: v.literal("ResourcePicker"),
  step: v.string(),
  resourceType: v.string(),
  label: v.string(),
  instructions: v.string(),
  authorization: resourcePickerAuthorization,
  pickedCount: v.number(),
  completedAt: v.optional(v.number()),
});

export const setupStepState = v.union(organizationPasskeyStepState, organizationSshKeyStepState, resourcePickerStepState);
export type SetupStepState = Infer<typeof setupStepState>;

/** One account an organization may use, as `connection.forOrganization` lists it. */
export const connectedAccount = v.object({
  connection,
  account: v.object({ id: v.string(), name: v.string() }),
  method: v.optional(v.string()),
  connectedBy: v.optional(v.string()),
  expiresAt: v.union(v.number(), v.null()),
  resources: v.array(resourceTypeRef),
  status: accountStatus,
  setup: v.array(setupStepState),
});

/** What `connection.completeSetupStep` takes: the connection, organization, step name, and optional org SSH public key. */
export const completeSetupStepArgs = v.object({
  connection,
  organization: v.string(),
  step: v.string(),
  sshPublicKey: v.optional(v.string()),
});

const completed = v.object({ status: v.literal("completed") });
export const setupStepAnswer = v.union(completed, missing, refused);

/** The same public instructions as a waiting sign-in, without the provider's device code or PKCE verifier. */
export const setupStepWaitingStep = v.union(
  v.object({
    kind: v.literal("device-code"),
    verificationUrl: v.string(),
    verificationUrlComplete: v.optional(v.string()),
    userCode: v.string(),
    expiresAt: v.number(),
    pollAfterMs: v.number(),
  }),
  v.object({ kind: v.literal("oauth-pkce"), authorizationUrl: v.string(), expiresAt: v.number(), pollAfterMs: v.number() }),
);
export type SetupStepWaitingStep = Infer<typeof setupStepWaitingStep>;

export const startSetupStepArgs = completeSetupStepArgs;
export type StartSetupStepArgs = Infer<typeof startSetupStepArgs>;
export const pollSetupStepArgs = v.object({ ...startSetupStepArgs.fields, requestId: v.string() });
export type PollSetupStepArgs = Infer<typeof pollSetupStepArgs>;

const waiting = v.object({ status: v.literal("waiting"), requestId: v.string(), step: setupStepWaitingStep });
export const setupStepFlowOutcome = v.union(waiting, completed);
export type SetupStepFlowOutcome = Readonly<Infer<typeof setupStepFlowOutcome>>;
export const setupStepFlowAnswer = v.union(waiting, completed, missing, refused);
export type SetupStepFlowAnswer = Infer<typeof setupStepFlowAnswer>;

/** Convex validator for one picked vendor resource crossing the component boundary. */
export const pickedResourceValidator = v.object({
  id: v.string(),
  label: v.string(),
  url: v.optional(v.string()),
  kind: v.optional(v.string()),
});
export type PickedResourceWire = Infer<typeof pickedResourceValidator>;

/** Convex validator for the public session descriptor returned by `connection.startResourcePicker`. */
export const resourcePickerSessionDescriptorValidator = v.object({
  pickerUrl: v.string(),
  accessToken: v.optional(v.string()),
  appId: v.optional(v.string()),
  developerKey: v.optional(v.string()),
  allowedKinds: v.array(v.string()),
  maxItems: v.number(),
});
export type ResourcePickerSessionDescriptorWire = Infer<typeof resourcePickerSessionDescriptorValidator>;

/** Arguments for `connection.startResourcePicker`. */
export const startResourcePickerArgs = v.object({
  connection,
  organization: v.string(),
  step: v.string(),
  actor: v.optional(v.string()),
});
export type StartResourcePickerArgs = Infer<typeof startResourcePickerArgs>;

const pickerReady = v.object({ status: v.literal("ready"), session: resourcePickerSessionDescriptorValidator });

/** Answer returned by `connection.startResourcePicker`. */
export const startResourcePickerAnswer = v.union(pickerReady, missing, refused);
export type StartResourcePickerAnswer = Infer<typeof startResourcePickerAnswer>;

/** Arguments for `connection.confirmResourcePicker`. */
export const confirmResourcePickerArgs = v.object({
  connection,
  organization: v.string(),
  step: v.string(),
  picked: v.array(pickedResourceValidator),
  actor: v.optional(v.string()),
});
export type ConfirmResourcePickerArgs = Infer<typeof confirmResourcePickerArgs>;

const pickerConfirmed = v.object({
  status: v.literal("confirmed"),
  picked: v.array(pickedResourceValidator),
  addedReach: v.array(v.string()),
  reach: v.array(v.string()),
});

/** Answer returned by `connection.confirmResourcePicker`. */
export const confirmResourcePickerAnswer = v.union(pickerConfirmed, missing, refused);
export type ConfirmResourcePickerAnswer = Infer<typeof confirmResourcePickerAnswer>;

/** Arguments for `connection.removePickedResources`. */
export const removePickedResourcesArgs = v.object({
  connection,
  organization: v.string(),
  step: v.string(),
  ids: v.array(v.string()),
});
export type RemovePickedResourcesArgs = Infer<typeof removePickedResourcesArgs>;

const pickerRemoved = v.object({
  status: v.literal("removed"),
  reach: v.array(v.string()),
});

/** Answer returned by `connection.removePickedResources`. */
export const removePickedResourcesAnswer = v.union(pickerRemoved, missing, refused);
export type RemovePickedResourcesAnswer = Infer<typeof removePickedResourcesAnswer>;

/** The organization server's signing function, as a function handle, and the connector's own key to it (passkeys.ts); null before it gave them. */
export const passkeySigner = v.union(v.object({ signer: v.string(), key: v.string() }), v.null());

/** What that function takes: the bytes to sign, for a site, with the passkey of that id or the organization's one for the site. */
export const passkeySignerArgs = v.object({ key: v.string(), rpId: v.string(), credentialId: v.optional(v.string()), signedBytes: v.bytes() });

/** The status an account's sign-in and steps come to. */
export function accountStatusOf(input: { readonly signInExpired: boolean; readonly setup: ReadonlyArray<SetupStepState> }): AccountStatus {
  if (input.signInExpired) return { _tag: "SignInExpired" };
  const missing = input.setup.filter((one) => Option.isNone(Option.fromUndefinedOr(one.completedAt))).map(({ step }) => step);
  return Arr.isArrayEmpty(missing) ? { _tag: "Connected" } : { _tag: "SetupIncomplete", missing };
}
