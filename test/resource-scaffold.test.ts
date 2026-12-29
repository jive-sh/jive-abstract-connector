import { describe, expect, test } from "bun:test";
import { Option, Record, Schema, pipe } from "effect";
import { defineProvider } from "../src/index";
import { providerAbstract } from "../tools/provider-abstract";
import { PackageJsonSchema } from "../tools/resource-cli/public/manifest";
import { commonScaffoldFiles, componentNameFor } from "../tools/resource-cli/public/scaffold";

const exampleProvider = providerAbstract({
  packageName: "jive-abstract-resource-provider-example",
  provider: defineProvider({ kind: "example", resourceTypes: {} }),
  exportName: "example",
  componentApiType: "ExampleComponentApi",
});

describe("componentNameFor", () => {
  test("drops the scope and the jive-connector- prefix, then camelCases", () => {
    expect(componentNameFor("jive-connector-npm")).toEqual(Option.some("npm"));
    expect(componentNameFor("jive-connector-my-service")).toEqual(Option.some("myService"));
    expect(componentNameFor("@acme/jive-connector-chat-slack")).toEqual(Option.some("chatSlack"));
    expect(componentNameFor("my_resource.v2")).toEqual(Option.some("myResourceV2"));
  });

  test("gives none when the result is not an identifier", () => {
    expect(componentNameFor("jive-connector-2fa")).toEqual(Option.none());
  });
});

/** A scaffolded package.json, as the hooks read it: with every field, for a test to change one. */
const manifestIn = (files: Readonly<Record<string, string>>) =>
  pipe(Record.get(files, "package.json"), Option.getOrThrow, Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))));

test("the scaffolded package.json satisfies the schema the hooks decode it with", () => {
  const files = commonScaffoldFiles(exampleProvider, { packageName: "jive-connector-example", componentName: "example" });
  const decoded = Schema.decodeUnknownSync(PackageJsonSchema)(manifestIn(files));
  expect(Option.fromUndefinedOr(decoded.scripts["jive:cicd:build:plan"])).toEqual(Option.some("jive-resource-provider-example cicd build-plan"));
  expect(decoded.scripts["jive:cicd:audit"]).toBe("jive-resource-provider-example cicd audit");
  expect(Record.has(decoded.scripts, "jive:cicd:get-config")).toBe(false);
  expect(Option.isNone(decoded.jive.cicd)).toBe(true);
});

test("the schema refuses a manifest without convex as a peer dependency, or with fields the build generates", () => {
  const files = commonScaffoldFiles(exampleProvider, { packageName: "jive-connector-example", componentName: "example" });
  const packageJson = manifestIn(files);
  expect(() => Schema.decodeUnknownSync(PackageJsonSchema)({ ...packageJson, peerDependencies: {} })).toThrow(`"convex" must be in peerDependencies`);
  expect(() => Schema.decodeUnknownSync(PackageJsonSchema)({ ...packageJson, exports: { ".": "./x.js" } })).toThrow();
  expect(() => Schema.decodeUnknownSync(PackageJsonSchema)({ ...packageJson, sideEffects: true })).toThrow();
});

describe("providerAbstract", () => {
  test("names the abstract and its CLI after the package it is given, never after the provider's kind", () => {
    const abstract = providerAbstract({
      packageName: "jive-abstract-resource-provider-code-hosting",
      provider: defineProvider({ kind: "git-host", resourceTypes: {} }),
      exportName: "gitHost",
      componentApiType: "GitHostComponentApi",
    });
    expect(abstract.abstractPackageName).toBe("jive-abstract-resource-provider-code-hosting");
    expect(abstract.cliName).toBe("jive-resource-provider-code-hosting");
    const files = abstract.scaffold({ packageName: "jive-connector-code-hosting-example", componentName: "codeHostingExample" });
    expect(Option.getOrThrow(Record.get(files, "src/component/connector.ts"))).toContain(
      'import { gitHost } from "jive-abstract-resource-provider-code-hosting";',
    );
  });
});
