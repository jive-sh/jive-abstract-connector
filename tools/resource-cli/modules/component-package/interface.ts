import type { EffectGen } from "effective-modules";
import type { PackageJson } from "../../public/manifest";

/** The resource package's component: its source layout, its generated code, and the package built from it. */
export interface IComponentPackage {
  /**
   * Emits the component and its main entry, `src/client/index.ts`, with declarations into `dist/package/dist`, copies
   * the source beside it, emits `dist/package/dist/worker.mjs` when `jive.connector.runtime === "cloudflare-worker"`,
   * and writes the published manifest. Its `exports` name the entry points an installing app imports
   * (`<name>/convex.config.js`, `<name>/_generated/component.js`), and its `jive.connector` says what an installing
   * organization mounts (`IConnectorManifest`). The version is the local environment's; deploy restamps it. Fails
   * first if `convex.config.ts`, the generated code or the main entry is missing.
   */
  build(packageJson: PackageJson): EffectGen<void, string>;
  /**
   * Regenerates `src/component/_generated` and fails, naming the files, if that changed anything: the generated
   * code is committed (Convex needs a backend to produce it), so a stale copy would ship types that lie.
   */
  checkGeneratedCodeCurrent(): EffectGen<void, string>;
  /**
   * Validates the built package's `jive.connector` manifest (including `webhookIngress`, `runtime`, and `worker` when
   * present), checks it against the built component modules when present, and audits the emitted self-contained
   * `dist/worker.mjs` bundle and `files` manifest parity when `jive.connector.runtime === "cloudflare-worker"`.
   */
  validateBuiltManifest(): EffectGen<void, string>;
}
