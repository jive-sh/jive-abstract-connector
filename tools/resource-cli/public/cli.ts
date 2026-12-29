import { Effect, Runtime, pipe } from "effect";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Cli } from "jive-abstract-library";
import { cicdCommands } from "../commands/cicd";
import { codegenCommand } from "../commands/codegen";
import { createCommand } from "../commands/create";
import { dev } from "../commands/dev";
import type { ResourceAbstract } from "./abstract";

/**
 * The CLI of a connector provider: the six hooks, `create`, `codegen` and `dev`. Each provider passes its own definition.
 */
export function makeResourceCli(abstract: ResourceAbstract) {
  return Cli.make(abstract.cliName, { cicd: cicdCommands(abstract), create: createCommand(abstract), codegen: codegenCommand(abstract), dev });
}

/** What an abstract's entrypoint runs: its kind's definition, and the version `--version` prints, its own package.json's. */
export interface ResourceCliInput {
  readonly abstract: ResourceAbstract;
  readonly version: string;
}

/** Runs the kind's CLI on the process's arguments; the body of an abstract's entrypoint. */
export function runResourceCli({ abstract, version }: ResourceCliInput): void {
  BunRuntime.runMain(pipe(Cli.run(makeResourceCli(abstract), { version }), Effect.provide(Cli.terminalLogger), Effect.provide(BunServices.layer)), {
    // Exit as soon as the command is done, whatever it leaves open (an HTTP client's idle connections): a pipeline
    // step waits for the process, not for the command.
    teardown: (exit, onExit) =>
      Runtime.defaultTeardown(exit, (code) => {
        onExit(code);
        process.exit(code);
      }),
  });
}
