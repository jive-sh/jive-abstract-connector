import { Option, Struct } from "effect";
import { sitePageUrl } from "./passkey-site";
import { assertValidSetupStepMethods } from "./setup-flow";
import type { OrganizationSshKeySetupStep } from "./system";

/** Who a setup step's `guide` is for. */
type GuideInput = Parameters<OrganizationSshKeySetupStep<unknown>["guide"]>[0];

interface SshKeyStepOptions<Token> extends Pick<OrganizationSshKeySetupStep<Token>, "automate" | "methods" | "prove"> {
  /** Its name in the account's status: "sshKey". */
  readonly step: string;
  readonly host: string;
  readonly keyTitle: (on: GuideInput) => string;
  readonly instructions: (on: GuideInput) => string;
  /** The path of the site's page where the person adds an SSH key to this account, one segment each, unencoded. */
  readonly pagePathSegmentsOf: (on: GuideInput) => Option.Option<ReadonlyArray<string>>;
}

/**
 * The `OrganizationSshKey` setup step of a connector whose system requires the organization's SSH public key on the
 * connected account. Its link is always a page at `host`'s own site, `https://<host>/<pathSegments>`, and none where
 * `pagePathSegmentsOf` gives none or a path that isn't one (`sitePageUrl`). Throws for a `host` that is no host name,
 * as `defineConnector` does for what a connector declares wrong.
 */
export const organizationSshKeyStep = <Token>(input: SshKeyStepOptions<Token>): OrganizationSshKeySetupStep<Token> => {
  const { step, host, keyTitle, instructions, pagePathSegmentsOf, prove } = input;
  if (Option.isNone(sitePageUrl({ host, pathSegments: [] }))) throw new Error(`the setup step "${step}" names "${host}", which is no site's host name`);
  const maybeMethods = Option.fromUndefinedOr(input.methods);
  if (Option.isSome(maybeMethods)) assertValidSetupStepMethods(step, maybeMethods.value);
  return {
    _tag: "OrganizationSshKey",
    step,
    host,
    guide: (on) => ({
      keyTitle: keyTitle(on),
      instructions: instructions(on),
      maybeUrl: Option.flatMap(pagePathSegmentsOf(on), (pathSegments) => sitePageUrl({ host, pathSegments })),
    }),
    prove,
    ...Struct.pick(input, ["automate"]),
    ...Option.match(maybeMethods, { onNone: () => ({}), onSome: (methods) => ({ methods: [...methods] }) }),
  };
};
