import { Effect, FileSystem, Formatter, Option, Record, Result, Schema, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { formatConnectorReleaseWaitOutcome, parseConnectorReadyTimeoutMs } from "jive-abstract-connector";
import {
  currentEnvironment,
  ensureNpm,
  planNpmRelease,
  publishPackage,
  releaseDistTag,
  releaseVersion,
  type DeployPlan,
  type PipelineContext,
} from "jive-abstract-library";
import { OUTDIR, PACKAGE_OUTDIR } from "../../common/constants";
import { CONNECTOR_MANIFEST_KEY, validateConnectorManifest } from "../../public/connector-manifest";
import type { PackageJson } from "../../public/manifest";
import { resourceModules } from "../index";
import type { IPackageIndexWait } from "../package-index-wait/interface";
import type { IRelease, ReleaseInput } from "./interface";

const PROVIDER_HOSTS = { Github: "github.com", Gitlab: "gitlab.com" } as const satisfies Record<PipelineContext["provider"], string>;

/** npm dist-tag indexed by `edge` (`/${packageName}/latest`). Non-`latest` tags skip `package-index` readiness waiting. */
export const LATEST_DIST_TAG = "latest";

/** The registry the package publishes to, when its manifest names one rather than using npm's configured registry. */
function registryOf(packageJson: PackageJson): Option.Option<string> {
  return pipe(
    Option.flatMap(packageJson.publishConfig, Record.get("registry")),
    Option.map((registry) => String(registry)),
  );
}

const isPrivate = (packageJson: PackageJson): boolean => Option.contains(packageJson.private, true);

/** The built manifest, with every field it has, in its order. */
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));

const BuiltManifestConnectorSliceSchema = Schema.Struct({
  maybeJive: Schema.OptionFromOptionalKey(
    Schema.Struct({
      maybeConnector: Schema.OptionFromOptionalKey(Schema.Unknown),
    }).pipe(Schema.encodeKeys({ maybeConnector: CONNECTOR_MANIFEST_KEY })),
  ),
}).pipe(Schema.encodeKeys({ maybeJive: "jive" }));

const decodeBuiltManifestConnectorSlice = Schema.decodeUnknownOption(BuiltManifestConnectorSliceSchema);

/**
 * Extracts `jive.connector.worker.mainModule` when the built manifest declares `jive.connector.runtime: "cloudflare-worker"`.
 * Returns `Option.none()` for legacy `convex-component` connectors and fails closed if `jive.connector` is malformed.
 */
export function workerBundleMainModuleOf(manifest: Readonly<Record<string, unknown>>): Result.Result<Option.Option<string>, string> {
  const maybeSlice = decodeBuiltManifestConnectorSlice(manifest);
  if (Option.isNone(maybeSlice)) return Result.succeed(Option.none());
  const maybeConnector = Option.flatMap(maybeSlice.value.maybeJive, (jive) => jive.maybeConnector);
  if (Option.isNone(maybeConnector)) return Result.succeed(Option.none());

  const validated = validateConnectorManifest(maybeConnector.value);
  if (Result.isFailure(validated)) {
    return Result.fail(`Invalid jive.${CONNECTOR_MANIFEST_KEY} in built manifest: ${validated.failure}`);
  }
  const maybeRuntime = Option.fromUndefinedOr(validated.success.runtime);
  if (!Option.contains(maybeRuntime, "cloudflare-worker")) {
    return Result.succeed(Option.none());
  }
  const maybeWorker = Option.fromUndefinedOr(validated.success.worker);
  if (Option.isNone(maybeWorker)) {
    return Result.fail('jive.connector.worker is required when jive.connector.runtime is "cloudflare-worker"');
  }
  return Result.succeed(Option.some(maybeWorker.value.mainModule));
}

export interface WaitForPublishedConnectorReadinessInput {
  readonly packageName: string;
  readonly version: string;
  readonly distTag: string;
  readonly maybeExpectedBundleSha256: Option.Option<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly packageIndexWait: IPackageIndexWait;
}

/**
 * Confirms exact-version readiness in `jive-sh/package-index` after publishing a `cloudflare-worker` connector.
 *
 * Only `"latest"` dist-tag releases are indexed by `edge` (which polls `/${packageName}/latest`); non-`"latest"`
 * dist-tags (such as `"pr-123"` or `"canary"`) log a clear skip notice and return `false` without polling.
 */
