import { Option } from "effect";
import type { EffectGen } from "effective-modules";
import type { ChangeImpact, ChangedFiles } from "jive-abstract-library";

/**
 * Files whose modification can affect installing the built connector tarball into `example/convex` and pushing it to a
 * local Convex backend: component/client source, the example app itself, or Convex configuration.
 */
export function isExampleAppInputFile(path: string): boolean {
  const normalized = path.split("\\").join("/");
  return normalized.startsWith("src/") || normalized.startsWith("example/") || normalized === "convex.json";
}

export type ExampleAppPushDecision = { readonly run: true } | { readonly run: false; readonly reason: string };

/**
 * Decides whether `audit:example-app` needs to pack and push `example/convex` to a local Convex backend, aligned with
 * `jive-abstract-library`'s structural change analysis. Only skips when comparing against a passed pipeline run AND
 * structural analysis confirms zero dependency changes and zero changes under `src/`, `example/`, or `convex.json`.
 */
export function* decideExampleAppPush(input: {
  readonly changed: ChangedFiles;
  readonly analyzeChanges: (args: {
    readonly changedFiles: ReadonlyArray<string>;
    readonly maybeBaseCommit: Option.Option<string>;
  }) => EffectGen<ChangeImpact, string>;
}): EffectGen<ExampleAppPushDecision, string> {
  if (input.changed._tag !== "Compared") {
    return { run: true };
  }
  const impact = yield* input.analyzeChanges({
    changedFiles: input.changed.files,
    maybeBaseCommit: Option.some(input.changed.commitSha),
  });
  if (impact._tag === "Scoped" && impact.dirtyPackages.length === 0 && !impact.dirtyFiles.some(isExampleAppInputFile)) {
    return {
      run: false,
      reason: `no src/, example/, convex.json, config, or dependency inputs changed since ${input.changed.commitSha}`,
    };
  }
  return { run: true };
}
