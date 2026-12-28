import { Schema } from "effect";

/** The data-only form of a named jive create input, with choices already computed. Never collect credentials here. */
export interface ConnectorInput {
  readonly name: string;
  readonly input: { readonly _tag: "FreeText" } | { readonly _tag: "Choice"; readonly options: ReadonlyArray<string> };
}

export type InteractiveSignInKind = "device-code" | "oauth-pkce";

/** A supported sign-in method, in the order the server returns its steps. */
export type ConnectorSignInSteps = readonly [{ readonly kind: InteractiveSignInKind }, { readonly kind: "done" }] | readonly [{ readonly kind: "done" }];

export interface ConnectorConnectDeclaration {
  readonly inputs: ReadonlyArray<ConnectorInput>;
  readonly steps: ConnectorSignInSteps;
}

/**
 * Whether a person can sign in to the system from Jive, and how. `None` marks an org-local connector that stores all
 * state in its own Convex component tables and requires no external account or credential. Plain data rather than an
 * `Option`: an organization's convex.config.ts bundles a connector's identity, and an `Option` would bring Effect with it.
 */
export type ConnectorSignIn =
  { readonly _tag: "NotOffered" } | { readonly _tag: "None" } | { readonly _tag: "Offered"; readonly declaration: ConnectorConnectDeclaration };

/**
 * What a sign-in may act on. `account`: everything the account holds. `repositoryOwner`: only what belongs to the git
 * host account that owns the organization's repositories, for a system whose names are that host's owners.
 */
export type ConnectorReach = "account" | "repositoryOwner";

/**
 * What a connector package declares about itself. The organization's server applies it without asking which system the
 * connector is, so it is fixed when the server is deployed.
 */
export interface ConnectorIdentity {
  readonly system: string;
  readonly name: string;
  readonly signIn: ConnectorSignIn;
  readonly reach: ConnectorReach;
  /** The sites (WebAuthn relying party ids) the organization's passkey may sign for when this connector asks; [] for none. */
  readonly passkeySites: ReadonlyArray<string>;
}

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
