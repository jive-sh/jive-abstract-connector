import { Layer, pipe } from "effect";
import { BunChildProcessSpawner, BunFileSystem, BunPath } from "@effect/platform-bun";
import { FetchHttpClient } from "effect/http";
import { GitHubActionsPipelineHistoryImpl, GitImpl, OSPlatformImpl, TestSelectionImpl } from "jive-abstract-library";
import { ComponentPackageImpl } from "../modules/component-package/impl";
import { ConnectorManifestImpl } from "../modules/connector-manifest/impl";
import { ContractImpl } from "../modules/contract/impl";
import { ConvexCliImpl } from "../modules/convex-cli/impl";
import { ExampleAppImpl } from "../modules/example-app/impl";
import { PackageImpl } from "../modules/package/impl";
import { PackageIndexWaitImpl } from "../modules/package-index-wait/impl";
import { ProcessImpl } from "../modules/process/impl";
import { ReleaseImpl } from "../modules/release/impl";
import { ScaffoldImpl } from "../modules/scaffold/impl";
import { SignInProbeImpl } from "../modules/sign-in-probe/impl";
import { TypeScriptImpl } from "../modules/typescript/impl";

/** Every module this abstract owns, most-dependent first. */
export const layerLive = pipe(
  SignInProbeImpl.Layer,
  Layer.provideMerge(ScaffoldImpl.Layer),
  Layer.provideMerge(ReleaseImpl.Layer),
  Layer.provideMerge(PackageIndexWaitImpl.Layer),
  Layer.provideMerge(ExampleAppImpl.Layer),
  Layer.provideMerge(ContractImpl.Layer),
  Layer.provideMerge(ComponentPackageImpl.Layer),
  Layer.provideMerge(ConnectorManifestImpl.Layer),
  Layer.provideMerge(ConvexCliImpl.Layer),
  Layer.provideMerge(TypeScriptImpl.Layer),
  Layer.provideMerge(ProcessImpl.Layer),
  Layer.provideMerge(PackageImpl.Layer),
  Layer.provideMerge(TestSelectionImpl.Layer),
  Layer.provideMerge(GitHubActionsPipelineHistoryImpl.Layer),
  Layer.provideMerge(GitImpl.Layer),
  Layer.provideMerge(OSPlatformImpl.Layer),
  Layer.provideMerge(BunChildProcessSpawner.layer),
  Layer.provideMerge(BunFileSystem.layer),
  Layer.provideMerge(BunPath.layer),
  Layer.provideMerge(FetchHttpClient.layer),
) satisfies Layer.Layer<never, unknown, never>;
