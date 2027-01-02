import type { EffectGen } from "effective-modules";
import type { ConnectorReleaseConfirmedOutcome, ConnectorReleaseWaitOutcome, WaitForConnectorReleaseReadyOptions } from "jive-abstract-connector";

/** Input for {@link IPackageIndexWait.waitUntilReady}. */
export interface WaitForReleaseReadyInput extends WaitForConnectorReleaseReadyOptions {
  /** Whether `"superseded"` counts as confirmed immutable ingestion (`true` by default in CLI / deploy). */
  readonly acceptSuperseded: boolean;
}

/**
 * Confirms exact-version connector release readiness in `jive-sh/package-index/index.json` without requiring any
 * Cloudflare deploy credentials.
 */
export interface IPackageIndexWait {
  /** Polls `package-index` and returns the full structured {@link ConnectorReleaseWaitOutcome}. */
  poll(input: WaitForConnectorReleaseReadyOptions): EffectGen<ConnectorReleaseWaitOutcome, never>;
  /** Polls `package-index` and fails with a clear diagnostic unless the exact version is confirmed. */
  waitUntilReady(input: WaitForReleaseReadyInput): EffectGen<ConnectorReleaseConfirmedOutcome, string>;
}
