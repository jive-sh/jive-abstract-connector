import type { ExtensionPageFlow } from "./extension-page-flow";

/** The data-only form of a named jive create input, with choices already computed. Never collect credentials here. */
export interface ConnectorInput {
  readonly name: string;
  readonly input:
    | { readonly _tag: "FreeText" }
    | { readonly _tag: "Choice"; readonly options: ReadonlyArray<string> };
}

export type InteractiveSignInKind = "device-code" | "oauth-pkce";

/** A supported sign-in method, in the order the server returns its steps. */
export type ConnectorSignInSteps =
  | readonly [{ readonly kind: InteractiveSignInKind }, { readonly kind: "done" }]
  | readonly [{ readonly kind: "done" }];

export interface ConnectorConnectDeclaration {
  readonly inputs: ReadonlyArray<ConnectorInput>;
  readonly steps: ConnectorSignInSteps;
  /** Optional declarative, MV3-safe browser page flows loaded by `@jive-sh/extension`. */
  readonly extensionFlows?: ReadonlyArray<ExtensionPageFlow>;
}

/** A connector package extends its existing identity. A null flow has no connect action. */
export interface ConnectorIdentity {
  readonly system: string;
  readonly name: string;
  readonly connect: ConnectorConnectDeclaration | null;
}

/** The server takes category from the mounted provider's kind. Connector packages do not declare it again. */
export type ConnectorDeclaration<Category extends string = string> = ConnectorIdentity & {
  readonly category: Category;
};

export type ConnectorSignInStep =
  | {
      readonly kind: "device-code";
      readonly verificationUrl: string;
      readonly verificationUrlComplete?: string;
      /** Empty when the provider gives a complete browser link and asks for no separate code. */
      readonly userCode: string;
      readonly expiresAt: number;
      readonly pollAfterMs: number;
    }
  | {
      readonly kind: "oauth-pkce";
      readonly authorizationUrl: string;
      readonly expiresAt: number;
      readonly pollAfterMs: number;
    }
  | { readonly kind: "done"; readonly connectionId: string };

/** An app can render this response without running connector code or receiving any provider credential. */
export type ConnectorSignInResult =
  | { readonly status: "waiting"; readonly requestId: string; readonly step: Exclude<ConnectorSignInStep, { kind: "done" }> }
  | { readonly status: "completed"; readonly step: Extract<ConnectorSignInStep, { kind: "done" }> }
  | { readonly status: "refused"; readonly reason: string };

/** The OAuth provider returns the code here. The server owns the state and PKCE verifier. */
export const CONNECTOR_OAUTH_CALLBACK_PATH = "/connectors/oauth/callback";
