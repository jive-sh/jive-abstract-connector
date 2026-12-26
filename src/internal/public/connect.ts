import type { Effect, Option } from "effect";

/**
 * What every system's account is to a connector: what the system issued, when it stops working, and whether
 * `connection.refresh` can renew it. Only the connector reads `blob`; the server keeps it sealed.
 */
export type Credential = {
  readonly blob: string;
  /** Milliseconds since the epoch; none for one that doesn't expire. */
  readonly maybeExpiresAt: Option.Option<number>;
  readonly refreshable: boolean;
};

/** Why connecting stopped: the person left, the system refused, or the host can't do a step. */
export interface ConnectFailed {
  readonly _tag: "ConnectFailed";
  readonly reason: string;
}

/**
 * A page of the outside system, open in the person's own browser. The person makes the one decision themselves
 * (approve a sign-in); nothing here approves anything for them.
 */
export interface ConnectPage {
  /** Succeeds with the first address the system sends the browser to that `match` accepts. */
  redirectTo(match: (url: URL) => boolean): Effect.Effect<URL, ConnectFailed>;
  /** Fills fields of the page by CSS selector. Only a host that `canReadPages`. */
  fill(fields: Readonly<Record<string, string>>): Effect.Effect<void, ConnectFailed>;
  /** The text of the first element `selector` matches. Only a host that `canReadPages`. */
  read(selector: string): Effect.Effect<string, ConnectFailed>;
}

/** What runs a connector's connect code: the Jive extension, or the Jive app. */
export interface ConnectHost {
  readonly kind: "extension" | "app";
  /** Whether the host can read and fill the system's pages (the extension can; the app opens the system's page in the system browser). */
  readonly canReadPages: boolean;
  /** Opens a page of the outside system in the person's own browser. */
  open(url: string): Effect.Effect<ConnectPage, ConnectFailed>;
  /** Unguessable, for an OAuth `state` or PKCE verifier. */
  random(): Effect.Effect<string>;
}

/** A connector's `src/connect/index.ts`: it opens the system's own pages until the system issues a credential. */
export interface Connect {
  /** Hosts it runs in, the first that can being the default. */
  readonly hosts: ReadonlyArray<ConnectHost["kind"]>;
  run(host: ConnectHost): Effect.Effect<Credential, ConnectFailed>;
}
