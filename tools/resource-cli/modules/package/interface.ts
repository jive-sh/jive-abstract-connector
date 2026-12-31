import type { EffectGen } from "effective-modules";
import type { PackageJson } from "../../public/manifest";

export interface IPackage {
  /** Reads and validates the working directory's package.json against this abstract's schema. */
  load(): EffectGen<PackageJson, string>;
  /** Writes the working directory's `package.schema.json` when missing or changed, returning whether it changed. */
  writeSchema(): EffectGen<boolean, string>;
  /** Verifies `"$schema": "./package.schema.json"` in package.json and that `package.schema.json` exists and is current. */
  verifySchema(packageJson: PackageJson): EffectGen<void, string>;
}
