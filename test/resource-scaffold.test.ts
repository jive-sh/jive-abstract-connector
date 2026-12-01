import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { defineProvider } from "../src/index";
import { providerAbstract } from "../tools/provider-abstract";
import { PackageJsonSchema } from "../tools/resource-cli/public/manifest";
import { commonScaffoldFiles, defaultComponentName } from "../tools/resource-cli/public/scaffold";

const exampleProvider = providerAbstract({
  provider: defineProvider({ kind: "example", resourceTypes: {} }),
  exportName: "example",
  componentApiType: "ExampleComponentApi",
});

describe("defaultComponentName", () => {
  test("drops the scope and the jive-resource- prefix, then camelCases", () => {
    expect(defaultComponentName("jive-resource-connector-package-registry-npm")).toBe("connectorPackageRegistryNpm");
    expect(defaultComponentName("@acme/jive-resource-slack")).toBe("slack");
    expect(defaultComponentName("my_resource.v2")).toBe("myResourceV2");
  });

  test("gives nothing when the result is not an identifier", () => {
    expect(defaultComponentName("jive-resource-2fa")).toBeUndefined();
  });
});

test("the scaffolded package.json satisfies the schema the hooks decode it with", () => {
  const files = commonScaffoldFiles(exampleProvider, { packageName: "jive-connector-example", componentName: "example" });
  const decoded = Schema.decodeUnknownSync(PackageJsonSchema)(JSON.parse(files["package.json"]!));
  expect(decoded.scripts["jive:cicd:audit"]).toBe("jive-connector-example cicd audit");
});

test("the schema refuses a manifest without convex as a peer dependency, or with fields the build generates", () => {
  const files = commonScaffoldFiles(exampleProvider, { packageName: "jive-connector-example", componentName: "example" });
  const packageJson = JSON.parse(files["package.json"]!);
  expect(() => Schema.decodeUnknownSync(PackageJsonSchema)({ ...packageJson, peerDependencies: {} }))
    .toThrow(`"convex" must be in peerDependencies`);
  expect(() => Schema.decodeUnknownSync(PackageJsonSchema)({ ...packageJson, exports: { ".": "./x.js" } })).toThrow();
});
