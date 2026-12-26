import { Effect, Option } from "effect";
import { Cli, runDevServer } from "jive-abstract-library";
import { PackageJsonSchema } from "../public/manifest";

/** `<cli> dev`: keeps package.schema.json current while the package is being edited. */
export const dev = Cli.command({
  description: "watch this package and keep its generated package.schema.json current while you work",
  flags: {},
  *run() {
    yield* Effect.promise(() => runDevServer({ genPackageJsonSchema: Effect.succeed(PackageJsonSchema), maybeWatchPaths: Option.some(["package.json"]) }));
  },
});
