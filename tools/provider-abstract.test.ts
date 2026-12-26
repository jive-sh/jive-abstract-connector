import { expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Option } from "effect";
import ts from "typescript";
import { defineProvider } from "../src/index";
import { providerAbstract } from "./provider-abstract";
import { contractCheckSource } from "./resource-cli/modules/contract/check-source";

// Each test compiles a program, which takes a busy machine far longer than the usual five seconds.
setDefaultTimeout(240_000);

function emitDeclarations(root: string, paths: ts.CompilerOptions["paths"] = {}, checkFiles: ReadonlyArray<string> = []) {
  const program = ts.createProgram(
    ["src/component/connection.ts", ...checkFiles].map((file) => join(root, file)),
    {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      skipLibCheck: true,
      declaration: true,
      emitDeclarationOnly: true,
      outDir: join(root, "declarations"),
      paths,
    },
  );
  const emitted = program.emit();
  return [...ts.getPreEmitDiagnostics(program), ...emitted.diagnostics]
    .filter(({ category }) => category === ts.DiagnosticCategory.Error)
    .map(({ code, messageText }) => ({ code, message: ts.flattenDiagnosticMessageText(messageText, "\n") }));
}

test("a generated connection emits declarations against the candidate connector contract", () => {
  const scratch = resolve(".scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "provider-declarations-"));
  const files = providerAbstract({
    packageName: "jive-abstract-connector-sample-host",
    provider: defineProvider({ kind: "sample-host", resourceTypes: {} }),
    exportName: "sampleHost",
    componentApiType: "SampleHostComponentApi",
  }).scaffold({ packageName: "sample", componentName: "sample" });
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  writeFileSync(
    join(root, "provider.ts"),
    ['import { defineProvider } from "jive-abstract-connector";', 'export const sampleHost = defineProvider({ kind: "sample-host", resourceTypes: {} });'].join(
      "\n",
    ),
  );
  writeFileSync(
    join(root, "src/component/system.ts"),
    [
      'import type { ConnectorSystem } from "jive-abstract-connector";',
      'import type { sampleHost } from "jive-abstract-connector-sample-host";',
      "export declare const system: ConnectorSystem<readonly [typeof sampleHost], string>;",
    ].join("\n"),
  );
  expect(
    emitDeclarations(root, {
      "jive-abstract-connector": [resolve("src/index.ts")],
      "jive-abstract-connector-sample-host": [join(root, "provider.ts")],
    }),
  ).toEqual([]);
});

test("the connector template emits declarations against the installed connector library", () => {
  const scratch = resolve(".scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "connector-declarations-"));
  try {
    const installed = join(root, "node_modules/jive-abstract-connector");
    mkdirSync(join(installed, "src/internal"), { recursive: true });
    writeFileSync(
      join(installed, "package.json"),
      JSON.stringify({
        name: "jive-abstract-connector",
        exports: { ".": { types: "./src/index.ts" } },
      }),
    );
    cpSync(resolve("src/index.ts"), join(installed, "src/index.ts"));
    cpSync(resolve("src/internal/public"), join(installed, "src/internal/public"), { recursive: true });
    cpSync(resolve("src/template/src"), join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "contract-check.ts"),
      contractCheckSource({
        abstractPackageName: "jive-abstract-connector",
        componentApiType: "ConnectorComponentApi",
        componentApiImport: "./src/component/_generated/component.js",
        maybeConnectorImport: Option.some("./src/component/connector.js"),
      }),
    );
    // A connector may export what it makes of a resource's functions without naming the type, which TypeScript then writes out.
    writeFileSync(
      join(root, "src/component/unnamed.ts"),
      [
        'import type { ProviderDefinition, SystemResource } from "jive-abstract-connector";',
        'type Resource = SystemResource<ProviderDefinition["resourceTypes"][string], string>;',
        "export const functionsOf = ({ create, get, list, update, remove }: Resource) => ({ create, get, list, update, remove });",
      ].join("\n"),
    );
    expect(emitDeclarations(root, {}, ["contract-check.ts", "src/component/unnamed.ts"])).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
