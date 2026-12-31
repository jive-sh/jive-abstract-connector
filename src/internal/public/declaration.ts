import { Schema } from "effect";
import type { OptionalWebhookIngressField } from "./webhook-ingress";

/** Maximum accepted length in characters for a single connect input value (16 KiB, enough for RSA PEM private keys). */
export const CONNECTOR_INPUT_MAX_LENGTH = 16_384;

type Flat<T> = { readonly [Key in keyof T]: T[Key] };

export const OptionalConnectorInputMetadata = Schema.Struct({
  /** Human-readable prompt label (defaults to `name` when omitted). */
  label: Schema.optionalKey(Schema.String),
  /** Plain-language guidance shown before prompting for this input. */
  description: Schema.optionalKey(Schema.String),
  /** Whether the user may leave this input empty / omit it. */
  optional: Schema.optionalKey(Schema.Boolean),
  /** Whether the input holds sensitive material (masked in CLI/UI prompts, never echoed or logged). */
  secret: Schema.optionalKey(Schema.Boolean),
  /** Whether the value may be read from a local file path (e.g. `@/path/to/file.pem` or path in CLI). */
  file: Schema.optionalKey(Schema.Boolean),
  /** Whether the value may span multiple lines (e.g. PEM-encoded private keys). */
  multiline: Schema.optionalKey(Schema.Boolean),
});

/** The data-only form of a named connect input, with choices and optional guided-prompt metadata. */
export type ConnectorInput = Flat<
  {
    readonly name: string;
    readonly input: { readonly _tag: "FreeText" } | { readonly _tag: "Choice"; readonly options: ReadonlyArray<string> };
  } & typeof OptionalConnectorInputMetadata.Type
>;

export type InteractiveSignInKind = "device-code" | "oauth-pkce";

/** A supported sign-in method, in the order the server returns its steps. */
export type ConnectorSignInSteps = readonly [{ readonly kind: InteractiveSignInKind }, { readonly kind: "done" }] | readonly [{ readonly kind: "done" }];

export const OptionalConnectDeclarationMetadata = Schema.Struct({
  /**
   * Optional multi-line setup guidance shown before prompting for inputs.
   * Supports `{{webhookUrl}}`, `{{edgeWebhookUrl}}`, and `{{organization}}` placeholders substituted by the
   * organization's server when presenting connection options.
   */
  instructions: Schema.optionalKey(Schema.String),
});

export type ConnectorConnectDeclaration = Flat<
  {
    readonly inputs: ReadonlyArray<ConnectorInput>;
    readonly steps: ConnectorSignInSteps;
  } & typeof OptionalConnectDeclarationMetadata.Type
>;

/** Lowercase slug pattern for connection option IDs (e.g. "personal-account", "jive-app"). */
export const CONNECTION_OPTION_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Implicit option ID used when normalizing a single-option `Offered` sign-in via `connectionOptionsOf`. */
export const DEFAULT_CONNECTION_OPTION_ID = "default";

/** One named way to connect a system (for example, "personal-account" OAuth vs "jive-app" GitHub App). */
export interface ConnectorConnectionOption {
  /** Unique lowercase slug identifier (e.g. "personal-account", "jive-app"). */
  readonly id: string;
  /** Short human-readable title shown in UIs and CLIs (e.g. "Personal account", "Jive GitHub App"). */
  readonly label: string;
  /** One-line explanation of when to choose this option. */
  readonly description: string;
  /** Inputs and interactive sign-in steps for this option. */
  readonly declaration: ConnectorConnectDeclaration;
}

/**
 * Whether a person can sign in to the system from Jive, and how. `None` marks an org-local connector that stores all
 * state in its own Convex component tables and requires no external account or credential. `Offered` declares a single
 * sign-in flow; `Options` declares one or more named connection options (such as personal OAuth vs a GitHub App).
 * Plain data rather than an `Option`: an organization's convex.config.ts bundles a connector's identity, and an `Option`
 * would bring Effect with it.
 */
export type ConnectorSignIn =
  | { readonly _tag: "NotOffered" }
  | { readonly _tag: "None" }
  | { readonly _tag: "Offered"; readonly declaration: ConnectorConnectDeclaration }
  | { readonly _tag: "Options"; readonly options: ReadonlyArray<ConnectorConnectionOption> };

/** Whether `id` is a valid lowercase slug connection option identifier. */
export const isValidConnectionOptionId = (id: string): boolean => CONNECTION_OPTION_ID_PATTERN.test(id);

