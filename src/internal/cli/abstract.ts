import { Option } from "effect";
import type { ResourceAbstract } from "../../../tools/resource-cli/public/abstract";
import { templateText } from "./template-text" with { type: "macro" };

const connector = templateText("src/component/connector.ts");
const connection = templateText("src/component/connection.ts");
const items = templateText("src/component/items.ts");
const client = templateText("src/client/index.ts");
const bunfig = templateText("bunfig.toml");
const thisMachineOnly = templateText("test/this-machine-only.ts");

export const connectorAbstract: ResourceAbstract = {
  cliName: "jive-connector",
  description: "scaffold, build, audit and publish a Jive connector",
  abstractPackageName: "jive-abstract-connector",
  dependency: "runtime",
  contract: Option.some({
    componentApiType: "ConnectorComponentApi",
    maybeConnectorSource: Option.some("src/component/connector.js"),
  }),
  scaffold: ({ componentName }) => ({
    "bunfig.toml": bunfig,
    "test/this-machine-only.ts": thisMachineOnly,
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
