import { v, type Infer } from "convex/values";
import { Array as Arr, Option, Schema } from "effect";
import { CONNECTION_OPTION_ID_PATTERN, isValidConnectionOptionId } from "./declaration";

/** Convex validator for a serialized `OrganizationPasskey` setup step descriptor. */
export const organizationPasskeyStepDescriptor = v.object({
  _tag: v.literal("OrganizationPasskey"),
  step: v.string(),
  rpId: v.string(),
  methods: v.optional(v.array(v.string())),
});

/** Convex validator for a serialized `OrganizationSshKey` setup step descriptor. */
export const organizationSshKeyStepDescriptor = v.object({
  _tag: v.literal("OrganizationSshKey"),
  step: v.string(),
  host: v.optional(v.string()),
  canAutomate: v.optional(v.boolean()),
  methods: v.optional(v.array(v.string())),
});

/** Convex validator for who may start or confirm a `ResourcePicker` setup step. */
export const resourcePickerAuthorization = v.union(v.literal("connected-user-only"), v.literal("organization-admin"));

/** Convex validator for a serialized `ResourcePicker` setup step descriptor. */
export const resourcePickerStepDescriptor = v.object({
  _tag: v.literal("ResourcePicker"),
  step: v.string(),
  resourceType: v.string(),
  label: v.string(),
  instructions: v.string(),
  authorization: resourcePickerAuthorization,
  methods: v.optional(v.array(v.string())),
});

/** Convex validator for one setup step descriptor returned by `connection.setupSteps` and attached to `connection.options`. */
export const setupStepDescriptor = v.union(organizationPasskeyStepDescriptor, organizationSshKeyStepDescriptor, resourcePickerStepDescriptor);
export type SetupStepDescriptor = Infer<typeof setupStepDescriptor>;

/** Convex validator for each flat setup step kind rendered by Jive apps and CLIs during connection setup. */
export const flatSetupStepKind = v.union(
  v.literal("connection-type"),
  v.literal("permissions"),
  v.literal("inputs"),
  v.literal("sign-in-code"),
  v.literal("sign-in-approve"),
  v.literal("sign-in-direct"),
  v.literal("passkey-provider"),
  v.literal("passkey-register"),
  v.literal("passkey-verify"),
  v.literal("ssh-key"),
  v.literal("resource-picker"),
);
export type FlatSetupStepKind = Infer<typeof flatSetupStepKind>;

/** Convex validator for one ordered flat setup step descriptor produced by `buildFlatSetupSteps`. */
export const flatSetupStepDescriptor = v.object({
  id: v.string(),
  kind: flatSetupStepKind,
  title: v.string(),
  doneTitle: v.string(),
  description: v.optional(v.string()),
  setupStep: v.optional(v.string()),
  rpId: v.optional(v.string()),
  canAutomate: v.optional(v.boolean()),
  resourceType: v.optional(v.string()),
  authorization: v.optional(resourcePickerAuthorization),
});
export type FlatSetupStepDescriptor = Infer<typeof flatSetupStepDescriptor>;

/** Option metadata consumed by `buildFlatSetupSteps`. */
export interface BuildFlatSetupStepsOption {
  readonly inputs: ReadonlyArray<unknown>;
  readonly steps: ReadonlyArray<{ readonly kind: "device-code" | "oauth-pkce" | "done" }>;
  readonly maybeSignInHost: Option.Option<string>;
  readonly maybeDeviceCodeHasUserCode: Option.Option<boolean>;
}

/** Input to `buildFlatSetupSteps`. */
export interface BuildFlatSetupStepsInput {
  readonly connectorName: string;
  readonly option: BuildFlatSetupStepsOption;
  readonly hasPermissions: boolean;
  readonly setupSteps: ReadonlyArray<SetupStepDescriptor>;
}

/** Validates an explicit `methods` list on a setup step (non-empty array of unique lowercase slug option IDs). */
export function assertValidSetupStepMethods(step: string, methods: ReadonlyArray<string>): void {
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
}

export const OptionalMethodsField = Schema.Struct({ methods: Schema.optionalKey(Schema.Array(Schema.String)) });

/** Whether a setup step (or descriptor) applies to an account's connection method. Steps without `methods` apply to all methods. */
export const setupStepAppliesToMethod = (step: typeof OptionalMethodsField.Type, maybeMethod: Option.Option<string>): boolean =>
  Option.match(Option.fromUndefinedOr(step.methods), {
    onNone: () => true,
    onSome: (methods) => Option.exists(maybeMethod, (method) => methods.includes(method)),
  });

const formatPickerDoneTitle = (label: string): string => {
  const stripped = label.replace(/^choose\s+/i, "");
  const first = stripped.slice(0, 1).toUpperCase();
  const rest = stripped.slice(1);
  return `${first}${rest} selected`;
};

