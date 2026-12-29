import { makeResourceCicdCommandFactory } from "../common/command";
import { resourceModules } from "../modules";
import { COMPONENT_GENERATED_DIR } from "../common/constants";
import type { ResourceAbstract } from "../public/abstract";

/** Not a hook, but it reports and exits like one, so it shares the hooks' wiring. */
export function codegenCommand(abstract: ResourceAbstract) {
  const { makeCicdCommand } = makeResourceCicdCommandFactory(abstract.abstractPackageName);
  return makeCicdCommand("codegen", `regenerate ${COMPONENT_GENERATED_DIR} against a local Convex backend; commit the result`, function* () {
    yield* (yield* resourceModules.ConvexCli).codegenComponent(".");
  });
}
