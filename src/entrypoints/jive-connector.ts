import { version } from "../../package.json";
import { connectorAbstract } from "../internal/cli/abstract";
import { runResourceCli } from "../../tools/resource-cli/public/cli";

runResourceCli({ abstract: connectorAbstract, version });