/**
 * Pure builder producing the ordered flat setup step list for one connector option, unifying connection type selection,
 * permissions, inputs, sign-in interaction, and post-sign-in setup steps (passkeys, SSH keys, and resource pickers).
 */
export function buildFlatSetupSteps(input: BuildFlatSetupStepsInput): Array<FlatSetupStepDescriptor> {
  const { connectorName, option, hasPermissions, setupSteps } = input;
  const result: Array<FlatSetupStepDescriptor> = [
    { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
  ];

  if (hasPermissions) {
    result.push({ id: "permissions", kind: "permissions", title: "Choose permissions", doneTitle: "Permissions" });
  }

  const maybeFirstKind = Option.map(Arr.head(option.steps), ({ kind }) => kind);

  if (option.inputs.length > 0) {
    result.push({
      id: "inputs",
      kind: "inputs",
      title: Option.contains(maybeFirstKind, "done") ? `Connect ${connectorName}` : "Enter connection details",
      doneTitle: "Connection details",
    });
  }

  const maybeTrimmedHost = Option.map(option.maybeSignInHost, (host) => host.trim());
  const maybeSite = Option.filter(maybeTrimmedHost, (host) => host.length > 0);
  const deviceCodeHasUserCode = Option.getOrElse(option.maybeDeviceCodeHasUserCode, () => true);
  const signedInDoneTitle = Option.match(maybeSite, { onNone: () => `Signed in to ${connectorName}`, onSome: (site) => `Signed in at ${site}` });

  if (Option.contains(maybeFirstKind, "device-code") && deviceCodeHasUserCode) {
    result.push(
      { id: "sign-in-code", kind: "sign-in-code", title: "Copy sign-in code", doneTitle: "Copied sign-in code" },
      {
        id: "sign-in-approve",
        kind: "sign-in-approve",
        title: Option.match(maybeSite, { onNone: () => `Approve in ${connectorName}`, onSome: (site) => `Approve at ${site}` }),
        doneTitle: signedInDoneTitle,
      },
    );
  } else if ((Option.contains(maybeFirstKind, "device-code") && !deviceCodeHasUserCode) || Option.contains(maybeFirstKind, "oauth-pkce")) {
    result.push({
      id: "sign-in-approve",
      kind: "sign-in-approve",
      title: Option.match(maybeSite, { onNone: () => `Sign in to ${connectorName}`, onSome: (site) => `Sign in at ${site}` }),
      doneTitle: signedInDoneTitle,
    });
  } else if (Option.contains(maybeFirstKind, "done") && option.inputs.length === 0) {
    result.push({ id: "sign-in-direct", kind: "sign-in-direct", title: `Connect ${connectorName}`, doneTitle: `Connected ${connectorName}` });
  }

  for (const descriptor of setupSteps) {
    if (descriptor._tag === "OrganizationPasskey") {
      result.push(
        {
          id: `${descriptor.step}:provider`,
          kind: "passkey-provider",
          title: "Enable Jive as passkey provider",
          doneTitle: "Jive passkey provider enabled",
          setupStep: descriptor.step,
          rpId: descriptor.rpId,
        },
        {
          id: `${descriptor.step}:register`,
          kind: "passkey-register",
          title: `Add passkey in ${connectorName} 2FA settings`,
          doneTitle: `Passkey added in ${connectorName} 2FA settings`,
          setupStep: descriptor.step,
          rpId: descriptor.rpId,
        },
        {
          id: `${descriptor.step}:verify`,
          kind: "passkey-verify",
          title: "Verify passkey",
          doneTitle: "Passkey verified",
          description: `Confirm the passkey is registered on ${connectorName}.`,
          setupStep: descriptor.step,
          rpId: descriptor.rpId,
        },
      );
    } else if (descriptor._tag === "OrganizationSshKey") {
      const maybeCanAutomate = Option.fromUndefinedOr(descriptor.canAutomate);
      const canAutomate = Option.contains(maybeCanAutomate, true);
      result.push({
        id: descriptor.step,
        kind: "ssh-key",
        title: canAutomate ? "Set up SSH keys (1-click)" : "Add SSH keys",
        doneTitle: "SSH keys configured",
        setupStep: descriptor.step,
        ...Option.match(maybeCanAutomate, { onNone: () => ({}), onSome: (value) => ({ canAutomate: value }) }),
      });
    } else {
      const trimmedInstructions = descriptor.instructions.trim();
      result.push({
        id: descriptor.step,
        kind: "resource-picker",
        title: descriptor.label,
        doneTitle: formatPickerDoneTitle(descriptor.label),
        ...(trimmedInstructions.length > 0 ? { description: trimmedInstructions } : {}),
        setupStep: descriptor.step,
        resourceType: descriptor.resourceType,
        authorization: descriptor.authorization,
      });
    }
  }

  return result;
}
