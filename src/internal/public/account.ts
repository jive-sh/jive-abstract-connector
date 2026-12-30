import { v, type Infer } from "convex/values";
import { Array as Arr, Option } from "effect";
import { connection, missing, refused, resourceTypeRef } from "jive-abstract-resource-provider";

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
 *   server) to the account titled `keyTitle`, on the page at `url` where there is one.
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
  completedAt: v.optional(v.number()),
});

export const setupStepState = v.union(organizationPasskeyStepState, organizationSshKeyStepState);
export type SetupStepState = Infer<typeof setupStepState>;

/** One account an organization may use, as `connection.forOrganization` lists it. */
export const connectedAccount = v.object({
  connection,
  account: v.object({ id: v.string(), name: v.string() }),
  method: v.optional(v.string()),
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

/** What `connection.completeSetupStep` answers: the step was proven, or why it wasn't. */
export const setupStepAnswer = v.union(v.object({ status: v.literal("completed") }), missing, refused);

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