export function* waitForPublishedConnectorReadiness(input: WaitForPublishedConnectorReadinessInput): EffectGen<boolean, string> {
  const { packageName, version, distTag, maybeExpectedBundleSha256, env, packageIndexWait } = input;
  if (Option.isNone(maybeExpectedBundleSha256)) {
    return false;
  }
  if (distTag !== LATEST_DIST_TAG) {
    yield* Effect.log(
      `Skipping package-index readiness wait for ${packageName}@${version}: dist-tag "${distTag}" is not "${LATEST_DIST_TAG}" (edge only indexes "${LATEST_DIST_TAG}")`,
    );
    return false;
  }
  const maybeTimeoutMs = yield* Effect.fromResult(parseConnectorReadyTimeoutMs(env));
  const timeoutDetail = Option.match(maybeTimeoutMs, { onNone: () => "", onSome: (timeoutMs) => `, timeoutMs=${timeoutMs}` });
  yield* Effect.log(
    `Waiting for ${packageName}@${version} to reach status "ready" in jive-sh/package-index (sha256=${maybeExpectedBundleSha256.value}${timeoutDetail})`,
  );
  const confirmed = yield* packageIndexWait.waitUntilReady({
    packageName,
    version,
    expectedBundleSha256: maybeExpectedBundleSha256.value,
    ...Option.match(maybeTimeoutMs, { onNone: () => ({}), onSome: (timeoutMs) => ({ timeoutMs }) }),
    acceptSuperseded: true,
  });
  yield* Effect.log(formatConnectorReleaseWaitOutcome(confirmed));
  return true;
}

export class ReleaseImpl extends implementing(resourceModules.Release).uses(FileSystem.FileSystem, resourceModules.PackageIndexWait) implements IRelease {
  *plan({ packageJson, environment, context }: ReleaseInput): EffectGen<DeployPlan, string> {
    return yield* planNpmRelease({
      name: packageJson.name,
      version: releaseVersion(packageJson.version, environment, context.sourceCommitSha),
      registry: registryOf(packageJson),
      isPrivate: isPrivate(packageJson),
    });
  }

  *publish({ packageJson, environment, context }: ReleaseInput): EffectGen<void, string> {
    if (isPrivate(packageJson)) return yield* Effect.fail(`${packageJson.name} is marked private in its package.json, so it is never published`);
    const fs = this.getDependency(FileSystem.FileSystem);
    const manifestPath = `${PACKAGE_OUTDIR}/package.json`;
    const version = releaseVersion(packageJson.version, environment, context.sourceCommitSha);
    const distTag = releaseDistTag(environment, context.sourceCommitSha);

    const text = yield* pipe(
      fs.readFileString(manifestPath),
      Effect.mapError(() => `${manifestPath} is missing: the build hook writes it, and the deploy job receives it with the build's artifact`),
    );
    if (!(yield* this.plan({ packageJson, environment, context })).deploy) {
      return yield* Effect.fail(`${packageJson.name}@${version} is already published. Bump "version" in package.json.`);
    }

    const manifest = yield* pipe(
      decodeManifest(text),
      Effect.mapError((error) => `${manifestPath} is not a JSON object: ${error.message}`),
    );
    const maybeWorkerMainModule = yield* Effect.fromResult(workerBundleMainModuleOf(manifest));
    const maybeExpectedBundleSha256 = Option.isSome(maybeWorkerMainModule)
      ? Option.some(
          yield* pipe(
            fs.readFile(resolve(PACKAGE_OUTDIR, maybeWorkerMainModule.value)),
            Effect.map((bytes) => createHash("sha256").update(bytes).digest("hex")),
            Effect.mapError(
              () =>
                `${PACKAGE_OUTDIR}/${maybeWorkerMainModule.value} is missing: cloudflare-worker connectors must emit a pre-bundled ESM worker before deploy`,
            ),
          ),
        )
      : Option.none();

    const env = currentEnvironment();
    if (Option.isSome(maybeExpectedBundleSha256) && distTag === LATEST_DIST_TAG) {
      yield* Effect.fromResult(parseConnectorReadyTimeoutMs(env));
    }

    // npm's provenance check for trusted publishing compares this with the repository that ran the workflow.
    const repository = {
      type: "git",
      url: `git+https://${PROVIDER_HOSTS[context.provider]}/${context.repository.owner}/${context.repository.name}.git`,
    };
    yield* pipe(
      fs.writeFileString(manifestPath, `${Formatter.formatJson({ ...manifest, repository }, { space: 2 })}\n`),
      Effect.mapError((e) => `Cannot write ${manifestPath}: ${e.message}`),
    );

    yield* Effect.log(`Publishing ${packageJson.name}@${version} under "${distTag}" to ${Option.getOrElse(registryOf(packageJson), () => "npm's registry")}`);
    yield* ensureNpm();
    yield* publishPackage({ packageDir: resolve(PACKAGE_OUTDIR), outDir: resolve(OUTDIR), version, distTag });

    yield* waitForPublishedConnectorReadiness({
      packageName: packageJson.name,
      version,
      distTag,
      maybeExpectedBundleSha256,
      env,
      packageIndexWait: this.getDependency(resourceModules.PackageIndexWait),
    });
  }
}
