import type { EffectGen } from "effective-modules";
import type { ChangedFiles } from "jive-abstract-library";

/**
 * Verifies OAuth / DeviceCode sign-in initiation on connectors that export `defineDeviceSignIn` (`deviceSignIn.ts`).
 * Exercises every declared `{ provider, resourceType }` from `connection.schema` individually and all combined,
 * verifying each `begin` returns `{ status: "granted", grant }` with an approved HTTPS verification URL.
 */
export interface ISignInProbe {
  probeBuiltConnector(input: { readonly changed: ChangedFiles }): EffectGen<void, string>;
}
