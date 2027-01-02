import { Option } from "effect";
import { connectorRuntimeOf } from "jive-abstract-connector";
import { CONNECTOR_MANIFEST_KEY, type ConnectorManifest } from "../../public/connector-manifest";
import type { PackageJson } from "../../public/manifest";
import { normalizeWorkerMainModule } from "./worker-bundle";

function entry(path: string) {
  return { types: `./dist/${path}.d.ts`, default: `./dist/${path}.js` };
}

const optional = <A>(field: string, maybeValue: Option.Option<A>) =>
  Option.match(maybeValue, { onNone: () => ({}), onSome: (present) => ({ [field]: present }) });

/**
 * The published package.json: the source manifest's own fields, the entry points the build emitted, and under
 * `jive.connector` what an organization installing the connector reads (`connectorManifestOf`). The version is the
 * one the build stamps.
 */
export function publishedManifestOf(input: {
  readonly packageJson: PackageJson;
  readonly version: string;
  /** The README and LICENSE the source package has. */
  readonly rootFiles: ReadonlyArray<string>;
  /** Whether the package has connect code (`src/connect/index.ts`). */
  readonly hasConnect: boolean;
  readonly connector: ConnectorManifest;
}): Readonly<Record<string, unknown>> {
  const { packageJson } = input;
  const workerFiles: ReadonlyArray<string> =
    connectorRuntimeOf(input.connector) === "cloudflare-worker"
      ? Option.match(Option.fromUndefinedOr(input.connector.worker), {
          onNone: () => [],
          onSome: (worker) => [normalizeWorkerMainModule(worker.mainModule)],
        })
      : [];
  return {
    name: packageJson.name,
    version: input.version,
    license: packageJson.license,
    ...optional("description", packageJson.description),
    ...optional(
      "private",
      Option.filter(packageJson.private, (isPrivate) => isPrivate),
    ),
    type: "module",
    // An organization's `installed.ts` imports only a connector's identity from its main entry, and its
    // `convex.config.ts` imports `installed.ts`; Convex evaluates that config within one second. Without this, a
    // bundler keeps every module the entry re-exports, the component code behind them included.
    sideEffects: false,
    files: ["dist", ...workerFiles, "src", ...input.rootFiles],
    main: "./dist/client/index.js",
    types: "./dist/client/index.d.ts",
    exports: {
      "./package.json": "./package.json",
      ".": entry("client/index"),
      ...(input.hasConnect ? { "./connect": entry("connect/index") } : {}),
      "./convex.config.js": entry("component/convex.config"),
      "./convex.config": entry("component/convex.config"),
      // Types only: an app references a component's functions through `components.<name>`, never by importing them.
      "./_generated/component.js": { types: "./dist/component/_generated/component.d.ts" },
      "./_generated/component": { types: "./dist/component/_generated/component.d.ts" },
    },
    ...optional("dependencies", packageJson.dependencies),
    ...optional("peerDependencies", packageJson.peerDependencies),
    ...optional("peerDependenciesMeta", packageJson.peerDependenciesMeta),
    ...optional("publishConfig", packageJson.publishConfig),
    jive: { [CONNECTOR_MANIFEST_KEY]: input.connector },
  };
}
