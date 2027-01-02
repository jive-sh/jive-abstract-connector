import type { EffectGen } from "effective-modules";
import type { PackageJson } from "../../public/manifest";

export interface IPeerAudit {
  /** Exercise source tests and the packed consumer outside the checkout without changing release artifacts or pins. */
  check(pkg: PackageJson): EffectGen<void, string>;
}
