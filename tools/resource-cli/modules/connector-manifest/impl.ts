import { Effect, Result, Schema } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { connectorManifestOf, ConnectorManifestSchema, type ConnectorManifest } from "../../public/connector-manifest";
import { resourceModules } from "../index";
import type { IConnectorManifest } from "./interface";

/** A built module's exports by name, loaded the way an installing app's bundler resolves it: by its file. */
const exportsOf = (path: string): Effect.Effect<Readonly<Record<string, unknown>>, string> =>
  Effect.tryPromise({
    try: async (): Promise<Readonly<Record<string, unknown>>> => ({ ...await import(pathToFileURL(resolve(path)).href) }),
    catch: (error) => `${path} couldn't be loaded: ${error instanceof Error ? error.message : String(error)}`,
  });

export class ConnectorManifestImpl extends implementing(resourceModules.ConnectorManifest) implements IConnectorManifest {
  *read(input: { readonly entry: string; readonly componentConfig: string; readonly connectorModule?: string }): EffectGen<ConnectorManifest, string> {
    const entry = yield* exportsOf(input.entry);
    const componentConfig = yield* exportsOf(input.componentConfig);
    const manifest = yield* Effect.fromResult(connectorManifestOf({ entry, component: componentConfig["default"] }));
    if (!input.connectorModule) return manifest;
    const built = yield* exportsOf(input.connectorModule);
    const connector = built["connector"];
    if (!connector || typeof connector !== "object" || !("offers" in connector)) return manifest;
    const withOffers = Schema.decodeUnknownResult(ConnectorManifestSchema)({ ...manifest, offers: connector.offers });
    return yield* Effect.fromResult(Result.mapError(withOffers, () => "The connector's provider offers are invalid."));
  }
}
