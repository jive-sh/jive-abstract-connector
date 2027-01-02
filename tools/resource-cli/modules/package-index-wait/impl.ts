import { Effect, Option, Record } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import {
  DEFAULT_PACKAGE_INDEX_URL,
  PACKAGE_INDEX_URL_ENV_VAR,
  formatConnectorReleaseWaitOutcome,
  isConnectorReleaseConfirmed,
  waitForConnectorReleaseReady,
  type ConnectorReleaseConfirmedOutcome,
  type ConnectorReleaseWaitOutcome,
  type WaitForConnectorReleaseReadyOptions,
} from "jive-abstract-connector";
import { currentEnvironment } from "jive-abstract-library";
import { resourceModules } from "../index";
import type { IPackageIndexWait, WaitForReleaseReadyInput } from "./interface";

function resolveIndexUrl(maybeExplicitUrl: Option.Option<string>): string {
  if (Option.isSome(maybeExplicitUrl)) {
    return maybeExplicitUrl.value;
  }
  const maybeEnvUrl = Option.filter(Record.get(currentEnvironment(), PACKAGE_INDEX_URL_ENV_VAR), (value) => value.trim().length > 0);
  return Option.getOrElse(maybeEnvUrl, () => DEFAULT_PACKAGE_INDEX_URL);
}

export class PackageIndexWaitImpl extends implementing(resourceModules.PackageIndexWait) implements IPackageIndexWait {
  *poll(input: WaitForConnectorReleaseReadyOptions): EffectGen<ConnectorReleaseWaitOutcome, never> {
    const indexUrl = resolveIndexUrl(Option.fromUndefinedOr(input.indexUrl));
    return yield* Effect.promise(() => waitForConnectorReleaseReady({ ...input, indexUrl }));
  }

  *waitUntilReady(input: WaitForReleaseReadyInput): EffectGen<ConnectorReleaseConfirmedOutcome, string> {
    const { acceptSuperseded, ...waitOptions } = input;
    const outcome = yield* this.poll(waitOptions);
    if (isConnectorReleaseConfirmed(outcome, { acceptSuperseded })) {
      return outcome;
    }
    return yield* Effect.fail(formatConnectorReleaseWaitOutcome(outcome));
  }
}
