import type { EffectGen } from "effective-modules";
import type { ConnectorManifest } from "../../public/connector-manifest";

/** What a built connector declares for its published manifest's `jive.connector`, read from its own built modules. */
export interface IConnectorManifest {
  /**
   * Loads the built main entry (`entry`) and component config (`componentConfig`) in Bun, as an installing app would
   * import them, and reads the one export that is a `ConnectorIdentity` and the component's name and environment
   * variables (`connectorManifestOf`). Fails, naming what it found, unless the entry exports exactly one identity. When
   * the identity lists `polledEvents`, it also loads the built `connector` module and fails, naming the entry, for one
   * the connector's providers don't have or for a connector whose system has no `pollEvents` (`checkPolledEventsOf`).
   */
  read(input: { readonly entry: string; readonly componentConfig: string; readonly connector: string }): EffectGen<ConnectorManifest, string>;
}
