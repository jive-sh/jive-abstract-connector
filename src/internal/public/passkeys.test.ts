import { describe, expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { organizationPasskeyStep } from "./passkeys";

/** The setup step a connector declares for the organization's passkey, whose link can only be a page at the passkey's own site. */

const NPM = "www.npmjs.com";
const ACCOUNT = { id: "1", name: "alex-1" };
const proven = () => Effect.void;

const npmLike = (pagePathSegmentsOf: (on: { readonly account: { readonly name: string } }) => Option.Option<ReadonlyArray<string>>) =>
  organizationPasskeyStep<string>({
    step: "passkey",
    rpId: NPM,
    instructions: ({ organization }) => `Click Add Security Key and choose Jive (${organization})`,
    pagePathSegmentsOf,
    prove: proven,
  });

describe("an organization passkey step", () => {
  test("is the step the component reads, with its own prove", () => {
    const step = npmLike(() => Option.none());
    expect(Object.keys(step).sort()).toEqual(["_tag", "guide", "prove", "rpId", "step"]);
    expect(step).toMatchObject({ _tag: "OrganizationPasskey", step: "passkey", rpId: NPM });
    expect(step.prove).toBe(proven);
  });

  test("links to the page at the site the path names, with the instructions for the organization", () => {
    const step = npmLike(({ account }) => Option.some(["settings", account.name, "tfa"]));
    expect(step.guide({ organization: "acme", account: ACCOUNT })).toEqual({
      instructions: "Click Add Security Key and choose Jive (acme)",
      maybeUrl: Option.some("https://www.npmjs.com/settings/alex-1/tfa"),
    });
  });

  test.each([
    { name: "a slash", accountName: "a/b", url: "https://www.npmjs.com/settings/a%2Fb/tfa" },
    { name: "another host's name", accountName: "@evil.com", url: "https://www.npmjs.com/settings/%40evil.com/tfa" },
    { name: "a query", accountName: "x?next=https://evil.com", url: "https://www.npmjs.com/settings/x%3Fnext%3Dhttps%3A%2F%2Fevil.com/tfa" },
  ])("keeps an account name holding $name inside its one segment", ({ accountName, url }) => {
    const step = npmLike(({ account }) => Option.some(["settings", account.name, "tfa"]));
    expect(step.guide({ organization: "acme", account: { id: "1", name: accountName } }).maybeUrl).toEqual(Option.some(url));
  });

  test.each([
    { name: "no page for the account", pathSegmentsOf: () => Option.none() },
    { name: "a path that leads to another host", pathSegmentsOf: () => Option.some(["", "evil.com"]) },
    { name: "a path that steps out of the account's page", pathSegmentsOf: () => Option.some(["settings", "..", "tfa"]) },
    { name: "a path with a line break", pathSegmentsOf: () => Option.some(["settings", "a\nb"]) },
  ])("has no link for $name", ({ pathSegmentsOf }) => {
    expect(npmLike(pathSegmentsOf).guide({ organization: "acme", account: ACCOUNT })).toEqual({
      instructions: "Click Add Security Key and choose Jive (acme)",
      maybeUrl: Option.none(),
    });
  });

  test.each([{ rpId: "https://www.npmjs.com" }, { rpId: "www.npmjs.com/settings" }, { rpId: "WWW.NPMJS.COM" }, { rpId: "" }])(
    "can't be declared for $rpId, which is no host name",
    ({ rpId }) => {
      expect(() =>
        organizationPasskeyStep<string>({ step: "passkey", rpId, instructions: () => "", pagePathSegmentsOf: () => Option.none(), prove: proven }),
      ).toThrow("which is no site's host name");
    },
  );

  test("preserves optional methods when provided and rejects empty, invalid, or duplicate methods", () => {
    const scoped = organizationPasskeyStep<string>({
      step: "passkey",
      rpId: NPM,
      instructions: () => "Add key",
      pagePathSegmentsOf: () => Option.none(),
      prove: proven,
      methods: ["personal-account"],
    });
    expect(Option.fromUndefinedOr(scoped.methods)).toEqual(Option.some(["personal-account"]));

    for (const badMethods of [[], ["Bad_Id"], ["personal-account", "personal-account"]]) {
      expect(() =>
        organizationPasskeyStep<string>({
          step: "passkey",
          rpId: NPM,
          instructions: () => "Add key",
          pagePathSegmentsOf: () => Option.none(),
          prove: proven,
          methods: badMethods,
        }),
      ).toThrow();
    }
  });
});
