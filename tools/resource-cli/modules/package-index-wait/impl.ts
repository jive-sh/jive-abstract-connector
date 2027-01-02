import { Effect, Option, Record, Result } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import {
  DEFAULT_PACKAGE_INDEX_URL,
  PACKAGE_INDEX_URL_ENV_VAR,
  formatConnectorReleaseWaitOutcome,
  isConnectorReleaseConfirmed,
  parseConnectorReadyTimeoutMs,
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

function resolveTimeoutMs(maybeExplicitTimeoutMs: Option.Option<number>): Result.Result<Option.Option<number>, string> {
  if (Option.isSome(maybeExplicitTimeoutMs)) {
    return Result.succeed(maybeExplicitTimeoutMs);
  }
  return parseConnectorReadyTimeoutMs(currentEnvironment());
}

export class PackageIndexWaitImpl extends implementing(resourceModules.PackageIndexWait) implements IPackageIndexWait {
  *poll(input: WaitForConnectorReleaseReadyOptions): EffectGen<ConnectorReleaseWaitOutcome, never> {
    const indexUrl = resolveIndexUrl(Option.fromUndefinedOr(input.indexUrl));
    const parsedTimeout = resolveTimeoutMs(Option.fromUndefinedOr(input.timeoutMs));
    if (Result.isFailure(parsedTimeout)) {
      return {
        status: "invalid_config",
        packageName: input.packageName,
        version: input.version,
        reason: parsedTimeout.failure,
      };
    }
    const maybeTimeoutMs = parsedTimeout.success;
    const waitOptions: WaitForConnectorReleaseReadyOptions = {
      ...input,
      indexUrl,
      ...Option.match(maybeTimeoutMs, { onNone: () => ({}), onSome: (timeoutMs) => ({ timeoutMs }) }),
    };
    return yield* Effect.promise(() => waitForConnectorReleaseReady(waitOptions));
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
