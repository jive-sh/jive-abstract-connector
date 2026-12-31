import { describe, expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { organizationSshKeyStep } from "./ssh-key-step";

const GITHUB = "github.com";
const ACCOUNT = { id: "42", name: "octocat" };

describe("organizationSshKeyStep", () => {
  test("guides with key title, instructions and a validated https URL on host", () => {
    const step = organizationSshKeyStep<string>({
      step: "sshKey",
      host: GITHUB,
      keyTitle: ({ organization }) => `Jive - ${organization}`,
      instructions: ({ organization }) => `Add ${organization}'s SSH key`,
      pagePathSegmentsOf: () => Option.some(["settings", "ssh", "new"]),
      prove: () => Effect.void,
    });
    expect(step).toMatchObject({ _tag: "OrganizationSshKey", step: "sshKey", host: GITHUB });
    expect("automate" in step).toBe(false);
    expect("methods" in step).toBe(false);
    expect(step.guide({ organization: "acme", account: ACCOUNT })).toEqual({
      keyTitle: "Jive - acme",
      instructions: "Add acme's SSH key",
      maybeUrl: Option.some("https://github.com/settings/ssh/new"),
    });
  });

  test("keeps the optional automation alongside manual proof", () => {
    const prove = () => Effect.void;
    const automate = {
      start: () => Effect.succeed({ status: "completed" as const }),
      poll: () => Effect.succeed({ status: "completed" as const }),
    };
    const step = organizationSshKeyStep<string>({
      step: "sshKey",
      host: GITHUB,
      keyTitle: () => "Jive - acme",
      instructions: () => "Add key",
      pagePathSegmentsOf: () => Option.none(),
      prove,
      automate,
    });
    expect(Option.fromUndefinedOr(step.automate)).toEqual(Option.some(automate));
    expect(step.prove).toBe(prove);
  });

  test("omits url when path segments are absent or unsafe", () => {
    for (const maybeSegments of [Option.none<ReadonlyArray<string>>(), Option.some([".."]), Option.some(["settings", ""])]) {
      const step = organizationSshKeyStep<string>({
        step: "sshKey",
        host: GITHUB,
        keyTitle: ({ organization }) => `Jive - ${organization}`,
        instructions: () => "Add key",
        pagePathSegmentsOf: () => maybeSegments,
        prove: () => Effect.void,
      });
      expect(step.guide({ organization: "acme", account: ACCOUNT }).maybeUrl).toEqual(Option.none());
    }
  });

  test.each([
    { name: "a URL with scheme", host: "https://github.com" },
    { name: "uppercase letters", host: "GitHub.com" },
    { name: "a port", host: "github.com:443" },
    { name: "a path", host: "github.com/settings" },
  ])("throws at declaration when host is $name", ({ host }) => {
    expect(() =>
      organizationSshKeyStep<string>({
        step: "sshKey",
        host,
        keyTitle: () => "Jive - acme",
        instructions: () => "Add key",
        pagePathSegmentsOf: () => Option.none(),
        prove: () => Effect.void,
      }),
    ).toThrow("no site's host name");
  });

  test("preserves optional methods and rejects empty, invalid, or duplicate methods", () => {
    const scoped = organizationSshKeyStep<string>({
      step: "sshKey",
      host: GITHUB,
      keyTitle: () => "Jive - acme",
      instructions: () => "Add key",
      pagePathSegmentsOf: () => Option.none(),
      prove: () => Effect.void,
      methods: ["personal-account"],
    });
    expect(scoped).toMatchObject({ _tag: "OrganizationSshKey", step: "sshKey", host: GITHUB, methods: ["personal-account"] });

    for (const badMethods of [[], ["Bad_Id"], ["personal-account", "personal-account"]]) {
      expect(() =>
        organizationSshKeyStep<string>({
          step: "sshKey",
          host: GITHUB,
          keyTitle: () => "Jive - acme",
          instructions: () => "Add key",
          pagePathSegmentsOf: () => Option.none(),
          prove: () => Effect.void,
          methods: badMethods,
        }),
      ).toThrow();
    }
  });
});
