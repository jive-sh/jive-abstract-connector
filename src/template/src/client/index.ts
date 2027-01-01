import type { ConnectorIdentity } from "jive-abstract-connector";

/**
 * The connector's identity, which its published manifest names: what Jive shows for it and how a person signs in.
 * Replace the name with the outside system's, and `signIn` once the system has one: `{ _tag: "Offered", declaration }`.
 * `reach` is what a sign-in may act on, and `passkeySites` the sites the organization's passkey may sign for when this
 * connector asks. Once the system implements `pollEvents`, list here as `polledEvents` each event it delivers only when
 * asked, such as `{ provider: "example-catalog", resourceType: "item", eventType: "changed" }`.
 */
export const exampleConnectorIdentity: ConnectorIdentity = {
  system: "exampleConnector",
  name: "Example catalog",
  signIn: { _tag: "NotOffered" },
  reach: "account",
  passkeySites: [],
};
