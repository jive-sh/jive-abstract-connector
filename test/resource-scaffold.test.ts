import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { defineProvider } from "../src/index";
import { providerAbstract } from "../tools/provider-abstract";
import { PackageJsonSchema } from "../tools/resource-cli/public/manifest";
import { commonScaffoldFiles, defaultComponentName } from "../tools/resource-cli/public/scaffold";

const exampleProvider = providerAbstract({
  packageName: "jive-abstract-resource-provider-example",
  provider: defineProvider({ kind: "example", resourceTypes: {} }),
  exportName: "example",
  componentApiType: "ExampleComponentApi",
});

describe("defaultComponentName", () => {
  test("drops the scope and the jive-connector- prefix, then camelCases", () => {
    expect(defaultComponentName("jive-connector-npm")).toBe("npm");
    expect(defaultComponentName("jive-connector-my-service")).toBe("myService");
    expect(defaultComponentName("@acme/jive-connector-chat-slack")).toBe("chatSlack");
    expect(defaultComponentName("my_resource.v2")).toBe("myResourceV2");
  });

  test("gives nothing when the result is not an identifier", () => {
    expect(defaultComponentName("jive-connector-2fa")).toBeUndefined();
  });
});

test("the scaffolded package.json satisfies the schema the hooks decode it with", () => {
  const files = commonScaffoldFiles(exampleProvider, { packageName: "jive-connector-example", componentName: "example" });
  const decoded = Schema.decodeUnknownSync(PackageJsonSchema)(JSON.parse(files["package.json"]!));
  expect(decoded.scripts["jive:cicd:audit"]).toBe("jive-resource-provider-example cicd audit");
});

test("the schema refuses a manifest without convex as a peer dependency, or with fields the build generates", () => {
  const files = commonScaffoldFiles(exampleProvider, { packageName: "jive-connector-example", componentName: "example" });
  const packageJson = JSON.parse(files["package.json"]!);
  expect(() => Schema.decodeUnknownSync(PackageJsonSchema)({ ...packageJson, peerDependencies: {} }))
    .toThrow(`"convex" must be in peerDependencies`);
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
    expect(files["src/component/connector.ts"]).toContain('import { gitHost } from "jive-abstract-resource-provider-code-hosting";');
  });
});