/** Validates a connector's declared connection options (at least one, unique lowercase slug IDs, non-empty label/description). */
export const validateConnectionOptions = (
  options: ReadonlyArray<ConnectorConnectionOption>,
): { readonly valid: true } | { readonly valid: false; readonly reason: string } => {
  if (options.length === 0) {
    return { valid: false, reason: "connection options must include at least one option" };
  }
  const seen = new Set<string>();
  for (const option of options) {
    if (!isValidConnectionOptionId(option.id)) {
      return {
        valid: false,
        reason: `connection option id "${option.id}" must be a lowercase slug matching ${CONNECTION_OPTION_ID_PATTERN.source}`,
      };
    }
    if (seen.has(option.id)) {
      return { valid: false, reason: `duplicate connection option id "${option.id}"` };
    }
    seen.add(option.id);
    if (option.label.trim().length === 0) {
      return { valid: false, reason: `connection option "${option.id}" must have a non-empty label` };
    }
    if (option.description.trim().length === 0) {
      return { valid: false, reason: `connection option "${option.id}" must have a non-empty description` };
    }
  }
  return { valid: true };
};

/**
 * Normalizes any `ConnectorSignIn` into a plain list of `ConnectorConnectionOption`s so organization servers, CLIs, and
 * apps can handle single-option (`Offered`) and multi-option (`Options`) connectors uniformly.
 */
export const connectionOptionsOf = (signIn: ConnectorSignIn): ReadonlyArray<ConnectorConnectionOption> => {
  switch (signIn._tag) {
    case "NotOffered":
    case "None":
      return [];
    case "Offered":
      return [
        {
          id: DEFAULT_CONNECTION_OPTION_ID,
          label: "Default",
          description: "Connect with the default sign-in method.",
          declaration: signIn.declaration,
        },
      ];
    case "Options":
      return [...signIn.options];
  }
};

/**
 * What a sign-in may act on. `account`: everything the account holds. `repositoryOwner`: only what belongs to the git
 * host account that owns the organization's repositories, for a system whose names are that host's owners.
 */
export type ConnectorReach = "account" | "repositoryOwner";

/**
 * What a connector package declares about itself. The organization's server applies it without asking which system the
 * connector is, so it is fixed when the server is deployed.
 */
export type ConnectorIdentity = Flat<
  {
    readonly system: string;
    readonly name: string;
    readonly signIn: ConnectorSignIn;
    readonly reach: ConnectorReach;
    /** The sites (WebAuthn relying party ids) the organization's passkey may sign for when this connector asks; [] for none. */
    readonly passkeySites: ReadonlyArray<string>;
  } & typeof OptionalWebhookIngressField.Type
>;

/** The server takes category from the mounted provider's kind. Connector packages do not declare it again. */
export type ConnectorDeclaration<Category extends string = string> = ConnectorIdentity & {
  readonly category: Category;
};

const DeviceCodeStep = Schema.Struct({
  kind: Schema.Literal("device-code"),
  verificationUrl: Schema.String,
  /** The page with the code already in it, for a system that has one. Its key is left out of the reply for none. */
  maybeVerificationUrlComplete: Schema.OptionFromOptionalKey(Schema.String),
  /** Empty when the provider gives a complete browser link and asks for no separate code. */
  userCode: Schema.String,
  expiresAt: Schema.Number,
  pollAfterMs: Schema.Number,
}).pipe(Schema.encodeKeys({ maybeVerificationUrlComplete: "verificationUrlComplete" }));

const OAuthStep = Schema.Struct({
  kind: Schema.Literal("oauth-pkce"),
  authorizationUrl: Schema.String,
  expiresAt: Schema.Number,
  pollAfterMs: Schema.Number,
});

const DoneStep = Schema.Struct({ kind: Schema.Literal("done"), connectionId: Schema.String });

/**
 * What a server answers while a person signs in. An app can render it without running connector code or receiving any
 * provider credential. A server encodes its reply with this and an app decodes it, since an `Option` doesn't survive JSON.
 */
export const ConnectorSignInResultSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal("waiting"), requestId: Schema.String, step: Schema.Union([DeviceCodeStep, OAuthStep]) }),
  Schema.Struct({ status: Schema.Literal("completed"), step: DoneStep }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]);
export type ConnectorSignInResult = typeof ConnectorSignInResultSchema.Type;
export type ConnectorSignInStep = Exclude<ConnectorSignInResult, { status: "refused" }>["step"];

/** The OAuth provider returns the code here. The server owns the state and PKCE verifier. */
export const CONNECTOR_OAUTH_CALLBACK_PATH = "/connectors/oauth/callback";
