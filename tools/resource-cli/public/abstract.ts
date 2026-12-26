import type { Option } from "effect";

/** What a scaffold is generated for. */
export interface ScaffoldInput {
  /** The new package's npm name, e.g. "jive-connector-npm". */
  readonly packageName: string;
  /**
   * The component's name: what `defineComponent` is given and what an installing app reaches it under
   * (`components.<componentName>`), so it must be a JavaScript identifier.
   */
  readonly componentName: string;
}

/** Files to write, by path relative to the package root. */
export type ScaffoldFiles = Readonly<Record<string, string>>;

/**
 * The functions every resource of one kind must expose, checked against the component's generated
 * `ComponentApi` type by the build. A contract is a type and nothing else: a resource depends on the abstract
 * that defines it only to build, so nothing of the abstract ships inside an installing app.
 */
export interface ResourceContract {
  /**
   * A type exported by `ResourceAbstract.abstractPackageName`, generic over the component name the way
   * `ComponentApi<Name>` is: `{ <module>: { <function>: FunctionReference<...> } }`. The component must expose
   * each of these functions with exactly this type; it may expose more.
   */
  readonly componentApiType: string;
  /** For a connector, the module exporting its `defineConnector` result. */
  readonly maybeConnectorSource: Option.Option<string>;
}

/**
 * A provider abstract, such as `jive-abstract-resource-provider-package-registry`, which adds a contract and scaffolds that
 * contract's functions. Everything else (the hooks, the package layout, the build, the audit and the release) is shared.
 */
export interface ResourceAbstract {
  /** The abstract's CLI, which scaffolded packages call from their `jive:cicd:*` scripts. */
  readonly cliName: string;
  /** One line for the CLI's help. */
  readonly description: string;
  /**
   * The npm package shipping the CLI. A scaffolded package gets it as a dev dependency from `bun add --dev`, so
   * the version recorded is whatever the registry serves, not one written down here.
   */
  readonly abstractPackageName: string;
  /** Whether the built component imports the abstract, or only its build does. */
  readonly dependency: "runtime" | "development";
  readonly contract: Option.Option<ResourceContract>;
  /**
   * The component's functions and the example app's, written over the files every resource gets (the
   * manifest, configs, `convex.config.ts`, `schema.ts` and the example app's `convex.config.ts`), so a path
   * listed here replaces the common file of that path.
   */
  readonly scaffold: (input: ScaffoldInput) => ScaffoldFiles;
}
