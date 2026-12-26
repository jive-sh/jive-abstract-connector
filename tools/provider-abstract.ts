import { Option } from "effect";
import type { ResourceAbstract, ScaffoldFiles } from "./resource-cli/public/abstract";
import { SETUP_ACTION, type ProviderDefinition, type ResourceTypeDefinition } from "jive-abstract-resource-provider";

/**
 * What a provider abstract's CLI is built from. It ships as source beside the package's library code and is imported as
 * `jive-abstract-connector/tools/provider-abstract.ts`. A connector component imports only the runtime library.
 */
export function providerAbstract(input: {
  /** The provider abstract's own npm name, from its package.json: "jive-abstract-resource-provider-git-host". */
  readonly packageName: string;
  readonly provider: ProviderDefinition;
  /** The provider's export name in its package: "gitHost". */
  readonly exportName: string;
  /** The contract type the provider's package exports: "GitHostComponentApi". */
  readonly componentApiType: string;
}): ResourceAbstract {
  const { packageName, provider, componentApiType } = input;
  return {
    cliName: cliNameOf(packageName),
    description: `scaffold, build, audit and publish a Jive ${provider.kind} connector: a Convex component implementing ${componentApiType}`,
    abstractPackageName: packageName,
    dependency: "development",
    contract: Option.some({ componentApiType, maybeConnectorSource: Option.none() }),
    scaffold: connectorScaffold(input),
  };
}

/** An abstract's CLI drops "abstract-" from its name: jive-abstract-resource-provider-git-host ships jive-resource-provider-git-host. */
const cliNameOf = (packageName: string): string => packageName.replace(/^jive-abstract-/, "jive-");

const lines = (...text: ReadonlyArray<string>): string => `${text.join("\n")}\n`;

const CONNECTION_FUNCTIONS = [
  "connect",
  "store",
  "status",
  "ofOrganization",
  "forOrganization",
  "types",
  "schema",
  "disconnect",
  "forget",
  "allow",
  "issue",
  "authorized",
  "sealedOf",
  "beginRefresh",
  "reseal",
  "releaseRefresh",
];
const TYPED_CONNECTION_FUNCTIONS = ["connect", "disconnect", "authorized"];
const TYPE_FUNCTIONS = ["create", "get", "list", "update", "remove"];

/** A connector with every function of `provider`, over a system whose code is still to be written. */
const connectorScaffold =
  (input: { readonly packageName: string; readonly provider: ProviderDefinition; readonly exportName: string }) => (): ScaffoldFiles => {
    const { packageName, provider, exportName } = input;
    return {
      "src/component/schema.ts": lines(
        `import { defineSchema } from "convex/server";`,
        `import { connectionTables } from "jive-abstract-connector";`,
        "",
        "// The component's own tables; an installing app can't read them, and a credential is stored only sealed.",
        "export default defineSchema({ ...connectionTables });",
      ),
      "src/component/connector.ts": lines(
        `import { defineConnector } from "jive-abstract-connector";`,
        `import { ${exportName} } from "${packageName}";`,
        `import { system } from "./system";`,
        "",
        "/** The system's code is in system.ts; the functions are in connection.ts and one file per resource type. */",
        `export const connector: ReturnType<typeof defineConnector<readonly [typeof ${exportName}], ReturnType<typeof system.tokenOf>>> =`,
        `  defineConnector({ providers: [${exportName}], system, requireAccountActivation: () => false });`,
      ),
      "src/component/connection.ts": lines(
        `import { connector } from "./connector";`,
        "",
        `export const { ${CONNECTION_FUNCTIONS.filter((name) => !TYPED_CONNECTION_FUNCTIONS.includes(name)).join(", ")} } = connector.connection;`,
        ...TYPED_CONNECTION_FUNCTIONS.map((name) => `export const ${name}: typeof connector.connection.${name} = connector.connection.${name};`),
      ),
      ...Object.fromEntries(
        Object.entries<ResourceTypeDefinition>(provider.resourceTypes).map(([name, type]) => {
          const maybeSetup = Option.flatten(Option.fromUndefinedOr(type.setup));
          const exported = [...TYPE_FUNCTIONS, ...(Option.isSome(maybeSetup) ? [SETUP_ACTION] : []), ...Object.keys(type.operations)];
          return [
            `src/component/${type.module}.ts`,
            lines(`import { connector } from "./connector";`, "", `export const { ${exported.join(", ")} } = connector.resourceType(${JSON.stringify(name)});`),
          ];
        }),
      ),
    };
  };
