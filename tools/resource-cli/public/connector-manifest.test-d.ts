import type { ConnectorIdentity } from "../../../src/internal/public/declaration";
import type { ConnectorIdentitySchema } from "./connector-manifest";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Check<T extends true> = T;
/** The build checks an identity by `ConnectorIdentitySchema`, so it must accept exactly what the interface does. */
export type IdentityCheckIsConnectorIdentity = Check<Equal<typeof ConnectorIdentitySchema.Type, ConnectorIdentity>>;
