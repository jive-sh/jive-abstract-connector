import type { ConnectorIdentity } from "jive-abstract-connector";

/**
 * The connector's identity, which its published manifest names: what Jive shows for it and how a person signs in.
 * Replace the name with the outside system's, and `connect` with its sign-in once the system has one.
 */
export const exampleConnectorIdentity = {
  system: "exampleConnector",
  name: "Example catalog",
  connect: null,
} as const satisfies ConnectorIdentity;
