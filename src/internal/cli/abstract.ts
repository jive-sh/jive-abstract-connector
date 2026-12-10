import { Option } from "effect";
import type { ResourceAbstract } from "../../../tools/resource-cli/public/abstract";
// @ts-expect-error Bun embeds the source file as text, including in the compiled CLI.
import connector from "../../template/src/component/connector.ts" with { type: "text" };
// @ts-expect-error Bun embeds the source file as text.
import connection from "../../template/src/component/connection.ts" with { type: "text" };
// @ts-expect-error Bun embeds the source file as text.
import items from "../../template/src/component/items.ts" with { type: "text" };
// @ts-expect-error Bun embeds the source file as text.
import client from "../../template/src/client/index.ts" with { type: "text" };

export const connectorAbstract: ResourceAbstract = {
  cliName: "jive-connector",
  description: "scaffold, build, audit and publish a Jive connector",
  abstractPackageName: "jive-abstract-connector",
  runtimeDependency: true,
  contract: Option.some({ componentApiType: "ConnectorComponentApi", connectorSource: "src/component/connector.js" }),
  scaffold: ({ componentName }) => ({
    "src/component/connector.ts": connector.replaceAll("exampleConnector", () => componentName),
    "src/component/connection.ts": connection,
    "src/component/items.ts": items,
    "src/client/index.ts": client.replaceAll("exampleConnector", () => componentName),
    "src/component/schema.ts": [
      'import { defineSchema } from "convex/server";',
      'import { connectionTables } from "jive-abstract-connector";',
      "",
      "export default defineSchema({ ...connectionTables });",
      "",
    ].join("\n"),
  }),
};
